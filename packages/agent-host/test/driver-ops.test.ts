import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { SsmModelResolver } from '@glass-factory/aws';
import { loadTree } from '@glass-factory/tree';
import {
  DEFAULT_LIMITS, egressHook, fenceHook, Ledger, loadScript, LocalInvoker, MemoryLedgerStore, MemoryRunStore, MemorySink, RemoteHarness, RunConflict,
} from '@glass-factory/runtime';
import type { AgentInvoker, EngineDeps, Match, RunState, RunStore } from '@glass-factory/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, DriverOps, guardProcess, OpRefused, ScriptedSessionDriver, SUPERSEDED_WAIT_MS, WorkerHost } from '../src/index.ts';
import type { DriverResult, TaskCallback } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(here, '../../..');
const GATE = join(ROOT, 'examples', 'trees', 'gate-demo');
const GATE_SCRIPT = loadScript(join(ROOT, 'examples', 'scripts', 'gate-approve.yaml'));
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-11T10:00:00.000Z');
/** A run just stopped at its gate reports the whole of the tree's gate wait (D-1 default: 7 days) to the carrier's timer. */
const WAITING = { status: 'waiting', gateTimeoutSeconds: 7 * 86400 };

const match: Match = {
  automation: 'review', target: { kind: 'worker', worker: 'foreman' }, prompt: 'Draft it.\n',
  payload: { requesterContent: true, text: 'review', requester: null, excerpt: [] }, treeRef: { file: 'automations/review/automation.md' },
};
const RUN = 'run-0000000000000000000000000000001';
/** The tree's own name (its factory name): runs are pinned to it, and its snapshot is stored under it. */
const TREE = loadTree(GATE).name;

interface Callback { token: string; ok: boolean; output?: DriverResult; error?: string; cause?: string }

function recordingTasks(opts: { refuse?: boolean; beat?: (token: string) => Promise<boolean> } = {}) {
  const calls: Callback[] = [];
  const beats: string[] = [];
  const tasks: TaskCallback = {
    async success(token, output) {
      if (opts.refuse) throw new Error('tasks.callback: InvalidToken');
      calls.push({ token, ok: true, output });
    },
    async failure(token, error, cause) {
      calls.push({ token, ok: false, error, cause });
    },
    async heartbeat(token) {
      beats.push(token);
      return opts.beat ? opts.beat(token) : true;
    },
  };
  return { calls, beats, tasks };
}

/** An invoker held at its first step until `release()`: the driver op stays in flight meanwhile. */
function holding() {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  return { release, invoker: (inner: AgentInvoker): AgentInvoker => ({ invoke: async (t, b) => (await held, inner.invoke(t, b)) }) };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RigOpts {
  invoker?: (inner: AgentInvoker) => AgentInvoker;
  store?: RunStore;
  stepTimeoutMs?: number;
  refuse?: boolean;
  beat?: (token: string) => Promise<boolean>;
  heartbeatMs?: number;
  supersededWaitMs?: number;
  log?: (r: Record<string, unknown>) => void;
  /** Wraps the recording task callback (a send held mid-flight, say). */
  tasks?: (inner: TaskCallback) => TaskCallback;
  sendGraceMs?: number;
  /** The tree's own gate wait (`x-glass-factory.limits.gateWaitDays`). */
  gateWaitDays?: number;
  /** The deployment's model resolver: driver.start checks every model of the tree through it. */
  models?: { route(logical: string): Promise<unknown> };
  /** Sets the doer's own model (worker.md frontmatter). */
  doerModel?: string;
}

/** A driver host and a runner host in process: the driver's RemoteHarness reaches the runner's WorkerHost through a LocalInvoker. */
function rig(opts: RigOpts = {}) {
  const tree = loadTree(GATE);
  if (opts.gateWaitDays !== undefined) (tree.factory as Record<string, unknown>)['x-glass-factory'] = { limits: { gateWaitDays: opts.gateWaitDays } };
  if (opts.doerModel !== undefined) tree.workers.doer!.meta.model = opts.doerModel;
  let now = T0;
  const clock = () => new Date(now);
  const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
  const sink = new MemorySink();
  const store = opts.store ?? new MemoryRunStore();
  const worker = new WorkerHost({ driver: new ScriptedSessionDriver(GATE_SCRIPT), hooks: () => [fenceHook(tree), egressHook()], ledger, secrets: async () => [], clock });
  const local = new LocalInvoker(worker);
  const invoker = opts.invoker ? opts.invoker(local) : local;
  let n = 0;
  const engines: Array<{ tree: string; commit: string }> = [];
  const { calls, beats, tasks } = recordingTasks({ refuse: opts.refuse === true, ...(opts.beat ? { beat: opts.beat } : {}) });
  const logs: Array<Record<string, unknown>> = [];
  const engine = async (treeName: string, commit: string): Promise<EngineDeps> => {
    engines.push({ tree: treeName, commit });
    return {
      tree, treeCommit: commit, runtimeCommit: 'rc', specCommit: 'sc', store, ledger, sinks: [sink], clock,
      newId: () => `sess-${String(++n).padStart(32, '0')}`,
      harness: (host, ctx) => new RemoteHarness({
        invoker, runtimeFor: () => 'runtime-ref', host, source: 'scripted', type: 'scripted', ...ctx,
        ...(opts.stepTimeoutMs === undefined ? {} : { stepTimeoutMs: opts.stepTimeoutMs }),
      }),
    };
  };
  const ops = new DriverOps({
    engine, runs: store, tasks: opts.tasks ? opts.tasks(tasks) : tasks, log: opts.log ?? ((r) => logs.push(r)), pollMs: 2, supersededWaitMs: opts.supersededWaitMs ?? 2000,
    ...(opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs }),
    ...(opts.sendGraceMs === undefined ? {} : { sendGraceMs: opts.sendGraceMs }),
    ...(opts.models === undefined ? {} : { models: opts.models }),
  });
  return { ops, calls, beats, sink, store, ledger, local, engines, logs, worker, advance: (ms: number) => (now += ms) };
}

