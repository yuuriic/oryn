// Estabilização das conexões da malha (Implementação 1, etapa 6): C1 (par abandonado depois de esgotar as recuperações),
// C2 (lacuna de sinalização sem recuperação) e C4 (falha passageira de batimento ou canal encerrando a chamada).
// Sem navegador e sem rede: MeshCall e MeshSignaling sobre o backend em memória, com o núcleo REAL da Edge Function e
// RTCPeerConnection falsa. "Sem rota" é simulado pela conexão falsa falhando no lugar de conectar. Prova a coordenação
// (quem refaz o quê, quando e quantas vezes), NÃO a conectividade real entre redes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallPhase } from '../src/web/call.ts';
import { MAX_RETAKES, MeshSignaling, RETAKE_FOLLOWER_EXTRA_MS } from '../src/web/mesh-signaling.ts';
import { MeshCall, type ParticipantView } from '../src/web/mesh-call.ts';
import { pairEpoch } from '../src/web/supabase-signaling.ts';
import type { GapInfo } from '../src/signal-receiver.ts';
import { FakePeerConnection, FakeStream, FakeSupabase, ROOM, USERS, settle } from './helpers/web-fakes.ts';

const STUN = [{ urls: ['stun:stun.l.google.com:19302'] }];

interface Client {
  user: string;
  call: MeshCall;
  phases: CallPhase[];
  errors: string[];
  logs: string[];
  problems: [string, string][];
  participants: ParticipantView[];
  audio: Map<string, unknown>;
  sounds: unknown[];
  streams: FakeStream[];
  pcs: FakePeerConnection[];
  signaling: MeshSignaling | null;
}

let server: FakeSupabase;
const clients: Client[] = [];

function client(user: string, negotiationTimeoutMs?: number): Client {
  const c: Client = { user, call: undefined as unknown as MeshCall, phases: [], errors: [], logs: [], problems: [], participants: [], audio: new Map(), sounds: [], streams: [], pcs: [], signaling: null };
  c.call = new MeshCall(
    {
      getUserMedia: async () => {
        const stream = new FakeStream();
        c.streams.push(stream);
        return stream as unknown as MediaStream;
      },
      createPeerConnection: (config) => {
        const pc = new FakePeerConnection(config);
        c.pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
      createRoom: (events, onDisconnected) => {
        c.signaling = new MeshSignaling({ backend: server.backend(user), roomId: ROOM, selfUserId: user, events, onDisconnected, iceServers: STUN, log: (m) => c.logs.push(m) });
        return c.signaling;
      },
      iceServers: STUN,
      iceMode: 'direct',
      ...(negotiationTimeoutMs ? { negotiationTimeoutMs } : {}),
    },
    {
      onPhase: (phase, error) => {
        c.phases.push(phase);
        if (error) c.errors.push(error);
      },
      onParticipants: (list) => {
        c.participants = list;
      },
      onRemoteAudio: (session, stream) => {
        if (stream) c.audio.set(session, stream);
        else c.audio.delete(session);
      },
      onLocalStream: () => undefined,
      onPeerStates: () => undefined,
      onStats: () => undefined,
      onLog: (m) => c.logs.push(m),
      onPeerProblem: (name, kind) => c.problems.push([name, kind]),
      onSound: (payload) => c.sounds.push(payload),
    },
  );
  clients.push(c);
  return c;
}

const session = (c: Client) => c.signaling!.session!;
const connected = (c: Client) => c.pcs.filter((pc) => pc.connectionState === 'connected');
const open = (c: Client) => c.pcs.filter((pc) => pc.connectionState !== 'closed');
const stateOf = (c: Client, of: Client) => c.participants.find((p) => p.session === session(of))?.state;
function pairConnection(a: Client, b: Client): FakePeerConnection | undefined {
  const entries = (a.call as unknown as { entries: Map<string, { call: { pc: FakePeerConnection | null } }> }).entries;
  return entries.get(session(b))?.call.pc ?? undefined;
}
const restartsFrom = (c: Client) => server.invokes.filter((r) => r.kind === 'restart-request' && r.session_id === session(c));

async function enter(...users: string[]): Promise<Client[]> {
  const list: Client[] = [];
  for (const u of users) {
    const c = client(u);
    list.push(c);
    await c.call.start();
    await settle();
  }
  await settle();
  return list;
}

function fullMesh(list: Client[]): void {
  for (const c of list) {
    expect(connected(c), c.user).toHaveLength(list.length - 1);
    expect(open(c), c.user).toHaveLength(list.length - 1);
    expect(c.call.phase).toBe('connected');
    expect(c.audio.size).toBe(list.length - 1);
    expect(c.participants.map((p) => p.state)).toEqual(Array(list.length - 1).fill('connected'));
    expect(c.streams).toHaveLength(1);
  }
}

/** Avança o relógio em passos, deixando as entregas e promessas assentarem entre eles. */
async function advance(ms: number, step = 500): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(step);
    await settle();
  }
}

