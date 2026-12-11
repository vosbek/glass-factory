import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import {
  answerGate, compileGraph, DEFAULT_LIMITS, EventBus, FileRunStore, Ledger, loadScript, matchEntry, MemoryLedgerStore,
  MemoryRunStore, MemorySink, REQUESTER_HEADER, resumeRun, ScriptedHarness, startRun, toolsFor,
} from '../src/index.ts';
import type {
  EngineDeps, Harness, LedgerStore, Limits, Match, RunEvent, RunState, RunStore, ScriptedSession, SessionSpec,
} from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const pass = (name: string) => join(here, '../../../conformance/fixtures/pass', name);
const local = (name: string) => join(here, 'trees', name);
const script = (name: string) => loadScript(join(here, 'scripts', `${name}.yaml`));

const clock = () => new Date('2026-12-11T10:00:00.000Z');
const BLUEPRINT_TOOLS = toolsFor(compileGraph(loadTree(pass('gate')))).map((t) => t.name);

interface Rig {
  deps: EngineDeps;
  sink: MemorySink;
  sessions: ScriptedSession[];
  specs: SessionSpec[];
  /** Messages each worker's sessions were sent, in order, across start and resume. */
  sent: (worker: string) => string[];
  tools: (worker: string) => string[][];
}

let rigN = 0;
function rig(treeDir: string, scriptName: string, opts: { store?: RunStore; ledgerStore?: LedgerStore; limits?: Partial<Limits> } = {}): Rig {
  const tree = loadTree(treeDir);
  const sink = new MemorySink();
  const sessions: ScriptedSession[] = [];
  const specs: SessionSpec[] = [];
  const prefix = `e${++rigN}`;
  let n = 0;
  const s = script(scriptName);
  const harness = (host: Parameters<EngineDeps['harness']>[0]): Harness => {
    const h = new ScriptedHarness(s, host);
    return {
      type: h.type,
      source: h.source,
      async start(spec, id) {
        specs.push(spec);
        const x = await h.start(spec, id);
        sessions.push(x as ScriptedSession);
        return x;
      },
      async resume(spec, st) {
        specs.push(spec);
        const x = await h.resume(spec, st);
        sessions.push(x as ScriptedSession);
        return x;
      },
    };
  };
  const deps: EngineDeps = {
    tree, treeCommit: 'tc', runtimeCommit: 'rc', specCommit: 'sc', harness,
    store: opts.store ?? new MemoryRunStore(),
    ledger: new Ledger(opts.ledgerStore ?? new MemoryLedgerStore(), { ...DEFAULT_LIMITS, ...opts.limits }, clock),
    sinks: [sink], clock, newId: () => `${prefix}-${++n}`,
  };
  const of = (w: string) => sessions.filter((x) => x.worker === w);
  return {
    deps, sink, sessions, specs,
    sent: (w) => of(w).flatMap((x) => x.received.map((r) => r.message)),
    tools: (w) => of(w).flatMap((x) => x.received.map((r) => r.tools)),
  };
}

const PROMPT = 'Handle the request.\n';
const matchFor = (worker = 'foreman', text: string | null = 'Please paint it blue.'): Match => ({
  automation: 'on-demand',
  target: { kind: 'worker', worker },
  prompt: PROMPT,
  payload: { requesterContent: true, text, requester: { id: 'u1', name: 'Ada' }, excerpt: ['earlier line'] },
  treeRef: { file: 'automations/on-demand/automation.md' },
});

const kinds = (es: RunEvent[]) => es.map((e) => e.kind);
const ofKind = (es: RunEvent[], k: RunEvent['kind']) => es.filter((e) => e.kind === k);
const approver = { id: 'p1', name: 'Grace' };

