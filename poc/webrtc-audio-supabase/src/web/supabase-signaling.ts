// Sinalização do PeerCall pelo backend Supabase validado na C2 (02C, integração). Implementa `SignalingLike`
// emulando as mensagens do servidor WebSocket da POC-02B a partir de:
// - RPCs da 0200 (join_room, get_roster, touch_session, ack_signals, leave_room), com o JWT do usuário;
// - canal PRIVADO `oryn:s:{sessão}` (só o dono da sessão recebe; nenhum cliente publica em `oryn:*`):
//     `hello`/`bye` (controle, publicados pelo banco) e `signal` (envelope publicado pela Edge Function);
// - Edge Function `signal` para SDP e ICE (nunca Broadcast do cliente), com sendSignal (mesmo client_msg_id
//   nas retentativas) e SignalReceiver (duplicatas, ordem por seq, epoch, acks).
//
// Decisões (aprovadas para a integração):
// - 1:1: o primeiro participante de OUTRA conta vira o par; outras sessões são ignoradas até ele sair.
// - Iniciador (host = cria a offer) e pair_epoch DETERMINÍSTICOS, funções só dos dois session_id: os dois
//   lados chegam ao mesmo valor sem contador local. Cada entrada na sala cria uma sessão nova, então um novo
//   par sempre tem epoch novo (salvo colisão de hash, inofensiva: sinais são filtrados pela sessão do par).
// - Candidatos ICE um a um, por uma fila serial (preserva a ordem de envio) com limite de taxa próprio,
//   abaixo do limite do banco (40 por sessão em 10 s).
// - Só STUN: a configuração ICE é respondida localmente, sem credenciais.
//
// Segurança: o adaptador só usa o JWT do usuário (via backend) e nunca registra SDP, candidatos, tokens ou
// e-mails; os logs citam códigos curtos. O remetente de um sinal vem do servidor (envelope), nunca do cliente.

import { isUuid, parseSignalRequest, type SignalEnvelope, type SignalRequest } from '../../supabase/functions/_shared/signal-contract.ts';
import { parseControlEvent, parseRosterEntry, type ControlEvent, type RosterEntry } from '../contracts.ts';
import { SignalReceiver, type GapInfo } from '../signal-receiver.ts';
import { sendSignal, type SendOptions, type TransportResponse } from '../signal-sender.ts';
import type { SignalingLike } from './call.ts';
import type { IceServerConfig } from './ice.ts';
import type { ClientMessage, Role, ServerMessage, SignalPayload, SignalingHandlers } from './protocol.ts';

// ---------- backend (injetado: supabase-js em produção, fake nos testes) ----------

export interface RpcResult<T> {
  data: T | null;
  /** Mensagem de erro do PostgREST/Postgres (as RPCs da 0200 devolvem códigos curtos, ex. "not-member"). */
  error: string | null;
}

