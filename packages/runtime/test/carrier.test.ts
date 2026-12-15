import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { Carrier, compileGraph, gateAlternatives, ROOT_SCOPE, type Decision, type Verdict } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const pass = (name: string) => join(here, '../../../conformance/fixtures/pass', name);
const local = (name: string) => join(here, 'trees', name);

function carrierFor(dir: string) {
  const tree = loadTree(dir);
  const graph = compileGraph(tree);
  return { tree, graph, carrier: new Carrier(tree, graph) };
}

const OK: Decision = { ok: true };
const refused = (d: Decision, rule: string, spec: string) => {
  expect(d.ok).toBe(false);
  if (d.ok) return '';
  expect(d.rule).toBe(rule);
  expect(d.spec).toBe(spec);
  expect(d.message.length).toBeGreaterThan(0);
  return d.message;
};
const v = (edge: number, holds: boolean): Verdict => ({ edge, holds, reason: `edge ${edge} ${holds ? 'holds' : 'does not hold'}` });
const S53 = 'SPEC.md §5.3';
const S52 = 'SPEC.md §5.2';
const S54 = 'SPEC.md §5.4';

describe('compileGraph', () => {
  it('returns null without a blueprint', () => {
    expect(compileGraph(loadTree(pass('no-blueprint-spawnable')))).toBeNull();
    expect(compileGraph(loadTree(pass('tiny')))).toBeNull();
  });

  it('compiles the root scope, leaf stages, edges and gates', () => {
    const g = compileGraph(loadTree(pass('gate')))!;
    const root = g.scopes.get(ROOT_SCOPE)!;
    expect(root).toMatchObject({ key: ROOT_SCOPE, name: 'root', worker: 'foreman', start: [{ to: 'draft', when: null }], stages: ['draft', 'ship'] });
    const draft = g.stages.get('draft')!;
    expect(draft).toEqual({
      name: 'draft',
      scope: ROOT_SCOPE,
      worker: 'foreman',
      prompt: { text: 'Draft the change.' },
      inputs: null,
      outputs: null,
      gates: [{ name: 'approval', prompt: 'Show the draft.', outputs: 'approve or reject', when: null }],
      to: [
        { to: 'ship', when: 'the approval gate answered approve' },
        { to: 'end', when: 'the approval gate answered reject' },
      ],
      childScope: null,
    });
    expect(g.stages.get('ship')!.to).toEqual([{ to: 'end', when: null }]);
  });

  it('a nested scope is named after its stage and carries its worker and stages', () => {
    const g = compileGraph(loadTree(pass('blueprint-nested')))!;
    expect([...g.scopes.keys()]).toEqual([ROOT_SCOPE, 'build']);
    expect(g.scopes.get('build')).toMatchObject({ key: 'build', name: 'build', worker: 'doer', start: [{ to: 'make', when: null }], stages: ['make', 'verify'] });
    expect(g.stages.get('build')).toMatchObject({ scope: ROOT_SCOPE, worker: 'doer', childScope: 'build', prompt: null, to: [{ to: 'ship', when: null }] });
    expect(g.stages.get('make')).toMatchObject({ scope: 'build', childScope: null });
    expect(g.stages.get('verify')).toMatchObject({ scope: 'build', worker: 'checker' });
  });

  it('a nested stage literally named root does not collide with the root scope', () => {
    const g = compileGraph(loadTree(local('carrier-paths')))!;
    expect(g.scopes.get(ROOT_SCOPE)).toMatchObject({ name: 'root', worker: 'foreman', stages: ['triage', 'quick', 'root'] });
    expect(g.scopes.get('root')).toMatchObject({ key: 'root', name: 'root', worker: 'doer', stages: ['inner'] });
    expect(g.stages.get('root')).toMatchObject({ scope: ROOT_SCOPE, childScope: 'root' });
    expect(g.stages.get('inner')).toMatchObject({ scope: 'root', prompt: { file: 'stages/inner.md' }, inputs: 'The triage notes.', outputs: 'A patch.' });
    expect(g.stages.get('triage')!.gates.map((x) => [x.name, x.when])).toEqual([
      ['review', null],
      ['security', 'the change touches secrets'],
      ['final', null],
    ]);
  });
});

