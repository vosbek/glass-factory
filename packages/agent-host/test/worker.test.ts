import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import {
  answerGate, DEFAULT_LIMITS, egressHook, STEP_TIMEOUT_MS, fenceHook, Ledger, loadScript, LocalInvoker, MemoryLedgerStore, MemoryRunStore, MemorySink,
  RemoteHarness, resumeRun, ScriptedHarness, sessionSpecFor, startRun, StepFailed,
} from '@glass-factory/runtime';
import type {
  AgentInvoker, EngineDeps, Hook, Limits, Match, RunEvent, Script, SessionSpec, StepRequest, StepResponse, ToolCall, ToolHost,
} from '@glass-factory/runtime';
import { describe, expect, it, vi } from 'vitest';
import { MODEL_RENEW_MS, PAUSED_SESSION_MS, ScriptedSessionDriver, TURN_STEP_CAP, WorkerHost } from '../src/index.ts';
import type { LiveSession, SessionDriver } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(here, '../../..');
const GATE = join(ROOT, 'examples', 'trees', 'gate-demo');
const GATE_SCRIPT = loadScript(join(ROOT, 'examples', 'scripts', 'gate-approve.yaml'));
const TWO_STAGES = join(ROOT, 'packages', 'runtime', 'test', 'trees', 'engine-two-stages');
const TWO_STAGES_SCRIPT = loadScript(join(ROOT, 'packages', 'runtime', 'test', 'scripts', 'two-stages.yaml'));

const clock = () => new Date('2026-12-11T10:00:00.000Z');
const approver = { id: 'p1', name: 'Grace' };
const match: Match = {
  automation: 'review', target: { kind: 'worker', worker: 'foreman' }, prompt: 'Draft it.\n',
  payload: { requesterContent: true, text: 'review', requester: null, excerpt: [] }, treeRef: { file: 'automations/review/automation.md' },
};
const kinds = (es: RunEvent[]) => es.map((e) => e.kind);
const ofKind = (es: RunEvent[], k: RunEvent['kind']) => es.filter((e) => e.kind === k);

interface RigOpts {
  limits?: Partial<Limits>;
  /** Wraps the in-process invoker (the remote rig only). */
  invoker?: (inner: AgentInvoker) => AgentInvoker;
  /** Policy hooks of the worker host (default: the tree's fences and egress). */
  hooks?: (spec: SessionSpec) => Hook[];
  /** The tree (default: gate-demo). */
  treeDir?: string;
  /** The worker host's clock and idle bound (default: the engine's clock, 15 minutes). */
  workerClock?: () => Date;
  idleMs?: number;
  /** The worker host's secret values (default: none). */
  workerSecrets?: string[];
}

/** Engine deps for the gate-demo tree: `scripted` is the plan 2 harness, `remote` the step protocol to an in-process worker host. */
function rig(kind: 'scripted' | 'remote', script: Script, opts: RigOpts = {}) {
  const tree = loadTree(opts.treeDir ?? GATE);
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const ledger = new Ledger(new MemoryLedgerStore(), limits, clock);
  const sink = new MemorySink();
  const engineTools: ToolCall[] = [];
  const sandbox: ToolCall[] = [];
  const steps: Array<{ body: StepRequest; response: StepResponse }> = [];
  const worker = new WorkerHost({
    driver: new ScriptedSessionDriver(script), hooks: opts.hooks ?? (() => [fenceHook(tree), egressHook()]), ledger,
    secrets: async () => opts.workerSecrets ?? [], clock: opts.workerClock ?? clock, ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
    sandbox: { call: async (_s, c) => (sandbox.push(c), { id: c.id, ok: true, content: 'ran in the sandbox' }) },
  });
  const local = new LocalInvoker(worker);
  const recording: AgentInvoker = {
    async invoke(target, body) {
      const response = await local.invoke(target, body);
      steps.push({ body, response });
      return response;
    },
  };
  const invoker = opts.invoker ? opts.invoker(recording) : recording;
  let n = 0;
  const harness: EngineDeps['harness'] = kind === 'scripted'
    ? (host) => new ScriptedHarness(script, host)
    : (host, ctx) => new RemoteHarness({ invoker, runtimeFor: (s) => `runner-${s.runner ?? 'default'}`, host, source: 'scripted', type: 'scripted', ...ctx });
  const deps: EngineDeps = {
    tree, treeCommit: 'tc', runtimeCommit: 'rc', specCommit: 'sc', harness, store: new MemoryRunStore(), ledger, limits,
    sinks: [sink], clock, newId: () => `${kind}-${++n}`,
    tools: { call: async (_s, c) => (engineTools.push(c), { id: c.id, ok: true, content: 'ran by the engine' }) },
  };
  return { deps, sink, ledger, engineTools, sandbox, steps, worker };
}