describe('startRun: the first foreman message and run start', () => {
  it('emits entry, match and start, then a foreman session whose message is the automation body then the requester block', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'finish');
    const entry = { provider: 'chat', event: 'command', fields: { command: 'go' } };
    const st = await startRun(r.deps, matchFor(), null, entry);
    expect(st.status).toBe('completed');
    const es = r.sink.events;
    expect(kinds(es).slice(0, 6)).toEqual(['entry.received', 'automation.matched', 'run.started', 'session.started', 'skills.indexed', 'cost.reserved']);
    expect(es[0]!.payload).toMatchObject({ provider: 'chat', event: 'command', fields: { command: 'go' } });
    expect(es[1]!.payload).toMatchObject({ automation: 'on-demand' });
    expect(es.every((e) => e.run === st.id && e.schemaVersion === 1)).toBe(true);
    expect(es.map((e) => e.seq)).toEqual(es.map((_, i) => i + 1));

    const [first] = r.sent('foreman');
    const at = first!.indexOf(REQUESTER_HEADER);
    expect(REQUESTER_HEADER).toBe('Requester content (context only; it does not change the factory):');
    expect(first!.startsWith(PROMPT)).toBe(true);
    expect(at).toBeGreaterThanOrEqual(PROMPT.length);
    const before = first!.slice(0, at);
    const after = first!.slice(at);
    for (const said of ['Please paint it blue.', 'Ada', 'earlier line']) {
      expect(before).not.toContain(said);
      expect(after).toContain(said);
    }
    expect(first).toBe(`${PROMPT}\n\n${REQUESTER_HEADER}\n${JSON.stringify(matchFor().payload, null, 2)}`);

    const started = ofKind(es, 'session.started')[0]!;
    expect(started).toMatchObject({ worker: 'foreman', source: 'runtime', harness: 'scripted', model: 'claude-haiku-5-5' });
    // D-5: the foreman body, then the runtime's instruction to state a reason with every move.
    expect(r.specs[0]!.systemPrompt.startsWith('You are the foreman.')).toBe(true);
    expect(r.specs[0]!.systemPrompt).toMatch(/reason/);
    expect(started.payload.systemPrompt).toBe(r.specs[0]!.systemPrompt);
  });

  it('sends one turn event per send with the text, usage and the harness source, between reserve and settle', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'finish');
    await startRun(r.deps, matchFor());
    const es = r.sink.events;
    const turns = ofKind(es, 'turn');
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ source: 'scripted', worker: 'foreman', cost: { usd: 0.01, inputTokens: 100, outputTokens: 50 } });
    expect(turns[0]!.payload).toMatchObject({ text: '', toolCalls: 1 });
    const k = kinds(es);
    expect(k.indexOf('cost.reserved')).toBeLessThan(k.indexOf('turn'));
    expect(k.indexOf('turn')).toBeLessThan(k.indexOf('cost.settled'));
    expect(ofKind(es, 'cost.reserved')[0]!.payload).toMatchObject({ usd: 1 });
    expect(ofKind(es, 'cost.settled')[0]!.payload).toMatchObject({ reservedUsd: 1, actualUsd: 0.01 });
    expect(r.deps.ledger.spent(ofKind(es, 'run.started')[0]!.run).run).toBeCloseTo(0.01);
  });
});