describe('Carrier.validateTransition — ordered edges (SPEC.md §5.3)', () => {
  const { carrier } = carrierFor(local('carrier-paths'));
  const answered = { review: 'approve', security: 'signed', final: 'go' };

  it('choosing edge 1 with edge 0 judged false is accepted', () => {
    expect(carrier.validateTransition('triage', [v(0, false), v(1, true)], 1, answered)).toEqual(OK);
  });

  it('choosing edge 1 with edge 0 unjudged is refused, naming edge 0', () => {
    const m = refused(carrier.validateTransition('triage', [v(1, true)], 1, answered), 'transition.skipped-edge', S53);
    expect(m).toMatch(/edge 0/);
    expect(m).toMatch(/root/);
  });

  it('choosing edge 2 needs edges 0 and 1 judged false', () => {
    expect(carrier.validateTransition('triage', [v(0, false), v(1, false), v(2, true)], 2, answered)).toEqual(OK);
    const m = refused(carrier.validateTransition('triage', [v(0, false), v(2, true)], 2, answered), 'transition.skipped-edge', S53);
    expect(m).toMatch(/edge 1/);
  });

  it('an earlier edge judged to hold cannot be skipped', () => {
    const m = refused(carrier.validateTransition('triage', [v(0, true), v(1, true)], 1, answered), 'transition.skipped-edge', S53);
    expect(m).toMatch(/edge 0/);
  });

  it('the chosen edge must be judged to hold', () => {
    refused(carrier.validateTransition('triage', [], 0, answered), 'transition.skipped-edge', S53);
    refused(carrier.validateTransition('triage', [v(0, false)], 0, answered), 'transition.skipped-edge', S53);
    expect(carrier.validateTransition('triage', [v(0, true)], 0, answered)).toEqual(OK);
  });

  it('conflicting verdicts for one edge do not count as a judgement', () => {
    refused(carrier.validateTransition('triage', [v(0, false), v(0, true), v(1, true)], 1, answered), 'transition.skipped-edge', S53);
  });

  it('an unconditional single edge needs no verdict', () => {
    expect(carrier.validateTransition('quick', [], 0, {})).toEqual(OK);
  });

  it('a choice outside the edge list is refused', () => {
    refused(carrier.validateTransition('quick', [], 1, {}), 'transition.no-such-edge', S53);
    refused(carrier.validateTransition('triage', [], 3, answered), 'transition.no-such-edge', S53);
    refused(carrier.validateTransition('triage', [], -1, answered), 'transition.no-such-edge', S53);
  });

  it('an unknown stage is refused', () => {
    refused(carrier.validateTransition('nowhere', [], 0, {}), 'stage.unknown', S53);
  });
});

describe('Carrier.validateTransition — gates must be answered (SPEC.md §5.3)', () => {
  const { carrier } = carrierFor(pass('gate'));

  it('leaving a stage with its gate unanswered is refused', () => {
    const m = refused(carrier.validateTransition('draft', [v(0, true)], 0, {}), 'transition.gate-unanswered', S53);
    expect(m).toMatch(/approval/);
    refused(carrier.validateTransition('draft', [v(0, true)], 0, { approval: '  ' }), 'transition.gate-unanswered', S53);
  });

  it('leaving with the gate answered is accepted', () => {
    expect(carrier.validateTransition('draft', [v(0, true)], 0, { approval: 'approve' })).toEqual(OK);
    expect(carrier.validateTransition('draft', [v(0, false), v(1, true)], 1, { approval: 'reject' })).toEqual(OK);
  });

  it('a conditional gate judged not to open need not be answered; an unconditional one always must', () => {
    const paths = carrierFor(local('carrier-paths')).carrier;
    const edge0 = [v(0, true)];
    refused(paths.validateTransition('triage', edge0, 0, { review: 'approve', final: 'go' }), 'transition.gate-unanswered', S53);
    expect(paths.validateTransition('triage', edge0, 0, { review: 'approve', final: 'go' }, ['security'])).toEqual(OK);
    const m = refused(paths.validateTransition('triage', edge0, 0, { review: 'approve' }, ['security', 'final']), 'transition.gate-unanswered', S53);
    expect(m).toMatch(/final/);
  });
});

