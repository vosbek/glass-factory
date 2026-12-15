import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { compileGraph, gateAlternatives, REQUESTER_HEADER } from '@glass-factory/runtime';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import { CARD_MAX, DARK_NOTICE, runDetail, runMatches, runSummaries, runTotals, timelineItem } from '../src/index.ts';
import type { RunSummary } from '../src/index.ts';
import { pathOf } from '../src/views/runs.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..');
const events: RunEvent[] = readFileSync(path.join(here, 'fixtures', 'gate-demo.events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l) as RunEvent);
const state = JSON.parse(readFileSync(path.join(here, 'fixtures', 'gate-demo.state.json'), 'utf8')) as RunState;
const HANDLE = 'member-ana2bc';
const NAMES = ['Ana Lima', 'Sam Ortiz'];

/** The gate-demo tree, with a displayName on `draft` only (the example tree itself has none). */
function demoTree(): Tree {
  const tree = loadTree(path.join(ROOT, 'examples', 'trees', 'gate-demo'));
  const factory = structuredClone(tree.factory) as { blueprint: { stages: Record<string, Record<string, unknown>> } };
  factory.blueprint.stages.draft!.displayName = 'Draft the change';
  factory.blueprint.stages.draft!.description = 'Write the change for review.';
  return { ...tree, factory };
}
const tree = demoTree();

/** The fixture with its first turn's requester block replaced, as the engine writes it (D-6). */
function withRequester(id: string, text: string, requester: string | null, startedAt: string, treeName = 'case', status: RunState['status'] = 'completed') {
  const ev = events.map((e) => ({ ...e, run: id, tree: treeName }));
  const first = ev.findIndex((e) => e.kind === 'turn');
  const prompt = String(ev[first]!.payload.message).split(`\n\n${REQUESTER_HEADER}`)[0];
  const block = { requesterContent: true, text, requester: requester === null ? null : { id: requester, name: requester }, excerpt: [] };
  ev[first] = { ...ev[first]!, payload: { ...ev[first]!.payload, message: `${prompt}\n\n${REQUESTER_HEADER}\n${JSON.stringify(block, null, 2)}` } };
  return { events: ev, state: { ...state, id, tree: treeName, status, startedAt } };
}

describe('runDetail', () => {
  const d = runDetail(events, state, tree);

  it('stages group events in order and use displayName labels', () => {
    expect(d.stages.map((s) => [s.key, s.label])).toEqual([['', 'Start'], ['draft', 'Draft the change'], ['ship', 'ship']]);
    // Every event appears once, in seq order; the grouping key is the stage key, never the label.
    expect(d.stages.flatMap((s) => s.items.map((i) => i.seq))).toEqual(events.map((e) => e.seq));
    for (const s of d.stages.slice(1)) for (const i of s.items) if (i.stage !== null) expect(i.stage).toBe(s.key);
    // The dispatch_stage call is grouped with the stage it dispatches, by its call id.
    expect(d.stages[1]!.items[0]).toMatchObject({ seq: 10, kind: 'tool.call' });
    expect(d.stages[2]!.items[0]).toMatchObject({ seq: 32, kind: 'tool.call' });
    // Without a tree, every label is the key.
    expect(runDetail(events, state, null).stages.map((s) => s.label)).toEqual(['Start', 'draft', 'ship']);
  });

  it('gate card shows the tree\'s gate prompt and alternatives', () => {
    const gate = compileGraph(tree)!.stages.get('draft')!.gates.find((g) => g.name === 'approval')!;
    expect(d.gates).toHaveLength(1);
    expect(d.gates[0]).toMatchObject({ stage: 'draft', stageLabel: 'Draft the change', gate: 'approval' });
    expect(d.gates[0]!.prompt).toBe(gate.prompt);
    expect(d.gates[0]!.alternatives).toEqual(gateAlternatives(gate.outputs));
    expect(d.gates[0]!.alternatives).toEqual(['approve', 'reject']);
    // A tree that rewords the gate is what the card shows.
    const reworded = structuredClone(tree.factory) as { blueprint: { stages: { draft: { gates: { approval: { prompt: string } } } } } };
    reworded.blueprint.stages.draft.gates.approval.prompt = 'Show the draft.\nSay what to change.';
    expect(runDetail(events, state, { ...tree, factory: reworded }).gates[0]!.prompt).toBe('Show the draft.\nSay what to change.');
  });

  it('answered gate shows the handle, time, decision and reason', () => {
    expect(d.gates[0]).toMatchObject({
      status: 'answered',
      openedAt: '2026-12-12T10:18:35.021Z',
      answer: { by: HANDLE, at: '2026-12-12T10:18:36.482Z', decision: 'approve', reason: 'The label matches the export menu.' },
    });
    // An open gate has no answer, and its openedAt is the one an answer must name.
    const open: RunState = { ...state, status: 'waiting', gates: [{ stage: 'draft', gate: 'approval', status: 'open', openedAt: '2026-12-12T10:18:35.021Z' }] };
    const upTo = events.filter((e) => e.seq <= 24);
    const g = runDetail(upTo, open, tree).gates[0]!;
    expect(g.status).toBe('open');
    expect(g.openedAt).toBe('2026-12-12T10:18:35.021Z');
    expect(g.answer).toBeUndefined();
  });

  it('decisions pair judged with validated or rejected', () => {
    expect(d.decisions).toEqual([
      { from: 'draft', to: 'ship', when: 'the approval gate answered approve', verdict: 'holds', reason: 'The approval gate answered approve.', carrier: 'validated' },
      { from: 'ship', to: 'end', when: null, verdict: 'not judged', reason: 'Shipped.', carrier: 'validated' },
    ]);
    const last = events.at(-1)!;
    const rejected: RunEvent = {
      ...last, seq: last.seq + 1, kind: 'transition.rejected', component: 'carrier', stage: 'draft', worker: 'foreman',
      payload: {
        tool: 'transition', call: 'c-9', reason: 'Trying the reject edge.', stage: 'draft',
        verdicts: [{ edge: 0, holds: false, reason: 'Not approved.' }, { edge: 1, holds: true, reason: 'Rejected.' }], choice: 1,
        rule: 'transition.gate-unanswered', message: 'Gate "approval" has no answer yet.',
      },
    };
    expect(runDetail([...events, rejected], state, tree).decisions[2]).toEqual({
      from: 'draft', to: 'end', when: 'the approval gate answered reject', verdict: 'holds', reason: 'Rejected.', carrier: 'rejected', rule: 'transition.gate-unanswered',
    });
  });

  it('tool cards carry hook verdicts', () => {
    expect(d.tools.map((t) => t.seq)).toEqual([7, 10, 14, 17, 20, 28, 32, 36]);
    const allow = ['ledger', 'fence', 'egress'].map((hook) => ({ hook, verdict: 'allow' }));
    for (const t of d.tools) expect(t.verdicts).toEqual(allow);
    expect(d.tools[4]).toMatchObject({
      tool: 'merge_pr', args: '{"branch":"main"}', truncated: false, ms: null, costUsd: null,
      result: 'The run is waiting: a gate is open, so no tool runs and no move can be made until a person answers it.',
    });
    expect(d.tools[4]!.fullChars).toBe(d.tools[4]!.result.length);
    // A hook that denies is shown with its reason.
    const denied = events.map((e) => e.seq === 22
      ? { ...e, payload: { ...e.payload, verdicts: [{ hook: 'fence', allow: false, rule: 'fence.denied', message: 'merge_pr is outside the fence.' }] } }
      : e);
    expect(runDetail(denied, state, tree).tools[4]!.verdicts).toEqual([{ hook: 'fence', verdict: 'deny', reason: 'merge_pr is outside the fence.' }]);
  });

  it('scripted events are flagged', () => {
    const items = d.stages.flatMap((s) => s.items);
    expect(items.filter((i) => i.scripted).map((i) => i.seq)).toEqual(events.filter((e) => e.source === 'scripted').map((e) => e.seq));
    expect(items.filter((i) => i.scripted).map((i) => i.seq)).toEqual([23, 40]);
    expect(d.summary.scripted).toBe(true);
    expect(d.sessions[0]!.turns.every((t) => t.scripted)).toBe(true);
  });

  it('dark mode sets the notice', () => {
    expect(runDetail(events, { ...state, mode: 'dark' }, tree).darkNotice).toBe(DARK_NOTICE);
    expect(DARK_NOTICE).toBe('This run is dark: no gate on its route can open.');
    for (const mode of [null, 'supervised', 'twilight']) expect(runDetail(events, { ...state, mode }, tree).darkNotice).toBeNull();
  });

  it('runDetail on 5,000 events', () => {
    const base = events[0]!;
    const many: RunEvent[] = [];
    for (let i = 0; many.length < 5000; i++) {
      const id = `s-1-${i}`;
      const content = i === 7 ? 'x'.repeat(500_000) : `result ${i}`;
      many.push({ ...base, seq: many.length + 1, kind: 'tool.call', worker: 'foreman', payload: { id, name: 'read_file', args: { path: `f${i}` } } });
      many.push({ ...base, seq: many.length + 1, kind: 'tool.result', worker: 'foreman', durationMs: 3, payload: { id, name: 'read_file', ok: true, content, verdicts: [{ hook: 'ledger', allow: true }] } });
    }
    let best = Infinity;
    let detail = runDetail(many, null, tree);
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      detail = runDetail(many, null, tree);
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(250);
    const big = detail.tools.find((t) => t.fullChars === 500_000)!;
    expect(big).toMatchObject({ truncated: true, fullChars: 500000, ms: 3 });
    expect(big.result.length).toBe(CARD_MAX);
    expect(detail.summary.events).toBe(5000);
  });

  it('path lists the request, stages, gates and accepted answers in event order', () => {
    expect(d.path).toEqual([
      { kind: 'request', key: 'request', label: 'Request', seq: 1 },
      { kind: 'stage', key: 'draft', label: 'Draft the change', seq: 10 },
      { kind: 'gate', key: 'approval', label: 'approval', seq: 15 },
      // The accepted answer is a step of its own (Codex's "approve #25"), keyed by its gate.
      { kind: 'answer', key: 'approval', label: 'approve', seq: 25 },
      { kind: 'stage', key: 'ship', label: 'ship', seq: 32 },
      { kind: 'end', key: 'end', label: 'Complete', seq: 42 },
    ]);
  });

  it('a refused answer adds no step; a long answer is cut', () => {
    const answered = events.find((e) => e.kind === 'gate.answered')!;
    const refusedAnswer = events.map((e) => (e.seq === answered.seq ? { ...e, payload: { ...e.payload, accepted: false } } : e));
    expect(pathOf(refusedAnswer, (k) => k).some((p) => p.kind === 'answer')).toBe(false);
    const long = events.map((e) => (e.seq === answered.seq ? { ...e, payload: { ...e.payload, answer: `approve ${'x'.repeat(200)}` } } : e));
    const step = pathOf(long, (k) => k).find((p) => p.kind === 'answer')!;
    expect(step.label.length).toBeLessThanOrEqual(40);
    expect(step.label.startsWith('approve')).toBe(true);
  });

  it('a refused move adds no stage to the path or the groups', () => {
    // The engine stamps a refusal with the stage the move named: here an unknown one, and a stage the run is not at.
    const at = events.findIndex((e) => e.seq === 13) + 1;
    const base = events[at - 1]!;
    const about = { stage: null, worker: 'foreman', session: base.session, component: 'carrier' } as const;
    const extra: RunEvent[] = [
      { ...base, ...about, kind: 'tool.call', component: 'harness', payload: { id: 'c-deploy', name: 'dispatch_stage', args: { stage: 'deploy', reason: 'Ship it now.' } } },
      { ...base, ...about, stage: 'deploy', kind: 'move.rejected', payload: { tool: 'dispatch_stage', call: 'c-deploy', reason: 'Ship it now.', stage: 'deploy', rule: 'stage.unknown', message: 'Stage "deploy" does not exist in the blueprint.' } },
      { ...base, ...about, kind: 'tool.result', component: 'harness', payload: { id: 'c-deploy', name: 'dispatch_stage', ok: false, content: 'Stage "deploy" does not exist in the blueprint.', verdicts: [] } },
      { ...base, ...about, kind: 'tool.call', component: 'harness', payload: { id: 'c-ship', name: 'transition', args: { stage: 'ship', verdicts: [], choice: 0, reason: 'Skip ahead.' } } },
      { ...base, ...about, stage: 'ship', kind: 'transition.rejected', payload: { tool: 'transition', call: 'c-ship', reason: 'Skip ahead.', stage: 'ship', verdicts: [], choice: 0, rule: 'move.not-current', message: 'Stage "ship" is not the current stage: the root scope is at "draft".' } },
      { ...base, ...about, kind: 'tool.result', component: 'harness', payload: { id: 'c-ship', name: 'transition', ok: false, content: 'Stage "ship" is not the current stage.', verdicts: [] } },
    ];
    const refusedRun = [...events.slice(0, at), ...extra, ...events.slice(at)].map((e, i) => ({ ...e, seq: i + 1 }));
    const r = runDetail(refusedRun, state, tree);
    expect(r.path.map((p) => [p.kind, p.key])).toEqual(d.path.map((p) => [p.kind, p.key]));
    expect(r.stages.map((g) => g.key)).toEqual(['', 'draft', 'ship']);
    // The refusals and their requests and results stay in the group of the stage the run was at.
    const draft = r.stages[1]!.items.map((i) => i.seq);
    for (let seq = at + 1; seq <= at + extra.length; seq++) expect(draft).toContain(seq);
    expect(r.refused.map((x) => [x.tool, x.rule])).toEqual([['dispatch_stage', 'stage.unknown'], ['transition', 'run.not-running'], ['merge_pr', 'run.not-running']]);
    expect(r.decisions.find((x) => x.carrier === 'rejected')).toMatchObject({ from: 'ship', rule: 'move.not-current' });
  });

  it('a historical run shows the gate as the event recorded it', () => {
    const reworded = structuredClone(tree.factory) as { blueprint: { stages: { draft: { gates: { approval: { prompt: string; outputs: string } } } } } };
    reworded.blueprint.stages.draft.gates.approval = { prompt: 'A new prompt.', outputs: 'yes or no' };
    const old = runDetail(events, state, { ...tree, factory: reworded }, { loadedTreeCommit: 'f'.repeat(40) });
    expect(old.summary.historical).toBe(true);
    expect(old.gates[0]).toMatchObject({ prompt: 'Show the draft.', alternatives: ['approve', 'reject'], stageLabel: 'draft' });
    expect(runDetail(events, state, null).gates[0]).toMatchObject({ prompt: 'Show the draft.', alternatives: ['approve', 'reject'] });
  });

  it('refused moves are listed with their rule', () => {
    const message = 'The run is waiting: a gate is open, so no tool runs and no move can be made until a person answers it.';
    expect(d.refused).toEqual([
      { seq: 18, tool: 'transition', rule: 'run.not-running', message },
      { seq: 21, tool: 'merge_pr', rule: 'run.not-running', message },
    ]);
  });

  it('events of one tool call share its call id', () => {
    const items = d.stages.flatMap((s) => s.items);
    const of = (seq: number) => items.find((i) => i.seq === seq)!;
    const call = of(20).call;
    expect(call).not.toBeNull();
    expect([of(20), of(21), of(22)].map((i) => [i.kind, i.call])).toEqual([['tool.call', call], ['move.rejected', call], ['tool.result', call]]);
    expect(of(1).call).toBeNull();
  });

  it('summary lists each gate answer with its handle', () => {
    expect(d.summary.answers).toEqual([
      { stage: 'draft', gate: 'approval', by: HANDLE, at: '2026-12-12T10:18:36.482Z', decision: 'approve', reason: 'The label matches the export menu.' },
    ]);
  });

  it('timelineItem matches the item in runDetail', () => {
    const items = d.stages.flatMap((s) => s.items);
    events.forEach((e, i) => expect(timelineItem(e)).toEqual(items[i]));
  });

  it('every explanation is text and names no person', () => {
    for (const e of events) {
      const { explanation } = timelineItem(e);
      expect(typeof explanation).toBe('string');
      expect(explanation.trim()).not.toBe('');
      for (const name of NAMES) expect(explanation).not.toContain(name);
    }
    expect(timelineItem(events.find((e) => e.kind === 'gate.answered')!).explanation).toContain(HANDLE);
  });

  it('a person shows as their handle, never their name', () => {
    // As if a launcher had wrongly passed the display name beside the handle: the read models must still use the id.
    const ana = { id: 'member-abcdef', name: 'Ana Lima' };
    const named = withRequester('r-named', 'make the export button say Download', null, state.startedAt);
    const first = named.events.findIndex((e) => e.kind === 'turn');
    const message = String(named.events[first]!.payload.message).replace('"requester": null', `"requester": ${JSON.stringify(ana, null, 2).split('\n').join('\n  ')}`);
    named.events[first] = { ...named.events[first]!, payload: { ...named.events[first]!.payload, message } };
    named.events = named.events.map((e) => (e.kind === 'gate.answered' ? { ...e, payload: { ...e.payload, approver: ana } } : e));
    named.state.gates = named.state.gates.map((g) => ({ ...g, approver: ana }));
    expect(message).toContain('"name": "Ana Lima"');

    const r = runDetail(named.events, named.state, tree);
    expect(r.summary.requester).toBe(ana.id);
    expect(r.summary.answers.map((a) => a.by)).toEqual([ana.id]);
    expect(r.gates[0]!.answer!.by).toBe(ana.id);
    const answered = r.stages.flatMap((g) => g.items).find((i) => i.kind === 'gate.answered')!;
    expect(answered.explanation).toContain(ana.id);
    const bare = runSummaries([{ events: named.events, state: null }])[0]!;
    expect([bare.requester, ...bare.answers.map((a) => a.by)]).toEqual([ana.id, ana.id]);
    // Nothing the read models built names her, except the recorded turn message they do not show.
    const shown = JSON.stringify({ ...r, sessions: r.sessions.map((x) => ({ ...x, systemPrompt: undefined })), bare });
    expect(shown).not.toContain('Ana Lima');
  });

  it('a deployment approver shows as the handle its name gives, else operator, never its ARN (T6-5)', () => {
    const arn = 'arn:aws:sts::111122223333:assumed-role/acme-operator/dana-session';
    for (const [name, shown] of [['member-abcdef via dana-session', 'member-abcdef'], ['dana-session', 'operator']] as const) {
      const approver = { id: arn, name };
      const ev = events.map((e) => (e.kind === 'gate.answered' ? { ...e, payload: { ...e.payload, approver } } : e));
      const st = { ...state, gates: state.gates.map((g) => ({ ...g, approver })) };
      const r = runDetail(ev, st, tree);
      expect(r.summary.answers.map((a) => a.by)).toEqual([shown]);
      expect(r.gates[0]!.answer!.by).toBe(shown);
      expect(r.stages.flatMap((g) => g.items).find((i) => i.kind === 'gate.answered')!.explanation).toContain(shown);
      const bare = runSummaries([{ events: ev, state: null }])[0]!;
      expect(bare.answers.map((a) => a.by)).toEqual([shown]);
      expect(JSON.stringify({ ...r, sessions: [] })).not.toContain(arn);
    }
  });

  it('a timeline item carries its component and the tool it names, as the reference\'s rows show them', () => {
    const call = events.find((e) => e.kind === 'tool.call')!;
    expect(timelineItem(call)).toMatchObject({ component: 'hooks.tap', tool: call.payload.name });
    expect(timelineItem(events.find((e) => e.kind === 'move.rejected')!)).toMatchObject({ component: 'engine', tool: expect.stringMatching(/^(transition|merge_pr)$/) });
    expect(timelineItem(events[0]!)).toMatchObject({ component: 'engine', tool: null });
    // Only a non-empty string names a tool, and a long one is cut.
    expect(timelineItem({ ...call, payload: { name: 7 } }).tool).toBeNull();
    expect(timelineItem({ ...call, payload: { name: '' } }).tool).toBeNull();
    expect(timelineItem({ ...call, payload: { tool: 'x'.repeat(200) } }).tool!.length).toBeLessThanOrEqual(80);
  });

  it('an unlisted event kind still has a title', () => {
    expect(timelineItem(events[0]!).title).toBe('Command received');
    expect(timelineItem(events.find((e) => e.kind === 'gate.opened')!).title).toBe('Human decision requested');
    expect(timelineItem({ ...events[0]!, kind: 'improvement.proposed', payload: {} }).title).toBe('improvement proposed');
    expect(timelineItem({ ...events[0]!, kind: 'model.call', payload: {} })).toMatchObject({ title: 'model call', explanation: expect.any(String) });
  });
});

describe('runSummaries', () => {
  it('summarises a run from its events and state', () => {
    const [s] = runSummaries([{ events, state, loadedTreeCommit: state.treeCommit }]);
    expect(s).toMatchObject({
      id: 'r-20261212101834-f8fd', tree: 'case', automation: 'review', displayName: 'review', workflow: null, mode: null,
      status: 'completed', startedAt: '2026-12-12T10:18:34.979Z', updatedAt: events.at(-1)!.time, openGates: 0, scripted: true,
      requester: null, request: 'make the export button say Download', events: 42, historical: false,
    });
    expect(s!.costUsd).toBeCloseTo(0.02, 10);
    // The build the run started on, so a reader can tell a run of an earlier build from one that skipped a step.
    expect(s!.build).toEqual({ spec: events[0]!.specCommit, runtime: events[0]!.runtimeCommit });
    expect(s!.build.runtime).toMatch(/\S/);
    // The server may name the automation's displayName; the run itself does not record it.
    expect(runSummaries([{ events, state, displayName: 'Review' }])[0]!.displayName).toBe('Review');
    // Without a state, the events alone give the summary.
    const bare = runSummaries([{ events, state: null }])[0]!;
    expect(bare).toMatchObject({ id: s!.id, automation: 'review', status: 'completed', startedAt: events[0]!.time, openGates: 0 });
    expect(bare.answers).toEqual([{ stage: 'draft', gate: 'approval', by: HANDLE, at: events.find((e) => e.kind === 'gate.answered')!.time, decision: 'approve', reason: 'The label matches the export menu.' }]);
  });

  it('a summary carries the observed path, the run page strip\'s labels, for the runs list', () => {
    const [s] = runSummaries([{ events, state, loadedTreeCommit: state.treeCommit, tree }]);
    const strip = runDetail(events, state, tree, { loadedTreeCommit: state.treeCommit }).path.map((p) => p.label);
    expect(s!.path).toEqual(strip);
    expect(s!.path[0]).toBe('Request');
    expect(s!.path.at(-1)).toBe('Complete');
    // The stage's displayName labels it, as on the run page.
    expect(s!.path).toContain('Draft the change');
    // Without the tree (or for a run of an earlier tree revision) the stage keys stand in.
    expect(runSummaries([{ events, state }])[0]!.path).toContain('draft');
    expect(runSummaries([{ events, state, loadedTreeCommit: 'f'.repeat(40), tree }])[0]!.path).toContain('draft');
  });

  it('a run on another tree commit is historical', () => {
    expect(runSummaries([{ events, state, loadedTreeCommit: 'f'.repeat(40) }])[0]!.historical).toBe(true);
    expect(runSummaries([{ events, state, loadedTreeCommit: state.treeCommit }])[0]!.historical).toBe(false);
  });

  it('filters by requester and request text', () => {
    const items = [
      withRequester('r-1', 'make the export button say Download', 'member-anaaaa', '2026-12-12T10:00:00.000Z'),
      withRequester('r-2', 'Rename Settings to Preferences', 'member-samsss', '2026-12-12T11:00:00.000Z'),
      withRequester('r-3', 'Fix the export title', 'member-samsss', '2026-12-12T12:00:00.000Z'),
    ];
    expect(runSummaries(items).map((s) => s.id)).toEqual(['r-3', 'r-2', 'r-1']);
    expect(runSummaries(items)[0]).toMatchObject({ requester: 'member-samsss', request: 'Fix the export title' });
    expect(runSummaries(items, { requester: 'member-samsss' }).map((s) => s.id)).toEqual(['r-3', 'r-2']);
    expect(runSummaries(items, { text: 'EXPORT' }).map((s) => s.id)).toEqual(['r-3', 'r-1']);
    expect(runSummaries(items, { text: 'export', requester: 'member-anaaaa' }).map((s) => s.id)).toEqual(['r-1']);
    expect(runSummaries(items, { text: 'R-2' }).map((s) => s.id)).toEqual(['r-2']);
    expect(runSummaries(items, { status: 'waiting' })).toEqual([]);
  });

  it('totals follow the filter', () => {
    const items = [
      withRequester('r-1', 'one', 'member-anaaaa', '2026-12-12T10:00:00.000Z', 'case', 'completed'),
      withRequester('r-2', 'two', 'member-samsss', '2026-12-12T11:00:00.000Z', 'case', 'waiting'),
      withRequester('r-3', 'three', 'member-samsss', '2026-12-12T12:00:00.000Z', 'city', 'completed'),
    ];
    items[1]!.state.gates = [{ stage: 'draft', gate: 'approval', status: 'open', openedAt: '2026-12-12T11:00:01.000Z' }];
    const all = runSummaries(items);
    const t = runTotals(all);
    expect(t).toMatchObject({ runs: 3, openGates: 1, byStatus: { running: 0, waiting: 1, completed: 2, stopped: 0 } });
    expect(t.costUsd).toBeCloseTo(0.06, 10);
    expect(t.byTree.map((b) => [b.tree, b.runs])).toEqual([['case', 2], ['city', 1]]);
    expect(t.byTree[0]!.costUsd).toBeCloseTo(0.04, 10);
    const some = all.filter((s) => runMatches(s, { tree: 'case' }));
    expect(runTotals(some)).toMatchObject({ runs: 2, openGates: 1, byStatus: { waiting: 1, completed: 1 }, byTree: [{ tree: 'case', runs: 2 }] });
    expect(runTotals([])).toEqual({ runs: 0, costUsd: 0, openGates: 0, byStatus: { running: 0, waiting: 0, completed: 0, stopped: 0 }, byTree: [] });
  });

  it('matches every filter field', () => {
    const s = runSummaries([{ events, state }])[0]!;
    const yes: Partial<RunSummary> = { tree: 'case', workflow: null, mode: null, status: 'completed', requester: null };
    expect(runMatches(s, yes)).toBe(true);
    expect(runMatches(s, { mode: 'dark' })).toBe(false);
    expect(runMatches(s, { workflow: 'w' })).toBe(false);
    expect(runMatches(s, {})).toBe(true);
  });
});

describe('run files (D-31)', () => {
  const base = withRequester('r-files', 'Gion, Kyoto', HANDLE, '2026-12-15T10:00:00.000Z');
  const last = base.events.at(-1)!;
  let seq = last.seq;
  const add = (kind: string, payload: Record<string, unknown>, stage: string | null = 'draw'): RunEvent =>
    ({ ...last, seq: ++seq, kind, stage, payload } as RunEvent);
  const published = (name: string, sha: string) =>
    add('file.published', { name, contentType: name.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8', bytes: 10, sha256: sha, stage: 'draw', worker: 'cartographer' });

  it('lists each published file once, at its latest version, with the event that published it', () => {
    const first = published('city.png', 'a'.repeat(64));
    const page = published('city.html', 'b'.repeat(64));
    const refused = add('file.refused', { name: 'notes.txt', reason: 'name', worker: 'cartographer' });
    const odd = published('../city.png', 'c'.repeat(64));
    const redraw = published('city.png', 'd'.repeat(64));
    const d = runDetail([...base.events, first, page, refused, odd, redraw], base.state, null);
    expect(d.files).toEqual([
      { name: 'city.png', contentType: 'image/png', bytes: 10, sha256: 'd'.repeat(64), stage: 'draw', seq: redraw.seq },
      { name: 'city.html', contentType: 'text/html; charset=utf-8', bytes: 10, sha256: 'b'.repeat(64), stage: 'draw', seq: page.seq },
    ]);
    expect(runDetail(base.events, base.state, null).files).toEqual([]);
  });

  it('the subject is the request, else the label the first stage result reports', () => {
    expect(runDetail(base.events, base.state, null).subject).toBe('Gion, Kyoto');
    const bare = withRequester('r-bare', '', HANDLE, '2026-12-15T10:00:00.000Z');
    const found = { ...bare.events.at(-1)!, seq: 999, kind: 'child.completed', stage: 'find', payload: { stage: 'find', final: { verdict: 'ok', label: 'Gion, Higashiyama, Kyoto' } } } as RunEvent;
    expect(runDetail([...bare.events, found], bare.state, null).subject).toBe('Gion, Higashiyama, Kyoto');
    expect(runDetail(bare.events, bare.state, null).subject).toBe('');
  });
});