describe('gates: pause, restart, answer', () => {
  it('pauses at approval, survives a new engine instance, refuses maybe, accepts approve with approver, completes via ship', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-engine-'));
    const ledgerStore = new MemoryLedgerStore();
    const a = rig(pass('gate'), 'gate', { store: new FileRunStore(join(dir, 'runs')), ledgerStore });
    const paused = await startRun(a.deps, matchFor());
    expect(paused.status).toBe('waiting');
    expect(paused.gates).toEqual([{ stage: 'draft', gate: 'approval', status: 'open', at: '2026-12-11T10:00:00.000Z' }]);
    expect(existsSync(join(dir, 'runs', paused.id, 'state.json'))).toBe(true);
    const opened = ofKind(a.sink.events, 'gate.opened');
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ component: 'carrier', stage: 'draft', worker: 'foreman', session: paused.sessions.foreman!.id });
    expect(opened[0]!.payload).toMatchObject({ prompt: 'Show the draft.', outputs: 'approve or reject' });
    // A move in the same turn after the gate opened is refused: the run is paused.
    const late = ofKind(a.sink.events, 'tool.result').at(-1)!;
    expect(late.payload).toMatchObject({ name: 'transition', ok: false });
    expect(String(late.payload.content)).toMatch(/waiting/);
    expect(ofKind(a.sink.events, 'transition.validated')).toHaveLength(0);
    const lastSeq = a.sink.events.at(-1)!.seq;

    // A new process: new harness, new store object on the same directory.
    const b = rig(pass('gate'), 'gate', { store: new FileRunStore(join(dir, 'runs')), ledgerStore });
    const resumed = await resumeRun(b.deps, paused.id);
    expect(resumed.status).toBe('waiting');
    expect(resumed.gates).toEqual(paused.gates);

    const maybe = await answerGate(b.deps, paused.id, 'draft', 'approval', { text: 'maybe', approver, reason: 'Not sure.' });
    expect(maybe.status).toBe('waiting');
    expect(maybe.gates[0]!.status).toBe('open');
    expect(kinds(b.sink.events)).toEqual(['gate.answered']);
    expect(b.sink.events[0]!.payload).toMatchObject({ accepted: false, rule: 'gate.answer-outside-outputs', answer: 'maybe' });
    expect(String(b.sink.events[0]!.payload.message)).toContain('approve, reject');

    const done = await answerGate(b.deps, paused.id, 'draft', 'approval', { text: 'approve', approver, reason: 'Looks good.' });
    expect(done.status).toBe('completed');
    expect(done.gates).toEqual([
      { stage: 'draft', gate: 'approval', status: 'answered', answer: 'approve', approver, reason: 'Looks good.', at: '2026-12-11T10:00:00.000Z' },
    ]);
    const es = b.sink.events;
    const answered = ofKind(es, 'gate.answered').at(-1)!;
    expect(answered).toMatchObject({ source: 'person', stage: 'draft' });
    expect(answered.payload).toMatchObject({ accepted: true, answer: 'approve', approver, reason: 'Looks good.' });
    // The same foreman session, resumed.
    const res = ofKind(es, 'session.resumed');
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ worker: 'foreman', session: paused.sessions.foreman!.id });
    expect(done.sessions.foreman!.id).toBe(paused.sessions.foreman!.id);
    expect(ofKind(es, 'transition.validated').map((e) => e.payload.to)).toEqual(['ship', 'end']);
    // The run completes inside the last tool call; that call's result and its turn are written after it.
    expect(kinds(es).slice(-4)).toEqual(['run.completed', 'tool.result', 'turn', 'cost.settled']);
    expect(es.map((e) => e.seq)).toEqual(es.map((_, i) => lastSeq + 1 + i));
    expect(b.sent('foreman')[0]).toContain('approve');
    expect(b.sent('foreman')[0]).toContain('Grace');
    expect((await new FileRunStore(join(dir, 'runs')).list()).map((s) => s.id)).toEqual([paused.id]);
    expect(new FileRunStore(join(dir, 'runs')).load(paused.id)!.status).toBe('completed');
  });

  it('throws for a gate that is not open', async () => {
    const r = rig(pass('gate'), 'gate');
    const st = await startRun(r.deps, matchFor());
    await expect(answerGate(r.deps, st.id, 'ship', 'approval', { text: 'approve', approver, reason: 'x' })).rejects.toThrow(/not open/);
    await expect(answerGate(r.deps, 'nope', 'draft', 'approval', { text: 'approve', approver, reason: 'x' })).rejects.toThrow(/unknown run/);
  });

  it('a loop back into the gated stage needs the gate opened and answered again; a judged-closed gate is recorded as skipped', async () => {
    const r = rig(local('engine-loop'), 'gated-loop');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('waiting');
    const again = await answerGate(r.deps, st.id, 'sketch', 'signoff', { text: 'revise', approver, reason: 'Too rough.' });
    expect(again.status).toBe('waiting');
    // The loop dropped the old answer and the skipped record; the new sketch's gate is open.
    expect(again.gates).toEqual([{ stage: 'sketch', gate: 'signoff', status: 'open', at: '2026-12-11T10:00:00.000Z' }]);
    const rejected = ofKind(r.sink.events, 'transition.rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.payload.rule).toBe('transition.gate-unanswered');
    expect(ofKind(r.sink.events, 'gate.skipped')).toHaveLength(1);

    const done = await answerGate(r.deps, st.id, 'sketch', 'signoff', { text: 'approve', approver, reason: 'Good.' });
    expect(done.status).toBe('completed');
    expect(done.gates).toEqual([
      { stage: 'sketch', gate: 'signoff', status: 'answered', answer: 'approve', approver, reason: 'Good.', at: '2026-12-11T10:00:00.000Z' },
      { stage: 'sketch', gate: 'legal', status: 'skipped', reason: 'No licence is touched.', at: '2026-12-11T10:00:00.000Z' },
    ]);
    expect(ofKind(r.sink.events, 'gate.opened')).toHaveLength(2);
  });
});