describe('Carrier.validateEnter — start edges are ordered too (SPEC.md §5.3)', () => {
  const { carrier } = carrierFor(local('carrier-paths'));

  it('applies the ordered-edge rule to start.to', () => {
    expect(carrier.validateEnter(ROOT_SCOPE, [v(0, true)], 0)).toEqual(OK);
    expect(carrier.validateEnter(ROOT_SCOPE, [v(0, false), v(1, true)], 1)).toEqual(OK);
    const m = refused(carrier.validateEnter(ROOT_SCOPE, [v(1, true)], 1), 'transition.skipped-edge', S53);
    expect(m).toMatch(/edge 0/);
    refused(carrier.validateEnter(ROOT_SCOPE, [], 2), 'transition.no-such-edge', S53);
  });

  it('a nested scope with an unconditional start needs no verdict; root and a stage named root are distinct', () => {
    expect(carrier.validateEnter('root', [], 0)).toEqual(OK);
    refused(carrier.validateEnter(ROOT_SCOPE, [], 0), 'transition.skipped-edge', S53);
  });

  it('an unknown scope is refused', () => {
    refused(carrier.validateEnter('quick', [], 0), 'scope.unknown', S53);
  });
});

describe('Carrier.validateGateOpen — gates open in declared order (SPEC.md §5.3)', () => {
  const { carrier } = carrierFor(local('carrier-paths'));

  it('the first gate may open with nothing resolved', () => {
    expect(carrier.validateGateOpen('triage', 'review', [])).toEqual(OK);
  });

  it('a later gate needs every earlier gate resolved', () => {
    const m = refused(carrier.validateGateOpen('triage', 'final', ['review']), 'gate.order', S53);
    expect(m).toMatch(/security/);
    refused(carrier.validateGateOpen('triage', 'security', []), 'gate.order', S53);
    expect(carrier.validateGateOpen('triage', 'security', ['review'])).toEqual(OK);
    expect(carrier.validateGateOpen('triage', 'final', ['review', 'security'])).toEqual(OK);
  });

  it('a gate already resolved cannot open again', () => {
    refused(carrier.validateGateOpen('triage', 'review', ['review']), 'gate.order', S53);
  });

  it('an unknown gate or stage is refused', () => {
    refused(carrier.validateGateOpen('triage', 'nope', []), 'gate.unknown', S53);
    refused(carrier.validateGateOpen('quick', 'review', []), 'gate.unknown', S53);
    refused(carrier.validateGateOpen('nowhere', 'review', []), 'stage.unknown', S53);
  });
});

describe('Carrier.validateGateSkip — only a conditional gate may not open (SPEC.md §5.3)', () => {
  const { carrier } = carrierFor(local('carrier-paths'));

  it('a gate with `when` may be judged not to open, in order', () => {
    expect(carrier.validateGateSkip('triage', 'security', ['review'])).toEqual(OK);
    refused(carrier.validateGateSkip('triage', 'security', []), 'gate.order', S53);
    refused(carrier.validateGateSkip('triage', 'security', ['review', 'security']), 'gate.order', S53);
  });

  it('a gate without `when` always opens', () => {
    expect(refused(carrier.validateGateSkip('triage', 'review', []), 'gate.unconditional', S53)).toMatch(/always opens/);
  });

  it('an unknown gate, stage or a missing blueprint is refused', () => {
    refused(carrier.validateGateSkip('triage', 'nope', []), 'gate.unknown', S53);
    refused(carrier.validateGateSkip('nowhere', 'review', []), 'stage.unknown', S53);
    refused(carrierFor(pass('tiny')).carrier.validateGateSkip('triage', 'review', []), 'blueprint.absent', S53);
  });
});

