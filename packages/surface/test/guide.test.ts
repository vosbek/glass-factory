import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@glass-factory/runtime';
import { EXAMPLE_ORDER, GUIDED_REVIEW, guideFor, LINK_NOTES, PACKAGE_TITLES, PRIVATE_CLASSES, RELATED, resolveSymbol, RULE_TITLES, WALKTHROUGH_RULES } from '../src/index.ts';
import type { GraphLike } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..');
const spec = JSON.parse(readFileSync(path.join(ROOT, 'architecture', 'spec.graph.json'), 'utf8')) as GraphLike;
const runtime = JSON.parse(readFileSync(path.join(ROOT, 'architecture', 'runtime.graph.json'), 'utf8')) as GraphLike;
const events: RunEvent[] = readFileSync(path.join(here, 'fixtures', 'gate-demo.events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l) as RunEvent);
const specIds = new Set(spec.nodes.map((n) => n.id));
const runtimeNodes = new Map(runtime.nodes.map((n) => [n.id, n]));

/** Why a curated `Class.member` or `name` symbol does not hold in the committed graph and the source, or null. */
function symbolProblem(symbol: string): string | null {
  const r = resolveSymbol(symbol, runtime);
  if (!r) return `${symbol}: resolves to no node`;
  const [cls, member] = symbol.split('.') as [string, string | undefined];
  const node = runtimeNodes.get(r.node);
  if (!node?.source?.file) return `${symbol}: ${r.node} has no source file`;
  if (r.node.startsWith('rt:module:')) {
    if (PRIVATE_CLASSES[cls] !== r.node) return `${symbol}: resolves to a module, but ${cls} is not in PRIVATE_CLASSES`;
  } else if (!r.node.startsWith('rt:symbol:')) return `${symbol}: ${r.node} is not an rt:symbol node`;
  if (member === undefined) return null;
  const text = readFileSync(path.join(ROOT, node.source.file), 'utf8');
  const decl = new RegExp(`^(export\\s+)?(abstract\\s+)?class\\s+${cls}\\b`, 'm').exec(text);
  if (!decl) return `${symbol}: ${node.source.file} declares no class ${cls}`;
  const body = text.slice(decl.index);
  const method = new RegExp(`^\\s+(?:(?:public|private|protected|static|async|readonly|override)\\s+)*${member}\\s*[(<]`, 'm');
  return method.test(body) ? null : `${symbol}: class ${cls} in ${node.source.file} declares no member ${member}`;
}

describe('curated guide', () => {
  it('every walkthrough rule has a title, so its link is drawn', () => {
    for (const id of Object.values(WALKTHROUGH_RULES).flat()) expect(Object.hasOwn(RULE_TITLES, id)).toBe(true);
  });

  it('every curated id exists in the graphs', () => {
    const statements = [
      ...Object.values(RELATED).map((r) => r.statement),
      ...GUIDED_REVIEW.map((s) => s.statement),
      ...Object.keys(RULE_TITLES),
      ...Object.values(WALKTHROUGH_RULES).flat(),
      ...Object.keys(LINK_NOTES),
      ...EXAMPLE_ORDER,
    ];
    const missing = [
      ...statements.filter((s) => !specIds.has(`spec:statement:${s}`)).map((s) => `spec:statement:${s}`),
      ...GUIDED_REVIEW.flatMap((s) => (s.deviation && !specIds.has(`spec:deviation:${s.deviation}`) ? [`spec:deviation:${s.deviation}`] : [])),
      ...Object.keys(PACKAGE_TITLES).filter((p) => runtimeNodes.get(`rt:package:${p}`)?.kind !== 'package').map((p) => `rt:package:${p}`),
      ...Object.values(PRIVATE_CLASSES).filter((m) => runtimeNodes.get(m)?.kind !== 'module'),
    ];
    const symbols = [...Object.values(RELATED).map((r) => r.symbol), ...GUIDED_REVIEW.map((s) => s.symbol)].filter((s): s is string => s !== undefined);
    expect(symbols).toContain('Run.call');
    const problems = symbols.map(symbolProblem).filter((p): p is string => p !== null);
    expect([...missing, ...problems], `curated ids that do not hold: ${[...missing, ...problems].join('; ')}`).toEqual([]);
    // A step's deviation is one the spec graph records against its statement.
    for (const s of GUIDED_REVIEW.filter((g) => g.deviation)) {
      expect(spec.edges).toContainEqual({ from: `spec:deviation:${s.deviation}`, to: `spec:statement:${s.statement}`, kind: 'deviates' });
      expect(s.local).toBeTruthy();
    }
  });

  it('resolves a method of an exported class to the class and of a private class to its module', () => {
    expect(resolveSymbol('Carrier.validateGateOpen', runtime)).toEqual({ node: 'rt:symbol:packages/runtime/src/carrier/carrier.ts#Carrier', label: 'Carrier.validateGateOpen in carrier.ts' });
    expect(resolveSymbol('answerGate', runtime)).toEqual({ node: 'rt:symbol:packages/runtime/src/engine.ts#answerGate', label: 'answerGate in engine.ts' });
    expect(resolveSymbol('Run.call', runtime)).toEqual({ node: 'rt:module:packages/runtime/src/engine.ts', label: 'Run.call in engine.ts' });
    expect(resolveSymbol('NoSuchThing.at', runtime)).toBeNull();
    // A name the graph holds twice is not guessed at.
    expect(resolveSymbol('Graph', runtime)).toBeNull();
    // The check itself catches a renamed method.
    expect(symbolProblem('Carrier.validateGateOpened')).toMatch(/declares no member/);
    expect(symbolProblem('Run.callAgain')).toMatch(/declares no member/);
  });

  it('a refusal by run.not-running relates to S-079', () => {
    expect(RELATED['move.rejected#run.not-running']).toEqual({ statement: 'S-079', symbol: 'Run.call' });
    const other = RELATED['move.rejected#gate.answer-outside-outputs'] ?? RELATED['move.rejected'];
    if (other) expect(other.statement).not.toBe('S-079');
  });

  it('each recorded step gives its outcome', () => {
    const steps = guideFor(events);
    const by = (title: string) => steps.find((s) => s.step.title === title)!.event;
    expect(by('Show prompt')).toEqual({ seq: 15, kind: 'gate.opened', outcome: '“Show the draft.”' });
    expect(by('Choose route')).toEqual({ seq: 30, kind: 'transition.validated', outcome: 'draft → ship' });
    expect(by('Pause for review')).toEqual({ seq: 18, kind: 'move.rejected', outcome: 'transition refused while the gate was open' });
    expect(by('Enter stage')).toEqual({ seq: 12, kind: 'stage.inline', outcome: 'foreman entered draft' });
    expect(by('Match request')).toEqual({ seq: 2, kind: 'automation.matched', outcome: 'Matched review' });
  });

  it('every guide step finds its event in the gate-demo fixture', () => {
    const steps = guideFor(events);
    expect(steps.map((s) => s.step.key)).toEqual(GUIDED_REVIEW.map((s) => s.key));
    expect(steps.filter((s) => s.event === null).map((s) => s.step.title)).toEqual([]);
    // Only events of the loaded build count.
    const loaded = { specCommit: events[0]!.specCommit, runtimeCommit: events[0]!.runtimeCommit };
    expect(guideFor(events, loaded).every((s) => s.event !== null)).toBe(true);
    expect(guideFor(events, { ...loaded, runtimeCommit: 'another' }).every((s) => s.event === null)).toBe(true);
  });

  it('a run without the event reports the step as not recorded', () => {
    const stopped = [...events.filter((e) => e.seq < 15), { ...events[41]!, seq: 15, kind: 'run.stopped' as const, payload: { reason: 'stopped' } }];
    const steps = guideFor(stopped);
    expect(steps.slice(-2).map((s) => s.event)).toEqual([null, null]);
    expect(steps[0]!.event).not.toBeNull();
    // A transition out of another stage is not the reviewer's choice.
    const noAnswer = events.filter((e) => e.kind !== 'gate.answered');
    expect(guideFor(noAnswer).at(-1)!.event).toBeNull();
  });

  it('guide steps name five distinct statements in order', () => {
    expect(GUIDED_REVIEW.map((s) => s.title)).toEqual(['Match request', 'Enter stage', 'Show prompt', 'Pause for review', 'Choose route']);
    expect(GUIDED_REVIEW.map((s) => s.statement)).toEqual(['S-087', 'S-066', 'S-081', 'S-079', 'S-080']);
    expect(new Set(GUIDED_REVIEW.map((s) => s.statement)).size).toBe(5);
    expect(GUIDED_REVIEW.find((s) => s.statement === 'S-079')?.deviation).toBe('D-15');
    for (const s of GUIDED_REVIEW) expect(s.summary.length).toBeGreaterThan(20);
  });
});