export interface ChannelHandlers {
  onBroadcast(event: string, payload: unknown): void;
  /** Mudança de estado DEPOIS da inscrição: CHANNEL_ERROR/TIMED_OUT (o cliente tenta de novo) ou CLOSED. */
  onStatus(status: 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED'): void;
}

export interface ChannelHandle {
  close(): Promise<void>;
}

export interface RoomBackend {
  rpc<T>(fn: string, args: Record<string, unknown>): Promise<RpcResult<T>>;
  /** Chama a Edge Function `signal` com o JWT do usuário. Lança em falha de rede. */
  invokeSignal(request: SignalRequest): Promise<TransportResponse>;
  /** Assina o tópico privado; resolve quando SUBSCRIBED, rejeita se a entrada for recusada. */
  openChannel(topic: string, handlers: ChannelHandlers): Promise<ChannelHandle>;
  /** Sai da sala por um envio que sobrevive ao descarregamento da página. False: não enviou (use a RPC). */
  leaveOnUnload?(sessionId: string): boolean;
}

// ---------- regras determinísticas ----------

/** O iniciador (cria a offer) é a sessão de menor session_id. Os dois lados chegam à mesma conclusão. */
export const isInitiator = (self: string, peer: string): boolean => self < peer;

/** pair_epoch do par: FNV-1a 32 bits de "menor|maior", em 1..2^31-1. Simétrico e sem estado. */
export function pairEpoch(a: string, b: string): number {
  const text = a < b ? `${a}|${b}` : `${b}|${a}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % 0x7ffffffe) + 1;
}

/** Limite de taxa por janela deslizante (o banco recusa a partir de 40 sinais por sessão em 10 s). */
export class RateWindow {
  private readonly stamps: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  constructor(max: number, windowMs: number, now: () => number) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }
  /** Espera necessária (ms) antes do próximo envio; 0 = pode enviar já (e o envio é registrado). */
  take(): number {
    const t = this.now();
    while (this.stamps.length && t - this.stamps[0]! >= this.windowMs) this.stamps.shift();
    if (this.stamps.length >= this.max) return this.windowMs - (t - this.stamps[0]!);
    this.stamps.push(t);
    return 0;
  }
}

// ---------- tradução de payload (PeerCall ⇄ contrato da Edge Function) ----------

export function toRequestPayload(p: SignalPayload): Pick<SignalRequest, 'kind' | 'payload'> {
  if (p.kind === 'offer' || p.kind === 'answer') return { kind: p.kind, payload: { sdp: p.sdp } };
  if (p.candidate === null) return { kind: 'end-of-candidates', payload: {} };
  const c = p.candidate;
  return {
    kind: 'candidate',
    payload: { candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, ...(c.usernameFragment != null ? { usernameFragment: c.usernameFragment } : {}) } },
  };
}

export function fromEnvelope(env: SignalEnvelope): SignalPayload | null {
  const p = env.payload as Record<string, unknown>;
  switch (env.kind) {
    case 'offer':
    case 'answer':
      return { kind: env.kind, sdp: p['sdp'] as string };
    case 'candidate':
      return { kind: 'candidate', candidate: p['candidate'] as Extract<SignalPayload, { kind: 'candidate' }>['candidate'] };
    case 'end-of-candidates':
      return { kind: 'candidate', candidate: null };
    case 'restart-request':
      return null; // renegociação não implementada (o PeerCall não reinicia ICE): só registrado
  }
}

// ---------- mensagens exibíveis (códigos curtos; nunca valores) ----------

/** Códigos de desconexão entregues ao PeerCall (onDisconnected). */
export const DISCONNECT = { auth: 4401, session: 4403, heartbeat: 4408, channel: 4500 } as const;

export const DISCONNECT_MESSAGES: Record<number, string> = {
  [DISCONNECT.auth]: 'autenticação recusada pelo servidor (faça login de novo)',
  [DISCONNECT.session]: 'a sessão na sala deixou de valer',
  [DISCONNECT.heartbeat]: 'o batimento da sessão falhou repetidamente',
  [DISCONNECT.channel]: 'o canal privado foi fechado pelo servidor',
};

/** A página reconhece este texto na falha da chamada para mostrar o estado de bloqueio temporário. */
export const JOIN_LIMIT_MESSAGE = 'Esta conta já tem 2 sessões abertas na sala: feche a outra aba ou aguarde até 90 s.';

const JOIN_ERRORS: Record<string, string> = {
  'not-member': 'Esta conta não é membro da sala informada.',
  'limit-reached': JOIN_LIMIT_MESSAGE,
  'invalid-argument': 'Identificador de sala ou de canal inválido.',
  unauthorized: 'Login recusado pelo servidor.',
  // Canais (0900).
  'in-other-channel': 'Você já está na voz de outro canal deste espaço: saia dela antes de entrar nesta.',
  'channel-archived': 'Este canal de voz foi arquivado: escolha outro canal.',
};

/** Código curto para log: só [a-z0-9-], no máximo 40 caracteres (mensagens longas do servidor viram "erro"). */
export const shortCode = (message: string | null | undefined): string => {
  const m = (message ?? '').trim();
  return /^[a-z0-9-]{1,40}$/.test(m) ? m : 'erro';
};

// ---------- adaptador ----------

export interface SupabaseSignalingOptions {
  backend: RoomBackend;
  roomId: string;
  /** Canal de voz (0900). Sem ele, a voz padrão da sala pelas RPCs antigas (join_room, get_roster). */
  channelId?: string | null;
  /** auth.uid() do usuário logado: sinais da PRÓPRIA conta (outra aba) nunca viram par. */
  selfUserId: string;
  handlers: SignalingHandlers;
  iceServers: IceServerConfig[];
  log?: (message: string) => void;
  /** O par foi dado como inalcançável e a recuperação começou (a página avisa, sem tratar como erro). */
  onPeerUnreachable?: () => void;
  /** Registro local da sessão, para recuperá-la se esta página acabar sem avisar (session-ledger.ts). */
  tracker?: SessionTracker;
  now?: () => number;
  randomUUID?: () => string;
  heartbeatMs?: number;
  /** Espera antes da 1ª repetição de um batimento que falhou; dobra a cada falha seguida, até `heartbeatMs`. */
  heartbeatRetryMs?: number;
  /**
   * Tempo sem batimento aceito a partir do qual falhas seguidas encerram a chamada (4408). Abaixo dos 90 s em que o
   * servidor dá a sessão como vencida: até lá, uma falha passageira é repetida sem derrubar a chamada.
   */
  heartbeatGraceMs?: number;
  /** Tentativas de reabrir o canal privado fechado pelo servidor (CLOSED) antes de encerrar (4500). */
  channelReopenMax?: number;
  /** Espera antes da 1ª reabertura do canal; dobra a cada tentativa. */
  channelReopenMs?: number;
  tickMs?: number;
  ackMs?: number;
  /** Espera depois da entrega antes de confirmar (a Edge Function grava `published` DEPOIS do Broadcast). */
  ackDelayMs?: number;
  /** Espera antes da 1ª repetição de um lote não confirmado por inteiro; dobra a cada tentativa. */
  ackRetryMs?: number;
  /** Tentativas por lote de confirmação (a 1ª incluída); depois, desiste dos ids que faltaram. */
  ackMaxAttempts?: number;
  rateMax?: number;
  rateWindowMs?: number;
  maxQueue?: number;
  sendOptions?: SendOptions;
}

/** Ciclo de vida local da sessão. Só registra: não decide nada sobre a sessão nem sobre a chamada. */
export interface SessionTracker {
  opened(sessionId: string): void;
  beat(sessionId: string): void;
  /** A saída foi tentada, sem confirmação: a sessão pode ser encerrada depois por outra página. */
  closing(sessionId: string): void;
  /** A saída foi confirmada pelo servidor. */
  left(sessionId: string): void;
}

interface Outgoing {
  request: SignalRequest;
  peer: string;
  /** restart-request: vale mesmo depois de `peer` deixar de ser o par atual (é justamente para o suspeito). */
  control?: boolean;
  /** Quando entrou na fila (métrica de espera; nunca registrado com o conteúdo). */
  queuedAt: number;
}

/** Recuperações por par na janela: limita a renegociação quando os dois estão vivos e não há caminho entre eles. */
const MAX_RECOVERIES = 2;
const RECOVERY_WINDOW_MS = 60_000;

/** `signal-gap`: um sinal do par se perdeu durante a negociação (lacuna de seq que não se fechou). */
export type PeerLossReason = 'ice-failed' | 'negotiation-timeout' | 'signal-gap';

/** Espera na fila a partir da qual o envio é registrado no log técnico (limite de taxa ou retentativas). */
const QUEUE_WAIT_LOG_MS = 1_000;

/** Lote de confirmação: `ids` fixos; `confirmed` = soma do que o banco contou para estes ids. */
interface AckBatch {
  readonly ids: readonly string[];
  confirmed: number;
  attempts: number;
  due: number;
  inFlight: boolean;
}

type State ='new' | 'connecting' | 'open' | 'closed';

export class SupabaseSignaling implements SignalingLike {
  private state: State = 'new';
  protected sessionId: string | null = null;
  private peer: string | null = null;
  /**
   * Pares dados como inalcançáveis, que ainda constam vivos no roster (até 90 s sem batimento, sem como saber antes).
   * Não são adotados pelo roster: só voltam com prova de vida (sinal recebido, autenticado pelo servidor).
   */
  protected readonly suspects = new Set<string>();
  /** Sessões cujos sinais foram ignorados por haver outro par: se forem adotadas, a offer delas se perdeu. */
  protected readonly ignoredFrom = new Set<string>();
  private readonly recoveries = new Map<string, { count: number; last: number }>();
  private channel: ChannelHandle | null = null;
  protected receiver: SignalReceiver | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private queue: Outgoing[] = [];
  private pumping = false;
  private heartbeatFailures = 0;
  /** Último batimento aceito (a entrada na sala conta como um). */
  private lastBeatOk = 0;
  /** Batimento em curso: chamadas simultâneas (intervalo, repetição, verificação pontual) compartilham a mesma. */
  private beating: Promise<void> | null = null;
  private beatRetry: ReturnType<typeof setTimeout> | null = null;
  /** Geração do canal privado: eventos de um canal já substituído são ignorados. */
  private channelGen = 0;
  private reopening = false;
  private discovery: Promise<void> = Promise.resolve();
  /**
   * Eventos recebidos antes de a descoberta inicial emitir `session`: guardados e reaplicados depois, para o
   * PeerCall nunca ver `peer-joined`/`signal` antes de `session`.
   */
  protected early: { event: string; payload: unknown }[] | null = [];
  /** Esperas em curso (limite de taxa e backoff das retentativas): canceladas em close(), sem timer pendente. */
  private readonly waits = new Set<{ timer: ReturnType<typeof setTimeout>; resolve: () => void }>();
  private readonly sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (this.isClosed()) return resolve();
      const entry = {
        timer: setTimeout(() => {
          this.waits.delete(entry);
          resolve();
        }, ms),
        resolve,
      };
      this.waits.add(entry);
    });
  private readonly rate: RateWindow;
  protected readonly o: Required<Omit<SupabaseSignalingOptions, 'sendOptions'>> & { sendOptions: SendOptions };
  /** Resolvida quando close() terminou (leave_room e remoção do canal). */
  closed: Promise<void> = Promise.resolve();
  /** Ids entregues que ainda esperam `ackDelayMs` para entrar num lote: msg_id → quando. */
  private readonly ackWaiting = new Map<string, number>();
  /**
   * Lotes de confirmação ativos. Os ids de um lote são fixos do 1º envio ao fim, e cada id está em no máximo um
   * lote (`ackBatched`); `confirmed` acumula o que o banco contou NESTE lote. Um lote só sai daqui quando a soma
   * chega ao tamanho, quando as tentativas acabam ou no close().
   */
  private readonly ackBatches: AckBatch[] = [];
  private readonly ackBatched = new Set<string>();
  /** Contadores para diagnóstico e testes (sem dados sensíveis). `acked` = confirmações que o BANCO contou. */
  readonly counters = {
    sent: 0,
    sendFailed: 0,
    delivered: 0,
    duplicates: 0,
    ignored: 0,
    acked: 0,
    ackRetries: 0,
    ackGivenUp: 0,
    dropped: 0,
    /** Respostas 429 da função `signal` (limite do servidor), contando cada tentativa. */
    rateLimited: 0,
    /** Esperas impostas pelo limite de taxa local. */
    rateWaits: 0,
    /** Tempo na fila de envio, do enfileiramento ao início do envio: maior e soma (ms). */
    queueWaitMaxMs: 0,
    queueWaitTotalMs: 0,
    /** Lacunas de seq que não se fecharam no prazo. */
    gaps: 0,
    /** Recuperações gastas (pedido próprio ou do par) e recusadas por orçamento esgotado. */
    recoveries: 0,
    recoveryExhausted: 0,
    /** Batimentos recusados por falha não definitiva, e reaberturas do canal privado tentadas. */
    heartbeatFailed: 0,
    channelReopens: 0,
  };

  constructor(options: SupabaseSignalingOptions) {
    this.o = {
      log: () => undefined,
      onPeerUnreachable: () => undefined,
      now: Date.now,
      randomUUID: () => crypto.randomUUID(),
      heartbeatMs: 30_000,
      heartbeatRetryMs: 5_000,
      heartbeatGraceMs: 75_000,
      channelReopenMax: 3,
      channelReopenMs: 2_000,
      tracker: { opened: () => undefined, beat: () => undefined, closing: () => undefined, left: () => undefined },
      tickMs: 500,
      ackMs: 1_000,
      ackDelayMs: 1_500,
      ackRetryMs: 2_000,
      ackMaxAttempts: 3,
      // Uma janela para todos os pares, abaixo dos 40 por sessão do servidor (authorize_signal). Com 5 contas, quem entra
      // negocia com 4 pares: offer/answer, 2 a 5 candidatos (só STUN) e o fim de candidatos dão 16 a 28 sinais, dentro de
      // 30. Só um caso extremo passa disso, e o excedente espera na fila (não é descartado). Medir antes de subir.
      rateMax: 30,
      rateWindowMs: 10_000,
      maxQueue: 64,
      sendOptions: {},
      ...options,
      channelId: options.channelId ?? null,
    };
    this.rate = new RateWindow(this.o.rateMax, this.o.rateWindowMs, this.o.now);
  }

  get session(): string | null {
    return this.sessionId;
  }
  get currentPeer(): string | null {
    return this.peer;
  }
  get queued(): number {
    return this.queue.length;
  }

  /** Participantes vivos: do canal de voz (get_channel_participants, mesmas colunas de get_voice_participants) ou da voz
   * padrão da sala pela RPC antiga. A recusa por pertença continua sendo `not-member` nos dois casos. */
  protected participants(roomFn: 'get_roster' | 'get_voice_participants'): Promise<RpcResult<unknown[]>> {
    if (this.o.channelId !== null) return this.o.backend.rpc<unknown[]>('get_channel_participants', { p_channel_id: this.o.channelId });
    return this.o.backend.rpc<unknown[]>(roomFn, { p_room_id: this.o.roomId });
  }

  // ---- SignalingLike ----

  async connect(): Promise<void> {
    if (this.state !== 'new') throw new Error('Sinalização já iniciada.');
    if (!isUuid(this.o.roomId) || (this.o.channelId !== null && !isUuid(this.o.channelId))) throw new Error(JOIN_ERRORS['invalid-argument']);
    this.state = 'connecting';

    const joined = this.o.channelId !== null
      ? await this.o.backend.rpc<{ session_id: string; topic: string }[]>('join_voice_channel', { p_channel_id: this.o.channelId })
      : await this.o.backend.rpc<{ session_id: string; topic: string }[]>('join_room', { p_room_id: this.o.roomId });
    const sid = joined.data?.[0]?.session_id;
    if (joined.error || !isUuid(sid)) {
      this.state = 'closed';
      const code = shortCode(joined.error);
      throw new Error(JOIN_ERRORS[code] ?? `Entrada na sala recusada (${code}).`);
    }
    this.sessionId = sid;
    this.lastBeatOk = this.o.now(); // join_room renova a sessão como um batimento
    this.o.tracker.opened(sid);
    this.receiver = new SignalReceiver({
      selfSession: sid,
      now: this.o.now,
      onDeliver: (env) => this.onDeliver(env),
      onGap: (from, seq, info) => this.onSignalGap(from, seq, info),
    });
    if (this.isClosed()) return void this.leave();

    try {
      this.channel = await this.openSessionChannel(sid);
    } catch (error) {
      void this.leave();
      this.state = 'closed';
      throw new Error(`Canal privado da sessão recusado (${shortCode(error instanceof Error ? error.message : '')}).`);
    }
    if (this.isClosed()) {
      void this.channel?.close();
      return void this.leave();
    }

    this.state = 'open';
    this.timers.push(setInterval(() => void this.heartbeat(), this.o.heartbeatMs));
    this.timers.push(setInterval(() => this.receiver?.tick(), this.o.tickMs));
    this.timers.push(setInterval(() => void this.flushAcks(), this.o.ackMs));
    this.o.log('Sessão aberta na sala; canal privado assinado.');
    // Depois de connect() resolver (o PeerCall já está pronto): descobre quem está na sala.
    queueMicrotask(() => this.discover(true));
  }

  send(message: ClientMessage): boolean {
    if (this.state !== 'open') return false;
    switch (message.type) {
      case 'ice-request':
        // Só STUN, sem credenciais: respondido localmente, depois do retorno (como uma resposta de rede).
        queueMicrotask(() => this.emit({ type: 'ice-config', mode: message.mode, iceServers: this.o.iceServers, expiresAt: null }));
        return true;
      case 'signal':
        return this.enqueue(message.epoch, message.payload);
      case 'leave':
        return true; // a saída (leave_room) acontece em close(), que o PeerCall chama logo em seguida
      default:
        return false; // create/join/rejoin/invite: não existem neste backend
    }
  }

  /**
   * O PeerCall perdeu o caminho até o par (falha de ICE ou negociação sem resposta). A falha de ICE vem em cerca de
   * 17-18 s, antes do batimento (30 s) e bem antes de a sessão do par vencer (90 s): aqui ainda não se sabe se ele
   * caiu ou se foi só a rede. Sem encerrar a sessão: pede prova de vida (restart-request), confere a própria sessão
   * na hora (sala encerrada ou sessão vencida viram 4403) e deixa outra sessão assumir.
   * False: sem recuperação possível (outro par ou orçamento esgotado), e a falha é do PeerCall.
   */
  peerUnreachable(epoch: number, reason: PeerLossReason): boolean {
    const peer = this.peer;
    if (this.isClosed() || !peer || !this.sessionId || epoch !== pairEpoch(this.sessionId, peer)) return false;
    if (!this.spendRecovery(peer)) {
      this.o.log(`Par inalcançável (${reason}): tentativas de recuperação esgotadas.`);
      return false;
    }
    this.o.log(`Par inalcançável (${reason}); aguardando reconexão.`);
    this.peer = null;
    this.suspects.add(peer);
    this.dropQueued(peer);
    this.sendRestart(peer, 'ice-failed');
    this.o.onPeerUnreachable();
    this.emit({ type: 'peer-left', epoch });
    void this.heartbeat().then(() => this.discover(false));
    return true;
  }

  protected spendRecovery(peer: string): boolean {
    const now = this.o.now();
    const entry = this.recoveries.get(peer);
    const count = entry && now - entry.last <= RECOVERY_WINDOW_MS ? entry.count : 0;
    if (count >= MAX_RECOVERIES) {
      this.counters.recoveryExhausted += 1;
      return false;
    }
    this.recoveries.set(peer, { count: count + 1, last: now });
    this.counters.recoveries += 1;
    return true;
  }

  /** Quanto falta (ms) para a janela de recuperações do par se renovar; 0 = já renovada. */
  protected recoveryRenewsIn(peer: string): number {
    const entry = this.recoveries.get(peer);
    return entry ? Math.max(0, entry.last + RECOVERY_WINDOW_MS + 1 - this.o.now()) : 0;
  }

  /**
   * Lacuna na sequência de um remetente que não se fechou no prazo. Aqui (1:1) só é registrada; a malha decide se
   * o par precisa ser recuperado (MeshSignaling).
   */
  protected onSignalGap(from: string, seq: number, info: GapInfo): void {
    this.counters.gaps += 1;
    this.o.log(`Lacuna na sinalização de ${from.slice(0, 8)}… (seq ${seq}${info.resumed ? ', sequência retomada' : ''}); seguindo.`);
  }

  protected dropQueued(peer: string): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.peer !== peer);
    this.counters.dropped += before - this.queue.length;
  }

  /** `ice-failed` pede que o par refaça a conexão; `renegotiate` responde e nunca gera resposta: não há como virar loop. */
  protected sendRestart(peer: string, reason: 'ice-failed' | 'renegotiate'): void {
    const sid = this.sessionId;
    if (!sid) return;
    const request: SignalRequest = { session_id: sid, to_session_id: peer, client_msg_id: this.o.randomUUID(), pair_epoch: pairEpoch(sid, peer), kind: 'restart-request', payload: { reason } };
    this.queue.push({ request, peer, control: true, queuedAt: this.o.now() });
    void this.pump();
  }

  /** O remetente vem do servidor (sessão viva da mesma sala): é prova de vida. */
  private onRestartRequest(env: SignalEnvelope): void {
    const from = env.from_session;
    const reason = (env.payload as { reason?: unknown }).reason;
    if (reason !== 'ice-failed' && reason !== 'renegotiate') return this.o.log('Pedido de reconexão com outro motivo ignorado.');
    if (this.peer === null) {
      this.suspects.delete(from);
      this.ignoredFrom.delete(from); // quem pediu já refaz a própria parte
      this.adopt(from);
      return;
    }
    if (from !== this.peer) {
      this.counters.ignored += 1;
      this.ignoredFrom.add(from);
      return this.o.log('Pedido de reconexão de terceira sessão ignorado (1:1).');
    }
    if (reason === 'renegotiate') return; // resposta a um pedido nosso: o par já está em andamento
    if (!this.spendRecovery(from)) return this.o.log('Pedido de reconexão ignorado: tentativas esgotadas.');
    this.o.log('O par pediu reconexão.');
    const epoch = pairEpoch(this.sessionId!, from);
    this.peer = null;
    this.dropQueued(from);
    this.sendRestart(from, 'renegotiate'); // antes da offer, na ordem da fila
    this.emit({ type: 'peer-left', epoch });
    this.adopt(from);
  }

  /** Como close(), para o pagehide: a saída da sala (bye para o par) vai por um envio que sobrevive à página. */
  closeOnPageHide(): void {
    if (this.isClosed()) return;
    const sid = this.sessionId;
    if (sid) this.o.tracker.closing(sid); // na descarga, nenhum envio tem confirmação garantida
    if (sid && this.o.backend.leaveOnUnload?.(sid)) this.sessionId = null; // leave() não repete pela RPC
    this.close();
  }

  /** Idempotente. Para timers, descarta a fila, sai da sala (bye para o par) e remove o canal. */
  close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.beatRetry !== null) clearTimeout(this.beatRetry);
    this.beatRetry = null;
    this.channelGen += 1; // eventos do canal que está sendo removido não contam mais
    for (const w of this.waits) {
      clearTimeout(w.timer);
      w.resolve();
    }
    this.waits.clear();
    this.counters.dropped += this.queue.length;
    this.queue = [];
    // a sessão terminou: nada mais a confirmar
    this.ackWaiting.clear();
    this.ackBatches.length = 0;
    this.ackBatched.clear();
    const channel = this.channel;
    this.channel = null;
    this.closed = (async () => {
      await this.leave();
      await channel?.close().catch(() => undefined);
    })();
  }

  // ---- descoberta do par ----

  /** Serializada: hello e o roster inicial nunca adotam dois pares ao mesmo tempo. */
  protected discover(initial: boolean): void {
    this.discovery = this.discovery.then(() => this.discoverNow(initial)).catch(() => undefined);
  }

  protected async discoverNow(initial: boolean): Promise<void> {
    if (this.isClosed() || !this.sessionId) return;
    const res = await this.participants('get_roster');
    if (this.isClosed()) return;
    if (this.memberGone(res.error)) return;
    const roster = (res.data ?? []).map(parseRosterEntry).filter((e): e is RosterEntry => e !== null);
    if (res.error) this.o.log(`Roster indisponível (${shortCode(res.error)}).`);
    if (!res.error) {
      for (const suspect of [...this.suspects]) {
        if (roster.some((e) => e.session_id === suspect)) continue;
        this.forgetSuspect(suspect);
        this.o.log('Par saiu (sessão vencida).');
      }
    }
    const others = roster.filter((e) => !e.is_self && e.session_id !== this.sessionId && !this.suspects.has(e.session_id));
    if (initial) {
      const first = others[0];
      if (first) this.peer = first.session_id;
      const sid = this.sessionId;
      this.emit({
        type: 'session',
        sessionId: sid,
        role: first ? this.roleWith(first.session_id) : 'guest',
        epoch: first ? pairEpoch(sid, first.session_id) : 0,
        peerPresent: first !== undefined,
      });
      if (others.length > 1) this.o.log(`Sala com ${others.length} sessões de outras contas: só a primeira é atendida (1:1).`);
      const early = this.early ?? [];
      this.early = null;
      for (const e of early) this.onBroadcast(e.event, e.payload);
      return;
    }
    if (this.peer === null && others[0]) this.adopt(others[0].session_id);
  }

  private adopt(peer: string): void {
    if (!this.sessionId || this.peer !== null) return;
    this.peer = peer;
    this.o.log(`Par adotado: ${peer.slice(0, 8)}…`);
    // A offer dele foi ignorada enquanto havia outro par: quem só responde precisa pedir que ela venha de novo.
    if (this.ignoredFrom.delete(peer) && this.roleWith(peer) === 'guest') this.sendRestart(peer, 'ice-failed');
    this.emit({ type: 'peer-joined', epoch: pairEpoch(this.sessionId, peer), role: this.roleWith(peer) });
  }

  protected forgetSuspect(session: string): void {
    this.suspects.delete(session);
    this.ignoredFrom.delete(session);
    this.receiver?.forgetPeer(session);
  }

  private dropPeer(reason: string): void {
    const peer = this.peer;
    if (!peer || !this.sessionId) return;
    this.peer = null;
    this.receiver?.forgetPeer(peer);
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.peer !== peer);
    this.counters.dropped += before - this.queue.length;
    this.o.log(`Par saiu (${reason}).`);
    this.emit({ type: 'peer-left', epoch: pairEpoch(this.sessionId, peer) });
    this.discover(false); // outra sessão viva de outra conta pode assumir
  }

  private roleWith(peer: string): Role {
    return isInitiator(this.sessionId!, peer) ? 'host' : 'guest';
  }

  // ---- recepção ----

  protected onBroadcast(event: string, payload: unknown): void {
    if (this.isClosed()) return;
    if (this.early !== null) {
      if (this.early.length < 64) this.early.push({ event, payload });
      return;
    }
    if (event === 'signal') {
      const outcome = this.receiver?.receive(payload);
      if (outcome === 'duplicate') this.counters.duplicates += 1;
      else if (outcome && outcome !== 'delivered' && outcome !== 'buffered') this.o.log(`Sinal descartado (${outcome}).`);
      return;
    }
    if (event !== 'hello' && event !== 'bye') return;
    const ctl = parseControlEvent(event, payload);
    if (!ctl) return this.o.log(`Evento "${event}" inválido descartado.`);
    this.onControl(ctl);
  }

  protected onControl(ctl: ControlEvent): void {
    if (ctl.session_id === this.sessionId) return;
    if (ctl.event === 'bye') {
      if (ctl.session_id === this.peer) this.dropPeer('bye');
      else if (this.suspects.has(ctl.session_id)) {
        this.forgetSuspect(ctl.session_id);
        this.o.log('Par saiu (bye).');
      }
      return;
    }
    // hello: confirma pelo roster (sessão viva e de OUTRA conta) antes de adotar.
    if (this.peer === null) this.discover(false);
    else if (ctl.session_id !== this.peer) this.o.log('Terceira sessão na sala ignorada (1:1).');
  }

  protected onDeliver(env: SignalEnvelope): void {
    // O envelope é montado pelo servidor: remetente = sessão viva da mesma sala, de from_user.
    if (env.from_user === this.o.selfUserId) {
      this.counters.ignored += 1;
      return this.o.log('Sinal de outra sessão da própria conta ignorado.');
    }
    if (env.kind === 'restart-request') return this.onRestartRequest(env);
    this.suspects.delete(env.from_session);
    if (this.peer === null) this.adopt(env.from_session); // chegou antes do hello/roster: o servidor já validou
    if (env.from_session !== this.peer) {
      this.counters.ignored += 1;
      this.ignoredFrom.add(env.from_session);
      return this.o.log('Sinal de terceira sessão ignorado (1:1).');
    }
    const payload = fromEnvelope(env);
    if (!payload) return this.o.log(`Sinal "${env.kind}" recebido e ignorado (renegociação não implementada).`);
    this.counters.delivered += 1;
    this.emit({ type: 'signal', epoch: env.pair_epoch, payload });
  }

  // ---- envio (fila serial + limite de taxa + retentativa do sendSignal) ----

  private enqueue(epoch: number, payload: SignalPayload): boolean {
    const peer = this.peer;
    return peer ? this.enqueueTo(peer, epoch, payload) : false;
  }

  protected enqueueTo(peer: string, epoch: number, payload: SignalPayload): boolean {
    if (!this.sessionId) return false;
    if (epoch !== pairEpoch(this.sessionId, peer)) {
      this.o.log('Sinal de negociação anterior não enviado.');
      return false;
    }
    if (this.queue.length >= this.o.maxQueue) {
      this.counters.dropped += 1;
      this.o.log('Fila de sinalização cheia; sinal descartado.');
      return false;
    }
    const request: SignalRequest = { session_id: this.sessionId, to_session_id: peer, client_msg_id: this.o.randomUUID(), pair_epoch: epoch, ...toRequestPayload(payload) };
    // Mesma validação da Edge Function: nada inválido sai daqui (ex.: SDP grande demais).
    if (!parseSignalRequest(JSON.stringify(request)).ok) {
      this.counters.dropped += 1;
      this.o.log(`Sinal "${request.kind}" fora do contrato; não enviado.`);
      return false;
    }
    this.queue.push({ request, peer, queuedAt: this.o.now() });
    void this.pump();
    return true;
  }

  protected isActivePeer(peer: string): boolean {
    return peer === this.peer;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.isClosed() && this.queue.length > 0) {
        const wait = this.rate.take();
        if (wait > 0) {
          this.counters.rateWaits += 1;
          await this.sleep(wait);
          continue;
        }
        const item = this.queue.shift()!;
        if (!item.control && !this.isActivePeer(item.peer)) {
          this.counters.dropped += 1;
          continue;
        }
        const waited = Math.max(0, this.o.now() - item.queuedAt);
        this.counters.queueWaitTotalMs += waited;
        this.counters.queueWaitMaxMs = Math.max(this.counters.queueWaitMaxMs, waited);
        if (waited >= QUEUE_WAIT_LOG_MS) this.o.log(`Sinal "${item.request.kind}" esperou ${waited} ms na fila de envio.`);
        const transport = async (r: SignalRequest): Promise<TransportResponse> => {
          const res = await this.o.backend.invokeSignal(r);
          if (res.status === 429) {
            this.counters.rateLimited += 1;
            this.o.log('Função "signal" recusou por limite de taxa (429); o envio será repetido.');
          }
          return res;
        };
        const result = await sendSignal(item.request, transport, { ...this.o.sendOptions, sleep: this.sleep });
        if (this.isClosed()) return;
        if (result.state === 'published') {
          this.counters.sent += 1;
          continue;
        }
        this.counters.sendFailed += 1;
        const reason = shortCode(result.reason);
        this.o.log(`Envio de "${item.request.kind}" falhou (${reason}, ${result.attempts} tentativa(s)).`);
        if (reason === 'unauthorized' || reason === 'jwt-invalid') return this.fatal(DISCONNECT.auth);
        if (reason === 'session-invalid') return this.fatal(DISCONNECT.session);
        if (reason === 'network-error') this.o.log('Sem resposta da função "signal" (rede, CORS ou função não publicada).');
      }
    } finally {
      this.pumping = false;
    }
  }

  // ---- manutenção ----

  /**
   * touch_session. Chamadas simultâneas (intervalo, repetição, verificação pontual depois de uma perda de par)
   * compartilham o mesmo pedido.
   *
   * Falhas: `session-invalid` encerra na hora (4403): a sessão deixou de valer. Qualquer outra falha é tratada como
   * passageira: o batimento é repetido logo (`heartbeatRetryMs`, dobrando, no máximo `heartbeatMs`), e a chamada só
   * é encerrada (4408) quando as falhas seguidas passam de `heartbeatGraceMs` sem nenhum batimento aceito, antes de o
   * servidor dar a sessão como vencida (90 s). Assim, uma oscilação curta de rede não derruba uma chamada saudável,
   * e uma sessão que o servidor já não reconhece continua sendo encerrada.
   */
  protected heartbeat(): Promise<void> {
    if (this.beating) return this.beating;
    const run = this.beatOnce().finally(() => {
      if (this.beating === run) this.beating = null;
    });
    this.beating = run;
    return run;
  }

  private async beatOnce(): Promise<void> {
    if (this.isClosed() || !this.sessionId) return;
    const sid = this.sessionId;
    const res: RpcResult<null> = await this.o.backend.rpc<null>('touch_session', { p_session_id: sid }).catch(() => ({ data: null, error: 'erro' }));
    if (this.isClosed()) return;
    if (res.error) {
      const code = shortCode(res.error);
      if (code === 'session-invalid') return this.fatal(DISCONNECT.session);
      this.heartbeatFailures += 1;
      this.counters.heartbeatFailed += 1;
      const silentFor = this.o.now() - this.lastBeatOk;
      if (this.heartbeatFailures >= 2 && silentFor >= this.o.heartbeatGraceMs) {
        this.o.log(`Batimento falhou (${code}); ${this.heartbeatFailures} falhas seguidas, ${Math.round(silentFor / 1000)} s sem batimento aceito.`);
        return this.fatal(DISCONNECT.heartbeat);
      }
      const backoff = Math.min(this.o.heartbeatRetryMs * 2 ** (this.heartbeatFailures - 1), this.o.heartbeatMs);
      // A última repetição cai no fim da tolerância: é ela que decide, sem esperar o próximo intervalo.
      const delay = Math.max(1, Math.min(backoff, this.lastBeatOk + this.o.heartbeatGraceMs - this.o.now()));
      this.o.log(`Batimento falhou (${code}); nova tentativa em ${Math.ceil(delay / 1000)} s.`);
      this.scheduleBeatRetry(delay);
      return;
    }
    if (this.heartbeatFailures > 0) this.o.log(`Batimento restabelecido depois de ${this.heartbeatFailures} falha(s).`);
    this.heartbeatFailures = 0;
    this.lastBeatOk = this.o.now();
    if (this.beatRetry !== null) clearTimeout(this.beatRetry);
    this.beatRetry = null;
    this.o.tracker.beat(sid);
    await this.afterBeat();
  }

  private scheduleBeatRetry(delay: number): void {
    if (this.beatRetry !== null) clearTimeout(this.beatRetry);
    this.beatRetry = setTimeout(() => {
      this.beatRetry = null;
      void this.heartbeat();
    }, delay);
  }

  protected async afterBeat(): Promise<void> {
    // Par que caiu sem bye (aba fechada, rede): some do roster em até 90 s.
    if (this.peer !== null) {
      const roster = await this.participants('get_roster');
      if (this.isClosed() || this.memberGone(roster.error) || roster.error) return;
      const live = (roster.data ?? []).map(parseRosterEntry).some((e) => e?.session_id === this.peer);
      if (!live) this.dropPeer('sessão vencida');
    } else if (this.suspects.size > 0) {
      this.discover(false); // o suspeito venceu? outra sessão assumiu?
    }
  }

  /**
   * Confirma sinais entregues (ack_signals). Contrato (0200): devolve QUANTAS linhas passaram de `published` para
   * `acknowledged`, sem dizer quais; um ack que chega enquanto o sinal ainda está em `publishing` (a Edge Function
   * grava `published` depois do Broadcast) não conta e não dá erro; repetir é idempotente. Como o banco só conta
   * transições `published` → `acknowledged` desta sessão, somar as contagens de um MESMO conjunto de ids diz
   * quantos dele já foram confirmados. Por isso:
   * - cada id espera `ackDelayMs` depois da entrega e então entra num lote novo, que nunca muda de membros;
   *   ids novos não se misturam a um lote em repetição;
   * - o lote acumula o que o banco contou; quando a soma chega ao tamanho, está completo e sai, sem repetir;
   * - soma menor (inclusive zero) ou falha: o mesmo lote volta, com espera crescente (`ackRetryMs`, dobrando), até
   *   `ackMaxAttempts` tentativas; depois, desiste só dos que faltaram (a entrega já aconteceu: o ack é registro);
   * - `session-invalid`: a sessão acabou, desiste na hora; nada é enviado depois do close().
   */
  private async flushAcks(): Promise<void> {
    if (this.isClosed() || !this.sessionId || !this.receiver) return;
    const now = this.o.now();
    for (const id of this.receiver.takeAcks()) {
      if (!this.ackWaiting.has(id) && !this.ackBatched.has(id)) this.ackWaiting.set(id, now + this.o.ackDelayMs);
    }
    const ids: string[] = [];
    for (const [id, due] of this.ackWaiting) {
      if (ids.length >= 64) break;
      if (due <= now) ids.push(id);
    }
    if (ids.length > 0) {
      for (const id of ids) {
        this.ackWaiting.delete(id);
        this.ackBatched.add(id);
      }
      this.ackBatches.push({ ids, confirmed: 0, attempts: 0, due: now, inFlight: false });
    }
    const due = this.ackBatches.filter((b) => !b.inFlight && b.due <= now);
    await Promise.all(due.map((b) => this.sendAckBatch(b)));
  }

  private async sendAckBatch(batch: AckBatch): Promise<void> {
    batch.inFlight = true;
    const res: RpcResult<number> = await this.o.backend
      .rpc<number>('ack_signals', { p_session_id: this.sessionId, p_msg_ids: batch.ids })
      .catch(() => ({ data: null, error: 'erro' }));
    if (this.isClosed()) return; // close() já descartou as pendências
    batch.inFlight = false;
    const counted = !res.error && typeof res.data === 'number' ? res.data : 0;
    this.counters.acked += counted;
    batch.confirmed += counted;
    const missing = Math.max(0, batch.ids.length - batch.confirmed);
    if (missing === 0) return this.dropAckBatch(batch);
    if (shortCode(res.error) === 'session-invalid') {
      this.dropAckBatch(batch);
      this.counters.ackGivenUp += missing;
      return this.o.log('Confirmação de sinais recusada (session-invalid); descartada.');
    }
    batch.attempts += 1;
    if (batch.attempts >= this.o.ackMaxAttempts) {
      this.dropAckBatch(batch);
      this.counters.ackGivenUp += missing;
      if (res.error) this.o.log(`Confirmação de sinais falhou (${shortCode(res.error)}).`);
      return this.o.log(`${missing} confirmação(ões) de sinal sem retorno completo depois de ${this.o.ackMaxAttempts} tentativas.`);
    }
    if (res.error) this.o.log(`Confirmação de sinais falhou (${shortCode(res.error)}); será repetida.`);
    batch.due = this.o.now() + this.o.ackRetryMs * 2 ** (batch.attempts - 1);
    this.counters.ackRetries += batch.ids.length; // o lote volta inteiro: o banco não diz quais faltaram
  }

  private dropAckBatch(batch: AckBatch): void {
    const i = this.ackBatches.indexOf(batch);
    if (i >= 0) this.ackBatches.splice(i, 1);
    for (const id of batch.ids) this.ackBatched.delete(id);
  }

  /** Assina o tópico privado da sessão. Eventos de um canal substituído (geração anterior) são ignorados. */
  private openSessionChannel(sid: string): Promise<ChannelHandle> {
    const gen = ++this.channelGen;
    return this.o.backend.openChannel(`oryn:s:${sid}`, {
      onBroadcast: (event, payload) => {
        if (gen === this.channelGen) this.onBroadcast(event, payload);
      },
      onStatus: (status) => {
        if (gen === this.channelGen) this.onChannelStatus(status);
      },
    });
  }

  private onChannelStatus(status: 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED'): void {
    if (this.isClosed()) return;
    if (status === 'CLOSED') return void this.reopenChannel();
    this.o.log(`Canal privado: ${status}; o cliente Realtime tenta reconectar.`);
  }

  /**
   * O servidor fechou o canal privado. Pode ser passageiro (queda do Realtime) ou definitivo (sessão revogada). Antes
   * de cada nova assinatura, o batimento confere a sessão: revogada encerra com 4403, como sempre. Falhas seguidas,
   * até `channelReopenMax`, encerram com 4500. Sinais publicados enquanto o canal estava fechado se perdem: a lacuna
   * de seq resultante é tratada pela recuperação dos pares (onSignalGap), e a descoberta reconcilia hello/bye.
   */
  private async reopenChannel(): Promise<void> {
    if (this.reopening || this.isClosed() || !this.sessionId) return;
    this.reopening = true;
    const old = this.channel;
    this.channel = null;
    this.channelGen += 1;
    void old?.close().catch(() => undefined);
    try {
      for (let attempt = 1; attempt <= this.o.channelReopenMax; attempt++) {
        this.counters.channelReopens += 1;
        this.o.log(`Canal privado fechado pelo servidor; reabrindo (tentativa ${attempt} de ${this.o.channelReopenMax}).`);
        await this.sleep(this.o.channelReopenMs * 2 ** (attempt - 1));
        if (this.isClosed()) return;
        await this.heartbeat(); // sessão revogada: 4403 aqui
        if (this.isClosed() || !this.sessionId) return;
        try {
          const channel = await this.openSessionChannel(this.sessionId);
          if (this.isClosed()) return void channel.close().catch(() => undefined);
          this.channel = channel;
          this.o.log('Canal privado reaberto.');
          this.discover(false);
          return;
        } catch (error) {
          this.o.log(`Reabertura do canal privado falhou (${shortCode(error instanceof Error ? error.message : '')}).`);
        }
      }
      this.fatal(DISCONNECT.channel);
    } finally {
      this.reopening = false;
    }
  }

  /**
   * MVP 01: `not-member` do get_roster depois de uma entrada aceita é terminal. A pertença só deixa de valer
   * com a sala encerrada (close_room) ou o membro removido, e nada desfaz isso. Só o código EXATO conta:
   * JWT vencido vira `unauthorized` ou mensagem do PostgREST, e falha de rede vira outra mensagem. Encerra com
   * 4403, como a sessão inválida no batimento.
   */
  protected memberGone(error: string | null): boolean {
    if (shortCode(error) !== 'not-member') return false;
    this.fatal(DISCONNECT.session);
    return true;
  }

  private fatal(code: number): void {
    if (this.isClosed()) return;
    this.o.log(`Sinalização encerrada: ${DISCONNECT_MESSAGES[code] ?? code}.`);
    this.close();
    this.o.handlers.onDisconnected(code);
  }

  private async leave(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    this.sessionId = null;
    const res = await this.o.backend.rpc<null>('leave_room', { p_session_id: sid }).catch(() => ({ data: null, error: 'erro' }));
    if (res.error) {
      this.o.tracker.closing(sid);
      this.o.log(`Saída da sala não confirmada (${shortCode(res.error)}); a sessão vence em até 90 s.`);
    } else {
      this.o.tracker.left(sid);
    }
  }

  private emit(message: ServerMessage): void {
    if (!this.isClosed()) this.o.handlers.onMessage(message);
  }

  protected isClosed(): boolean {
    return this.state === 'closed';
  }
}