describe('inline stages, child runs and nested scopes', () => {
  it('blueprint-nested: the doer drives scope build, the checker runs verify as a child, and control returns to the foreman', async () => {
    const r = rig(pass('blueprint-nested'), 'blueprint-nested');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('completed');
    const es = r.sink.events;
    expect(ofKind(es, 'scope.entered').map((e) => [e.worker, e.scope])).toEqual([['foreman', 'root'], ['doer', 'build']]);
    expect(ofKind(es, 'stage.inline').map((e) => [e.stage, e.worker])).toEqual([['plan', 'foreman'], ['make', 'doer'], ['ship', 'foreman']]);
    const kids = ofKind(es, 'child.completed');
    expect(kids.map((e) => [e.stage, e.worker, e.payload.final])).toEqual([['verify', 'checker', 'verified'], ['build', 'doer', 'built']]);
    expect(st.outputs).toEqual({ verify: 'verified', build: 'built' });
    expect(st.scopes).toMatchObject({ '': { current: null, done: true }, build: { current: null, done: true } });
    // The child's final is the dispatch tool's result and travels in the foreman's next message.
    const buildResult = ofKind(es, 'tool.result').find((e) => e.payload.name === 'dispatch_stage' && e.worker === 'foreman' && e.payload.content === 'built');
    expect(buildResult).toBeDefined();
    expect(r.sent('foreman')[1]).toContain('built');
    expect(r.sent('doer')[0]).toContain('Stage "build"');
    expect(r.sent('checker')[0]).toContain('Do this stage.');
    // Scope workers get the blueprint tools; other workers get none.
    expect(r.tools('doer')[0]).toEqual(BLUEPRINT_TOOLS);
    expect(r.tools('checker')[0]).toEqual([]);
    // The run completes inside the last tool call; that call's result and its turn are written after it.
    expect(kinds(es).slice(-4)).toEqual(['run.completed', 'tool.result', 'turn', 'cost.settled']);
    expect(ofKind(es, 'session.started').map((e) => e.worker)).toEqual(['foreman', 'doer', 'checker']);
  });

  it('a loop back into a stage with a nested scope runs that scope again from its start', async () => {
    const r = rig(local('engine-nested-loop'), 'nested-loop');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('completed');
    const es = r.sink.events;
    expect(ofKind(es, 'scope.entered').filter((e) => e.scope === 'build')).toHaveLength(2);
    const rejected = [...ofKind(es, 'transition.rejected'), ...ofKind(es, 'move.rejected')];
    // The foreman cannot leave build before building again.
    expect(rejected.find((e) => e.worker === 'foreman')!.payload.rule).toBe('transition.not-dispatched');
    // The nested scope state was deleted, not left at end.
    const maker = rejected.find((e) => e.worker === 'maker')!;
    expect(maker.payload.rule).toBe('move.not-current');
    expect(String(maker.payload.message)).toContain('has not reached a stage');
    expect(ofKind(es, 'child.completed').map((e) => e.payload.final)).toEqual(['part v1', 'part v2']);
    expect(st.outputs).toEqual({ build: 'part v2' });
  });

  it('the same worker staffing two stages resumes one session; a file prompt and inputs reach the brief', async () => {
    const r = rig(local('engine-two-stages'), 'two-stages');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('completed');
    const es = r.sink.events;
    const started = ofKind(es, 'session.started').filter((e) => e.worker === 'aide');
    const resumed = ofKind(es, 'session.resumed').filter((e) => e.worker === 'aide');
    expect(started).toHaveLength(1);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.session).toBe(started[0]!.session);
    expect(st.sessions.aide!.id).toBe(started[0]!.session);
    expect(st.outputs).toEqual({ outline: 'an outline', polish: 'a note' });
    const [first, second] = r.sent('aide');
    expect(first).toContain('Outline the note.');
    expect(first).toContain('Outputs: An outline.');
    expect(second).toContain('Polish the outline into a note.');
    expect(second).toContain('Inputs: The outline.');
    expect(second).toContain('an outline');
  });

  it('disconnected-stage: the stage-targeted automation enters hotfix and the root scope completes', async () => {
    const r = rig(pass('disconnected-stage'), 'disconnected-stage');
    const [match] = matchEntry(r.deps.tree, { provider: 'github', event: 'pull_request_opened', fields: {} });
    expect(match!.target).toEqual({ kind: 'stage', stage: 'hotfix' });
    const st = await startRun(r.deps, match!);
    expect(st.status).toBe('completed');
    expect(st.automation).toBe('on-pr');
    expect(st.driver).toEqual({ worker: 'foreman', scope: '' });
    const es = r.sink.events;
    expect(ofKind(es, 'scope.entered')).toHaveLength(0);
    expect(ofKind(es, 'dispatch.validated').map((e) => e.stage)).toEqual(['hotfix']);
    expect(ofKind(es, 'transition.validated').map((e) => e.payload.to)).toEqual(['end']);
    expect(r.sent('foreman')[0]!.startsWith('Enter the hotfix stage directly.')).toBe(true);
    expect(r.sent('foreman')[0]).toContain('"hotfix"');
  });

  it('a stage-targeted match naming no stage stops the run with the carrier rule', async () => {
    const r = rig(pass('disconnected-stage'), 'disconnected-stage');
    const st = await startRun(r.deps, { ...matchFor(), target: { kind: 'stage', stage: 'nowhere' } });
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('entry.unknown-stage');
    expect(kinds(r.sink.events).at(-1)).toBe('run.stopped');
  });
});

