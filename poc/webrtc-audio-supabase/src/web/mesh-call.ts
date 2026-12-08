// Chamada de voz multiponto: uma captura de microfone e uma conexão por participante remoto.
//
// Cada par é um PeerCall próprio, o mesmo motor do 1:1: fila SDP, candidatos ICE, timers, estatísticas e limpeza são isolados
// por par. A falha de um não alcança os outros. Aqui ficam só o que é da chamada inteira: o microfone, o mudo, a fase agregada
// e a ligação entre cada par e a sinalização.
//
// O microfone é pedido uma vez, antes de entrar na sala, e só é liberado quando a chamada termina. Cada áudio remoto é entregue
// separado, por sessão: é o que permite o volume individual (voice-prefs, pela referência do participante) e o deafen.
//
// Limite conhecido: o servidor revoga a pertença, mas uma conexão P2P já estabelecida entre dois clientes MODIFICADOS não tem
// como ser interrompida com garantia só pelo banco. O cliente legítimo fecha a conexão ao perder o par.

import { AUDIO_CONSTRAINTS, PeerCall, type CallPhase, type CallStats, type IceInfo, type PeerStates, type SignalingLike } from './call.ts';
import { describeMediaError } from './errors.ts';
import type { IceServerConfig } from './ice.ts';
import type { IceMode } from './ice.ts';
import type { ClientMessage, Role, ServerMessage, SignalPayload, SignalingHandlers } from './protocol.ts';
import { describePair } from './stats.ts';
import type { MeshEvents, MeshParticipant } from './mesh-signaling.ts';
import type { PeerLossReason } from './supabase-signaling.ts';

export type ParticipantState = 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'waiting';

export interface ParticipantView {
  session: string;
  /** participant_ref: estável na sala (a sessão muda a cada entrada). Chave do volume individual. */
  ref: string;
  displayName: string;
  state: ParticipantState;
}

/** O que a chamada precisa da sinalização (MeshSignaling em produção). */
export interface MeshRoom {
  connect(): Promise<void>;
  close(): void;
  sendTo(session: string, epoch: number, payload: SignalPayload): boolean;
  peerLost(session: string, epoch: number, reason: PeerLossReason): boolean;
  abandon(session: string): void;
  /** O par conectou (zera as retomadas automáticas dele). */
  peerConnected?(session: string): void;
}

export interface MeshCallDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createPeerConnection(config: RTCConfiguration): RTCPeerConnection;
  createRoom(events: MeshEvents, onDisconnected: (code: number) => void): MeshRoom;
  iceServers: IceServerConfig[];
  /**
   * Resposta ao pedido ICE de um par (IceShare em produção: uma configuração TURN por chamada, compartilhada). Sem ela,
   * cada par recebe só `iceServers` (STUN), localmente, como antes.
   */
  ice?: (mode: IceMode) => Promise<Extract<ServerMessage, { type: 'ice-config' } | { type: 'error' }>>;
  audioCodecs?: () => RTCRtpCodec[] | null | undefined;
  iceMode?: IceMode;
  statsIntervalMs?: number;
  negotiationTimeoutMs?: number;
  /** Relógio das métricas de negociação e recuperação. */
  now?: () => number;
}

/**
 * Métricas técnicas da chamada, sem dados de rede: duração das negociações (da criação do par à conexão) e recuperações
 * (do par dado como inalcançável até conectar de novo, ou até ser abandonado).
 */
export interface MeshCallMetrics {
  negotiations: number;
  negotiationMsMax: number;
  negotiationMsTotal: number;
  /** Episódios de perda de um par (do primeiro sinal de perda até reconectar ou o par sair). */
  recoveriesStarted: number;
  /** Episódios que terminaram com o par conectado de novo (por recuperação ou retomada automática). */
  recoveriesSucceeded: number;
  /** Abandonos (tentativas esgotadas): o episódio segue aberto até a retomada reconectar ou o par sair. */
  recoveriesFailed: number;
  recoveryMsMax: number;
  /** Lacunas que acionaram recuperação (o par não conectou na carência). */
  gapRecoveries: number;
  /** Lacunas durante a negociação em que o par conectou na carência, sem refazer nada. */
  gapsResolved: number;
  gapsWhileConnected: number;
}