describe('the step protocol end to end (RemoteHarness → LocalInvoker → WorkerHost)', () => {
  it('the gate-demo run gives the same events through the step protocol', async () => {
    const runs = [];
    for (const kind of ['scripted', 'remote'] as const) {
      const r = rig(kind, GATE_SCRIPT);
      const paused = await startRun(r.deps, match);
      expect(paused.status).toBe('waiting');
      const done = await answerGate(r.deps, paused.id, 'draft', 'approval', { text: 'approve', approver, reason: 'Looks good.' });
      runs.push({ r, paused, done });
    }
    const [a, b] = runs;
    expect(kinds(b!.r.sink.events)).toEqual(kinds(a!.r.sink.events));
    expect(b!.done.status).toBe(a!.done.status);
    expect(b!.done.status).toBe('completed');
    expect(b!.r.sink.events.map((e) => e.seq)).toEqual(b!.r.sink.events.map((_, i) => i + 1));
    // The gate held merge_pr on the worker side too: refused, and never run in the sandbox.
    const merge = ofKind(b!.r.sink.events, 'tool.result').find((e) => e.payload.name === 'merge_pr')!;
    expect(merge.payload).toMatchObject({ ok: false });
    expect(String(merge.payload.content)).toMatch(/waiting/);
    expect(ofKind(b!.r.sink.events, 'move.rejected').map((e) => [e.payload.tool, e.payload.rule])).toEqual([
      ['transition', 'run.not-running'], ['merge_pr', 'run.not-running'],
    ]);
    expect(b!.r.sandbox).toEqual([]);
    expect(b!.r.engineTools).toEqual([]);
  });

  it('a runtime tool call pauses the step and is carried out by the driver', async () => {
    const script: Script = {
      workers: {
        foreman: [[
          { call: 'enter_scope', args: { scope: '/', verdicts: [], choice: 0, reason: 'Start.' } },
          { call: 'bash', args: { command: 'ls' } },
          { call: 'dispatch_stage', args: { stage: 'draft', reason: 'Draft first.' } },
          { say: 'Drafted.' },
        ]],
      },
    };
    const r = rig('remote', script);
    await startRun(r.deps, match);
    const es = r.sink.events;
    expect(ofKind(es, 'dispatch.validated')).toHaveLength(1);
    // Only the runtime tools paused the step; bash ran on the worker side and never reached the engine's host.
    expect(r.steps.filter((s) => s.response.kind === 'tool-call').map((s) => (s.response as { call: ToolCall }).call.name)).toEqual([
      'enter_scope', 'dispatch_stage',
    ]);
    expect(r.engineTools).toEqual([]);
    expect(r.sandbox.map((c) => c.name)).toEqual(['bash']);
    const carried = r.steps.flatMap((s) => s.response.events).filter((e) => e.payload?.name === 'bash').map((e) => e.kind);
    expect(carried).toEqual(['tool.call', 'tool.result']);
    const bash = es.filter((e) => e.payload.name === 'bash');
    expect(bash.map((e) => [e.kind, e.session, e.worker])).toEqual([
      ['tool.call', 'remote-2', 'foreman'], ['tool.result', 'remote-2', 'foreman'],
    ]);
    const k = kinds(es);
    expect(k.indexOf('scope.entered')).toBeLessThan(es.indexOf(bash[0]!));
    expect(es.indexOf(bash[1]!)).toBeLessThan(k.indexOf('dispatch.validated'));
  });

  it('an invoker error ends the turn as harness.error and settles the reservation at 0', async () => {
    let n = 0;
    const r = rig('remote', GATE_SCRIPT, {
      invoker: (inner) => ({
        invoke: async (t, b) => {
          if (++n === 2) throw new Error('424: the runner session is gone');
          return inner.invoke(t, b);
        },
      }),
    });
    const st = await startRun(r.deps, match);
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toContain('harness.error');
    const snap = await r.ledger.snapshot();
    expect(snap.open[st.id] ?? []).toEqual([]);
    expect(ofKind(r.sink.events, 'cost.settled').at(-1)!.payload).toMatchObject({ actualUsd: 0 });
    expect(String(ofKind(r.sink.events, 'run.stopped')[0]!.payload.message)).toContain('424');
    expect(snap.runs[st.id] ?? 0).toBe(0);
  });

  it('a worker tool call for a tool it was not sent as a runtime tool ends the turn as step.forbidden-tool; nothing runs', async () => {
    const forged: StepResponse = { kind: 'tool-call', call: { id: 'f-1', name: 'bash', args: { command: 'rm -rf /' } }, events: [] };
    const r = rig('remote', GATE_SCRIPT, { invoker: (inner) => ({ invoke: async (t, b) => (await inner.invoke(t, b), forged) }) });
    const st = await startRun(r.deps, match);
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('harness.error');
    expect(String(ofKind(r.sink.events, 'run.stopped')[0]!.payload.message)).toContain('step.forbidden-tool');
    expect(r.engineTools).toEqual([]);
    expect(ofKind(r.sink.events, 'tool.call')).toEqual([]);
    expect((await r.ledger.snapshot()).open[st.id] ?? []).toEqual([]);
    expect(ofKind(r.sink.events, 'cost.settled').at(-1)!.payload).toMatchObject({ actualUsd: 0 });
  });

  it('a parent paused on a child stage that runs longer than idleMs still completes its turn', async () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    const r = rig('remote', TWO_STAGES_SCRIPT, {
      treeDir: TWO_STAGES, idleMs: 1000, workerClock: () => new Date(now),
      invoker: (inner) => ({
        invoke: async (t, b) => {
          // Each of the child's steps takes 5 s on the worker host's clock, while the foreman waits paused.
          if (b.worker === 'aide') now += 5000;
          return inner.invoke(t, b);
        },
      }),
    });
    const st = await startRun(r.deps, match);
    expect(st.stopReason).toBeUndefined();
    expect(st.status).toBe('completed');
    expect(ofKind(r.sink.events, 'child.completed')).toHaveLength(2);
  });

  it('a resumed engine takes over the session a dead engine left paused on a runtime tool call, and the run completes', async () => {
    const script: Script = {
      workers: {
        foreman: [
          [{ call: 'enter_scope', args: { scope: '/', verdicts: [], choice: 0, reason: 'The only start edge.' } }, { say: 'In.' }],
          [
            { call: 'dispatch_stage', args: { stage: 'outline', reason: 'Outline first.' } },
            { call: 'transition', args: { stage: 'outline', verdicts: [], choice: 0, reason: 'Outlined.' } },
            { call: 'dispatch_stage', args: { stage: 'polish', reason: 'Then polish.' } },
            { call: 'transition', args: { stage: 'polish', verdicts: [], choice: 0, reason: 'Polished.' } },
          ],
        ],
        aide: [[{ final: 'an outline' }], [{ final: 'a note' }], [{ final: 'a third' }]],
      },
    };
    // Engine A dies in the child run: its first step of the aide never returns, while the foreman stays paused on
    // dispatch_stage on the worker host.
    let dead = false;
    const r = rig('remote', script, {
      treeDir: TWO_STAGES,
      invoker: (inner) => ({ invoke: (t, b, sig) => (b.worker === 'aide' && !dead ? ((dead = true), new Promise<never>(() => undefined)) : inner.invoke(t, b, sig)) }),
    });
    void startRun(r.deps, match);
    for (let i = 0; i < 200 && !dead; i++) await new Promise((ok) => setTimeout(ok, 1));
    expect(dead).toBe(true);
    const paused = (await r.deps.store.load('remote-1'))!;
    expect(paused.status).toBe('running');
    // Engine B picks the run up (the carrier resumed it): it takes the foreman's paused session over and finishes.
    const done = await resumeRun(r.deps, 'remote-1');
    expect(done.stopReason).toBeUndefined();
    expect(done.status).toBe('completed');
    const foremanSteps = r.steps.filter((s) => s.body.worker === 'foreman');
    expect(foremanSteps.at(-1)!.body.epoch).toBeGreaterThan(0);
    expect(ofKind(r.sink.events, 'run.stopped')).toEqual([]);
  });

  it('a runtime call refused for a secret in its input counts as a turn: with maxTurns 1 the clean call after it never runs, and the run stops with ledger.max-turns', async () => {
    const SECRET = 'worker-secret-value-0001';
    const script: Script = {
      workers: {
        foreman: [[
          { call: 'enter_scope', args: { scope: '/', verdicts: [], choice: 0, reason: `Start with ${SECRET}.` } },
          { call: 'enter_scope', args: { scope: '/', verdicts: [], choice: 0, reason: 'Start.' } },
          { say: 'Entered.' },
        ]],
      },
    };
    const r = rig('remote', script, { limits: { maxTurns: 1 }, workerSecrets: [SECRET] });
    const st = await startRun(r.deps, match);
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('ledger.max-turns');
    // The clean call never ran: no scope was entered, and the engine's host ran nothing.
    expect(ofKind(r.sink.events, 'scope.entered')).toEqual([]);
    expect(r.engineTools).toEqual([]);
    expect(ofKind(r.sink.events, 'move.rejected').map((e) => e.payload.rule)).toContain('secret.in-output');
    expect(JSON.stringify(r.sink.events)).not.toContain(SECRET);
    expect((await r.ledger.snapshot()).turns).toMatchObject({ 'remote-2': 1 });
  });

  it('a session that used up its turns on the worker side stops the run with ledger.max-turns', async () => {
    const bash = { call: 'bash', args: { command: 'ls' } };
    const r = rig('remote', { workers: { foreman: [[bash, bash, bash, { say: 'still here' }]] } }, { limits: { maxTurns: 2 } });
    const st = await startRun(r.deps, match);
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('ledger.max-turns');
    expect(r.sandbox).toHaveLength(2);
    const k = kinds(r.sink.events);
    expect(k.at(-1)).toBe('run.stopped');
    expect(k.indexOf('cost.settled')).toBeLessThan(k.indexOf('run.stopped'));
  });
});