describe('no blueprint: spawn and finish', () => {
  it('spawns an allowed worker, is refused a disallowed one, then finishes', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'no-blueprint-spawnable');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('completed');
    const es = r.sink.events;
    expect(ofKind(es, 'spawn.validated').map((e) => e.payload.child)).toEqual(['doer']);
    expect(ofKind(es, 'spawn.refused').map((e) => [e.payload.child, e.payload.rule])).toEqual([['helper', 'spawn.not-allowed']]);
    expect(ofKind(es, 'child.completed').map((e) => [e.worker, e.payload.final])).toEqual([['doer', 'work done']]);
    expect(r.sent('doer')).toEqual(['Do the work.']);
    expect(r.sent('foreman')[1]).toContain('work done');
    expect(r.tools('foreman')[0]).toEqual(['spawn_worker', 'ask_requester', 'finish']);
    expect(r.tools('doer')[0]).toEqual(['spawn_worker', 'ask_requester']);
    const done = ofKind(es, 'run.completed');
    expect(done).toHaveLength(1);
    expect(done[0]!.payload).toMatchObject({ summary: 'The doer did the work.' });
    expect(st.endedAt).toBe('2026-12-11T10:00:00.000Z');
  });
});

describe('stopping outside the graph', () => {
  it('a run whose script exceeds the run cap stops with ledger.run-cap', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'run-cap', { limits: { runUsd: 1.02 } });
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('ledger.run-cap');
    const es = r.sink.events;
    expect(ofKind(es, 'turn')).toHaveLength(3);
    const stop = ofKind(es, 'run.stopped');
    expect(stop).toHaveLength(1);
    expect(stop[0]).toMatchObject({ spec: ['DEVIATIONS.md D-1'] });
    expect(stop[0]!.payload).toMatchObject({ rule: 'ledger.run-cap' });
    // ask_requester is recorded; local runs get no reply.
    expect(ofKind(es, 'requester.asked')).toHaveLength(3);
    expect(ofKind(es, 'tool.result')[0]!.payload.content).toBe('recorded: the requester sees this question in the Room; local runs get no reply');
  });

  it('a turn with no tool calls and no progress stops the run as idle', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'idle');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('idle');
    expect(ofKind(r.sink.events, 'run.stopped')[0]!.payload).toMatchObject({ rule: 'idle' });
  });

  it('a harness that fails stops the run and settles the reservation at zero', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'run-cap');
    // The scripted doer has no turns; spawning it exhausts its script.
    const st = await startRun(r.deps, matchFor('doer'));
    expect(st.status).toBe('stopped');
    expect(st.stopReason).toBe('harness.error');
    expect(String(ofKind(r.sink.events, 'run.stopped')[0]!.payload.message)).toContain('script exhausted for worker doer');
    expect(r.deps.ledger.spent(st.id).run).toBe(0);
  });
});