/**
 * Carência depois de uma lacuna durante a negociação: um candidato perdido costuma não impedir a conexão. Só se o par
 * não conectar nesse prazo a recuperação é pedida, bem antes do prazo de negociação (20 s).
 */
export const GAP_GRACE_MS = 4_000;

export interface MeshCallCallbacks {
  onPhase(phase: CallPhase, error?: string): void;
  onParticipants(list: ParticipantView[], standby: boolean): void;
  /** Áudio de um participante (null = encerrado). */
  onRemoteAudio(session: string, stream: MediaStream | null): void;
  onLocalStream(stream: MediaStream | null): void;
  /** Par mostrado no painel de status: o primeiro conectado. */
  onPeerStates(states: PeerStates | null): void;
  onStats(stats: CallStats | null): void;
  onLog(message: string): void;
  onIce?(info: IceInfo | null): void;
  /** Falha com um participante; a chamada com os demais continua. */
  onPeerProblem?(displayName: string, kind: 'reconnecting' | 'failed'): void;
  /** Evento do soundboard. A chamada só repassa: som não entra na voz. */
  onSound?(payload: unknown): void;
}

/** A sinalização de UM par, como o PeerCall a espera. */
class PairLink implements SignalingLike {
  handlers: SignalingHandlers | null = null;
  private held: ServerMessage[] | null = [];
  private readonly send_: (epoch: number, payload: SignalPayload) => boolean;
  private readonly unreachable: (epoch: number, reason: PeerLossReason) => boolean;
  private readonly iceServers: IceServerConfig[];
  private readonly ice: MeshCallDeps['ice'];

  constructor(
    send: (epoch: number, payload: SignalPayload) => boolean,
    unreachable: (epoch: number, reason: PeerLossReason) => boolean,
    iceServers: IceServerConfig[],
    ice?: MeshCallDeps['ice'],
  ) {
    this.send_ = send;
    this.unreachable = unreachable;
    this.iceServers = iceServers;
    this.ice = ice;
  }

  async connect(): Promise<void> {
    // A sessão da sala já existe: nada a fazer por par.
  }

  /** O PeerCall ficou pronto: entrega o que chegou antes. */
  open(first: ServerMessage): void {
    const held = this.held ?? [];
    this.held = null;
    this.handlers?.onMessage(first);
    for (const m of held) this.handlers?.onMessage(m);
  }

  deliver(message: ServerMessage): void {
    if (this.held) this.held.push(message);
    else this.handlers?.onMessage(message);
  }

  send(message: ClientMessage): boolean {
    switch (message.type) {
      case 'signal':
        return this.send_(message.epoch, message.payload);
      case 'ice-request':
        if (this.ice) {
          // A configuração da chamada (compartilhada entre os pares). Par já encerrado: a resposta é descartada.
          void this.ice(message.mode).then((answer) => {
            if (this.handlers) this.deliver(answer);
          });
          return true;
        }
        // Sem fonte de configuração: só STUN, sem credenciais, respondido aqui depois do retorno, como no 1:1.
        queueMicrotask(() => this.deliver({ type: 'ice-config', mode: message.mode, iceServers: this.iceServers, expiresAt: null }));
        return true;
      default:
        return true; // `leave` é da chamada inteira, não do par
    }
  }

  close(): void {
    this.handlers = null;
    this.held = null;
  }

  peerUnreachable(epoch: number, reason: PeerLossReason): boolean {
    return this.unreachable(epoch, reason);
  }
}