/** Derruba a conexão atual entre `a` e `b` dos dois lados, como uma queda de rede no meio da chamada. */
function breakPair(a: Client, b: Client): void {
  for (const pc of [pairConnection(a, b), pairConnection(b, a)]) {
    if (!pc || pc.connectionState === 'closed') continue;
    pc.connectionState = 'failed';
    pc.onconnectionstatechange?.();
  }
}

/** Com a rota bloqueada, deixa as recuperações se esgotarem até os dois lados abandonarem o par. */
async function untilAbandoned(a: Client, b: Client): Promise<void> {
  breakPair(a, b);
  for (let i = 0; i < 240 && !(stateOf(a, b) === 'failed' && stateOf(b, a) === 'failed'); i++) await advance(500);
  await advance(3_000); // nenhuma tentativa em curso
  expect(stateOf(a, b)).toBe('failed');
  expect(stateOf(b, a)).toBe('failed');
}

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeSupabase();
  server.members.set(USERS.third, 'it-third');
  server.members.set(USERS.fourth, 'it-fourth');
  FakePeerConnection.noRoute = null;
  FakePeerConnection.candidatesLater = false;
});
afterEach(async () => {
  FakePeerConnection.noRoute = null;
  FakePeerConnection.candidatesLater = false;
  for (const c of clients.splice(0)) c.call.end();
  await settle();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('C1: par abandonado depois de esgotar as recuperações', () => {
  it('os dois lados abandonam; depois da espera, uma retomada refaz o par sem reentrada e sem reconstrução dupla', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    fullMesh([a!, b!]);
    FakePeerConnection.noRoute = () => true;
    await untilAbandoned(a!, b!);
    expect(a!.signaling!.meshCounters.retakesScheduled + b!.signaling!.meshCounters.retakesScheduled).toBeGreaterThanOrEqual(2);
    // Antes da correção, o par ficava assim até alguém sair e entrar de novo.
    await advance(10_000);
    expect(stateOf(a!, b!)).toBe('failed');

    FakePeerConnection.noRoute = null; // a rede voltou
    const pcs = [a!.pcs.length, b!.pcs.length];
    await advance(80_000);

    fullMesh([a!, b!]);
    expect([a!.pcs.length - pcs[0]!, b!.pcs.length - pcs[1]!]).toEqual([1, 1]); // um par novo de cada lado, não dois
    expect(a!.signaling!.meshCounters.retakes + b!.signaling!.meshCounters.retakes).toBe(1); // só um lado retomou
    expect(a!.errors).toEqual([]);
    expect(b!.errors).toEqual([]);
    expect(a!.logs.some((l) => /Retomada automática do par/.test(l)) || b!.logs.some((l) => /Retomada automática do par/.test(l))).toBe(true);
    for (const c of [a!, b!]) {
      expect(c.call.metrics.recoveriesSucceeded).toBe(1);
      expect(c.call.metrics.recoveryMsMax).toBeGreaterThan(0);
      expect(c.logs.some((l) => /Recuperação concluída em \d+ ms/.test(l))).toBe(true);
    }
  });

  it('quem retoma primeiro é o iniciador; o outro lado só pediria depois, e não precisa', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    const leader = session(a!) < session(b!) ? a! : b!;
    const follower = leader === a ? b! : a!;
    FakePeerConnection.noRoute = () => true;
    await untilAbandoned(a!, b!);
    expect(follower.logs.some((l) => /pedido ao iniciador/.test(l))).toBe(true);
    expect(leader.logs.some((l) => /pedido ao iniciador/.test(l))).toBe(false);
    FakePeerConnection.noRoute = null;
    await advance(80_000 + RETAKE_FOLLOWER_EXTRA_MS);
    fullMesh([a!, b!]);
    // Mesmo que a espera do outro lado vença depois, ele encontra o par conectado e não faz nada.
    expect(follower.signaling!.meshCounters.retakes + leader.signaling!.meshCounters.retakes).toBe(1);
  });

  it('sem rota permanente: no máximo MAX_RETAKES retomadas por lado, depois para (sem loop nem tempestade de sinais)', async () => {
    const [a, b, c] = await enter(USERS.owner, USERS.member, USERS.third);
    fullMesh([a!, b!, c!]);
    const toC = pairConnection(a!, c!)!;
    FakePeerConnection.noRoute = () => true; // só afeta conexões novas: A↔C e B↔C seguem conectadas
    await untilAbandoned(a!, b!);
    await advance(20 * 60_000, 2_000);
    const pcs = [a!.pcs.length, b!.pcs.length];
    const restarts = server.invokes.filter((r) => r.kind === 'restart-request').length;
    await advance(10 * 60_000, 5_000);
    expect([a!.pcs.length, b!.pcs.length]).toEqual(pcs); // parou de vez
    expect(server.invokes.filter((r) => r.kind === 'restart-request').length).toBe(restarts);
    for (const x of [a!, b!]) {
      expect(x.signaling!.meshCounters.retakes).toBeLessThanOrEqual(MAX_RETAKES);
      expect(x.errors).toEqual([]);
      expect(x.call.phase).toBe('connected'); // com C
    }
    expect(a!.signaling!.meshCounters.retakesGivenUp + b!.signaling!.meshCounters.retakesGivenUp).toBeGreaterThanOrEqual(1);
    expect(restarts).toBeLessThan(60);
    expect(pairConnection(a!, c!)).toBe(toC);
    expect(toC.connectionState).toBe('connected');
    expect(stateOf(a!, b!)).toBe('failed');
  });

  it('retomada agendada é cancelada quando o par sai da sala', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    FakePeerConnection.noRoute = () => true;
    await untilAbandoned(a!, b!);
    FakePeerConnection.noRoute = null;
    const sb = session(b!);
    b!.call.end();
    await settle();
    const pcs = a!.pcs.length;
    const toB = () => server.invokes.filter((r) => r.session_id === session(a!) && r.to_session_id === sb).length;
    const sent = toB();
    await advance(3 * 60_000, 2_000);
    expect(a!.pcs.length).toBe(pcs);
    expect(toB()).toBe(sent);
    expect(a!.participants).toEqual([]);
    expect(a!.signaling!.meshCounters.retakes).toBe(0);
  });

  it('chamada encerrada com retomada agendada: nenhum sinal depois, nenhum par novo', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    FakePeerConnection.noRoute = () => true;
    await untilAbandoned(a!, b!);
    FakePeerConnection.noRoute = null;
    const sa = session(a!);
    a!.call.end();
    await settle();
    const pcs = a!.pcs.length;
    const sent = server.invokes.filter((r) => r.session_id === sa).length;
    await advance(3 * 60_000, 2_000);
    expect(server.invokes.filter((r) => r.session_id === sa).length).toBe(sent);
    expect(a!.pcs.length).toBe(pcs);
    expect(vi.getTimerCount()).toBeLessThan(20); // só os de B (batimento, ticks), nenhum de A acumulado
  });

  it('o par retomado usa a mesma captura: mudo continua valendo, sem pedir o microfone de novo', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    FakePeerConnection.noRoute = () => true;
    await untilAbandoned(a!, b!);
    a!.call.setMuted(true);
    FakePeerConnection.noRoute = null;
    await advance(80_000);
    fullMesh([a!, b!]);
    const pc = pairConnection(a!, b!)!;
    expect(pc.senders[0]!.track).toBe(a!.streams[0]!.track);
    expect(a!.streams[0]!.track.enabled).toBe(false);
    expect(a!.call.muted).toBe(true);
    expect(a!.streams).toHaveLength(1);
  });

  it('a conexão zera as retomadas: uma nova queda depois ganha o orçamento inteiro de novo', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    FakePeerConnection.noRoute = () => true;
    await untilAbandoned(a!, b!);
    FakePeerConnection.noRoute = null;
    await advance(80_000);
    fullMesh([a!, b!]);
    const retakes = (x: Client) => (x.signaling as unknown as { retakes: Map<string, unknown> }).retakes.size;
    expect(retakes(a!) + retakes(b!)).toBe(0);
    // Segunda queda, já com rota: a recuperação comum (sem retomada) resolve.
    await advance(61_000);
    breakPair(a!, b!);
    await advance(5_000);
    fullMesh([a!, b!]);
  });
});

