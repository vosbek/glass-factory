import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { Carrier, compileGraph, FOREMAN_TOOLS, interpret, ROOT_SCOPE, toolsFor } from '../src/index.ts';
import type { EventInput, ForemanAction, RunState, ToolCall } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const pass = (name: string) => join(here, '../../../conformance/fixtures/pass', name);
const local = (name: string) => join(here, 'trees', name);

function carrierFor(dir: string) {
  const tree = loadTree(dir);
  const graph = compileGraph(tree);
  return { graph, carrier: new Carrier(tree, graph) };
}

function stateWith(over: Partial<RunState> = {}): RunState {
  return {
    id: 'r1', tree: 'acmecorp', treeCommit: 't', automation: 'a', mode: null, status: 'running',
    scopes: {}, gates: [], sessions: {}, outputs: {}, startedAt: '2026-12-11T10:00:00.000Z', ...over,
  };
}

let n = 0;
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: `c${++n}`, name, args });
const v = (edge: number, holds: boolean) => ({ edge, holds, reason: `edge ${edge} ${holds ? 'holds' : 'does not hold'}` });
const S52 = 'SPEC.md §5.2';
const S53 = 'SPEC.md §5.3';
const D5 = 'DEVIATIONS.md D-5';

type Out = ReturnType<typeof interpret>;
function refused(out: Out, rule: string, kind: EventInput['kind'], component: string, spec: string): string {
  expect(out.decision.ok).toBe(false);
  expect(out.action).toBeNull();
  if (out.decision.ok) return '';
  expect(out.decision.rule).toBe(rule);
  expect(out.decision.spec).toBe(spec);
  expect(out.events).toHaveLength(1);
  const e = out.events[0]!;
  expect(e).toMatchObject({ kind, component, source: 'runtime', spec: [spec] });
  expect(e.payload).toMatchObject({ rule, message: out.decision.message });
  return out.decision.message;
}
function accepted(out: Out, action: ForemanAction | null, kinds: EventInput['kind'][]): EventInput[] {
  expect(out.decision).toEqual({ ok: true });
  expect(out.action).toEqual(action);
  expect(out.events.map((e) => e.kind)).toEqual(kinds);
  return out.events;
}