interface Entry {
  peer: MeshParticipant;
  call: PeerCall;
  link: PairLink;
  state: ParticipantState;
  disposed: boolean;
  pc: PeerStates | null;
  stats: CallStats | null;
  /** Último caminho de mídia registrado deste par (para registrar só as mudanças). */
  path: string | null;
  /** Quando o par (esta tentativa) foi criado. */
  startedAt: number;
  /** Carência em curso depois de uma lacuna (uma por par). */
  gapTimer: ReturnType<typeof setTimeout> | null;
}

export class MeshCall {
  private phaseValue: CallPhase = 'idle';
  private disposed = false;
  private mutedValue = false;
  private stream: MediaStream | null = null;
  private room: MeshRoom | null = null;
  private opened = false;
  private standby = false;
  private readonly entries = new Map<string, Entry>();
  /** Todos os participantes vistos na sala, por sessão primária, mesmo sem conexão. */
  private others: MeshParticipant[] = [];
  /** Estado de quem não tem conexão agora: em recuperação ou com falha. */
  private readonly lost = new Map<string, ParticipantState>();
  /** Recuperações em curso: desde quando o par está sem conexão. */
  private readonly recovering = new Map<string, number>();
  readonly metrics: MeshCallMetrics = {
    negotiations: 0,
    negotiationMsMax: 0,
    negotiationMsTotal: 0,
    recoveriesStarted: 0,
    recoveriesSucceeded: 0,
    recoveriesFailed: 0,
    recoveryMsMax: 0,
    gapRecoveries: 0,
    gapsResolved: 0,
    gapsWhileConnected: 0,
  };
  private readonly deps: MeshCallDeps;
  private readonly cb: MeshCallCallbacks;

  constructor(deps: MeshCallDeps, callbacks: MeshCallCallbacks) {
    this.deps = deps;
    this.cb = callbacks;
  }

  get phase(): CallPhase {
    return this.phaseValue;
  }
  get muted(): boolean {
    return this.mutedValue;
  }