describe('C2: lacuna de sinalização', () => {
  /** Dois participantes com prazo de negociação longo (60 s): a recuperação pela lacuna precisa vir bem antes dele. */
  async function negotiating(drop: (kind: string, fromInitiator: boolean) => boolean) {
    FakePeerConnection.candidatesLater = true; // ordem de um navegador: descrição, depois candidatos
    let dropped = 0;
    server.dropSignal = (env) => {
      if (dropped === 0 && drop(env.kind, env.from_session < env.to_session)) {
        dropped += 1;
        return true;
      }
      return false;
    };
    const a = client(USERS.owner, 60_000);
    await a.call.start();
    await settle();
    const b = client(USERS.member, 60_000);
    await b.call.start();
    await settle();
    const [initiator, receiver] = session(a) < session(b) ? [a, b] : [b, a];
    return { a, b, initiator, receiver, dropped: () => dropped };
  }

  it('offer perdida: a lacuna aciona UMA recuperação controlada e o par conecta muito antes do prazo de negociação', async () => {
    const { a, b, initiator, receiver, dropped } = await negotiating((kind, fromInitiator) => kind === 'offer' && fromInitiator);
    await advance(1_000);
    expect(dropped()).toBe(1);
    expect(connected(receiver)).toHaveLength(0);
    // Antes da correção: a lacuna só era registrada, e o par esperava o prazo de negociação inteiro (aqui, 60 s).
    await advance(12_000);

    fullMesh([a, b]);
    expect(receiver.signaling!.counters.gaps).toBe(1);
    expect(receiver.call.metrics.gapRecoveries).toBe(1);
    expect(receiver.logs.some((l) => /Negociação sem conexão depois do sinal perdido; pedindo reconexão/.test(l))).toBe(true);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    // Uma recuperação só: um pedido do lado que perdeu o sinal e a resposta do outro, sem pedidos repetidos.
    const reasons = (c: Client) => restartsFrom(c).map((r) => (r.payload as { reason: string }).reason);
    expect(reasons(receiver)).toEqual(['ice-failed']);
    expect(reasons(initiator)).toEqual(['renegotiate']);
    expect(receiver.call.metrics.recoveriesSucceeded).toBe(1);
  });

  it('candidato perdido mas o par conecta na carência: nenhum reinício desnecessário', async () => {
    const { a, b, receiver, dropped } = await negotiating((kind, fromInitiator) => kind === 'candidate' && fromInitiator);
    await advance(10_000);
    expect(dropped()).toBe(1);
    fullMesh([a, b]);
    expect(receiver.signaling!.counters.gaps).toBe(1);
    expect(receiver.call.metrics.gapRecoveries).toBe(0);
    expect(receiver.call.metrics.gapsResolved + receiver.call.metrics.gapsWhileConnected).toBe(1);
    expect(server.invokes.filter((r) => r.kind === 'restart-request')).toHaveLength(0);
    expect(a.pcs).toHaveLength(1);
    expect(b.pcs).toHaveLength(1);
  });

  it('sinal perdido com o par já conectado: nada é refeito', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    fullMesh([a!, b!]);
    const pc = pairConnection(a!, b!);
    const epoch = pairEpoch(session(a!), session(b!));
    let first = true;
    server.dropSignal = () => {
      const drop = first;
      first = false;
      return drop;
    };
    const late = (n: number) =>
      server.backend(USERS.member).invokeSignal({
        session_id: session(b!),
        to_session_id: session(a!),
        client_msg_id: crypto.randomUUID(),
        pair_epoch: epoch,
        kind: 'candidate',
        payload: { candidate: { candidate: `candidate:${n} 1 udp 1 192.0.2.9 500${n} typ host`, sdpMid: '0', sdpMLineIndex: 0 } },
      });
    await late(1);
    await late(2);
    await advance(8_000);
    expect(a!.signaling!.counters.gaps).toBe(1);
    expect(a!.call.metrics.gapsWhileConnected).toBe(1);
    expect(a!.call.metrics.gapRecoveries).toBe(0);
    expect(pairConnection(a!, b!)).toBe(pc);
    expect(restartsFrom(a!)).toHaveLength(0);
    fullMesh([a!, b!]);
  });

  it('avisos de lacuna filtrados: um por par na janela; nada para sessão que não é par, sequência retomada ou negociação mais nova', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    const gap = (from: string, seq: number, info: GapInfo) =>
      (a!.signaling as unknown as { onSignalGap(f: string, s: number, i: GapInfo): void }).onSignalGap(from, seq, info);
    const lost: GapInfo = { resumed: false, bufferedKinds: ['candidate'] };
    const counters = a!.signaling!.meshCounters;
    gap(session(b!), 5, lost);
    gap(session(b!), 6, lost);
    expect(counters.gapRecoveries).toBe(1);
    expect(counters.gapsIgnored).toBe(1);
    await advance(10_000);
    gap(session(b!), 7, lost);
    expect(counters.gapRecoveries).toBe(2);
    await advance(10_000);
    gap('00000000-0000-4000-8000-00000000dead', 3, lost); // sessão obsoleta ou desconhecida
    gap(session(b!), 1, { resumed: true, bufferedKinds: ['candidate'] }); // sequência retomada
    gap(session(b!), 9, { resumed: false, bufferedKinds: ['candidate', 'offer'] }); // negociação mais nova chegando
    gap(session(b!), 9, { resumed: false, bufferedKinds: ['restart-request'] });
    expect(counters.gapRecoveries).toBe(2);
    expect(counters.gapsIgnored).toBe(5);
    // Par conectado: as duas lacunas aceitas não refizeram nada.
    expect(a!.call.metrics.gapsWhileConnected).toBe(2);
    expect(restartsFrom(a!)).toHaveLength(0);
    fullMesh([a!, b!]);
  });

  it('par que sai durante a carência: nada é pedido depois', async () => {
    const { a, b, receiver, initiator } = await negotiating((kind, fromInitiator) => kind === 'offer' && fromInitiator);
    await advance(2_500); // lacuna detectada, carência em curso
    initiator.call.end();
    await settle();
    await advance(10_000);
    expect(receiver.call.metrics.gapRecoveries).toBe(0);
    expect(restartsFrom(receiver)).toHaveLength(0);
    expect(receiver.participants).toEqual([]);
    expect(open(receiver)).toHaveLength(0);
    void a;
    void b;
  });
});