describe('gate order survives integer-like gate names (SPEC.md §5.3 ordered pause points)', () => {
  const { graph, carrier } = carrierFor(local('carrier-gate-order'));

  it('the graph keeps declared order, not JavaScript key order', () => {
    expect(graph!.stages.get('draft')!.gates.map((g) => g.name)).toEqual(['review', '1']);
    expect(graph!.stages.get('pack')!.gates.map((g) => g.name)).toEqual(['check', '2']);
  });

  it('opening the integer-named gate first is refused; the first declared gate is accepted', () => {
    expect(refused(carrier.validateGateOpen('draft', '1', []), 'gate.order', S53)).toMatch(/review/);
    expect(carrier.validateGateOpen('draft', 'review', [])).toEqual(OK);
    expect(carrier.validateGateOpen('draft', '1', ['review'])).toEqual(OK);
  });

  it('the same holds in a nested scope', () => {
    refused(carrier.validateGateOpen('pack', '2', []), 'gate.order', S53);
    expect(carrier.validateGateOpen('pack', 'check', [])).toEqual(OK);
  });
});

describe('Carrier.validateGateAnswer — answers satisfy outputs (SPEC.md §5.3)', () => {
  const gate = carrierFor(pass('gate')).carrier;
  const paths = carrierFor(local('carrier-paths')).carrier;

  it('an answer maybe to "approve or reject" is refused, listing approve, reject', () => {
    const m = refused(gate.validateGateAnswer('draft', 'approval', 'maybe'), 'gate.answer-outside-outputs', S53);
    expect(m).toContain('approve, reject');
  });

  it('the first word is matched case-insensitively', () => {
    expect(gate.validateGateAnswer('draft', 'approval', 'approve')).toEqual(OK);
    expect(gate.validateGateAnswer('draft', 'approval', 'Approve. Looks fine to me')).toEqual(OK);
    expect(gate.validateGateAnswer('draft', 'approval', '  REJECT, the tests fail')).toEqual(OK);
    refused(gate.validateGateAnswer('draft', 'approval', 'approved'), 'gate.answer-outside-outputs', S53);
    refused(gate.validateGateAnswer('draft', 'approval', 'yes approve'), 'gate.answer-outside-outputs', S53);
  });

  it('splits outputs on commas, slashes and " or "', () => {
    for (const a of ['approve', 'revise', 'reject']) expect(paths.validateGateAnswer('triage', 'review', a)).toEqual(OK);
    expect(refused(paths.validateGateAnswer('triage', 'review', 'hold'), 'gate.answer-outside-outputs', S53)).toContain('approve, revise, reject');
    expect(paths.validateGateAnswer('triage', 'final', 'hold')).toEqual(OK);
  });

  it('outputs that do not split into two alternatives accept any non-empty answer', () => {
    expect(paths.validateGateAnswer('triage', 'security', 'signed by the lead')).toEqual(OK);
    refused(paths.validateGateAnswer('triage', 'security', '   '), 'gate.answer-outside-outputs', S53);
  });

  it('prose outputs: alternatives come from inside parentheses or after a colon; a two-part comma phrase is free prose (D-15)', () => {
    expect(gateAlternatives('A decision (approve/reject) and a reason')).toEqual(['approve', 'reject']);
    expect(gateAlternatives('Decision: approve or reject')).toEqual(['approve', 'reject']);
    expect(gateAlternatives('Feedback, if any')).toEqual([]);
    expect(gateAlternatives('approve or reject')).toEqual(['approve', 'reject']);
    expect(gateAlternatives('approve, revise / reject')).toEqual(['approve', 'revise', 'reject']);
    expect(gateAlternatives('approve, revise, reject')).toEqual(['approve', 'revise', 'reject']);
    expect(gateAlternatives('ship it or hold')).toEqual(['ship it', 'hold']);
    expect(gateAlternatives('a or or b')).toEqual(['a', 'or b']);
    expect(gateAlternatives('x (a (approve/reject) y')).toEqual(['approve', 'reject']);
    // An alternative longer than two words is not a clean alternative: free prose.
    expect(gateAlternatives('send it back for more work or ship')).toEqual([]);
    expect(gateAlternatives('a sign-off note')).toEqual([]);
  });

  it('prose outputs are answered naturally: "approve" passes "A decision (approve/reject) ..." and "Decision: ...", any feedback passes "Feedback, if any"', () => {
    const prose = carrierFor(local('carrier-prose-gates')).carrier;
    for (const g of ['verdict', 'decision']) {
      expect(prose.validateGateAnswer('draft', g, 'approve')).toEqual(OK);
      expect(prose.validateGateAnswer('draft', g, 'Reject: the tests fail')).toEqual(OK);
      expect(refused(prose.validateGateAnswer('draft', g, 'maybe'), 'gate.answer-outside-outputs', S53)).toContain('approve, reject');
    }
    expect(prose.validateGateAnswer('draft', 'notes', 'Rename the second heading.')).toEqual(OK);
    refused(prose.validateGateAnswer('draft', 'notes', ' '), 'gate.answer-outside-outputs', S53);
  });

  it('an unknown gate is refused', () => {
    refused(gate.validateGateAnswer('draft', 'nope', 'approve'), 'gate.unknown', S53);
  });
});

