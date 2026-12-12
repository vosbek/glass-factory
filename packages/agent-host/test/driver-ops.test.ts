import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTree } from '@glass-factory/tree';
import {
  DEFAULT_LIMITS, egressHook, fenceHook, Ledger, loadScript, LocalInvoker, MemoryLedgerStore, MemoryRunStore, MemorySink, RemoteHarness, RunConflict,
} from '@glass-factory/runtime';
import type { AgentInvoker, EngineDeps, Match, RunState, RunStore } from '@glass-factory/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, DriverOps, OpRefused, ScriptedSessionDriver, WorkerHost } from '../src/index.ts';
import type { DriverResult, TaskCallback } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(here, '../../..');
const GATE = join(ROOT, 'examples', 'trees', 'gate-demo');
const GATE_SCRIPT = loadScript(join(ROOT, 'examples', 'scripts', 'gate-approve.yaml'));
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-11T10:00:00.000Z');

const match: Match = {
  automation: 'review', target: { kind: 'worker', worker: 'foreman' }, prompt: 'Draft it.\n',
  payload: { requesterContent: true, text: 'review', requester: null, excerpt: [] }, treeRef: { file: 'automations/review/automation.md' },
};
const RUN = 'run-0000000000000000000000000000001';
/** The tree's own name (its factory name): runs are pinned to it, and its snapshot is stored under it. */
const TREE = loadTree(GATE).name;

interface Callback { token: string; ok: boolean; output?: DriverResult; error?: string; cause?: string }

function recordingTasks(opts: { refuse?: boolean } = {}) {
  const calls: Callback[] = [];
  const tasks: TaskCallback = {
    async success(token, output) {
      if (opts.refuse) throw new Error('tasks.callback: InvalidToken');
      calls.push({ token, ok: true, output });
    },
    async failure(token, error, cause) {
      calls.push({ token, ok: false, error, cause });
    },
  };
  return { calls, tasks };
}

interface RigOpts {
  invoker?: (inner: AgentInvoker) => AgentInvoker;
  store?: RunStore;
  stepTimeoutMs?: number;
  refuse?: boolean;
}

/** A driver host and a runner host in process: the driver's RemoteHarness reaches the runner's WorkerHost through a LocalInvoker. */
function rig(opts: RigOpts = {}) {
  const tree = loadTree(GATE);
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
  const { calls, tasks } = recordingTasks({ refuse: opts.refuse === true });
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
  const ops = new DriverOps({ engine, runs: store, tasks, log: (r) => logs.push(r) });
  return { ops, calls, sink, store, ledger, local, engines, logs, worker, advance: (ms: number) => (now += ms) };
}

const startBody = (token = 'token-start') => ({ op: 'driver.start', run: RUN, taskToken: token, tree: TREE, treeCommit: 'tc', match });
const answerBody = (token = 'token-answer') => ({
  op: 'driver.answer', run: RUN, taskToken: token, stage: 'draft', gate: 'approval', answer: 'approve',
  approver: { id: 'p1', name: 'Grace' }, reason: 'Looks right.',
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
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: { status: 'waiting' } }]);
  });

  it('driver.start acks immediately and calls SendTaskSuccess with the final status', async () => {
    const r = rig();
    expect(await r.ops.ops['driver.start']!(startBody())).toEqual({ accepted: true });
    // The ack comes before the engine call ends: nothing is reported yet.
    expect(r.calls).toEqual([]);
    expect(r.ops.busy).toBe(true);
    await r.ops.idle();
    expect(r.ops.busy).toBe(false);
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: { status: 'waiting' } }]);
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
    const r = rig({ store });
    await r.ops.ops['driver.start']!(startBody());
    await r.ops.idle();
    expect(r.calls).toEqual([{ token: 'token-start', ok: true, output: { status: 'superseded' } }]);
    // Only the events of the two saves that won were written; the loser wrote nothing after its failed save.
    const stored = (await inner.load(RUN))!;
    expect(r.sink.events.at(-1)!.seq).toBe(stored.seq);
    expect(r.sink.events.map((e) => e.kind)).not.toContain('run.stopped');
  });

  it('two starts of one run (a retried carrier task): one drives it, the other is superseded and writes nothing', async () => {
    const r = rig();
    await r.ops.ops['driver.start']!(startBody('token-a'));
    await r.ops.ops['driver.start']!(startBody('token-b'));
    await r.ops.idle();
    const outputs = r.calls.map((c) => c.output?.status).sort();
    expect(outputs).toEqual(['superseded', 'waiting']);
    expect(r.sink.events.filter((e) => e.kind === 'run.started')).toHaveLength(1);
    const seqs = r.sink.events.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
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
    expect(r.calls[1]).toEqual({ token: 'token-resume', ok: true, output: { status: 'waiting' } });
    r.advance(8 * DAY);
    await r.ops.ops['driver.expire']!({ op: 'driver.expire', run: RUN, taskToken: 'token-expire' });
    await r.ops.idle();
    expect(r.calls[2]).toEqual({ token: 'token-expire', ok: true, output: { status: 'stopped', stopReason: 'gate.expired' } });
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