describe('FOREMAN_TOOLS', () => {
  it('has exactly the eight tools, each requiring a reason and allowing nothing extra', () => {
    expect(FOREMAN_TOOLS.map((t) => t.name)).toEqual([
      'dispatch_stage', 'transition', 'enter_scope', 'judge_gate', 'open_gate', 'ask_requester', 'spawn_worker', 'finish',
    ]);
    for (const t of FOREMAN_TOOLS) {
      expect(t.description.length).toBeGreaterThan(0);
      const s = t.inputSchema as { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
      expect(s.type).toBe('object');
      expect(s.additionalProperties).toBe(false);
      expect(s.required).toContain('reason');
      expect(s.properties.reason).toMatchObject({ type: 'string', minLength: 1 });
      expect(Object.keys(s.properties).sort()).toEqual([...s.required].sort());
    }
  });

  it('declares each tool\'s fields', () => {
    const fields = Object.fromEntries(FOREMAN_TOOLS.map((t) => [t.name, (t.inputSchema as { required: string[] }).required]));
    expect(fields).toEqual({
      dispatch_stage: ['stage', 'reason'],
      transition: ['stage', 'verdicts', 'choice', 'reason'],
      enter_scope: ['scope', 'verdicts', 'choice', 'reason'],
      judge_gate: ['stage', 'gate', 'opens', 'reason'],
      open_gate: ['stage', 'gate', 'reason'],
      ask_requester: ['question', 'reason'],
      spawn_worker: ['worker', 'brief', 'reason'],
      finish: ['summary', 'reason'],
    });
    const t = FOREMAN_TOOLS.find((x) => x.name === 'transition')!.inputSchema as { properties: Record<string, Record<string, unknown>> };
    expect(t.properties.choice).toMatchObject({ type: 'integer' });
    expect(t.properties.verdicts).toMatchObject({
      type: 'array',
      items: { type: 'object', required: ['edge', 'holds', 'reason'], additionalProperties: false },
    });
  });

  it('toolsFor gives the blueprint moves with a blueprint and spawn/ask/finish without', () => {
    const names = (g: Parameters<typeof toolsFor>[0]) => toolsFor(g).map((t) => t.name);
    expect(names(carrierFor(pass('gate')).graph)).toEqual(['dispatch_stage', 'transition', 'enter_scope', 'judge_gate', 'open_gate', 'ask_requester']);
    expect(names(null)).toEqual(['spawn_worker', 'ask_requester', 'finish']);
  });
});

describe('interpret: the tool boundary', () => {
  const { carrier } = carrierFor(pass('gate'));
  const s = stateWith();

  it('refuses a call without a reason (D-5), whatever the tool', () => {
    for (const reason of [undefined, '', '   ', 7]) {
      const args: Record<string, unknown> = { stage: 'draft' };
      if (reason !== undefined) args.reason = reason;
      const msg = refused(interpret(call('dispatch_stage', args), carrier, s, 'foreman'), 'tool.reason-missing', 'move.rejected', 'foreman-tools', D5);
      expect(msg).toContain('reason');
    }
    refused(interpret(call('transition', { stage: 'draft', verdicts: [], choice: 0 }), carrier, s, 'foreman'), 'tool.reason-missing', 'move.rejected', 'foreman-tools', D5);
  });

  it('refuses an unknown tool', () => {
    const msg = refused(interpret(call('jump_to', { reason: 'r' }), carrier, s, 'foreman'), 'tool.unknown', 'move.rejected', 'foreman-tools', D5);
    expect(msg).toContain('jump_to');
  });

  it('refuses a tool the factory shape does not offer', () => {
    refused(interpret(call('finish', { summary: 'done', reason: 'r' }), carrier, s, 'foreman'), 'move.not-available', 'move.rejected', 'foreman-tools', S53);
    refused(interpret(call('spawn_worker', { worker: 'doer', brief: 'b', reason: 'r' }), carrier, s, 'foreman'), 'move.not-available', 'move.rejected', 'foreman-tools', S52);
    const nb = carrierFor(pass('no-blueprint-spawnable')).carrier;
    refused(interpret(call('dispatch_stage', { stage: 'draft', reason: 'r' }), nb, s, 'foreman'), 'move.not-available', 'move.rejected', 'foreman-tools', S53);
  });

  it('type-checks every argument and names the bad field', () => {
    const bad: Array<[string, Record<string, unknown>, string]> = [
      ['dispatch_stage', { reason: 'r' }, 'stage'],
      ['dispatch_stage', { stage: '', reason: 'r' }, 'stage'],
      ['dispatch_stage', { stage: 3, reason: 'r' }, 'stage'],
      ['dispatch_stage', { stage: 'draft', extra: 1, reason: 'r' }, 'extra'],
      ['transition', { stage: 'draft', verdicts: [], choice: 1.5, reason: 'r' }, 'choice'],
      ['transition', { stage: 'draft', verdicts: [], choice: '1', reason: 'r' }, 'choice'],
      ['transition', { stage: 'draft', verdicts: 'none', choice: 0, reason: 'r' }, 'verdicts'],
      ['transition', { stage: 'draft', verdicts: [{ edge: 0, holds: 'yes', reason: 'x' }], choice: 0, reason: 'r' }, 'verdicts[0].holds'],
      ['transition', { stage: 'draft', verdicts: [{ edge: 0, holds: 1, reason: 'x' }], choice: 0, reason: 'r' }, 'verdicts[0].holds'],
      ['transition', { stage: 'draft', verdicts: [v(0, false), { edge: 0.5, holds: true, reason: 'x' }], choice: 0, reason: 'r' }, 'verdicts[1].edge'],
      ['transition', { stage: 'draft', verdicts: [{ edge: 0, holds: true, reason: '' }], choice: 0, reason: 'r' }, 'verdicts[0].reason'],
      ['transition', { stage: 'draft', verdicts: [{ edge: 0, holds: true }], choice: 0, reason: 'r' }, 'verdicts[0].reason'],
      ['transition', { stage: 'draft', verdicts: [{ ...v(0, true), note: 'n' }], choice: 0, reason: 'r' }, 'verdicts[0].note'],
      ['transition', { stage: 'draft', verdicts: [null], choice: 0, reason: 'r' }, 'verdicts[0]'],
      ['judge_gate', { stage: 'draft', gate: 'approval', opens: 'true', reason: 'r' }, 'opens'],
      ['ask_requester', { question: ' ', reason: 'r' }, 'question'],
    ];
    for (const [tool, args, field] of bad) {
      const msg = refused(interpret(call(tool, args), carrier, s, 'foreman'), 'tool.bad-args', 'move.rejected', 'foreman-tools', D5);
      expect(msg).toContain(`"${field}"`);
    }
  });

  it('carries the stated reason on every event', () => {
    const out = interpret(call('dispatch_stage', { stage: 'nowhere', reason: 'try it' }), carrier, s, 'foreman');
    expect(out.events[0]!.payload).toMatchObject({ reason: 'try it', tool: 'dispatch_stage' });
  });
});

describe('interpret: blueprint moves', () => {
  const { carrier } = carrierFor(local('carrier-paths'));

  it('enter_scope: refuses a skipped start edge with the carrier message; accepts an ordered choice', () => {
    const out = interpret(call('enter_scope', { scope: '/', verdicts: [v(1, true)], choice: 1, reason: 'small' }), carrier, stateWith(), 'foreman');
    const msg = refused(out, 'transition.skipped-edge', 'move.rejected', 'carrier', S53);
    expect(msg).toContain('edge 0');
    const ok = interpret(call('enter_scope', { scope: '/', verdicts: [v(0, false), v(1, true)], choice: 1, reason: 'small' }), carrier, stateWith(), 'foreman');
    const [e] = accepted(ok, { kind: 'enter', scope: ROOT_SCOPE, stage: 'quick' }, ['scope.entered']);
    expect(e).toMatchObject({ component: 'carrier', spec: [S53], scope: 'root', payload: { reason: 'small', stage: 'quick', choice: 1 } });
  });

  it('enter_scope: "root" names the stage-opened scope when a stage is literally called root; "/" is always the root scope', () => {
    const nested = interpret(call('enter_scope', { scope: 'root', verdicts: [], choice: 0, reason: 'go in' }), carrier, stateWith(), 'foreman');
    accepted(nested, { kind: 'enter', scope: 'root', stage: 'inner' }, ['scope.entered']);
    const gate = carrierFor(pass('gate')).carrier;
    const top = interpret(call('enter_scope', { scope: 'root', verdicts: [], choice: 0, reason: 'begin' }), gate, stateWith(), 'foreman');
    accepted(top, { kind: 'enter', scope: ROOT_SCOPE, stage: 'draft' }, ['scope.entered']);
    refused(interpret(call('enter_scope', { scope: 'quick', verdicts: [], choice: 0, reason: 'r' }), carrier, stateWith(), 'foreman'), 'scope.unknown', 'move.rejected', 'carrier', S53);
  });

  it('dispatch_stage: checks against the stage\'s scope state', () => {
    const at = (current: string | null) => stateWith({ scopes: { [ROOT_SCOPE]: { scope: ROOT_SCOPE, current, done: false } } });
    const ok = interpret(call('dispatch_stage', { stage: 'quick', reason: 'it is small' }), carrier, at('quick'), 'foreman');
    const [e] = accepted(ok, { kind: 'dispatch', stage: 'quick' }, ['dispatch.validated']);
    expect(e).toMatchObject({ component: 'carrier', spec: [S53], stage: 'quick', scope: 'root', worker: 'foreman', payload: { reason: 'it is small' } });
    const msg = refused(interpret(call('dispatch_stage', { stage: 'triage', reason: 'r' }), carrier, at('quick'), 'foreman'), 'dispatch.not-current', 'move.rejected', 'carrier', S53);
    expect(msg).toContain('"quick"');
    // No state yet for the nested scope: only its start target may run.
    accepted(interpret(call('dispatch_stage', { stage: 'inner', reason: 'r' }), carrier, stateWith(), 'doer'), { kind: 'dispatch', stage: 'inner' }, ['dispatch.validated']);
    refused(interpret(call('dispatch_stage', { stage: 'ghost', reason: 'r' }), carrier, stateWith(), 'foreman'), 'stage.unknown', 'move.rejected', 'carrier', S53);
  });

  it('judge_gate / open_gate: opens in order, skips only a conditional gate', () => {
    const gates = (...g: RunState['gates']) => stateWith({ gates: g });
    const opened = interpret(call('open_gate', { stage: 'triage', gate: 'review', reason: 'triage done' }), carrier, gates(), 'foreman');
    const [e] = accepted(opened, { kind: 'gate-open', stage: 'triage', gate: 'review' }, ['gate.opened']);
    expect(e).toMatchObject({ component: 'carrier', spec: [S53], stage: 'triage', payload: { reason: 'triage done', gate: 'review', prompt: 'Show the triage.', outputs: 'approve, revise / reject' } });
    accepted(interpret(call('judge_gate', { stage: 'triage', gate: 'review', opens: true, reason: 'r' }), carrier, gates(), 'foreman'), { kind: 'gate-open', stage: 'triage', gate: 'review' }, ['gate.opened']);

    const msg = refused(interpret(call('open_gate', { stage: 'triage', gate: 'final', reason: 'r' }), carrier, gates(), 'foreman'), 'gate.order', 'move.rejected', 'carrier', S53);
    expect(msg).toContain('"review"');

    const answered = { stage: 'triage', gate: 'review', status: 'answered' as const, answer: 'approve' };
    const skip = interpret(call('judge_gate', { stage: 'triage', gate: 'security', opens: false, reason: 'no secrets touched' }), carrier, gates(answered), 'foreman');
    const [se] = accepted(skip, { kind: 'gate-skip', stage: 'triage', gate: 'security' }, ['gate.skipped']);
    expect(se).toMatchObject({ component: 'carrier', spec: [S53], payload: { reason: 'no secrets touched', gate: 'security', when: 'the change touches secrets' } });

    const u = refused(interpret(call('judge_gate', { stage: 'triage', gate: 'review', opens: false, reason: 'r' }), carrier, gates(), 'foreman'), 'gate.unconditional', 'move.rejected', 'carrier', S53);
    expect(u).toContain('always opens');

    // A skipped gate counts as resolved for order; a gate cannot be resolved twice or reopened while waiting.
    const skipped = { stage: 'triage', gate: 'security', status: 'skipped' as const };
    accepted(interpret(call('open_gate', { stage: 'triage', gate: 'final', reason: 'r' }), carrier, gates(answered, skipped), 'foreman'), { kind: 'gate-open', stage: 'triage', gate: 'final' }, ['gate.opened']);
    refused(interpret(call('judge_gate', { stage: 'triage', gate: 'security', opens: true, reason: 'r' }), carrier, gates(answered, skipped), 'foreman'), 'gate.order', 'move.rejected', 'carrier', S53);
    refused(interpret(call('open_gate', { stage: 'triage', gate: 'review', reason: 'r' }), carrier, gates({ stage: 'triage', gate: 'review', status: 'open' }), 'foreman'), 'gate.order', 'move.rejected', 'foreman-tools', S53);
    refused(interpret(call('open_gate', { stage: 'triage', gate: 'nope', reason: 'r' }), carrier, gates(), 'foreman'), 'gate.unknown', 'move.rejected', 'carrier', S53);
  });

  it('transition: a skipped edge is refused with the carrier message and emits transition.rejected', () => {
    const answered = stateWith({
      gates: [
        { stage: 'triage', gate: 'review', status: 'answered', answer: 'revise' },
        { stage: 'triage', gate: 'security', status: 'skipped' },
        { stage: 'triage', gate: 'final', status: 'answered', answer: 'go' },
      ],
    });
    const out = interpret(call('transition', { stage: 'triage', verdicts: [v(1, true)], choice: 1, reason: 'revise asked' }), carrier, answered, 'foreman');
    const msg = refused(out, 'transition.skipped-edge', 'transition.rejected', 'carrier', S53);
    expect(msg).toContain('edge 0');
    expect(out.events[0]!.payload).toMatchObject({ reason: 'revise asked', verdicts: [v(1, true)], choice: 1 });
  });

  it('transition: refused while a gate is unanswered; a skipped conditional gate does not block', () => {
    const only = stateWith({ gates: [{ stage: 'triage', gate: 'review', status: 'answered', answer: 'approve' }] });
    const msg = refused(interpret(call('transition', { stage: 'triage', verdicts: [v(0, true)], choice: 0, reason: 'r' }), carrier, only, 'foreman'), 'transition.gate-unanswered', 'transition.rejected', 'carrier', S53);
    expect(msg).toContain('"security"');
    const open = stateWith({ gates: [{ stage: 'triage', gate: 'review', status: 'open' }] });
    refused(interpret(call('transition', { stage: 'triage', verdicts: [v(0, true)], choice: 0, reason: 'r' }), carrier, open, 'foreman'), 'transition.gate-unanswered', 'transition.rejected', 'carrier', S53);
  });

  it('transition: accepted emits transition.judged (verdicts, choice, reason) then transition.validated', () => {
    const s = stateWith({
      gates: [
        { stage: 'triage', gate: 'review', status: 'answered', answer: 'revise' },
        { stage: 'triage', gate: 'security', status: 'skipped' },
        { stage: 'triage', gate: 'final', status: 'answered', answer: 'go' },
      ],
    });
    const verdicts = [v(0, false), v(1, true)];
    const out = interpret(call('transition', { stage: 'triage', verdicts, choice: 1, reason: 'review said revise' }), carrier, s, 'foreman');
    const [judged, validated] = accepted(out, { kind: 'transition', stage: 'triage', to: 'quick' }, ['transition.judged', 'transition.validated']);
    expect(judged).toMatchObject({ stage: 'triage', scope: 'root', spec: [S53], payload: { verdicts, choice: 1, reason: 'review said revise' } });
    expect(validated).toMatchObject({ component: 'carrier', spec: [S53], stage: 'triage', payload: { reason: 'review said revise', choice: 1, to: 'quick' } });
    // Gates of another stage, or of another name, are not answers for this one.
    const elsewhere = stateWith({ gates: [{ stage: 'quick', gate: 'review', status: 'answered', answer: 'approve' }] });
    refused(interpret(call('transition', { stage: 'triage', verdicts: [v(0, true)], choice: 0, reason: 'r' }), carrier, elsewhere, 'foreman'), 'transition.gate-unanswered', 'transition.rejected', 'carrier', S53);
    // A transition to end.
    accepted(interpret(call('transition', { stage: 'quick', verdicts: [], choice: 0, reason: 'fixed' }), carrier, stateWith(), 'foreman'), { kind: 'transition', stage: 'quick', to: 'end' }, ['transition.judged', 'transition.validated']);
  });

  it('ask_requester is always allowed', () => {
    const out = interpret(call('ask_requester', { question: 'Which repo?', reason: 'unclear target' }), carrier, stateWith(), 'foreman');
    const [e] = accepted(out, { kind: 'ask-requester', question: 'Which repo?' }, ['requester.asked']);
    expect(e).toMatchObject({ component: 'foreman-tools', payload: { reason: 'unclear target', question: 'Which repo?' } });
  });
});

describe('interpret: no blueprint', () => {
  const { carrier } = carrierFor(pass('no-blueprint-spawnable'));

  it('spawn_worker: validated against spawnableBy with the caller as parent', () => {
    const ok = interpret(call('spawn_worker', { worker: 'doer', brief: 'Do it.', reason: 'needs doing' }), carrier, stateWith(), 'foreman');
    const [e] = accepted(ok, { kind: 'spawn', worker: 'doer', brief: 'Do it.' }, ['spawn.validated']);
    expect(e).toMatchObject({ component: 'carrier', spec: [S52], worker: 'foreman', payload: { reason: 'needs doing', parent: 'foreman', child: 'doer' } });
    const out = interpret(call('spawn_worker', { worker: 'helper', brief: 'Help.', reason: 'r' }), carrier, stateWith(), 'foreman');
    const msg = refused(out, 'spawn.not-allowed', 'spawn.refused', 'carrier', S52);
    expect(msg).toContain('spawnableBy is []');
    refused(interpret(call('spawn_worker', { worker: 'doer', brief: 'b', reason: 'r' }), carrier, stateWith(), 'doer'), 'spawn.not-allowed', 'spawn.refused', 'carrier', S52);
  });

  it('finish returns the action and no event', () => {
    const out = interpret(call('finish', { summary: 'All done.', reason: 'work complete' }), carrier, stateWith(), 'foreman');
    accepted(out, { kind: 'finish', summary: 'All done.' }, []);
  });
});