  /** Deve ser chamado a partir de um gesto do usuário. */
  async start(): Promise<void> {
    if (this.phaseValue !== 'idle') throw new Error('Chamada já iniciada.');
    this.setPhase('requesting-mic');
    let stream: MediaStream;
    try {
      stream = await this.deps.getUserMedia({ audio: AUDIO_CONSTRAINTS, video: false });
    } catch (error) {
      return this.fail(describeMediaError(error).message);
    }
    if (this.disposed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const track = stream.getAudioTracks()[0];
    if (!track) {
      stream.getTracks().forEach((t) => t.stop());
      return this.fail('Nenhuma faixa de áudio foi obtida do microfone.');
    }
    this.stream = stream;
    track.addEventListener('ended', this.onTrackEnded);
    this.cb.onLocalStream(stream);
    this.cb.onLog(`Microfone capturado: "${track.label || 'sem rótulo'}".`);

    this.setPhase('connecting-signaling');
    const room = this.deps.createRoom(
      {
        onOpen: () => this.onOpen(),
        onPeerUp: (peer, epoch, role) => this.peerUp(peer, epoch, role),
        onPeerDown: (session, reason) => this.peerDown(session, reason),
        onSignal: (session, epoch, payload) => this.entries.get(session)?.link.deliver({ type: 'signal', epoch, payload }),
        onParticipants: (others, standby) => this.onParticipants(others, standby),
        onSound: (payload) => this.cb.onSound?.(payload),
        onSignalGap: (session, epoch) => this.onSignalGap(session, epoch),
      },
      // 4403: a sessão deixou de valer, o que inclui remoção e encerramento da sala. O código fica no registro, sem rótulo de erro.
      (code) => this.fail(`Conexão com a sinalização perdida (código ${code}).`, code === 4403 ? 'Desconexão' : 'Erro'),
    );
    this.room = room;
    try {
      await room.connect();
    } catch (error) {
      return this.fail(error instanceof Error ? error.message : 'Falha ao conectar à sinalização.');
    }
    if (this.disposed) return;
    this.cb.onLog('Sinalização conectada.');
  }

  setMuted(muted: boolean): void {
    this.mutedValue = muted;
    // track.enabled = false envia silêncio a todos os pares, sem renegociar nem derrubar nenhuma conexão.
    this.stream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    this.cb.onLog(muted ? 'Microfone mutado.' : 'Microfone reativado.');
  }

  /** Encerra a chamada, sai da sala e libera tudo. Idempotente. */
  end(): void {
    if (this.disposed) return;
    this.release();
    this.setPhase('ended');
    this.cb.onLog('Chamada encerrada; recursos liberados.');
  }

  // ---------- sala ----------

  private onOpen(): void {
    if (this.disposed) return;
    this.opened = true;
    this.refreshPhase();
  }

  private onParticipants(others: MeshParticipant[], standby: boolean): void {
    if (this.disposed) return;
    this.others = others;
    this.standby = standby;
    for (const session of [...this.lost.keys()]) {
      if (!others.some((o) => o.session === session)) {
        this.lost.delete(session);
        this.recovering.delete(session);
      }
    }
    this.emitParticipants();
  }

  private peerUp(peer: MeshParticipant, epoch: number, role: Role): void {
    if (this.disposed || !this.stream) return;
    this.disposeEntry(peer.session);
    this.lost.delete(peer.session);
    const session = peer.session;
    const link = new PairLink(
      (e, payload) => this.room?.sendTo(session, e, payload) ?? false,
      (e, reason) => this.room?.peerLost(session, e, reason) ?? false,
      this.deps.iceServers,
      this.deps.ice,
    );
    const entry: Entry = { peer, link, state: 'connecting', disposed: false, pc: null, stats: null, path: null, startedAt: this.now(), gapTimer: null, call: undefined as unknown as PeerCall };
    const call = new PeerCall(
      {
        sharedMic: this.stream,
        getUserMedia: () => Promise.reject(new Error('microfone compartilhado')),
        createPeerConnection: (config) => this.deps.createPeerConnection(config),
        createSignaling: (handlers) => {
          link.handlers = handlers;
          return link;
        },
        ...(this.deps.audioCodecs ? { audioCodecs: this.deps.audioCodecs } : {}),
        ...(this.deps.iceMode ? { iceMode: this.deps.iceMode } : {}),
        ...(this.deps.statsIntervalMs !== undefined ? { statsIntervalMs: this.deps.statsIntervalMs } : {}),
        ...(this.deps.negotiationTimeoutMs !== undefined ? { negotiationTimeoutMs: this.deps.negotiationTimeoutMs } : {}),
      },
      {
        onPhase: (phase, error) => this.onPairPhase(entry, phase, error),
        onSession: () => undefined,
        onInvite: () => undefined,
        onPeerStates: (states) => {
          if (entry.disposed) return;
          entry.pc = states;
          this.emitDisplay();
        },
        onLocalStream: () => undefined,
        onRemoteStream: (stream) => {
          if (!entry.disposed) this.cb.onRemoteAudio(session, stream);
        },
        onStats: (stats) => {
          if (entry.disposed) return;
          entry.stats = stats;
          this.notePath(entry);
          this.emitDisplay();
        },
        onLog: (message) => {
          if (!entry.disposed) this.cb.onLog(`[${peer.displayName}] ${message}`);
        },
        onIce: (info) => {
          if (!entry.disposed) this.cb.onIce?.(info);
        },
      },
    );
    entry.call = call;
    this.entries.set(session, entry);
    this.emitParticipants();
    this.refreshPhase();
    void call.start({ kind: 'room' }).then(() => {
      if (!entry.disposed) link.open({ type: 'session', sessionId: session, role, epoch, peerPresent: true });
    });
  }

  private peerDown(session: string, reason: 'left' | 'unreachable'): void {
    if (this.disposed) return;
    const entry = this.entries.get(session);
    this.disposeEntry(session);
    if (reason === 'unreachable') {
      this.lost.set(session, 'reconnecting');
      if (!this.recovering.has(session)) {
        this.recovering.set(session, this.now());
        this.metrics.recoveriesStarted += 1;
      }
      if (entry) this.cb.onPeerProblem?.(entry.peer.displayName, 'reconnecting');
    } else {
      this.lost.delete(session);
      this.recovering.delete(session);
    }
    this.emitParticipants();
    this.refreshPhase();
  }

  private onPairPhase(entry: Entry, phase: CallPhase, error?: string): void {
    if (entry.disposed || this.disposed) return;
    if (phase === 'connected') {
      if (entry.state !== 'connected') this.noteConnected(entry);
      entry.state = 'connected';
      this.lost.delete(entry.peer.session);
    } else if (phase === 'failed') {
      // Só este par: o motor já liberou a conexão dele, e a chamada com os demais continua.
      const session = entry.peer.session;
      this.cb.onLog(`[${entry.peer.displayName}] Conexão encerrada: ${error ?? 'falha'}.`);
      // O episódio continua aberto: se a retomada automática reconectar o par, a duração conta desde a primeira perda.
      const since = this.recovering.get(session) ?? this.now();
      if (!this.recovering.has(session)) {
        this.recovering.set(session, since);
        this.metrics.recoveriesStarted += 1;
      }
      this.metrics.recoveriesFailed += 1;
      this.cb.onLog(`[${entry.peer.displayName}] Par abandonado ${this.now() - since} ms depois da perda; a retomada automática decide se tenta de novo.`);
      this.disposeEntry(session);
      this.room?.abandon(session);
      this.lost.set(session, 'failed');
      this.cb.onPeerProblem?.(entry.peer.displayName, 'failed');
    }
    this.emitParticipants();
    this.refreshPhase();
  }

  private noteConnected(entry: Entry): void {
    const session = entry.peer.session;
    const took = this.now() - entry.startedAt;
    this.metrics.negotiations += 1;
    this.metrics.negotiationMsTotal += took;
    this.metrics.negotiationMsMax = Math.max(this.metrics.negotiationMsMax, took);
    this.cb.onLog(`[${entry.peer.displayName}] Negociação concluída em ${took} ms.`);
    const since = this.recovering.get(session);
    if (since !== undefined) {
      this.recovering.delete(session);
      const recovery = this.now() - since;
      this.metrics.recoveriesSucceeded += 1;
      this.metrics.recoveryMsMax = Math.max(this.metrics.recoveryMsMax, recovery);
      this.cb.onLog(`[${entry.peer.displayName}] Recuperação concluída em ${recovery} ms.`);
    }
    this.room?.peerConnected?.(session);
  }

  /**
   * Um sinal deste par se perdeu. Par já conectado: a conexão não depende mais da sinalização, e nada é refeito. Par
   * ainda negociando: espera `GAP_GRACE_MS`; se conectar, nada é refeito (um candidato perdido raramente impede a
   * conexão). Se não, a negociação não fecha sem o sinal perdido (offer, answer): em vez de esperar o prazo dela, pede a
   * recuperação de sempre, com o mesmo orçamento. Sem orçamento, o prazo de negociação continua valendo. Uma carência
   * por par: avisos repetidos durante ela não acumulam.
   */
  private onSignalGap(session: string, epoch: number): void {
    if (this.disposed) return;
    const entry = this.entries.get(session);
    if (!entry || entry.disposed) return;
    if (entry.state === 'connected') {
      this.metrics.gapsWhileConnected += 1;
      this.cb.onLog(`[${entry.peer.displayName}] Sinal perdido com o par já conectado; nada a refazer.`);
      return;
    }
    if (entry.gapTimer !== null) return;
    this.cb.onLog(`[${entry.peer.displayName}] Sinal perdido durante a negociação; aguardando ${GAP_GRACE_MS / 1000} s antes de pedir reconexão.`);
    entry.gapTimer = setTimeout(() => {
      entry.gapTimer = null;
      if (entry.disposed || this.disposed || this.entries.get(session) !== entry) return;
      if (entry.state === 'connected') {
        this.metrics.gapsResolved += 1;
        return;
      }
      this.metrics.gapRecoveries += 1;
      this.cb.onLog(`[${entry.peer.displayName}] Negociação sem conexão depois do sinal perdido; pedindo reconexão.`);
      if (!this.room?.peerLost(session, epoch, 'signal-gap')) this.cb.onLog(`[${entry.peer.displayName}] Reconexão não iniciada; o prazo de negociação segue valendo.`);
    }, GAP_GRACE_MS);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private disposeEntry(session: string): void {
    const entry = this.entries.get(session);
    if (!entry) return;
    entry.disposed = true;
    if (entry.gapTimer !== null) clearTimeout(entry.gapTimer);
    entry.gapTimer = null;
    this.entries.delete(session);
    entry.call.end();
    entry.link.close();
    this.cb.onRemoteAudio(session, null);
    this.emitDisplay();
  }

  // ---------- estado ----------

  private refreshPhase(): void {
    if (this.disposed || !this.opened) return;
    const states = [...this.entries.values()].map((e) => e.state);
    const next: CallPhase = states.includes('connected') ? 'connected' : states.length > 0 ? 'negotiating' : 'waiting-peer';
    if (next !== this.phaseValue) this.setPhase(next);
  }

  private emitParticipants(): void {
    const list: ParticipantView[] = this.others.map((o) => ({
      session: o.session,
      ref: o.ref,
      displayName: o.displayName,
      state: this.entries.get(o.session)?.state ?? this.lost.get(o.session) ?? 'waiting',
    }));
    // A descoberta pode adotar antes de a lista chegar: quem tem conexão sempre aparece.
    for (const e of this.entries.values()) {
      if (!list.some((p) => p.session === e.peer.session)) list.push({ session: e.peer.session, ref: e.peer.ref, displayName: e.peer.displayName, state: e.state });
    }
    this.cb.onParticipants(list, this.standby);
  }

  /**
   * Evidência sanitizada do caminho de cada par, só quando muda: tipo do par selecionado (direto ou relay), tipos dos
   * candidatos, transporte e o transporte do relay. Nunca endereços, portas, SDP ou credenciais (describePair).
   */
  private notePath(entry: Entry): void {
    const s = entry.stats;
    if (!s?.path || !s.pair) return;
    const text = `${s.path === 'relay' ? 'relay (TURN)' : 'direto'} — ${describePair(s.pair)}`;
    if (text === entry.path) return;
    entry.path = text;
    this.cb.onLog(`[${entry.peer.displayName}] Caminho de mídia: ${text}.`);
  }

  /** Caminho atual de cada par conectado, para diagnóstico e evidência (sanitizado). */
  get paths(): { displayName: string; path: string }[] {
    return [...this.entries.values()].filter((e) => e.path !== null).map((e) => ({ displayName: e.peer.displayName, path: e.path! }));
  }

  private emitDisplay(): void {
    const entries = [...this.entries.values()];
    const shown = entries.find((e) => e.state === 'connected') ?? entries[0] ?? null;
    this.cb.onPeerStates(shown?.pc ?? null);
    this.cb.onStats(shown?.stats ?? null);
  }

  // ---------- encerramento ----------

  private readonly onTrackEnded = (): void => {
    this.fail('O microfone foi desconectado ou encerrado pelo sistema.');
  };

  private fail(message: string, label = 'Erro'): void {
    if (this.disposed) return;
    this.cb.onLog(`${label}: ${message}`);
    this.release();
    this.setPhase('failed', message);
  }

  private release(): void {
    this.disposed = true;
    for (const session of [...this.entries.keys()]) this.disposeEntry(session);
    this.lost.clear();
    this.recovering.clear();
    this.others = [];
    this.cb.onParticipants([], false);
    this.room?.close();
    this.room = null;
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        t.removeEventListener('ended', this.onTrackEnded);
        t.stop();
      }
      this.stream = null;
      this.cb.onLocalStream(null);
    }
  }

  private setPhase(phase: CallPhase, error?: string): void {
    this.phaseValue = phase;
    this.cb.onPhase(phase, error);
  }
}