const tree = loadTree(GATE);
const fenced = { ...tree, factory: { ...tree.factory, 'x-glass-factory': { fences: [{ tool: 'bash', deny: 'rm -rf', reason: 'No recursive deletes.' }] } } } as Tree;
const specOf = (w: string) => sessionSpecFor(tree, w);
const step = (session: string, input: StepRequest['input'], extra: Partial<StepRequest> = {}): StepRequest => ({
  op: 'session.step', run: 'run-1', worker: 'foreman', session, epoch: 0, spec: specOf('foreman'), input, ...extra,
});
const message = (text: string, ...tools: string[]): StepRequest['input'] => ({
  kind: 'message', text, tools: tools.map((name) => ({ name, description: '', inputSchema: {} })),
});

function host(script: Script, hooks: (spec: SessionSpec) => Hook[] = () => [], sandbox?: ToolHost) {
  const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
  return new WorkerHost({ driver: new ScriptedSessionDriver(script), hooks, ledger, secrets: async () => ['hunter22'], clock, ...(sandbox ? { sandbox } : {}) });
}

describe('WorkerHost', () => {
  const twoTurns: Script = { workers: { foreman: [[{ say: 'one' }], [{ say: 'two' }], [{ say: 'three' }]] } };

  it('the worker host resumes a session it does not hold from req.state', async () => {
    const a = host(twoTurns);
    const first = await a.handle(step('s-1', message('go')));
    expect(first.kind).toBe('turn-end');
    if (first.kind !== 'turn-end') return;
    expect(first.outcome.text).toBe('one');
    const b = host(twoTurns);
    const resumed = await b.handle(step('s-1', message('go on'), { state: first.state }));
    expect(resumed).toMatchObject({ kind: 'turn-end', outcome: { text: 'two' } });
    // b now holds it: the next step continues there without state.
    expect(await b.handle(step('s-1', message('more')))).toMatchObject({ outcome: { text: 'three' } });
    // A session neither held nor given a state starts afresh.
    expect(await host(twoTurns).handle(step('s-1', message('go')))).toMatchObject({ outcome: { text: 'one' } });
  });

  it('own-tool hooks run on the worker side', async () => {
    const sandbox: ToolCall[] = [];
    const script: Script = { workers: { foreman: [[{ call: 'bash', args: { command: 'rm -rf /' } }, { call: 'bash', args: { command: 'echo hunter22' } }]] } };
    const h = host(script, () => [fenceHook(fenced), egressHook()], { call: async (_s, c) => (sandbox.push(c), { id: c.id, ok: true, content: `out: ${String(c.args.command)}` }) });
    const res = await h.handle(step('s-1', message('go')));
    expect(res.kind).toBe('turn-end');
    const results = res.events.filter((e) => e.kind === 'tool.result');
    expect(results[0]!.payload).toMatchObject({ name: 'bash', ok: false, content: 'No recursive deletes.' });
    expect(results[0]!.payload!.verdicts).toContainEqual({ hook: 'fence', allow: false, rule: 'fence.0', message: 'No recursive deletes.' });
    expect(sandbox.map((c) => c.args.command)).toEqual(['echo hunter22']);
    // The leak hook redacts the result, and the events leave the worker redacted too.
    expect(results[1]!.payload).toMatchObject({ ok: true, content: 'out: echo [redacted]' });
    expect(JSON.stringify(res.events)).not.toContain('hunter22');
    expect(res.events.map((e) => e.kind)).toEqual(['tool.call', 'tool.result', 'tool.call', 'tool.result']);
  });

  it('drops a session idle longer than idleMs; its next turn resumes from req.state', async () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({ driver: new ScriptedSessionDriver(twoTurns), hooks: () => [], ledger, secrets: async () => [], clock: () => new Date(now), idleMs: 1000 });
    const first = await h.handle(step('s-1', message('go')));
    expect(h.size).toBe(1);
    now += 1001;
    expect(await h.handle(step('s-2', message('go')))).toMatchObject({ outcome: { text: 'one' } });
    expect(h.size).toBe(1);
    if (first.kind !== 'turn-end') throw new Error('expected turn-end');
    expect(await h.handle(step('s-1', message('go on'), { state: first.state }))).toMatchObject({ outcome: { text: 'two' } });
  });

  it('keeps a session paused on a runtime tool call past idleMs, and drops it only after pausedMs', async () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const script: Script = { workers: { foreman: [[{ call: 'dispatch_stage', args: { stage: 'draft', reason: 'r' } }, { say: 'back' }]] } };
    const h = new WorkerHost({ driver: new ScriptedSessionDriver(script), hooks: () => [], ledger, secrets: async () => [], clock: () => new Date(now), idleMs: 1000, pausedMs: 10_000 });
    expect(await h.handle(step('p-1', message('go', 'dispatch_stage')))).toMatchObject({ kind: 'tool-call' });
    now += 5000;
    await h.handle(step('o-1', message('go')));
    expect(await h.handle(step('p-1', { kind: 'tool-result', result: { id: 'p-1-0-0', ok: true, content: 'ok' } }))).toMatchObject({ outcome: { text: 'back' } });
    expect(await h.handle(step('p-2', message('go', 'dispatch_stage')))).toMatchObject({ kind: 'tool-call' });
    now += 10_001;
    await h.handle(step('o-2', message('go')));
    await expect(h.handle(step('p-2', { kind: 'tool-result', result: { id: 'p-2-0-0', ok: true, content: 'ok' } }))).rejects.toThrow(/step\.no-session/);
    expect(PAUSED_SESSION_MS).toBe(4 * STEP_TIMEOUT_MS);
  });

  it('an expired paused session is swept by its own next step: a retry after a lost response resumes from req.state', async () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const script: Script = { workers: { foreman: [[{ say: 'one' }], [{ call: 'dispatch_stage', args: { stage: 'draft', reason: 'r' } }, { say: 'lost' }]] } };
    const h = new WorkerHost({ driver: new ScriptedSessionDriver(script), hooks: () => [], ledger, secrets: async () => [], clock: () => new Date(now), pausedMs: 10_000 });
    const first = await h.handle(step('s-1', message('go')));
    if (first.kind !== 'turn-end') throw new Error('expected turn-end');
    expect(await h.handle(step('s-1', message('next', 'dispatch_stage')))).toMatchObject({ kind: 'tool-call' });
    // Still paused: a retry is refused.
    await expect(h.handle(step('s-1', message('retry', 'dispatch_stage'), { state: first.state }))).rejects.toThrow(/step\.busy/);
    now += 10_001;
    // Past pausedMs, with no other session stepping in between: the late result finds no session, the retry resumes.
    await expect(h.handle(step('s-1', { kind: 'tool-result', result: { id: 's-1-1-0', ok: true, content: 'ok' } }))).rejects.toThrow(/step\.no-session/);
    expect(await h.handle(step('s-1', message('retry', 'dispatch_stage'), { state: first.state }))).toMatchObject({ kind: 'tool-call', call: { id: 's-1-1-0' } });
  });

  it('a tool-result for a session it does not hold is refused', async () => {
    const h = host(twoTurns);
    await expect(h.handle(step('s-9', { kind: 'tool-result', result: { id: 'x', ok: true, content: null } }))).rejects.toThrow(/s-9/);
  });

  it('refuses a second driver\'s message to a session another driver paused, with step.busy: the pause stays and no tool runs again', async () => {
    const sandbox: ToolCall[] = [];
    const script: Script = { workers: { foreman: [[{ say: 'one' }], [{ call: 'bash', args: { command: 'git push' } }, { call: 'dispatch_stage', args: { stage: 'draft', reason: 'r' } }, { say: 'two' }]] } };
    const h = host(script, () => [], { call: async (_s, c) => (sandbox.push(c), { id: c.id, ok: true, content: 'pushed' }) });
    const first = await h.handle(step('s-1', message('go')));
    if (first.kind !== 'turn-end') throw new Error('expected turn-end');
    expect(await h.handle(step('s-1', message('next', 'dispatch_stage')))).toMatchObject({ kind: 'tool-call', call: { id: 's-1-1-1' } });
    // Driver B (a retried driver) loads the stored state and starts a turn on the same session.
    await expect(h.handle(step('s-1', message('again', 'dispatch_stage'), { state: first.state }))).rejects.toThrow(/step\.busy/);
    // Driver A's result still lands on its pause; git push ran once.
    const end = await h.handle(step('s-1', { kind: 'tool-result', result: { id: 's-1-1-1', ok: true, content: 'ok' } }));
    expect(end).toMatchObject({ kind: 'turn-end', outcome: { text: 'two', toolCalls: 2 }, state: { data: { next: 2 } } });
    expect(sandbox.map((c) => c.args.command)).toEqual(['git push']);
  });

  it('refuses a step for a session that is handling another request, with step.busy, and keeps the session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: Script = { workers: { foreman: [[{ call: 'bash', args: { command: 'make' } }, { say: 'built' }], [{ say: 'again' }]] } };
    const h = host(script, () => [], { call: async (_s, c) => (await gate, { id: c.id, ok: true, content: 'ok' }) });
    const slow = h.handle(step('s-1', message('go')));
    await new Promise((r) => setTimeout(r, 5));
    await expect(h.handle(step('s-1', message('go too')))).rejects.toThrow(/step\.busy/);
    await expect(h.handle(step('s-1', { kind: 'tool-result', result: { id: 'x', ok: true, content: null } }))).rejects.toThrow(/step\.busy/);
    release();
    expect(await slow).toMatchObject({ kind: 'turn-end', outcome: { text: 'built' } });
    expect(h.size).toBe(1);
    expect(await h.handle(step('s-1', message('next')))).toMatchObject({ outcome: { text: 'again' } });
  });
  it('a step with a higher epoch takes over a session another driver paused: the old slot is closed, the session reopens from req.state, and the old driver is refused with step.stale-epoch', async () => {
    const closed: string[] = [];
    const sandbox: ToolCall[] = [];
    const script: Script = { workers: { foreman: [[{ say: 'one' }], [{ call: 'bash', args: { command: 'git push' } }, { call: 'dispatch_stage', args: { stage: 'draft', reason: 'r' } }, { say: 'two' }]] } };
    const scripted = new ScriptedSessionDriver(script);
    const closing = (live: LiveSession): LiveSession => ({ id: live.id, step: (i) => live.step(i), save: () => live.save(), close: async () => void closed.push(live.id) });
    const driver: SessionDriver = {
      start: async (sp, id, sb) => closing(await scripted.start(sp, id, sb)),
      resume: async (sp, st, sb) => closing(await scripted.resume(sp, st, sb)),
    };
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({ driver, hooks: () => [], ledger, secrets: async () => [], clock, sandbox: { call: async (_s, c) => (sandbox.push(c), { id: c.id, ok: true, content: 'pushed' }) } });
    const first = await h.handle(step('s-1', message('go')));
    if (first.kind !== 'turn-end') throw new Error('expected turn-end');
    expect(await h.handle(step('s-1', message('next', 'dispatch_stage')))).toMatchObject({ kind: 'tool-call', call: { id: 's-1-1-1' } });
    // A resumed engine (it loaded the run at version 4) starts a turn on the same session from the saved state.
    const taken = await h.handle(step('s-1', message('again', 'dispatch_stage'), { state: first.state, epoch: 4 }));
    expect(taken).toMatchObject({ kind: 'tool-call', call: { id: 's-1-1-1' } });
    expect(closed).toEqual(['s-1']);
    // The old driver's result for its pause is refused: the session is the newer driver's now.
    await expect(h.handle(step('s-1', { kind: 'tool-result', result: { id: 's-1-1-1', ok: true, content: 'ok' } }))).rejects.toThrow(/step\.stale-epoch/);
    // The newer driver's result lands on its own pause.
    expect(await h.handle(step('s-1', { kind: 'tool-result', result: { id: 's-1-1-1', ok: true, content: 'ok' } }, { epoch: 4 }))).toMatchObject({ kind: 'turn-end', outcome: { text: 'two' } });
    expect(sandbox.map((c) => c.args.command)).toEqual(['git push', 'git push']);
  });

  it('a step with a higher epoch takes over a session whose step is still running: the new turn does not wait for it, and the old step ends with step.stale-epoch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: Script = { workers: { foreman: [[{ call: 'bash', args: { command: 'make' } }, { say: 'built' }]] } };
    let calls = 0;
    const h = host(script, () => [], { call: async (_s, c) => (++calls === 1 && (await gate), { id: c.id, ok: true, content: 'ok' }) });
    const slow = h.handle(step('s-1', message('go')));
    slow.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    // An equal epoch is the same driver: still busy.
    await expect(h.handle(step('s-1', message('go too')))).rejects.toThrow(/step\.busy/);
    expect(await h.handle(step('s-1', message('go again'), { epoch: 2 }))).toMatchObject({ kind: 'turn-end', outcome: { text: 'built' } });
    release();
    await expect(slow).rejects.toThrow(/step\.stale-epoch/);
    expect(h.size).toBe(1);
  });

  it('refuses a step whose epoch is lower than the session\'s with step.stale-epoch, and keeps the session', async () => {
    const h = host(twoTurns);
    expect(await h.handle(step('s-1', message('go'), { epoch: 3 }))).toMatchObject({ outcome: { text: 'one' } });
    await expect(h.handle(step('s-1', message('old driver'), { epoch: 2 }))).rejects.toThrow(/step\.stale-epoch/);
    expect(await h.handle(step('s-1', message('go on'), { epoch: 3 }))).toMatchObject({ outcome: { text: 'two' } });
    // A malformed epoch is refused before anything runs.
    await expect(h.handle(step('s-1', message('bad'), { epoch: -1 }))).rejects.toThrow(/step\.bad-request/);
  });

  it('a driver whose agent runs its own tools is the inner tool host behind the hooks', async () => {
    const reached: ToolCall[] = [];
    const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ call: 'bash', args: { command: 'rm -rf /' } }, { call: 'bash', args: { command: 'ls' } }]] } });
    const driver: SessionDriver = Object.assign(Object.create(scripted) as ScriptedSessionDriver, {
      ownTools: { call: async (_s: string, c: ToolCall) => (reached.push(c), { id: c.id, ok: true, content: 'ran in the agent' }) },
    });
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({ driver, hooks: () => [fenceHook(fenced)], ledger, secrets: async () => [], clock });
    const res = await h.handle(step('s-1', message('go')));
    expect(reached.map((c) => c.args.command)).toEqual(['ls']);
    expect(res.events.filter((e) => e.kind === 'tool.result').map((e) => e.payload!.content)).toEqual(['No recursive deletes.', 'ran in the agent']);
    expect(() => new WorkerHost({ driver, hooks: () => [], ledger, secrets: async () => [], clock, sandbox: { call: async (_s, c) => ({ id: c.id, ok: true, content: '' }) } }))
      .toThrow(/agent-host\.config/);
  });

  it('closes a session it drops: swept when idle, or after a step that failed', async () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    const closed: string[] = [];
    const scripted = new ScriptedSessionDriver(twoTurns);
    const closing = (live: LiveSession): LiveSession => ({ id: live.id, step: (i) => live.step(i), save: () => live.save(), close: async () => void closed.push(live.id) });
    const driver: SessionDriver = {
      start: async (spec, id, host) => closing(await scripted.start(spec, id, host)),
      resume: async (spec, state, host) => closing(await scripted.resume(spec, state, host)),
    };
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({ driver, hooks: () => [], ledger, secrets: async () => [], clock: () => new Date(now), idleMs: 1000 });
    await h.handle(step('s-1', message('go')));
    now += 1001;
    await h.handle(step('s-2', message('go')));
    expect(closed).toEqual(['s-1']);
    // s-2 holds the script's second turn next; a tool result it does not wait for fails the step and drops it.
    await h.handle(step('s-2', message('go on')));
    await h.handle(step('s-2', message('more')));
    await expect(h.handle(step('s-2', message('past the script')))).rejects.toThrow(/script exhausted/);
    expect(closed).toEqual(['s-1', 's-2']);
  });

  it('hook events of an own tool that ran between two steps go out with the next step', async () => {
    let host!: ToolHost;
    let ran!: Promise<unknown>;
    const driver: SessionDriver = {
      start: async (_spec, id, h) => {
        host = h;
        return {
          id,
          step: async (input) => {
            if (input.kind === 'message') {
              // The agent's own tool runs on while the step returns a runtime tool call (parallel tool calls).
              ran = new Promise((r) => setTimeout(r, 5)).then(() => host.call(id, { id: 'own-1', name: 'bash', args: { command: 'ls' } }));
              return { kind: 'tool-call', call: { id: 'rt-1', name: 'dispatch_stage', args: {} }, events: [] };
            }
            await ran;
            return { kind: 'turn-end', outcome: { text: '', toolCalls: 2, usage: { usd: 0, inputTokens: 0, outputTokens: 0 }, final: null }, state: { id, worker: 'foreman', harnessType: 't', data: null }, events: [] };
          },
          save: async () => ({ id, worker: 'foreman', harnessType: 't', data: null }),
        };
      },
      resume: async () => { throw new Error('not used'); },
    };
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({ driver, hooks: () => [], ledger, secrets: async () => [], clock });
    expect(await h.handle(step('s-1', message('go', 'dispatch_stage')))).toMatchObject({ kind: 'tool-call', events: [] });
    await new Promise((r) => setTimeout(r, 20));
    const end = await h.handle(step('s-1', { kind: 'tool-result', result: { id: 'rt-1', ok: true, content: 'ok' } }));
    expect(end.events.map((e) => [e.kind, e.payload!.id])).toEqual([['tool.call', 'own-1'], ['tool.result', 'own-1']]);
  });

  it('redacts the values a session reports it injected, besides the host secrets', async () => {
    const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ call: 'bash', args: { command: 'env' } }]] } });
    const driver: SessionDriver = {
      start: async (spec, id, h) => Object.assign(await scripted.start(spec, id, h), { secretValues: () => ['injected-token-0001'] }),
      resume: async () => { throw new Error('not used'); },
    };
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({
      driver, hooks: () => [], ledger, secrets: async () => ['host-secret-0001'], clock,
      sandbox: { call: async (_s, c) => ({ id: c.id, ok: true, content: 'TOKEN=injected-token-0001 HOST=host-secret-0001' }) },
    });
    const res = await h.handle(step('s-1', message('go')));
    expect(res.events.find((e) => e.kind === 'tool.result')!.payload).toMatchObject({ content: 'TOKEN=[redacted] HOST=[redacted]' });
  });

  it('asks the session\'s model credentials when it opens and before each step, hands them to the session, and redacts them (L-20)', async () => {
    const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ call: 'bash', args: { command: 'env' } }], [{ say: 'two' }]] } });
    const opened: unknown[] = [];
    const renewed: unknown[] = [];
    const driver: SessionDriver = {
      start: async (spec, id, h, ctx) => {
        opened.push(ctx);
        return Object.assign(await scripted.start(spec, id, h), { renew: async (model?: Record<string, string>) => void renewed.push(model) });
      },
      resume: async () => { throw new Error('not used'); },
    };
    let n = 0;
    const asked: string[] = [];
    const modelCredentials = (session: string) => ({
      env: async () => {
        asked.push(session);
        n += 1;
        return { AWS_ACCESS_KEY_ID: `ASIAMODEL000${n}`, AWS_SECRET_ACCESS_KEY: `model-secret-000${n}`, AWS_SESSION_TOKEN: `model-token-000${n}`, AWS_REGION: 'us-east-1' };
      },
    });
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({
      driver, hooks: () => [], ledger, secrets: async () => [], clock, modelCredentials,
      sandbox: { call: async (_s, c) => ({ id: c.id, ok: true, content: 'AWS_SECRET_ACCESS_KEY=model-secret-0001 AWS_SESSION_TOKEN=model-token-0002 AWS_REGION=us-east-1' }) },
    });
    const res = await h.handle(step('s-1', message('go')));
    // The open gets the first; the step's renewal the next, before any tool runs.
    expect(opened).toEqual([{ run: 'run-1', model: { AWS_ACCESS_KEY_ID: 'ASIAMODEL0001', AWS_SECRET_ACCESS_KEY: 'model-secret-0001', AWS_SESSION_TOKEN: 'model-token-0001', AWS_REGION: 'us-east-1' } }]);
    expect(renewed).toEqual([{ AWS_ACCESS_KEY_ID: 'ASIAMODEL0002', AWS_SECRET_ACCESS_KEY: 'model-secret-0002', AWS_SESSION_TOKEN: 'model-token-0002', AWS_REGION: 'us-east-1' }]);
    expect(asked).toEqual(['s-1', 's-1']);
    // Both sets are redacted; the region is not a secret.
    expect(res.events.find((e) => e.kind === 'tool.result')!.payload).toMatchObject({ content: 'AWS_SECRET_ACCESS_KEY=[redacted] AWS_SESSION_TOKEN=[redacted] AWS_REGION=us-east-1' });
    await h.handle(step('s-1', message('again')));
    expect(asked).toHaveLength(3);
    expect(renewed).toHaveLength(2);
  });

  it('renews the model credentials every 15 minutes while a long step runs, each redacted before the session has it, and goes on until the session is dropped (L-20)', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-11T10:00:00.000Z') });
    try {
      const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ say: 'renewed: model-secret-0004' }]] } });
      const renewed: string[] = [];
      let release: () => void = () => undefined;
      const driver: SessionDriver = {
        start: async (spec, id, h) => {
          const live = await scripted.start(spec, id, h);
          const inner = live.step.bind(live);
          return Object.assign(live, {
            renew: async (m?: Record<string, string>) => void renewed.push(m!.AWS_ACCESS_KEY_ID!),
            // A turn that runs for 40 minutes.
            step: async (input: StepRequest['input']) => (await new Promise<void>((r) => (release = r)), inner(input)),
          });
        },
        resume: async () => { throw new Error('not used'); },
      };
      let n = 0;
      const modelCredentials = () => ({
        env: async () => {
          n += 1;
          return {
            AWS_ACCESS_KEY_ID: `ASIAMODEL000${n}`, AWS_SECRET_ACCESS_KEY: `model-secret-000${n}`, AWS_SESSION_TOKEN: `model-token-000${n}`, AWS_REGION: 'us-east-1',
            AWS_CREDENTIAL_EXPIRATION: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          };
        },
      });
      const h = new WorkerHost({
        driver, hooks: () => [], ledger: new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock), secrets: async () => [], clock: () => new Date(), modelCredentials,
        idleMs: 60 * 60 * 1000,
      });
      const pending = h.handle(step('s-1', message('go')));
      await vi.advanceTimersByTimeAsync(0);
      // The open's credentials, then the step's renewal.
      expect(renewed).toEqual(['ASIAMODEL0002']);
      await vi.advanceTimersByTimeAsync(MODEL_RENEW_MS - 1);
      expect(renewed).toEqual(['ASIAMODEL0002']);
      await vi.advanceTimersByTimeAsync(1);
      expect(renewed).toEqual(['ASIAMODEL0002', 'ASIAMODEL0003']);
      await vi.advanceTimersByTimeAsync(MODEL_RENEW_MS);
      expect(renewed).toEqual(['ASIAMODEL0002', 'ASIAMODEL0003', 'ASIAMODEL0004']);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      release();
      const res = await pending;
      // Renewed mid-step, and redacted from that renewal on.
      expect(res.kind === 'turn-end' && res.outcome.text).toBe('renewed: [redacted]');
      // Between turns too, while the host holds the session.
      await vi.advanceTimersByTimeAsync(MODEL_RENEW_MS);
      expect(renewed).toHaveLength(4);
      // Dropped (idle past its bound): the timer stops with it.
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - MODEL_RENEW_MS + 1);
      const before = renewed.length;
      expect(h.busy).toBe(false);
      expect(h.size).toBe(0);
      await vi.advanceTimersByTimeAsync(4 * MODEL_RENEW_MS);
      expect(renewed).toHaveLength(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session paused on a runtime tool call across its credentials\' due time is still renewed (L-20)', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-11T10:00:00.000Z') });
    try {
      const renewed: string[] = [];
      let steps = 0;
      const live: LiveSession = {
        id: 's-1',
        step: async () => {
          steps += 1;
          return steps === 1
            ? { kind: 'tool-call', call: { id: 'rt-1', name: 'dispatch_stage', args: {} }, events: [] }
            : { kind: 'turn-end', outcome: { text: 'done', toolCalls: 1, usage: { usd: 0, inputTokens: 0, outputTokens: 0 }, final: null }, state: { id: 's-1', worker: 'foreman', harnessType: 'fake', data: {} }, events: [] };
        },
        save: async () => ({ id: 's-1', worker: 'foreman', harnessType: 'fake', data: {} }),
        renew: async (m?: Record<string, string>) => void renewed.push(m!.AWS_ACCESS_KEY_ID!),
      };
      const driver: SessionDriver = { start: async () => live, resume: async () => { throw new Error('not used'); } };
      let n = 0;
      // Each set has 20 minutes left: due 15 minutes after it is handed out.
      const modelCredentials = () => ({
        env: async () => {
          n += 1;
          return { AWS_ACCESS_KEY_ID: `ASIAMODEL000${n}`, AWS_SECRET_ACCESS_KEY: `s${n}`, AWS_SESSION_TOKEN: `t${n}`, AWS_REGION: 'us-east-1', AWS_CREDENTIAL_EXPIRATION: new Date(Date.now() + 20 * 60 * 1000).toISOString() };
        },
      });
      const h = new WorkerHost({ driver, hooks: () => [], ledger: new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock), secrets: async () => [], clock: () => new Date(), modelCredentials });
      const first = await h.handle(step('s-1', message('go', 'dispatch_stage')));
      expect(first.kind).toBe('tool-call');
      expect(renewed).toEqual(['ASIAMODEL0002']);
      // No step runs while the driver runs the child work; the credentials come due and are renewed all the same.
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 1000);
      expect(renewed).toEqual(['ASIAMODEL0002', 'ASIAMODEL0003']);
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(renewed).toEqual(['ASIAMODEL0002', 'ASIAMODEL0003', 'ASIAMODEL0004']);
      const end = await h.handle(step('s-1', { kind: 'tool-result', result: { id: 'rt-1', ok: true, content: 'ok' } }));
      expect(end.kind).toBe('turn-end');
      expect(renewed).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('during a step, renews sooner when the credentials it holds are due first: 5 minutes before they expire', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-11T10:00:00.000Z') });
    try {
      const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ say: 'done' }]] } });
      const renewedAt: number[] = [];
      let release: () => void = () => undefined;
      const driver: SessionDriver = {
        start: async (spec, id, h) => {
          const live = await scripted.start(spec, id, h);
          const inner = live.step.bind(live);
          return Object.assign(live, {
            renew: async () => void renewedAt.push(Date.now()),
            step: async (input: StepRequest['input']) => (await new Promise<void>((r) => (release = r)), inner(input)),
          });
        },
        resume: async () => { throw new Error('not used'); },
      };
      const start = Date.now();
      // Handed out with 10 minutes left, then fresh ones for an hour.
      let n = 0;
      const modelCredentials = () => ({
        env: async () => {
          n += 1;
          const left = n <= 2 ? 10 * 60 * 1000 : 60 * 60 * 1000;
          return { AWS_ACCESS_KEY_ID: `ASIAMODEL000${n}`, AWS_SECRET_ACCESS_KEY: `s${n}`, AWS_SESSION_TOKEN: `t${n}`, AWS_REGION: 'us-east-1', AWS_CREDENTIAL_EXPIRATION: new Date(Date.now() + left).toISOString() };
        },
      });
      const h = new WorkerHost({ driver, hooks: () => [], ledger: new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock), secrets: async () => [], clock: () => new Date(), modelCredentials });
      const pending = h.handle(step('s-1', message('go')));
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000 + 1000);
      release();
      await pending;
      // At the step's start; at 5 minutes and 1 second, when those are due; then 15 minutes after.
      expect(renewedAt.map((t) => t - start)).toEqual([0, 5 * 60 * 1000 + 1000, 20 * 60 * 1000 + 1000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a step whose model credentials are unavailable fails, and the session is dropped', async () => {
    let fail = false;
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({
      driver: new ScriptedSessionDriver(twoTurns), hooks: () => [], ledger, secrets: async () => [], clock,
      modelCredentials: () => ({
        env: async () => {
          if (fail) throw new Error('model credentials unavailable: the model-only role could not be assumed (AccessDenied)');
          return { AWS_ACCESS_KEY_ID: 'ASIAMODEL0001', AWS_SECRET_ACCESS_KEY: 'model-secret-0001', AWS_SESSION_TOKEN: 'model-token-0001', AWS_REGION: 'us-east-1' };
        },
      }),
    });
    await h.handle(step('s-1', message('go')));
    fail = true;
    await expect(h.handle(step('s-1', message('again')))).rejects.toThrow(/^model credentials unavailable/);
    expect(h.size).toBe(0);
  });

  it('runs the policy hooks a session brings after the tree hooks', async () => {
    const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ call: 'bash', args: { command: 'touch guarded' } }, { call: 'bash', args: { command: 'ls' } }]] } });
    const guard: Hook = { name: 'session-guard', pre: async (_ctx, c) => (String(c.args.command).includes('guarded') ? { allow: false, rule: 'fence.config-dir', message: 'Not there.' } : { allow: true }) };
    const driver: SessionDriver = {
      start: async (spec, id, h) => Object.assign(await scripted.start(spec, id, h), { policyHooks: () => [guard] }),
      resume: async () => { throw new Error('not used'); },
    };
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock);
    const h = new WorkerHost({ driver, hooks: () => [fenceHook(fenced)], ledger, secrets: async () => [], clock });
    const res = await h.handle(step('s-1', message('go')));
    const results = res.events.filter((e) => e.kind === 'tool.result').map((e) => e.payload!);
    expect(results[0]).toMatchObject({ ok: false, content: 'Not there.' });
    expect((results[0]!.verdicts as Array<{ hook: string }>).map((v) => v.hook)).toEqual(['ledger', 'fence', 'session-guard']);
    expect(results[1]).toMatchObject({ ok: true });
  });

  /** A session that calls a runtime tool on every step, forever; it may run an own tool first. */
  function looping(opts: { own?: boolean; fail?: boolean; closeMs?: number; log?: string[] } = {}): SessionDriver {
    const live = (id: string, h: ToolHost): LiveSession => ({
      id,
      step: async () => {
        if (opts.own) await h.call(id, { id: 'own-1', name: 'bash', args: { command: 'echo hunter22' } });
        if (opts.fail) throw new Error('harness.step-timeout: the agent went quiet');
        return { kind: 'tool-call', call: { id: 'rt-1', name: 'dispatch_stage', args: {} }, events: [] };
      },
      save: async () => ({ id, worker: 'foreman', harnessType: 't', data: null }),
      close: async () => {
        opts.log?.push(`close ${id} begins`);
        await new Promise((r) => setTimeout(r, opts.closeMs ?? 0));
        opts.log?.push(`close ${id} ends`);
      },
    });
    return {
      start: async (_spec, id, h) => (opts.log?.push(`open ${id}`), live(id, h)),
      resume: async (_spec, state, h) => (opts.log?.push(`open ${state.id}`), live(state.id, h)),
    };
  }
  const result: StepRequest['input'] = { kind: 'tool-result', result: { id: 'rt-1', ok: true, content: 'ok' } };
  const plainHost = (driver: SessionDriver, sandbox?: ToolHost) =>
    new WorkerHost({ driver, hooks: () => [], ledger: new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock), secrets: async () => ['hunter22'], clock, ...(sandbox ? { sandbox } : {}) });

  it('a driver step that fails with events of its own (StepFailed) keeps them, redacted, on the step error', async () => {
    const live = (id: string): LiveSession => ({
      id,
      step: async () => {
        throw new StepFailed('harness.gateway-unknown-operation: no such operation', [{ kind: 'model.call', source: 'harness', component: 'harness-claude', payload: { note: 'hunter22', inputTokens: 3 } }]);
      },
      save: async () => ({ id, worker: 'foreman', harnessType: 't', data: null }),
      close: async () => undefined,
    });
    const h = plainHost({ start: async (_s, id) => live(id), resume: async (_s, st) => live(st.id) });
    const err = await h.handle(step('s-1', message('go', 'dispatch_stage'))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StepFailed);
    expect((err as Error).message).toMatch(/^harness\.gateway-unknown-operation/);
    expect((err as StepFailed).events).toEqual([{ kind: 'model.call', source: 'harness', component: 'harness-claude', payload: { note: '[redacted]', inputTokens: 3 } }]);
  });

  it('caps the steps of one turn: the step past TURN_STEP_CAP fails with step.cap and the session is dropped', async () => {
    expect(TURN_STEP_CAP).toBe(64);
    const log: string[] = [];
    const h = plainHost(looping({ log }));
    await h.handle(step('s-1', message('go', 'dispatch_stage')));
    for (let i = 1; i < TURN_STEP_CAP; i++) expect(await h.handle(step('s-1', result))).toMatchObject({ kind: 'tool-call' });
    const err = await h.handle(step('s-1', result)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StepFailed);
    expect((err as Error).message).toMatch(/^step\.cap: session "s-1" took 64 steps in one turn/);
    expect(h.size).toBe(0);
    await new Promise((r) => setTimeout(r, 5));
    expect(log).toContain('close s-1 ends');
  });

  it('a new turn starts its own count of steps', async () => {
    let n = 0;
    const driver: SessionDriver = {
      start: async (_spec, id) => ({
        id,
        step: async (input) => {
          n += 1;
          return input.kind === 'tool-result' && n % 40 === 0
            ? { kind: 'turn-end', outcome: { text: '', toolCalls: 0, usage: { usd: 0, inputTokens: 0, outputTokens: 0 }, final: null }, state: { id, worker: 'foreman', harnessType: 't', data: null }, events: [] }
            : { kind: 'tool-call', call: { id: 'rt-1', name: 'dispatch_stage', args: {} }, events: [] };
        },
        save: async () => ({ id, worker: 'foreman', harnessType: 't', data: null }),
      }),
      resume: async () => { throw new Error('not used'); },
    };
    const h = plainHost(driver);
    // Two turns of 40 steps each: 80 steps in all, never more than 40 in one turn.
    for (let turn = 0; turn < 2; turn++) {
      let res = await h.handle(step('s-1', message('go', 'dispatch_stage')));
      while (res.kind === 'tool-call') res = await h.handle(step('s-1', result));
    }
    expect(n).toBe(80);
  });

  it('a failed step returns the events of the own tools that ran in it, redacted, with its error', async () => {
    const h = plainHost(looping({ own: true, fail: true }), { call: async (_s, c) => ({ id: c.id, ok: true, content: 'said hunter22' }) });
    const err = await h.handle(step('s-1', message('go'))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StepFailed);
    expect((err as StepFailed).message).toBe('harness.step-timeout: the agent went quiet');
    expect((err as StepFailed).events.map((e) => e.kind)).toEqual(['tool.call', 'tool.result']);
    expect(JSON.stringify((err as StepFailed).events)).not.toContain('hunter22');
    expect(h.size).toBe(0);
  });

  it('a refused step (no session, busy) fails with no events', async () => {
    const h = plainHost(looping());
    const err = await h.handle(step('s-1', result)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StepFailed);
    expect((err as StepFailed).message).toMatch(/^step\.no-session/);
    expect((err as StepFailed).events).toEqual([]);
  });

  it('a session it dropped is closed before the same session opens again (its config dir is not reset under a close)', async () => {
    const log: string[] = [];
    const h = plainHost(looping({ fail: true, closeMs: 20, log }));
    await expect(h.handle(step('s-1', message('go')))).rejects.toThrow(/harness\.step-timeout/);
    await expect(h.handle(step('s-1', message('again')))).rejects.toThrow(/harness\.step-timeout/);
    expect(log.slice(0, 4)).toEqual(['open s-1', 'close s-1 begins', 'close s-1 ends', 'open s-1']);
  });

  it('is busy while a step runs or a session waits for a runtime tool result, and idle otherwise', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: Script = { workers: { foreman: [[{ call: 'bash', args: { command: 'make' } }, { call: 'dispatch_stage', args: { stage: 'draft' } }, { say: 'built' }]] } };
    const h = host(script, () => [], { call: async (_s, c) => (await gate, { id: c.id, ok: true, content: 'ok' }) });
    expect(h.busy).toBe(false);
    const running = h.handle(step('s-1', message('go', 'dispatch_stage')));
    await new Promise((r) => setTimeout(r, 5));
    expect(h.busy).toBe(true);
    release();
    const paused = await running;
    expect(paused.kind).toBe('tool-call');
    expect(h.busy).toBe(true);
    const call = paused.kind === 'tool-call' ? paused.call : null;
    expect(await h.handle(step('s-1', { kind: 'tool-result', result: { id: call!.id, ok: true, content: 'ok' } }))).toMatchObject({ kind: 'turn-end' });
    expect(h.busy).toBe(false);
  });
});