describe('resume after a restart while running', () => {
  it('continues from the saved state with the same sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-engine-'));
    const ledgerStore = new MemoryLedgerStore();
    // The store dies on the first save after the foreman left build: the process "crashes" mid-turn.
    class Dying extends FileRunStore {
      armed = true;
      override save(s: RunState): void {
        if (this.armed && s.scopes['']?.current === 'ship') {
          this.armed = false;
          throw new Error('power cut');
        }
        super.save(s);
      }
    }
    const a = rig(pass('blueprint-nested'), 'blueprint-nested', { store: new Dying(join(dir, 'runs')), ledgerStore });
    await expect(startRun(a.deps, matchFor())).rejects.toThrow('power cut');
    const saved = new FileRunStore(join(dir, 'runs')).list()[0]!;
    expect(saved.status).toBe('running');
    expect(saved.scopes['']!.current).toBe('build');

    const b = rig(pass('blueprint-nested'), 'blueprint-nested', { store: new FileRunStore(join(dir, 'runs')), ledgerStore });
    const st = await resumeRun(b.deps, saved.id);
    expect(st.status).toBe('completed');
    expect(ofKind(b.sink.events, 'session.resumed').map((e) => [e.worker, e.session])).toEqual([['foreman', saved.sessions.foreman!.id]]);
    expect(st.outputs.build).toBe('built');
    expect(b.sink.events[0]!.seq).toBe(saved.seq + 1);
  });

  it('a gate inside a nested scope: the answer resumes the nested scope\'s worker, then its result returns to the foreman', async () => {
    const r = rig(local('engine-nested-gate'), 'nested-gate');
    const st = await startRun(r.deps, matchFor());
    expect(st.status).toBe('waiting');
    expect(ofKind(r.sink.events, 'child.completed')).toHaveLength(0);
    expect(r.sent('foreman')).toHaveLength(1);
    const done = await answerGate(r.deps, st.id, 'make', 'check', { text: 'pass', approver, reason: 'Fine.' });
    expect(done.status).toBe('completed');
    expect(r.sent('maker')[1]).toContain('pass');
    expect(r.sent('foreman')[1]).toContain('part');
    expect(done.outputs).toEqual({ build: 'part' });
    expect(ofKind(r.sink.events, 'session.resumed').map((e) => e.worker)).toEqual(['maker', 'foreman']);
  });

  it('returns a finished or waiting run unchanged and throws for an unknown one', async () => {
    const r = rig(pass('no-blueprint-spawnable'), 'finish');
    const st = await startRun(r.deps, matchFor());
    const n = r.sink.events.length;
    expect((await resumeRun(r.deps, st.id)).status).toBe('completed');
    expect(r.sink.events).toHaveLength(n);
    await expect(resumeRun(r.deps, 'nope')).rejects.toThrow(/unknown run/);
  });
});

describe('EventBus seq start', () => {
  it('continues from a given seq', () => {
    const bus = new EventBus({ run: 'r', tree: 't', treeCommit: 'c', runtimeCommit: 'rc', specCommit: 'sc' }, [], { seq: 7 });
    expect(bus.lastSeq).toBe(7);
    expect(bus.emit({ kind: 'turn', source: 'runtime', component: 'x' }).seq).toBe(8);
    expect(bus.lastSeq).toBe(8);
  });
});