const startBody = (token = 'token-start') => ({ op: 'driver.start', run: RUN, taskToken: token, tree: TREE, treeCommit: 'tc', match });
const answerBody = (token = 'token-answer') => ({
  op: 'driver.answer', run: RUN, taskToken: token, stage: 'draft', gate: 'approval', answer: 'approve',
  approver: { id: 'p1', name: 'Grace' }, reason: 'Looks right.', openedAt: new Date(T0).toISOString(),
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe('DriverOps', () => {
  it('/ping reports HealthyBusy while a driver op runs', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const r = rig({ invoker: (inner) => ({ invoke: async (t, b) => (await held, inner.invoke(t, b)) }) });
    const server = createServer({ busy: () => r.ops.busy, ops: r.ops.ops });
    servers.push(server);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ping = async () => ((await (await fetch(`${url}/ping`)).json()) as { status: string }).status;

    expect(await ping()).toBe('Healthy');
    const res = await fetch(`${url}/invocations`, { method: 'POST', body: JSON.stringify(startBody()) });
    expect(await res.json()).toEqual({ accepted: true });
    expect(await ping()).toBe('HealthyBusy');
    expect(r.calls).toEqual([]);
    release();
    await r.ops.idle();
    expect(await ping()).toBe('Healthy');
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: WAITING }]);
  });

  it('driver.start acks immediately and calls SendTaskSuccess with the final status', async () => {
    const r = rig();
    expect(await r.ops.ops['driver.start']!(startBody())).toEqual({ accepted: true });
    // The ack comes before the engine call ends: nothing is reported yet.
    expect(r.calls).toEqual([]);
    expect(r.ops.busy).toBe(true);
    await r.ops.idle();
    expect(r.ops.busy).toBe(false);
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: WAITING }]);
    expect(r.engines).toEqual([{ tree: TREE, commit: 'tc' }]);
    const st = (await r.store.load(RUN))!;
    expect(st).toMatchObject({ id: RUN, status: 'waiting', tree: TREE, treeCommit: 'tc' });

    // The gate answer runs on the tree the run is pinned to, and completes the run.
    await r.ops.ops['driver.answer']!(answerBody());
    await r.ops.idle();
    expect(r.calls[1]).toEqual({ token: 'token-answer', ok: true, output: { status: 'completed' } });
    expect(r.engines[1]).toEqual({ tree: TREE, commit: 'tc' });
    // Every step of the foreman's session, before and after the gate, reached the same runtime session.
    expect(new Set(r.local.calls.map((c) => `${c.runtime} ${c.session}`))).toEqual(new Set([`runtime-ref ${st.sessions.foreman!.id}`]));
    expect(r.sink.events.at(-1)!.kind).toBe('run.completed');
  });

  it('driver.start maps every model of the tree first; one it cannot map (Fable: L-16) refuses the run at start with model.unknown', async () => {
    const asked: string[] = [];
    const models = {
      async route(m: string) {
        asked.push(m);
        if (m === 'claude-fable-5-2') throw new Error('model.unknown: "claude-fable-5-2" is not provisioned in this deployment (L-16)');
        return { mode: 'direct', arn: 'profile' };
      },
    };
    // The doer is reached only after the gate: the refusal comes before the foreman's first turn all the same.
    const r = rig({ models, doerModel: 'claude-fable-5-2' });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-start', ok: false, error: 'model.unknown', cause: expect.stringContaining('(L-16)') }]);
    expect(r.calls[0]!.cause).toContain('worker "doer"');
    expect(asked).toContain('claude-fable-5-2');
    expect(await r.store.load(RUN)).toBeNull();
    expect(r.local.calls).toEqual([]);
    expect(r.sink.events).toEqual([]);

    // A resolver error that names no model rule (a parameter it cannot read) is not a refusal: the op fails as engine.error.
    const down = rig({ models: { route: async () => { throw new Error('model parameter unreadable: /gf/models/claude-haiku-5-5: ThrottlingException: slow down'); } } });
    await down.ops.ops['driver.start']!(startBody());
    await down.ops.idle();
    expect(down.calls).toEqual([{ token: 'token-start', ok: false, error: 'engine.error', cause: expect.stringContaining('model parameter unreadable') }]);

    // Every model mapped: the run starts as before.
    const fine = rig({ models });
    await fine.ops.ops['driver.start']!(startBody());
    await fine.ops.idle();
    expect(fine.calls).toEqual([{ token: 'token-start', ok: true, output: WAITING }]);
    expect(asked).toContain('claude-haiku-5-5');
  });

  it('driver.start through the SSM resolver: a denied model parameter is engine.error (model parameter unreadable), never model.unknown, and is not cached', async () => {
    const PROFILE = ['arn', 'aws', 'bedrock', 'test-region-1', '000000000000', 'application-inference-profile/haiku1'].join(':');
    let denied = true;
    const reads: string[] = [];
    const client = {
      async send(cmd: GetParameterCommand) {
        const name = cmd.input.Name!;
        reads.push(name);
        if (name === '/gf/models/route') return { Parameter: { Name: name, Value: 'direct' } };
        if (denied) throw Object.assign(new Error(`User is not authorized to perform: ssm:GetParameter on ${name}`), { name: 'AccessDeniedException' });
        return { Parameter: { Name: name, Value: PROFILE } };
      },
    } as unknown as SSMClient;
    // One resolver for both starts, at one instant: a cached failure would refuse the second.
    const models = new SsmModelResolver('gf', client, { clock: () => 0 });
    const r = rig({ models });
    await r.ops.ops['driver.start']!(startBody('token-denied'));
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-denied', ok: false, error: 'engine.error', cause: expect.stringContaining('model parameter unreadable') }]);
    expect(r.calls[0]!.cause).toContain('AccessDeniedException');
    expect(r.calls[0]!.cause).not.toContain('model.unknown');
    expect(await r.store.load(RUN)).toBeNull();

    // The role is fixed: the next start reads the parameter again and the run starts.
    denied = false;
    const before = reads.filter((n) => n === '/gf/models/claude-haiku-5-5').length;
    await r.ops.ops['driver.start']!(startBody('token-fixed'));
    await r.ops.idle();
    expect(reads.filter((n) => n === '/gf/models/claude-haiku-5-5').length).toBe(before + 1);
    expect(r.calls[1]).toEqual({ token: 'token-fixed', ok: true, output: WAITING });
  });

  it('driver.start refuses a tree model outside GF_MODELS with model.unknown before it reads SSM (a tree republished without a redeploy)', async () => {
    const reads: string[] = [];
    const client = {
      async send(cmd: GetParameterCommand) {
        const name = cmd.input.Name!;
        reads.push(name);
        if (name !== '/gf/models/route' && name !== '/gf/models/claude-haiku-5-5') throw Object.assign(new Error(`not authorized on ${name}`), { name: 'AccessDeniedException' });
        return { Parameter: { Name: name, Value: name.endsWith('/route') ? 'direct' : ['arn', 'aws', 'bedrock', 'test-region-1', '111122223333', 'application-inference-profile/h1'].join(':') } };
      },
    } as unknown as SSMClient;
    const models = new SsmModelResolver('gf', client, { provisioned: ['claude-haiku-5-5'] });
    const r = rig({ models, doerModel: 'claude-opus-5-5' });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-start', ok: false, error: 'model.unknown', cause: expect.stringContaining('worker "doer" uses model claude-opus-5-5') }]);
    expect(reads).not.toContain('/gf/models/claude-opus-5-5');
  });

  it('driver.stop saves a stored run as stopped with the carrier\'s rule and reports it (I-4)', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect((await r.store.load(RUN))!.status).toBe('waiting');
    expect(await r.ops.ops['driver.stop']!({ op: 'driver.stop', run: RUN, taskToken: 'token-stop', tree: TREE, treeCommit: 'tc', automation: 'x', rule: 'gate.bad-input', message: 'no token' })).toEqual({ accepted: true });
    await r.ops.idle();
    expect(r.calls.at(-1)).toEqual({ token: 'token-stop', ok: true, output: { status: 'stopped', stopReason: 'gate.bad-input' } });
    expect((await r.store.load(RUN))!).toMatchObject({ status: 'stopped', stopReason: 'gate.bad-input' });
    expect(r.sink.events.at(-1)).toMatchObject({ kind: 'run.stopped', payload: { rule: 'gate.bad-input', message: 'no token' } });
  });

  it('a start refused before the run was saved leaves no record; driver.stop then writes a minimal stopped one (I-4)', async () => {
    const models = { route: async (m: string) => { if (m === 'claude-opus-5-5') throw new Error('model.unknown: "claude-opus-5-5" is not provisioned in this deployment (GF_MODELS)'); return {}; } };
    const r = rig({ models, doerModel: 'claude-opus-5-5' });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-start', ok: false, error: 'model.unknown', cause: expect.any(String) }]);
    expect(await r.store.load(RUN)).toBeNull();
    const cause = 'worker "doer" uses model claude-opus-5-5: not provisioned';
    await r.ops.ops['driver.stop']!({ op: 'driver.stop', run: RUN, taskToken: 'token-stop', tree: TREE, treeCommit: 'tc', automation: 'gate-demo/ask', rule: 'model.unknown', message: cause });
    await r.ops.idle();
    expect(r.calls.at(-1)).toEqual({ token: 'token-stop', ok: true, output: { status: 'stopped', stopReason: 'model.unknown' } });
    const st = (await r.store.load(RUN))!;
    expect(st).toMatchObject({ id: RUN, tree: TREE, treeCommit: 'tc', automation: 'gate-demo/ask', status: 'stopped', stopReason: 'model.unknown', version: 1, seq: 0 });
    expect(st.startedAt).toBe(st.endedAt);
    expect(r.engines).toEqual([{ tree: TREE, commit: 'tc' }]);
    // A repeat stops nothing more: the record is stored, and stopped.
    await r.ops.ops['driver.stop']!({ op: 'driver.stop', run: RUN, taskToken: 'token-stop-2', tree: TREE, rule: 'engine.error', message: 'x' });
    await r.ops.idle();
    expect(r.calls.at(-1)).toEqual({ token: 'token-stop-2', ok: true, output: { status: 'stopped', stopReason: 'model.unknown' } });
    // A body without a rule or a tree is refused before anything runs.
    await expect(r.ops.ops['driver.stop']!({ op: 'driver.stop', run: RUN, taskToken: 't3', tree: TREE, message: 'x' })).rejects.toThrow(/driver\.stop needs "rule"/);
    await expect(r.ops.ops['driver.stop']!({ op: 'driver.stop', run: RUN, taskToken: 't4', rule: 'x', message: 'x' })).rejects.toThrow(/driver\.stop needs "tree"/);
  });

  it('a RunConflict ends as superseded without events after it', async () => {
    // A store that lets another engine win the run's 3rd save (Review Focus 1).
    const inner = new MemoryRunStore();
    let saves = 0;
    const store: RunStore = {
      load: (id) => inner.load(id),
      list: () => inner.list(),
      async save(s: RunState) {
        if (++saves === 3) throw new RunConflict(`run "${s.id}" was saved by another engine at version ${s.version}`);
        await inner.save(s);
      },
    };
    // Nobody else ends the run here: the loser waits SUPERSEDED_WAIT_MS for a real status, then reports superseded.
    const r = rig({ store, supersededWaitMs: 20 });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: { status: 'superseded' } }]);
    // Only the events of the two saves that won were written; the loser wrote nothing after its failed save.
    const stored = (await inner.load(RUN))!;
    expect(r.sink.events.at(-1)!.seq).toBe(stored.seq);
    expect(r.sink.events.map((e) => e.kind)).not.toContain('run.stopped');
  });

  it('two starts of one run (a retried carrier task): one drives it, the loser writes nothing and reports the winner\'s status', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody('token-a'));
    await r.ops.ops['driver.start']!(startBody('token-b'));
    await r.ops.idle();
    // Whichever token the carrier still holds learns the run waits at its gate: neither is told "superseded".
    expect(r.calls.map((c) => [c.token, c.output?.status]).sort()).toEqual([['token-a', 'waiting'], ['token-b', 'waiting']]);
    expect(r.engines).toHaveLength(2);
    expect(r.sink.events.filter((e) => e.kind === 'run.started')).toHaveLength(1);
    const seqs = r.sink.events.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('a retried driver.start (a new token) while the run\'s first engine still runs in this driver waits for that engine and reports the run\'s status: never superseded, never a second engine on the run at once', async () => {
    const h = holding();
    // A bound far shorter than the first engine's call: the retried start must not give up and report superseded.
    const r = rig({ invoker: h.invoker, supersededWaitMs: 20 });
    await r.ops.ops['driver.start']!(startBody('token-a'));
    await pause(5);
    await r.ops.ops['driver.start']!(startBody('token-b'));
    await pause(60);
    // The retried start waits: it has not built an engine, and nothing is reported yet.
    expect(r.engines).toHaveLength(1);
    expect(r.calls).toEqual([]);
    expect(r.logs).toContainEqual(expect.objectContaining({ op: 'driver.start', run: RUN, waits: 'engine' }));
    h.release();
    await r.ops.idle();
    expect(r.calls.map((c) => [c.token, c.output?.status]).sort()).toEqual([['token-a', 'waiting'], ['token-b', 'waiting']]);
    expect(r.sink.events.filter((e) => e.kind === 'run.started')).toHaveLength(1);
  });

  it('the same token delivered twice starts the run once', async () => {
    const h = holding();
    const r = rig({ invoker: h.invoker });
    expect(await r.ops.ops['driver.start']!(startBody())).toEqual({ accepted: true });
    expect(await r.ops.ops['driver.start']!(startBody())).toEqual({ accepted: true });
    h.release();
    await r.ops.idle();
    // A delivery after the op ended is acked too, and starts nothing.
    expect(await r.ops.ops['driver.start']!(startBody())).toEqual({ accepted: true });
    await r.ops.idle();
    expect(r.engines).toHaveLength(1);
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: WAITING }]);
  });

  it('heartbeats the task while the op runs, and stops once it reported', async () => {
    const h = holding();
    const r = rig({ invoker: h.invoker, heartbeatMs: 5 });
    await r.ops.ops['driver.start']!(startBody());
    await pause(40);
    expect(r.beats.length).toBeGreaterThanOrEqual(2);
    expect(new Set(r.beats)).toEqual(new Set(['token-start']));
    h.release();
    await r.ops.idle();
    const n = r.beats.length;
    await pause(30);
    expect(r.beats).toHaveLength(n);
  });

  it('a task the heartbeat finds gone (TaskTimedOut) gets no report: the op ends quietly', async () => {
    const h = holding();
    const r = rig({ invoker: h.invoker, heartbeatMs: 5, beat: async () => false });
    await r.ops.ops['driver.start']!(startBody());
    await pause(30);
    const n = r.beats.length;
    expect(n).toBe(1);
    h.release();
    await r.ops.idle();
    expect(r.calls).toEqual([]);
    expect(r.logs.at(-1)).toMatchObject({ op: 'driver.start', run: RUN, status: 'waiting', callback: 'abandoned' });
  });

  it('terminate fails every in-flight token with driver.terminated; the engine\'s later result is not sent', async () => {
    const h = holding();
    const r = rig({ invoker: h.invoker });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.terminate('the driver got SIGTERM');
    expect(r.calls).toEqual([{ token: 'token-start', ok: false, error: 'driver.terminated', cause: 'the driver got SIGTERM' }]);
    h.release();
    await r.ops.idle();
    expect(r.calls).toHaveLength(1);
  });

  it('terminate waits for a result already being sent: it is delivered, and no driver.terminated follows', async () => {
    let release!: () => void;
    const sending = new Promise<void>((ok) => (release = ok));
    let started!: () => void;
    const midSend = new Promise<void>((ok) => (started = ok));
    const r = rig({ tasks: (inner) => ({ ...inner, success: async (t, o) => (started(), await sending, inner.success(t, o)) }) });
    await r.ops.ops['driver.start']!(startBody());
    await midSend;
    let ended = false;
    const term = r.ops.terminate('the driver got SIGTERM').then(() => (ended = true));
    await pause(20);
    expect(ended).toBe(false);
    release();
    await term;
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: WAITING }]);
  });

  it('terminate stops waiting for a send that hangs once sendGraceMs has passed', async () => {
    let started!: () => void;
    const midSend = new Promise<void>((ok) => (started = ok));
    const r = rig({ sendGraceMs: 20, tasks: (inner) => ({ ...inner, success: () => (started(), new Promise<void>(() => undefined)) }) });
    await r.ops.ops['driver.start']!(startBody());
    await midSend;
    await r.ops.terminate('the driver got SIGTERM');
    expect(r.calls).toEqual([]);
  });

  it('guardProcess: SIGTERM and a crash fail the in-flight tokens before the process exits', async () => {
    for (const [event, arg, code] of [['SIGTERM', undefined, 0], ['uncaughtException', new Error('boom'), 1], ['unhandledRejection', new Error('lost'), 1]] as const) {
      const h = holding();
      const r = rig({ invoker: h.invoker });
      const handlers = new Map<string, (a?: unknown) => void>();
      const exits: number[] = [];
      let exited!: () => void;
      const gone = new Promise<void>((ok) => (exited = ok));
      guardProcess(r.ops, { on: (e, fn) => void handlers.set(e, fn), exit: (c) => (exits.push(c), exited()) }, () => undefined);
      await r.ops.ops['driver.start']!(startBody());
      handlers.get(event)!(arg);
      await gone;
      expect(exits, event).toEqual([code]);
      expect(r.calls, event).toHaveLength(1);
      expect(r.calls[0], event).toMatchObject({ token: 'token-start', ok: false, error: 'driver.terminated' });
      h.release();
      await r.ops.idle();
    }
  });

  it('a conflict loser whose run read hangs still reports superseded at the bound', async () => {
    vi.useFakeTimers();
    try {
      const { calls, tasks } = recordingTasks();
      const hung: RunStore = { load: () => new Promise(() => undefined), save: async () => undefined, list: async () => [] };
      const ops = new DriverOps({ engine: async () => { throw new RunConflict(`run "${RUN}" was saved by another engine`); }, runs: hung, tasks });
      await ops.ops['driver.start']!(startBody());
      await vi.advanceTimersByTimeAsync(SUPERSEDED_WAIT_MS + 1000);
      expect(calls).toEqual([{ token: 'token-start', ok: true, output: { status: 'superseded' } }]);
      expect(ops.busy).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a conflict loser stops reading the run once the heartbeat finds its task gone', async () => {
    let loads = 0;
    const running: RunStore = { load: async () => (++loads, { status: 'running' } as RunState), save: async () => undefined, list: async () => [] };
    const { calls, tasks } = recordingTasks({ beat: async () => false });
    const logs: Array<Record<string, unknown>> = [];
    const ops = new DriverOps({
      engine: async () => { throw new RunConflict(`run "${RUN}" was saved by another engine`); }, runs: running, tasks, log: (l) => logs.push(l),
      heartbeatMs: 5, pollMs: 2, supersededWaitMs: 60_000,
    });
    await ops.ops['driver.start']!(startBody());
    // Well inside the 60 s bound: polling ends as soon as the token is gone.
    await ops.idle();
    expect(calls).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ op: 'driver.start', callback: 'abandoned' });
    const n = loads;
    await pause(20);
    expect(loads).toBe(n);
  });

  it('a callback that throws synchronously is logged as failed, and the job ends', async () => {
    const r = rig({ tasks: (inner) => ({ ...inner, success: () => { throw new Error('tasks.callback: no client'); } }) });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.ops.busy).toBe(false);
    expect(r.logs.at(-1)).toMatchObject({ op: 'driver.start', run: RUN, callback: 'failed' });
    expect(String(r.logs.at(-1)!.message)).toContain('no client');
  });

  it('a log that throws does not take the job down', async () => {
    const r = rig({ log: () => { throw new Error('stderr is gone'); } });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.ops.busy).toBe(false);
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: WAITING }]);
  });

  it('a lost step ends the run with harness.error', async () => {
    // The runner never answers the second step (AgentCore lost the response, or the session timed out).
    const signals: AbortSignal[] = [];
    let n = 0;
    const r = rig({
      stepTimeoutMs: 30,
      invoker: (inner) => ({
        invoke: async (t, b, signal) => {
          if (++n < 2) return inner.invoke(t, b);
          signals.push(signal!);
          return new Promise(() => undefined);
        },
      }),
    });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: { status: 'stopped', stopReason: 'harness.error' } }]);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    const stopped = r.sink.events.filter((e) => e.kind === 'run.stopped');
    expect(stopped).toHaveLength(1);
    expect(String(stopped[0]!.payload.message)).toContain('step.timeout');
    // No double charge: the turn's reservation is settled at $0 and none is left open.
    const snap = await r.ledger.snapshot();
    expect(snap.open[RUN] ?? []).toEqual([]);
    expect(r.sink.events.filter((e) => e.kind === 'cost.settled').at(-1)!.payload).toMatchObject({ actualUsd: 0 });
  });

  it('driver.expire stops a run whose gate wait passed with gate.expired; driver.resume reports a waiting run as waiting', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    await r.ops.ops['driver.resume']!({ op: 'driver.resume', run: RUN, taskToken: 'token-resume' });
    await r.ops.idle();
    expect(r.calls[1]).toEqual({ token: 'token-resume', ok: true, output: WAITING });
    r.advance(8 * DAY);
    await r.ops.ops['driver.expire']!({ op: 'driver.expire', run: RUN, taskToken: 'token-expire' });
    await r.ops.idle();
    expect(r.calls[2]).toEqual({ token: 'token-expire', ok: true, output: { status: 'stopped', stopReason: 'gate.expired' } });
  });

  it('a waiting run reports the seconds left of its open gate\'s wait, from the tree: a 1-day gate gets 1 day, a gate armed again only what is left', async () => {
    const r = rig({ gateWaitDays: 1 });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls[0]!.output).toEqual({ status: 'waiting', gateTimeoutSeconds: 86400 });
    // Six hours on, a resume (after a restart) arms the timer again for the 18 hours left.
    r.advance(6 * 60 * 60 * 1000);
    await r.ops.ops['driver.resume']!({ op: 'driver.resume', run: RUN, taskToken: 'token-resume' });
    await r.ops.idle();
    expect(r.calls[1]!.output).toEqual({ status: 'waiting', gateTimeoutSeconds: 18 * 3600 });
    // A refused answer (no approver) keeps the gate open: 12 hours left.
    r.advance(6 * 60 * 60 * 1000);
    await r.ops.ops['driver.answer']!({ ...answerBody('token-refused'), approver: { id: ' ', name: ' ' } });
    await r.ops.idle();
    expect(r.calls[2]!.output).toEqual({ status: 'waiting', gateTimeoutSeconds: 12 * 3600 });
    // A timer that fired early: the run waits on, for the rest of the wait.
    r.advance(11 * 60 * 60 * 1000 + 59 * 60 * 1000 + 30_000);
    await r.ops.ops['driver.expire']!({ op: 'driver.expire', run: RUN, taskToken: 'token-early' });
    await r.ops.idle();
    expect(r.calls[3]!.output).toEqual({ status: 'waiting', gateTimeoutSeconds: 30 });
    // Past the tree's day the expiry stops it.
    r.advance(31_000);
    await r.ops.ops['driver.expire']!({ op: 'driver.expire', run: RUN, taskToken: 'token-expire' });
    await r.ops.idle();
    expect(r.calls[4]!.output).toEqual({ status: 'stopped', stopReason: 'gate.expired' });
  });

  it('a replayed driver.answer (the carrier re-sends it after driver.terminated) whose gate is no longer open goes on as a resume', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    await r.ops.ops['driver.answer']!(answerBody('token-answer'));
    await r.ops.idle();
    expect(r.calls[1]!.output).toEqual({ status: 'completed' });
    const answered = r.sink.events.filter((e) => e.kind === 'gate.answered').length;
    // The same answer again, under the token of the next Drive: no failure, no second answer; the run's status.
    await r.ops.ops['driver.answer']!(answerBody('token-replay'));
    await r.ops.idle();
    expect(r.calls[2]).toEqual({ token: 'token-replay', ok: true, output: { status: 'completed' } });
    expect(r.sink.events.filter((e) => e.kind === 'gate.answered')).toHaveLength(answered);
    expect(r.logs).toContainEqual(expect.objectContaining({ op: 'driver.answer', run: RUN, answer: 'dropped', reason: 'gate.answer-stale' }));
  });

  it('a replayed driver.answer whose answer was saved before the driver died picks the run up and finishes it', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls[0]!.output).toEqual(WAITING);
    // The answer is saved and the run is running again when the driver goes away; the engine's result is never sent.
    const st = (await r.store.load(RUN))!;
    const gate = st.gates.find((g) => g.status === 'open')!;
    Object.assign(gate, { status: 'answered', answer: 'approve', approver: { id: 'p1', name: 'Grace' }, reason: 'Looks right.', at: new Date(T0).toISOString() });
    st.status = 'running';
    st.version += 1;
    await r.store.save(st);
    await r.ops.ops['driver.answer']!(answerBody('token-replay'));
    await r.ops.idle();
    expect(r.calls[1]).toEqual({ token: 'token-replay', ok: true, output: { status: 'completed' } });
  });

  it('an answer applies only to the gate opening it answers: approved, looped back, the gate reopened, the replay is dropped and the run resumes', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    // The approval was taken, the stage looped back and opened its gate again an hour later; then the driver died.
    r.advance(60 * 60 * 1000);
    const st = (await r.store.load(RUN))!;
    const reopened = new Date(T0 + 60 * 60 * 1000).toISOString();
    st.gates = [{ stage: 'draft', gate: 'approval', status: 'open', openedAt: reopened }];
    st.version += 1;
    await r.store.save(st);
    const answered = r.sink.events.filter((e) => e.kind === 'gate.answered').length;
    // The carrier re-sends the old answer (the first opening's): not applied to the new gate.
    await r.ops.ops['driver.answer']!(answerBody('token-replay'));
    await r.ops.idle();
    expect(r.calls[1]).toEqual({ token: 'token-replay', ok: true, output: { status: 'waiting', gateTimeoutSeconds: 7 * 86400 } });
    expect(r.sink.events.filter((e) => e.kind === 'gate.answered')).toHaveLength(answered);
    expect((await r.store.load(RUN))!.gates).toEqual([{ stage: 'draft', gate: 'approval', status: 'open', openedAt: reopened }]);
    expect(r.logs).toContainEqual(expect.objectContaining({ op: 'driver.answer', run: RUN, answer: 'dropped', reason: 'gate.answer-stale' }));
    // An answer to this opening applies.
    await r.ops.ops['driver.answer']!({ ...answerBody('token-new'), openedAt: reopened });
    await r.ops.idle();
    expect(r.calls[2]).toEqual({ token: 'token-new', ok: true, output: { status: 'completed' } });
  });

  it('driver.answer needs the gate opening it answers: openedAt as a string, or null', async () => {
    const r = rig();
    const { openedAt: _, ...noOpening } = answerBody();
    await expect(r.ops.ops['driver.answer']!(noOpening)).rejects.toThrow(OpRefused);
    await expect(r.ops.ops['driver.answer']!({ ...answerBody(), openedAt: 5 })).rejects.toThrow(/openedAt/);
  });

  it('a replayed driver.start of a run already saved reports the status the run is in (the superseded path); a start with no saved run starts it', async () => {
    const r = rig();
    // No saved run: it starts.
    await r.ops.ops['driver.start']!(startBody('token-a'));
    await r.ops.idle();
    expect(r.calls[0]).toEqual({ token: 'token-a', ok: true, output: WAITING });
    expect(r.sink.events.filter((e) => e.kind === 'run.started')).toHaveLength(1);
    // The same start re-sent after the driver died: nothing starts twice; the carrier learns the run waits at its gate.
    await r.ops.ops['driver.start']!(startBody('token-b'));
    await r.ops.idle();
    expect(r.calls[1]).toEqual({ token: 'token-b', ok: true, output: WAITING });
    expect(r.sink.events.filter((e) => e.kind === 'run.started')).toHaveLength(1);
    // A run still running past the bound (its driver died mid-op): superseded, which the carrier resumes.
    const st = (await r.store.load(RUN))!;
    st.status = 'running';
    st.version += 1;
    await r.store.save(st);
    const s = rig({ store: r.store, supersededWaitMs: 20 });
    await s.ops.ops['driver.start']!(startBody('token-c'));
    await s.ops.idle();
    expect(s.calls[0]).toEqual({ token: 'token-c', ok: true, output: { status: 'superseded' } });
  });

  it('an engine refusal ends with SendTaskFailure naming its rule', async () => {
    const r = rig();
    await r.ops.ops['driver.answer']!(answerBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-answer', ok: false, error: 'run.unknown', cause: `unknown run "${RUN}"` }]);
    // An engine failure (not a refusal) is engine.error.
    const broken: RunStore = { load: async () => { throw new Error('the table is gone'); }, save: async () => undefined, list: async () => [] };
    const b = rig({ store: broken });
    await b.ops.ops['driver.resume']!({ op: 'driver.resume', run: RUN, taskToken: 't' });
    await b.ops.idle();
    expect(b.calls).toEqual([{ token: 't', ok: false, error: 'engine.error', cause: 'Error: the table is gone' }]);
  });

  it('refuses a body it cannot act on before it acks: no engine call, no callback', async () => {
    const r = rig();
    const bad: Array<[string, Record<string, unknown>]> = [
      ['driver.start', { ...startBody(), taskToken: undefined }],
      ['driver.start', { ...startBody(), match: { automation: 'x' } }],
      ['driver.start', { ...startBody(), treeCommit: '' }],
      ['driver.answer', { ...answerBody(), approver: { id: 'p1' } }],
      ['driver.answer', { ...answerBody(), reason: 7 }],
      ['driver.resume', { op: 'driver.resume', taskToken: 't' }],
    ];
    for (const [op, body] of bad) {
      await expect(r.ops.ops[op]!(body), JSON.stringify(body)).rejects.toBeInstanceOf(OpRefused);
    }
    expect(r.ops.busy).toBe(false);
    expect(r.engines).toEqual([]);
    expect(r.calls).toEqual([]);
  });

  it('a callback Step Functions refuses is logged, and the host stays up', async () => {
    const r = rig({ refuse: true });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.ops.busy).toBe(false);
    expect(r.logs.at(-1)).toMatchObject({ op: 'driver.start', run: RUN, callback: 'failed' });
    expect(String(r.logs.at(-1)!.message)).toContain('tasks.callback');
  });
});