describe('Carrier.validateDispatch — only the current stage (SPEC.md §5.3)', () => {
  const { carrier } = carrierFor(pass('blueprint-nested'));

  it('with no current stage, only a start target of the scope may be dispatched', () => {
    expect(carrier.validateDispatch('plan', { scope: ROOT_SCOPE, current: null, done: false })).toEqual(OK);
    refused(carrier.validateDispatch('ship', { scope: ROOT_SCOPE, current: null, done: false }), 'dispatch.not-current', S53);
    expect(carrier.validateDispatch('make', { scope: 'build', current: null, done: false })).toEqual(OK);
    refused(carrier.validateDispatch('verify', { scope: 'build', current: null, done: false }), 'dispatch.not-current', S53);
  });

  it('with a current stage, only that stage may be dispatched', () => {
    expect(carrier.validateDispatch('ship', { scope: ROOT_SCOPE, current: 'ship', done: false })).toEqual(OK);
    const m = refused(carrier.validateDispatch('plan', { scope: ROOT_SCOPE, current: 'ship', done: false }), 'dispatch.not-current', S53);
    expect(m).toMatch(/ship/);
  });

  it('a stage of another scope, or of a finished scope, is refused', () => {
    refused(carrier.validateDispatch('make', { scope: ROOT_SCOPE, current: 'make', done: false }), 'dispatch.not-current', S53);
    refused(carrier.validateDispatch('ship', { scope: ROOT_SCOPE, current: 'ship', done: true }), 'dispatch.not-current', S53);
    refused(carrier.validateDispatch('nowhere', { scope: ROOT_SCOPE, current: null, done: false }), 'stage.unknown', S53);
  });

  it('a stage-targeted run sets current to a disconnected stage, which may then be dispatched', () => {
    const d = carrierFor(pass('disconnected-stage')).carrier;
    expect(d.validateDispatch('hotfix', { scope: ROOT_SCOPE, current: 'hotfix', done: false })).toEqual(OK);
    refused(d.validateDispatch('hotfix', { scope: ROOT_SCOPE, current: null, done: false }), 'dispatch.not-current', S53);
  });
});

describe('Carrier.validateStageEntry', () => {
  it('entering a disconnected stage is allowed', () => {
    expect(carrierFor(pass('disconnected-stage')).carrier.validateStageEntry('hotfix')).toEqual(OK);
  });
  it('entering a nested stage is allowed', () => {
    expect(carrierFor(pass('blueprint-nested')).carrier.validateStageEntry('verify')).toEqual(OK);
  });
  it('an unknown stage is refused', () => {
    refused(carrierFor(pass('disconnected-stage')).carrier.validateStageEntry('nowhere'), 'entry.unknown-stage', S54);
    refused(carrierFor(pass('no-blueprint-spawnable')).carrier.validateStageEntry('hotfix'), 'entry.unknown-stage', S54);
  });
});