describe('C4: falhas passageiras não encerram uma chamada saudável', () => {
  it('batimento falhando duas vezes seguidas e canal fechado e reaberto: a malha segue, sem renegociar, e o som volta a chegar', async () => {
    const [a, b, c] = await enter(USERS.owner, USERS.member, USERS.third);
    fullMesh([a!, b!, c!]);
    const pcs = a!.pcs.length;
    server.rpcFaults.set('touch_session', 'erro de rede qualquer');
    await advance(30_000);
    server.rpcFaults.set('touch_session', 'erro de rede qualquer');
    await advance(5_000);
    const channel = [...server.topics.get(`oryn:s:${session(a!)}`)!][0]!;
    channel.onStatus('CLOSED');
    await advance(40_000);

    expect(a!.errors).toEqual([]);
    expect(a!.phases).not.toContain('failed');
    expect(a!.pcs.length).toBe(pcs);
    fullMesh([a!, b!, c!]);
    expect(a!.signaling!.counters.heartbeatFailed).toBe(2);
    expect(a!.signaling!.counters.channelReopens).toBe(1);
    const reopened = [...server.topics.get(`oryn:s:${session(a!)}`)!];
    expect(reopened).toHaveLength(1);
    reopened[0]!.onBroadcast('sound', { any: 1 });
    expect(a!.sounds).toEqual([{ any: 1 }]);
    a!.call.setMuted(true);
    expect(a!.streams[0]!.track.enabled).toBe(false);
  });

  it('saída da sala continua imediata para os outros depois de uma oscilação', async () => {
    const [a, b] = await enter(USERS.owner, USERS.member);
    server.rpcFaults.set('touch_session', 'x');
    await advance(31_000);
    a!.call.end();
    await settle();
    await advance(1_000);
    expect(b!.participants).toEqual([]);
    expect(b!.call.phase).toBe('waiting-peer');
    expect(open(b!)).toHaveLength(0);
  });
});