describe('Carrier.validateSpawn (SPEC.md §5.2)', () => {
  it('no blueprint: an explicit list is an exact allowlist; [] allows nobody; omitted allows only the foreman', () => {
    const c = carrierFor(pass('no-blueprint-spawnable')).carrier;
    expect(c.validateSpawn('foreman', 'doer')).toEqual(OK);
    refused(c.validateSpawn('helper', 'doer'), 'spawn.not-allowed', S52);
    refused(c.validateSpawn('foreman', 'helper'), 'spawn.not-allowed', S52);
    refused(c.validateSpawn('doer', 'helper'), 'spawn.not-allowed', S52);
    refused(c.validateSpawn('doer', 'foreman'), 'spawn.not-allowed', S52);
    expect(c.validateSpawn('foreman', 'foreman')).toEqual(OK);
  });

  it('an allowlist without the foreman refuses the foreman', () => {
    const c = carrierFor(local('carrier-spawn')).carrier;
    expect(c.validateSpawn('aide', 'lead')).toEqual(OK);
    const m = refused(c.validateSpawn('foreman', 'lead'), 'spawn.not-allowed', S52);
    expect(m).toMatch(/aide/);
    expect(c.validateSpawn('foreman', 'aide')).toEqual(OK);
    refused(c.validateSpawn('lead', 'aide'), 'spawn.not-allowed', S52);
  });

  it('an unknown worker is refused', () => {
    const c = carrierFor(pass('no-blueprint-spawnable')).carrier;
    refused(c.validateSpawn('foreman', 'ghost'), 'spawn.unknown-worker', S52);
    refused(c.validateSpawn('ghost', 'doer'), 'spawn.unknown-worker', S52);
  });

  it('with a blueprint, only the graph decides: a scope worker spawns its different-worker stages', () => {
    const c = carrierFor(pass('blueprint-nested')).carrier;
    expect(c.validateSpawn('foreman', 'doer')).toEqual(OK);
    expect(c.validateSpawn('doer', 'checker')).toEqual(OK);
    refused(c.validateSpawn('foreman', 'checker'), 'spawn.blueprint-defines', S52);
    refused(c.validateSpawn('checker', 'doer'), 'spawn.blueprint-defines', S52);
    refused(c.validateSpawn('foreman', 'foreman'), 'spawn.blueprint-defines', S52);
  });

  it('with a blueprint, an inline-only factory spawns nothing', () => {
    refused(carrierFor(pass('gate')).carrier.validateSpawn('foreman', 'doer'), 'spawn.blueprint-defines', S52);
  });
});

describe('blueprint moves on a factory without a blueprint', () => {
  it('are refused', () => {
    const c = carrierFor(pass('no-blueprint-spawnable')).carrier;
    refused(c.validateEnter(ROOT_SCOPE, [], 0), 'blueprint.absent', S53);
    refused(c.validateDispatch('x', { scope: ROOT_SCOPE, current: null, done: false }), 'blueprint.absent', S53);
    refused(c.validateTransition('x', [], 0, {}), 'blueprint.absent', S53);
    refused(c.validateGateOpen('x', 'g', []), 'blueprint.absent', S53);
    refused(c.validateGateAnswer('x', 'g', 'a'), 'blueprint.absent', S53);
  });
});

describe('gateAlternatives — linear-time on hostile outputs (CodeQL js/polynomial-redos)', () => {
  it('parses a 100k-char run of spaces and "!" in under 1 s', () => {
    for (const unit of [' ', '!', ' !', '( ', '(']) {
      const hostile = `a${unit.repeat(100_000 / unit.length)}`;
      const start = performance.now();
      gateAlternatives(hostile);
      gateAlternatives(`${hostile} or ${hostile}`);
      // 1 s, not 100 ms: shared CI runners took over 100 ms, and a quadratic regex at 100k characters takes many seconds.
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
