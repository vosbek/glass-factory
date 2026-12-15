// @vitest-environment jsdom
import type { RunEvent } from '@glass-factory/runtime';
import type { RunDetail, RunSummary, Teaching, TimelineItem } from '@glass-factory/surface';
import { DARK_NOTICE, runTotals } from '@glass-factory/surface/browser';
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api.ts';
import { boot, screens } from '../src/app.ts';
import { room } from '../src/room.ts';
import { parse } from '../src/router.ts';
import { runPage, runsTab, scriptSteps } from '../src/run.ts';
import { runsPage } from '../src/runs.ts';
import { announce, discussion } from '../src/ui.ts';
import { ana, fakeApi, FakeLive, makeCtx, mount, sam } from './harness.ts';

const NOT_SPEC = 'not spec semantics';

const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: 'run-1', tree: 'gate-demo', automation: 'review', displayName: 'Change review · Supervised', workflow: 'change', mode: 'supervised', status: 'waiting',
  startedAt: '2026-12-14T09:00:00Z', updatedAt: '2026-12-14T09:05:00Z', costUsd: 0.25, openGates: 1, scripted: true,
  requester: ana.handle, request: 'Tighten the onboarding copy', events: 6, historical: false, build: { spec: 'spec-0', runtime: 'runtime-0' }, answers: [], path: [], ...over,
});

const item = (seq: number, over: Partial<TimelineItem> = {}): TimelineItem => ({
  seq, time: `2026-12-14T09:0${Math.min(seq, 9)}:00Z`, kind: 'turn', source: 'scripted', stage: 'draft', title: 'Worker turn',
  summary: 'worker writer, 0 tool calls', explanation: 'The scripted harness recorded a worker turn.', scripted: true, call: null, component: 'harness', tool: null, ...over,
});

const ITEMS = {
  start: item(1, { kind: 'entry.received', source: 'runtime', stage: null, title: 'Command received', summary: 'chat/command', scripted: false }),
  call: item(2, { kind: 'tool.call', title: 'Tool requested', summary: 'write_file by writer', call: 'c1', component: 'hooks.tap', tool: 'write_file' }),
  refused: item(3, { kind: 'move.rejected', source: 'runtime', title: 'Move refused', summary: 'tool move, rule run.not-running', scripted: false, call: 'c1', component: 'engine', tool: 'move' }),
  result: item(4, { kind: 'tool.result', title: 'Tool result returned', summary: 'write_file ok', call: 'c1', component: 'hooks.tap', tool: 'write_file' }),
  gate: item(5, { kind: 'gate.opened', source: 'runtime', stage: 'review', title: 'Human decision requested', summary: 'stage review, gate approval', scripted: false }),
  turn: item(6, { stage: 'review' }),
};

const detail = (s: RunSummary, over: Partial<RunDetail> = {}): RunDetail => ({
  summary: s,
  darkNotice: s.mode === 'dark' ? DARK_NOTICE : null,
  revisions: { spec: 'b'.repeat(40), tree: 't'.repeat(40), runtime: 'a'.repeat(40) },
  path: [
    { kind: 'request', key: 'request', label: 'Request', seq: 1 },
    { kind: 'stage', key: 'draft', label: 'Draft the change', seq: 2 },
    { kind: 'stage', key: 'review', label: 'Review', seq: 5 },
    { kind: 'gate', key: 'approval', label: 'approval', seq: 5 },
  ],
  refused: [{ seq: 3, tool: 'move', rule: 'run.not-running', message: 'Not now' }],
  stages: [
    { key: '', label: 'Start', items: [ITEMS.start] },
    { key: 'draft', label: 'Draft the change', items: [ITEMS.call, ITEMS.refused, ITEMS.result] },
    { key: 'review', label: 'Review', items: [ITEMS.gate, ITEMS.turn] },
  ],
  decisions: [],
  sessions: [{ worker: 'writer', session: 'sess-1', systemPrompt: 'You write.', turns: [ITEMS.turn], skills: ['copy'] }],
  tools: [{ seq: 2, tool: 'write_file', args: '{"path":"a.md"}', result: 'x'.repeat(2000), truncated: true, fullChars: 500000, ms: 12, costUsd: null, verdicts: [] }],
  gates: [{ stage: 'review', stageLabel: 'Review', gate: 'approval', prompt: 'Approve this change to the onboarding copy?', alternatives: ['approve', 'reject'], status: 'open', openedAt: '2026-12-14T09:05:00Z' }],
  files: [],
  subject: s.request,
  ...over,
});

const event = (seq: number, over: Partial<RunEvent> = {}): RunEvent => {
  const it = Object.values(ITEMS).find((i) => i.seq === seq) ?? item(seq);
  return {
    schemaVersion: 1, run: 'run-1', seq, time: it.time, tree: 'gate-demo', treeCommit: 't'.repeat(40), runtimeCommit: 'a'.repeat(40), specCommit: 'b'.repeat(40),
    mode: 'supervised', workflow: 'change', scope: null, stage: it.stage, worker: 'writer', session: 'sess-1', harness: 'scripted', model: null, kind: it.kind,
    source: it.source, spec: [], treeRef: null, component: 'engine', payload: {}, cost: null, durationMs: null, outcome: null, redactions: 0, ...over,
  };
};

const teaching = (over: Partial<Teaching> = {}): Teaching => ({
  cited: [], related: null, tree: null, component: { name: 'engine', nodes: [{ id: 'rt:module:packages/runtime/src/engine.ts', label: 'engine.ts' }] }, ...over,
});

const GATE_TEACHING = teaching({
  cited: [{ ref: 'SPEC.md §5.3', node: 'spec:section:SPEC.md#5.3', label: '5.3 Blueprint' }],
  related: { statement: { id: 'S-079', label: 'A gate pauses the run' }, symbol: { node: 'rt:symbol:packages/runtime/src/engine.ts#Run', label: 'Run.call in engine.ts' } },
  tree: { file: 'factory.yaml', lines: [14, 14], located: 'derived', from: 'gate key' },
});

const teachingRoutes = (id = 'run-1', over: Record<number, unknown> = {}) =>
  Object.fromEntries(
    [1, 2, 3, 4, 5, 6].map((seq) => [
      `GET /api/runs/${id}/events/${seq}/teaching`,
      over[seq] ?? {
        event: event(seq, {
          run: id,
          ...(seq === 5 ? { payload: { gate: 'approval', prompt: 'Approve this change to the onboarding copy?' } } : {}),
          ...(seq === 6 ? { payload: { message: `Request from ${ana.handle}`, text: 'Draft ready.' } } : {}),
        }),
        teaching: seq === 5 ? GATE_TEACHING : teaching(),
      },
    ]),
  );

const totalsOf = (runs: RunSummary[]) => runTotals(runs);

function routes(over: Record<string, unknown> = {}) {
  const runs = [summary(), summary({ id: 'run-2', tree: 'city-demo', automation: 'city', displayName: 'City sketch', workflow: null, mode: null, status: 'completed', openGates: 0, costUsd: 0.1, requester: sam.handle, request: 'Draw the river city', startedAt: '2026-12-14T08:00:00Z' })];
  return {
    'GET /api/me': { person: ana },
    'GET /api/people': [ana, sam],
    'GET /api/runs': { runs, totals: totalsOf(runs) },
    'GET /api/runs/run-1': detail(summary()),
    'GET /api/factory': [
      { name: 'city-demo', commit: 'c'.repeat(40), check: { ok: true, findings: [] }, files: [], automations: {}, scripts: [{ key: 'city-demo/city', file: 'examples/scripts/city.yaml' }] },
      { name: 'gate-demo', commit: 't'.repeat(40), check: { ok: true, findings: [] }, files: [], automations: {}, scripts: [{ key: 'gate-demo/review', file: 'examples/scripts/gate-approve.yaml' }, { key: 'gate-demo/review@reject', file: 'examples/scripts/gate-reject.yaml' }] },
    ],
    ...teachingRoutes(),
    ...over,
  };
}

async function openList(path = '/runs', over: Record<string, unknown> = {}) {
  history.replaceState(null, '', path);
  const api = fakeApi(routes(over));
  const live = new FakeLive();
  const { root, ctx } = mount((c) => runsPage(c, parse(location.pathname, location.search)), { api, live, announce });
  ctx.state.connect(live);
  live.open();
  await ctx.state.load('people');
  await waitFor(() => expect(root.querySelector('.run-list .loading')).toBeNull());
  return { root, ctx, api, live, user: userEvent.setup() };
}

async function openRun(seq?: number, over: Record<string, unknown> = {}, id = 'run-1') {
  history.replaceState(null, '', seq ? `/runs/${id}/${seq}` : `/runs/${id}`);
  const api = fakeApi(routes(over));
  const live = new FakeLive();
  const { root, ctx } = mount((c) => runPage(c, id, seq), { api, live, announce });
  ctx.state.connect(live);
  live.open();
  await ctx.state.load('people');
  await waitFor(() => expect(root.querySelector('.timeline')).not.toBeNull());
  await waitFor(() => expect(root.querySelector('.teaching .loading')).toBeNull());
  return { root, ctx, api, live, user: userEvent.setup() };
}

const summaryLine = () => document.querySelector('.runs-summary')?.textContent;
const statusTab = (name: string) => within(screen.getByRole('tablist', { name: 'Run status' })).getByRole('tab', { name: new RegExp(`^${name}`) });
const tabTexts = () => screen.getAllByRole('tab').map((t) => t.textContent);
const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLAnchorElement>('.run-row')];
const timelineEl = () => screen.getByRole('region', { name: 'Event timeline' });
const inspectorEl = () => screen.getByRole('region', { name: /^Inside event/ });
const eventLinks = () => [...timelineEl().querySelectorAll<HTMLAnchorElement>('a.event')];
const runsCalls = (api: { calls: { path: string }[] }) => api.calls.filter((c) => c.path.startsWith('/api/runs') && !c.path.startsWith('/api/runs/'));

describe('runs', () => {
  afterEach(() => {
    discussion.reference = null;
    discussion.text = '';
    discussion.focus = false;
    document.getElementById('dialog')?.remove();
    document.getElementById('toast')?.remove();
    history.replaceState(null, '', '/');
  });

  // -------------------------------------------------------------------------------------------------------------
  // The run list

  it('filters write to the URL and the request', async () => {
    const { root, api, user } = await openList('/runs', {
      'GET /api/runs?status=waiting': { runs: [summary()], totals: totalsOf([summary()]) },
      'GET /api/runs?tree=gate-demo&status=waiting': { runs: [summary()], totals: totalsOf([summary()]) },
      'GET /api/runs?tree=gate-demo&status=waiting&mode=supervised': { runs: [summary()], totals: totalsOf([summary()]) },
      'GET /api/runs?tree=gate-demo&workflow=change&status=waiting&mode=supervised': { runs: [summary()], totals: totalsOf([summary()]) },
    });
    expect(rows(root)).toHaveLength(2);
    await user.click(statusTab('Waiting'));
    await waitFor(() => expect(rows(root)).toHaveLength(1));
    expect(location.search).toBe('?status=waiting');
    expect(api.calls.at(-1)!.path).toBe('/api/runs?status=waiting');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Factory tree' }), 'gate-demo');
    await waitFor(() => expect(location.search).toBe('?tree=gate-demo&status=waiting'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Mode' }), 'supervised');
    await waitFor(() => expect(api.calls.at(-1)!.path).toBe('/api/runs?tree=gate-demo&status=waiting&mode=supervised'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workflow' }), 'change');
    await waitFor(() => expect(api.calls.at(-1)!.path).toBe('/api/runs?tree=gate-demo&workflow=change&status=waiting&mode=supervised'));
    expect(location.pathname).toBe('/runs');
    expect(new URLSearchParams(location.search).get('workflow')).toBe('change');
  });

  it('a filter in the URL is read on every render, after the room cleared it', async () => {
    const waiting = { runs: [summary()], totals: totalsOf([summary()]) };
    const api = fakeApi({ ...routes({ 'GET /api/runs?status=waiting': waiting }), 'GET /api/room?after=0': [], 'GET /api/commands': [] });
    const live = new FakeLive();
    const ctx = makeCtx({ api, live, announce });
    history.replaceState(null, '', '/runs?status=waiting');
    document.body.replaceChildren();
    document.body.append(runsTab(ctx, parse(location.pathname, location.search)));
    await waitFor(() => expect(document.querySelectorAll('.run-row')).toHaveLength(1));
    // The room reads every run, which clears the held filter.
    document.body.replaceChildren(room(ctx));
    await waitFor(() => expect(ctx.state.runFilter).toEqual({}));
    document.body.replaceChildren(runsTab(ctx, parse('/runs', '?status=waiting')));
    await waitFor(() => expect(api.calls.at(-1)!.path).toBe('/api/runs?status=waiting'));
    await waitFor(() => expect(document.querySelectorAll('.run-row')).toHaveLength(1));
    expect(statusTab('Waiting').getAttribute('aria-selected')).toBe('true');
  });

  it('an older runs answer never lands over a newer one', async () => {
    let release: (v: unknown) => void = () => undefined;
    const slow = new Promise((resolve) => (release = resolve));
    const waiting = { runs: [summary()], totals: totalsOf([summary()]) };
    const api = fakeApi({ ...routes(), 'GET /api/runs': () => slow, 'GET /api/runs?status=waiting': waiting });
    const ctx = makeCtx({ api });
    const first = ctx.state.load('runs', {});
    await ctx.state.load('runs', { status: 'waiting' });
    release(routes()['GET /api/runs']);
    await first;
    expect(ctx.state.runs?.runs.map((r) => r.id)).toEqual(['run-1']);
    expect(ctx.state.runFilter).toEqual({ status: 'waiting' });
  });

  it('a read that a newer one replaced settles with the newer read\'s error: the Runs page and the Room show it', async () => {
    screens.runs = runsTab;
    try {
      // Every other runs read fails: the first of each pair answers late, after the read that replaced it has failed.
      let n = 0;
      const answer = { runs: [summary()], totals: totalsOf([summary()]) };
      const api = fakeApi({
        ...routes(),
        'GET /api/runs': () => (++n % 2 === 1 ? new Promise((resolve) => setTimeout(() => resolve(answer), 30)) : new ApiError(503, 'Runs are unavailable.')),
        'GET /api/room?after=0': [], 'GET /api/commands': [], 'GET /api/revision': { stale: false },
        'GET /api/cost': { run: null, day: { spent: 0, cap: 1 }, total: { spent: 0, cap: 1 } },
      });
      const ctx = makeCtx({ api, live: new FakeLive() });
      // Boot at /runs: the page reads, then the shell's read replaces it and fails.
      history.replaceState(null, '', '/runs');
      document.body.replaceChildren();
      await boot(document.body, ctx);
      const list = await waitFor(() => document.querySelector('.run-list') as HTMLElement);
      await waitFor(() => expect(within(list).getByRole('alert').textContent).toBe('Runs are unavailable.'));
      expect(within(list).getByRole('button', { name: 'Try again' })).toBeTruthy();
      expect(list.textContent).not.toContain('Loading');
      expect(n).toBe(2);
      // The Room's read of every run is replaced by another that fails.
      document.body.replaceChildren(room(ctx));
      void ctx.state.load('runs').catch(() => undefined);
      const decisions = screen.getByRole('region', { name: 'Open decisions' });
      const path = screen.getByRole('region', { name: 'Run path' });
      for (const panel of [decisions, path]) {
        await waitFor(() => expect(within(panel).getByRole('alert').textContent).toBe('Runs are unavailable.'));
        expect(within(panel).getByRole('button', { name: 'Try again' })).toBeTruthy();
      }
      expect(n).toBe(4);
    } finally {
      delete screens.runs;
    }
  });

  it('a filter survives a visit to the room and back', async () => {
    screens.room = room;
    screens.runs = runsTab;
    try {
      const waiting = { runs: [summary()], totals: totalsOf([summary()]) };
      const api = fakeApi({
        ...routes({ 'GET /api/runs?status=waiting': waiting }),
        'GET /api/room?after=0': [], 'GET /api/commands': [], 'GET /api/revision': { stale: false },
        'GET /api/cost': { run: null, day: { spent: 0, cap: 1 }, total: { spent: 0, cap: 1 } },
      });
      history.replaceState(null, '', '/runs?status=waiting');
      document.body.replaceChildren();
      const user = userEvent.setup();
      await boot(document.body, makeCtx({ api, live: new FakeLive() }));
      await waitFor(() => expect(document.querySelectorAll('.run-row')).toHaveLength(1));
      await user.click(within(screen.getByRole('navigation', { name: 'Workspace' })).getByRole('link', { name: 'Room' }));
      await waitFor(() => expect(api.calls.at(-1)?.path).not.toBe('/api/runs?status=waiting'));
      await waitFor(() => expect(document.querySelector('.room')).not.toBeNull());
      history.back();
      await waitFor(() => expect(location.search).toBe('?status=waiting'));
      await waitFor(() => expect(document.querySelectorAll('.run-row')).toHaveLength(1));
      expect(statusTab('Waiting').getAttribute('aria-selected')).toBe('true');
      expect(api.calls.filter((c) => c.path === '/api/runs?status=waiting').length).toBeGreaterThanOrEqual(2);
    } finally {
      delete screens.room;
      delete screens.runs;
    }
  });

  it('status pills and mode badge', async () => {
    const { root } = await openList();
    const [first, second] = rows(root);
    expect(first!.querySelector('.pill.waiting')?.textContent).toBe('Waiting');
    expect(first!.querySelector('.cell-status')?.textContent).toBe('Waiting · 1 gate');
    expect(first!.querySelector('.pill.mode')?.textContent).toBe('supervised');
    expect(second!.querySelector('.pill.completed')?.textContent).toBe('Completed');
    // A run without a mode carries no badge (R-15: no caption repeated on every row).
    expect(second!.querySelector('.pill.mode')).toBeNull();
    expect(first!.querySelector('a.run-link')?.getAttribute('href')).toBe('/runs/run-1');
    expect(first!.querySelector('.run-id')?.textContent).toBe('run-1');
    expect(first!.textContent).toContain('Ana Lima');
    expect(first!.textContent).not.toContain(ana.handle);
    // Every run here is scripted: the label is said once, above the table, and on no row.
    expect(root.querySelector('.table-note')?.textContent).toBe(`Scripted runs · ${NOT_SPEC}`);
    for (const row of rows(root)) expect(row.textContent).not.toContain(NOT_SPEC);
    // The table has its column headers, and no decorative icon square.
    expect(within(screen.getByRole('table', { name: 'Factory runs' })).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Request', 'Automation', 'Requester', 'Status', 'Events', 'Cost', 'Started']);
    expect(root.querySelector('.rowicon')).toBeNull();
  });

  it('each row shows the run\'s observed path under its request, as the reference\'s rows do', async () => {
    const walked = summary({ id: 'run-3', path: ['Request', 'Draft the change', 'approval', 'Complete'] });
    const { root } = await openList('/runs', { 'GET /api/runs': { runs: [walked, summary({ id: 'run-4' })], totals: totalsOf([walked]) } });
    const [first, second] = rows(root);
    expect(first!.querySelector('.cell-request .run-path')?.textContent).toBe('Request → Draft the change → approval → Complete');
    // A run with no recorded step yet shows no empty line.
    expect(second!.querySelector('.run-path')).toBeNull();
  });

  it('with scripted and other runs mixed, each scripted row carries the label', async () => {
    const plain = summary({ id: 'run-3', scripted: false, request: 'A real run' });
    const { root } = await openList('/runs', { 'GET /api/runs': { runs: [summary(), plain], totals: totalsOf([summary(), plain]) } });
    expect(root.querySelector('.table-note')?.textContent).toBe(`Scripted runs are marked · ${NOT_SPEC}`);
    expect(rows(root).map((row) => row.textContent!.includes(NOT_SPEC))).toEqual([true, false]);
  });

  it('a click anywhere on a row opens its run', async () => {
    const { root, user } = await openList();
    let opened = '';
    root.addEventListener('click', (e) => {
      const a = (e.target as Element).closest('a');
      if (a) {
        e.preventDefault();
        opened = a.getAttribute('href')!;
      }
    });
    await user.click(rows(root)[1]!.querySelector('.cell-cost')!);
    expect(opened).toBe('/runs/run-2');
  });

  it('a row click with a modifier, a middle click or one that ends a text selection is left to the browser', async () => {
    const { root, user } = await openList();
    const opened: string[] = [];
    root.addEventListener('click', (e) => {
      const a = (e.target as Element).closest('a');
      if (a) {
        e.preventDefault();
        opened.push(a.getAttribute('href')!);
      }
    });
    const cell = () => rows(root)[1]!.querySelector('.cell-cost')! as HTMLElement;
    for (const key of ['Control', 'Meta', 'Shift', 'Alt']) {
      await user.keyboard(`{${key}>}`);
      await user.click(cell());
      await user.keyboard(`{/${key}}`);
    }
    await user.pointer({ keys: '[MouseMiddle]', target: cell() });
    expect(opened).toEqual([]);
    // A drag that selects text in the row ends in a click; it selects, it does not open.
    const range = document.createRange();
    range.selectNodeContents(rows(root)[1]!.querySelector('.cell-requester')!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    cell().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(opened).toEqual([]);
    // So does a drag that starts in another row and ends in this one.
    getSelection()!.setBaseAndExtent(rows(root)[0]!.querySelector('.cell-requester')!, 0, rows(root)[1]!.querySelector('.cell-requester')!, 0);
    cell().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(opened).toEqual([]);
    getSelection()!.removeAllRanges();
    await user.click(cell());
    expect(opened).toEqual(['/runs/run-2']);
  });

  it('the runs table keeps explicit table roles, so the narrow two-line layout is still read as a table', async () => {
    const { root } = await openList();
    const table = screen.getByRole('table', { name: 'Factory runs' });
    expect(table.getAttribute('role')).toBe('table');
    expect([...table.querySelectorAll('thead, tbody')].map((g) => g.getAttribute('role'))).toEqual(['rowgroup', 'rowgroup']);
    expect([...table.querySelectorAll('tr')].every((tr) => tr.getAttribute('role') === 'row')).toBe(true);
    expect([...table.querySelectorAll('th')].every((th) => th.getAttribute('role') === 'columnheader')).toBe(true);
    expect([...root.querySelectorAll('.run-row td')].every((td) => td.getAttribute('role') === 'cell')).toBe(true);
    expect(within(table).getAllByRole('row')).toHaveLength(3);
  });

  it('the status tabs control a tab panel labelled by the chosen tab', async () => {
    const { user } = await openList('/runs', { 'GET /api/runs?status=waiting': { runs: [summary()], totals: totalsOf([summary()]) } });
    const panel = screen.getByRole('tabpanel');
    for (const tab of screen.getAllByRole('tab')) expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(statusTab('All').id);
    expect(within(panel).getByRole('table', { name: 'Factory runs' })).toBeTruthy();
    await user.click(statusTab('Waiting'));
    await waitFor(() => expect(panel.getAttribute('aria-labelledby')).toBe(statusTab('Waiting').id));
  });

  it('a visually hidden dark notice has no padding, border or margin of its own', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
    const trace = readFileSync(path.join(src, 'trace.css'), 'utf8');
    const body = /\n\.visually-hidden \{([^}]*)\}/.exec(trace)![1]!;
    for (const reset of [/\bpadding: 0;/, /\bborder: 0;/, /\bmargin: 0;/]) expect(body).toMatch(reset);
    // trace.css loads after style.css, whose .dark-notice sets all three at the same specificity.
    const main = readFileSync(path.join(src, 'main.ts'), 'utf8');
    expect(main.indexOf("'./trace.css'")).toBeGreaterThan(main.indexOf("'./style.css'"));
  });

  it('status tabs work from the keyboard', async () => {
    const { root, user } = await openList('/runs', { 'GET /api/runs?status=waiting': { runs: [summary()], totals: totalsOf([summary()]) } });
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    statusTab('All').focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(rows(root)).toHaveLength(1));
    expect(location.search).toBe('?status=waiting');
    expect(document.activeElement).toBe(statusTab('Waiting'));
    expect(statusTab('Waiting').getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Home}');
    await waitFor(() => expect(rows(root)).toHaveLength(2));
    expect(location.search).toBe('');
  });

  it('totals show runs, cost and open gates for the filtered list', async () => {
    const { root, user } = await openList('/runs', { 'GET /api/runs?status=waiting': { runs: [summary()], totals: totalsOf([summary()]) } });
    // One quiet line, with each tree's share when more than one tree has runs; no tiles (R-15).
    expect(summaryLine()).toBe('2 runs · $0.35 · 1 open gate · city-demo 1 ($0.10) · gate-demo 1 ($0.25)');
    expect(root.querySelector('.status-filter, .run-figures, .tree-totals')).toBeNull();
    expect(tabTexts()).toEqual(['All2', 'Waiting1', 'Running0', 'Completed1', 'Stopped0']);
    await user.click(statusTab('Waiting'));
    await waitFor(() => expect(rows(root)).toHaveLength(1));
    expect(summaryLine()).toBe('1 run · $0.25 · 1 open gate');
    // The tabs keep counting every status of the list without its status filter.
    expect(tabTexts()).toEqual(['All2', 'Waiting1', 'Running0', 'Completed1', 'Stopped0']);
    expect(statusTab('Waiting').getAttribute('aria-selected')).toBe('true');
  });

  it('a live run replaces one row and recomputes the totals with no request', async () => {
    const { root, api, live } = await openList();
    const before = api.calls.length;
    const untouched = rows(root)[1];
    live.emit({ type: 'run', summary: summary({ status: 'completed', openGates: 0, costUsd: 0.5 }) });
    await waitFor(() => expect(rows(root)[0]!.querySelector('.pill.completed')).not.toBeNull());
    expect(rows(root)[1]).toBe(untouched);
    expect(summaryLine()).toBe('2 runs · $0.60 · 0 open gates · city-demo 1 ($0.10) · gate-demo 1 ($0.50)');
    expect(tabTexts()).toEqual(['All2', 'Waiting0', 'Running0', 'Completed2', 'Stopped0']);
    expect(api.calls.length).toBe(before);
  });

  it('after a reconnect the runs list is read again with its filter', async () => {
    const { api, live } = await openList('/runs?status=waiting', { 'GET /api/runs?status=waiting': { runs: [summary()], totals: totalsOf([summary()]) } });
    const before = runsCalls(api).length;
    live.open();
    await waitFor(() => expect(runsCalls(api).length).toBe(before + 1));
    expect(runsCalls(api).at(-1)!.path).toBe('/api/runs?status=waiting');
  });

  it('filters by person and by request text', async () => {
    const { root, api, user } = await openList('/runs', {
      'GET /api/runs?requester=member-bbbbbb': { runs: [], totals: totalsOf([]) },
      'GET /api/runs?requester=member-bbbbbb&q=river': { runs: [], totals: totalsOf([]) },
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Person' }), 'Sam Ortiz');
    await waitFor(() => expect(location.search).toBe('?requester=member-bbbbbb'));
    await user.type(screen.getByRole('searchbox', { name: 'Find a run' }), 'river');
    await waitFor(() => expect(api.calls.at(-1)!.path).toBe('/api/runs?requester=member-bbbbbb&q=river'));
    expect(location.search).toBe('?requester=member-bbbbbb&q=river');
    await waitFor(() => expect(root.querySelector('.run-list')?.textContent).toContain('No runs match these filters.'));
  });

  it('dark notice shows on a dark run', async () => {
    const dark = summary({ id: 'run-9', mode: 'dark', displayName: 'Change review · Dark', status: 'completed', openGates: 0 });
    const { root } = await openList('/runs', { 'GET /api/runs': { runs: [dark], totals: totalsOf([dark]) } });
    const row = rows(root)[0]!;
    const notice = row.querySelector('.dark-notice');
    expect(notice?.textContent).toBe(DARK_NOTICE);
    expect(row.querySelector('.dark-flag')?.textContent).toBe('Dark');
    // The whole sentence is the row link's accessible description.
    expect(row.querySelector('a.run-link')?.getAttribute('aria-describedby')).toBe(notice?.id);
  });

  // -------------------------------------------------------------------------------------------------------------
  // The run page

  it('dark notice shows on the run page and in the inspector', async () => {
    const dark = summary({ mode: 'dark', displayName: 'Change review · Dark', status: 'completed', openGates: 0 });
    const { root } = await openRun(2, { 'GET /api/runs/run-1': detail(dark, { gates: [] }) });
    const notices = [...root.querySelectorAll('.dark-notice')];
    expect(notices.map((n) => n.textContent)).toEqual([DARK_NOTICE, DARK_NOTICE]);
    expect(notices[1]!.closest('.teaching')).not.toBeNull();
  });

  it('timeline groups by stage with displayName labels', async () => {
    await openRun();
    const heads = [...timelineEl().querySelectorAll('.stagehead')];
    expect(heads.map((h) => h.textContent)).toEqual(['Start', 'Stage · Draft the changedraft', 'Stage · Reviewreview']);
    // The key, the stage's identity, stays beside its label.
    expect(heads[1]!.querySelector('code')?.textContent).toBe('draft');
    expect(eventLinks().map((a) => a.getAttribute('href'))).toEqual(['/runs/run-1/1', '/runs/run-1/2', '/runs/run-1/3', '/runs/run-1/4', '/runs/run-1/5', '/runs/run-1/6']);
  });

  it('each timeline row names its tool and the component that recorded it, as the reference\'s rows do', async () => {
    await openRun();
    const row = (seq: number) => eventLinks().find((a) => a.getAttribute('href') === `/runs/run-1/${seq}`)!;
    expect(row(2).querySelector('strong')!.textContent).toBe('Tool requested · write_file');
    expect(row(2).textContent).toContain('tool.call · hooks.tap · scripted');
    expect(row(3).querySelector('strong')!.textContent).toBe('Move refused · move');
    expect(row(3).textContent).toContain('move.rejected · engine');
    expect(row(3).textContent).not.toContain('scripted');
    expect(row(1).querySelector('strong')!.textContent).toBe('Command received');
    expect(row(6).textContent).toContain('turn · harness · scripted');
  });

  it('timeline pages long runs', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => item(i + 1, { stage: i < 600 ? 'draft' : 'review', time: '2026-12-14T09:00:00Z' }));
    const big = detail(summary({ events: 1000 }), {
      stages: [{ key: 'draft', label: 'Draft the change', items: many.slice(0, 600) }, { key: 'review', label: 'Review', items: many.slice(600) }],
      path: [], refused: [], gates: [], tools: [],
    });
    const { user } = await openRun(1, { 'GET /api/runs/run-1': big });
    expect(eventLinks()).toHaveLength(200);
    for (const shown of [400, 600, 800, 1000]) {
      await user.click(within(timelineEl()).getByRole('button', { name: 'Show 200 more' }));
      expect(eventLinks()).toHaveLength(shown);
    }
    expect(within(timelineEl()).queryByRole('button', { name: /more/ })).toBeNull();
  });

  it('scripted rows are marked, and not spec semantics is said once above the timeline', async () => {
    await openRun(2);
    for (const a of eventLinks()) {
      const scripted = ['/runs/run-1/2', '/runs/run-1/4', '/runs/run-1/6'].includes(a.getAttribute('href')!);
      expect(a.textContent!.includes(' · scripted'), a.getAttribute('href')!).toBe(scripted);
      expect(a.textContent).not.toContain(NOT_SPEC);
    }
    expect(timelineEl().querySelector('.table-note')?.textContent).toBe(`Rows marked scripted come from scripted workers · ${NOT_SPEC}`);
    // The scripted label is never Codex's "Scripted".
    expect(timelineEl().textContent).not.toMatch(/\bScripted\b/);
  });

  it('every scripted row is marked in the timeline, and the inspector says not spec semantics', async () => {
    const { user } = await openRun(6);
    const scripted = eventLinks().filter((a) => a.textContent!.includes(' · scripted')).map((a) => a.getAttribute('href'));
    expect(scripted).toEqual(['/runs/run-1/2', '/runs/run-1/4', '/runs/run-1/6']);
    expect(inspectorEl().textContent).toContain(NOT_SPEC);
    await user.click(eventLinks()[0]!);
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 1'));
    expect(inspectorEl().querySelector('.event-summary')!.textContent).not.toContain(NOT_SPEC);
  });

  it('the not spec semantics note appears when the first scripted row arrives live', async () => {
    const plain = detail(summary(), {
      stages: [{ key: '', label: 'Start', items: [ITEMS.start] }],
      path: [{ kind: 'request', key: 'request', label: 'Request', seq: 1 }],
      refused: [], tools: [], sessions: [], gates: [],
    });
    const { live } = await openRun(1, { 'GET /api/runs/run-1': plain });
    const note = () => timelineEl().querySelector<HTMLElement>('.table-note');
    expect(note() === null || note()!.hidden).toBe(true);
    live.emit({ type: 'event', event: event(2, { kind: 'tool.call' }), item: ITEMS.call });
    await waitFor(() => expect(eventLinks()).toHaveLength(2));
    expect(note()!.hidden).toBe(false);
    expect(note()!.textContent).toBe(`Rows marked scripted come from scripted workers · ${NOT_SPEC}`);
  });

  it('a re-read of the run with the same event data keeps the inspector: its focus and its open envelope', async () => {
    const { ctx, user } = await openRun(6);
    const envelope = inspectorEl().querySelector('details.raw-event') as HTMLDetailsElement;
    await user.click(within(envelope).getByText('Full event envelope'));
    await waitFor(() => expect(envelope.open).toBe(true));
    const discussButton = within(inspectorEl()).getByRole('button', { name: 'Discuss event' });
    discussButton.focus();
    // A reconnect's catch-up or a live run change reads the run again: the summary moved on, the event did not.
    await ctx.state.load('run', 'run-1');
    await new Promise((r) => setTimeout(r, 0));
    expect(inspectorEl().querySelector('details.raw-event')).toBe(envelope);
    expect(envelope.open).toBe(true);
    expect(document.activeElement).toBe(discussButton);
  });

  it('when the selected event\'s data changes, the inspector is drawn again with its focus and open sections kept', async () => {
    let result = 'x'.repeat(2000);
    const { ctx, user } = await openRun(4, {
      'GET /api/runs/run-1': () => detail(summary(), { tools: [{ seq: 2, tool: 'write_file', args: '{"path":"a.md"}', result, truncated: true, fullChars: 500000, ms: 12, costUsd: null, verdicts: [] }] }),
    });
    const envelope = inspectorEl().querySelector('details.raw-event') as HTMLDetailsElement;
    await user.click(within(envelope).getByText('Full event envelope'));
    await waitFor(() => expect(envelope.open).toBe(true));
    within(inspectorEl()).getByRole('button', { name: 'Discuss event' }).focus();
    result = 'y'.repeat(2000);
    await ctx.state.load('run', 'run-1');
    await waitFor(() => expect(inspectorEl().querySelector('pre.tool-result')!.textContent).toBe('y'.repeat(2000)));
    const again = inspectorEl().querySelector('details.raw-event') as HTMLDetailsElement;
    expect(again.open).toBe(true);
    expect(again.querySelector('pre')!.textContent).not.toBe('');
    expect(document.activeElement).toBe(within(inspectorEl()).getByRole('button', { name: 'Discuss event' }));
  });

  it('tool card shows truncation', async () => {
    await openRun(4);
    const card = inspectorEl().querySelector('.tool-card') as HTMLElement;
    expect(within(card).getByText('write_file')).toBeTruthy();
    expect(card.textContent).toContain('Showing 2,000 of 500,000 characters.');
    expect(card.querySelector('pre.tool-result')!.textContent).toHaveLength(2000);
  });

  it('selecting an event opens the inspector', async () => {
    const { user } = await openRun();
    await user.click(eventLinks()[4]!);
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 5'));
    expect(location.pathname).toBe('/runs/run-1/5');
    const inspector = inspectorEl();
    const cited = within(inspector).getByRole('link', { name: '5.3 Blueprint' });
    expect(cited.getAttribute('href')).toBe('/architecture/maps?node=spec%3Asection%3ASPEC.md%235.3');
    const line = within(inspector).getByRole('link', { name: 'factory.yaml · line 14' });
    expect(line.getAttribute('href')).toBe('/factory/gate-demo/source?file=factory.yaml&line=14');
    expect(within(inspector).getByRole('link', { name: 'engine.ts' }).getAttribute('href')).toBe('/architecture/maps?node=rt%3Amodule%3Apackages%2Fruntime%2Fsrc%2Fengine.ts');
    expect(inspector.textContent).toContain('Component · engine');
    // The gate's prompt as the run recorded it.
    expect(inspector.querySelector('.factory-quote q')?.textContent).toBe('Approve this change to the onboarding copy?');
    expect(eventLinks()[4]!.getAttribute('aria-current')).toBe('step');
  });

  it('a located tree line says how it was found', async () => {
    await openRun(5);
    expect(within(inspectorEl()).getByText('Located by gate key.')).toBeTruthy();
  });

  it('the inspector keeps cited and related apart', async () => {
    const { user } = await openRun(5);
    const block = (heading: string) => within(inspectorEl()).getByText(heading).closest('.teach-block') as HTMLElement;
    const cited = block('Cited by the event');
    expect(within(cited).getAllByRole('link').map((a) => a.textContent)).toEqual(['5.3 Blueprint']);
    expect(cited.textContent).not.toContain('S-079');
    const related = block('Related rule and code');
    expect(related.textContent).toContain('Suggested reading, not part of the event.');
    expect(within(related).getAllByRole('link').map((a) => a.textContent)).toEqual(['S-079 · A gate pauses the run', 'Run.call in engine.ts']);
    expect(within(related).getByRole('link', { name: 'S-079 · A gate pauses the run' }).getAttribute('href')).toBe('/architecture/maps?node=spec%3Astatement%3AS-079');
    expect(related.textContent).not.toContain('5.3 Blueprint');
    await user.click(eventLinks()[0]!);
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 1'));
    expect(block('Cited by the event').textContent).toContain('This event cites no spec section.');
  });

  it('the inspector shows the events of the same tool call', async () => {
    await openRun(3);
    const chain = inspectorEl().querySelector('.call-chain') as HTMLElement;
    const links = within(chain).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/runs/run-1/2', '/runs/run-1/3', '/runs/run-1/4']);
    expect(links.map((a) => a.getAttribute('aria-current'))).toEqual([null, 'step', null]);
  });

  it('previous and next move one event', async () => {
    const { user } = await openRun(3);
    await user.click(within(inspectorEl()).getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 4'));
    expect(location.pathname).toBe('/runs/run-1/4');
    await user.click(within(inspectorEl()).getByRole('button', { name: 'Previous' }));
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 3'));
    const list = timelineEl().querySelector('ol.events') as HTMLElement;
    list.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 4'));
    await user.keyboard('{ArrowRight}{ArrowRight}');
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 6'));
    expect(within(inspectorEl()).getByRole('button', { name: 'Next' })).toHaveProperty('disabled', true);
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(location.pathname).toBe('/runs/run-1/5'));
    // Arrow keys in the filter box move its caret, not the selection.
    await user.type(within(timelineEl()).getByRole('searchbox', { name: 'Filter events' }), 'a{ArrowLeft}');
    expect(location.pathname).toBe('/runs/run-1/5');
  });

  it('the full envelope opens on request and shows handles, never names', async () => {
    const { user } = await openRun(6);
    const envelope = inspectorEl().querySelector('details.raw-event') as HTMLDetailsElement;
    expect(envelope.querySelector('pre')?.textContent ?? '').toBe('');
    await user.click(within(envelope).getByText('Full event envelope'));
    await waitFor(() => expect(envelope.querySelector('pre')?.textContent).toContain(ana.handle));
    expect(envelope.querySelector('pre')!.textContent).not.toContain('Ana Lima');
    // The readable turn uses the name.
    expect(inspectorEl().querySelector('.event-summary')!.textContent).toContain('Request from Ana Lima');
  });

  it('discuss event attaches the event to the room composer', async () => {
    const { user } = await openRun(5);
    await user.click(within(inspectorEl()).getByRole('button', { name: 'Discuss event' }));
    expect(location.pathname).toBe('/room');
    expect(discussion.reference).toEqual({ kind: 'event', run: 'run-1', seq: 5, label: 'run-1 · event 5' });
    expect(discussion.focus).toBe(true);
  });

  it('a live event appends to an open run', async () => {
    const { api, live } = await openRun(6);
    const before = api.calls.length;
    const next = item(7, { stage: 'review', title: 'Run completed', kind: 'run.completed', source: 'runtime', scripted: false });
    live.emit({ type: 'event', event: event(7, { kind: 'run.completed', source: 'runtime' }), item: next });
    await waitFor(() => expect(eventLinks().map((a) => a.getAttribute('href')).at(-1)).toBe('/runs/run-1/7'));
    expect(eventLinks().at(-1)!.textContent).toContain('Run completed');
    // An event of another run is not this page's.
    live.emit({ type: 'event', event: event(8, { run: 'run-2' }), item: item(8) });
    expect(eventLinks()).toHaveLength(7);
    expect(api.calls.length).toBe(before);
    expect(screen.getByRole('region', { name: 'Observed run path' }).textContent).toContain('Complete');
  });

  it('a live accepted answer is a step on the path strip; a refused one is not', async () => {
    const { live } = await openRun(6);
    const answered = (seq: number, accepted: boolean) =>
      live.emit({
        type: 'event',
        event: event(seq, { kind: 'gate.answered', source: 'person', payload: { gate: 'approval', answer: 'approve', accepted } }),
        item: item(seq, { stage: 'review', title: 'Gate answered', kind: 'gate.answered', source: 'person', scripted: false }),
      });
    answered(7, false);
    answered(8, true);
    const strip = screen.getByRole('region', { name: 'Observed run path' });
    await waitFor(() => expect([...strip.querySelectorAll('.trace-path a')].map((a) => a.getAttribute('href')).at(-1)).toBe('/runs/run-1/8'));
    const steps = [...strip.querySelectorAll<HTMLAnchorElement>('.trace-path a')];
    expect(steps.at(-1)!.textContent).toContain('approve');
    expect(steps.some((a) => a.getAttribute('href') === '/runs/run-1/7')).toBe(false);
  });

  it('live events that arrive before the run is read are kept, and the held detail is never changed', async () => {
    let release: () => void = () => undefined;
    const late = new Promise<void>((resolve) => (release = resolve));
    history.replaceState(null, '', '/runs/run-1');
    const api = fakeApi(routes({ 'GET /api/runs/run-1': () => late.then(() => detail(summary())) }));
    const live = new FakeLive();
    const { root, ctx } = mount((c) => runPage(c, 'run-1'), { api, live, announce });
    ctx.state.connect(live);
    live.open();
    // Event 6 is also in the read; event 7 is not.
    live.emit({ type: 'event', event: event(6), item: ITEMS.turn });
    live.emit({ type: 'event', event: event(7, { kind: 'run.completed', source: 'runtime' }), item: item(7, { stage: 'review', title: 'Run completed', kind: 'run.completed', source: 'runtime', scripted: false }) });
    release();
    await waitFor(() => expect(root.querySelector('.timeline')).not.toBeNull());
    expect(eventLinks().map((a) => a.getAttribute('href'))).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `/runs/run-1/${n}`));
    const held = ctx.state.run as RunDetail;
    expect(held.stages.flatMap((g) => g.items).map((i) => i.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('the path strip links each step to its event', async () => {
    const { user } = await openRun(1);
    const strip = screen.getByRole('region', { name: 'Observed run path' });
    const steps = [...strip.querySelectorAll<HTMLAnchorElement>('.trace-path a')];
    expect(steps.map((a) => a.getAttribute('href'))).toEqual(['/runs/run-1/1', '/runs/run-1/2', '/runs/run-1/5', '/runs/run-1/5']);
    expect(steps[0]!.getAttribute('aria-current')).toBe('step');
    // Refused moves are listed under it.
    const refused = within(strip).getByRole('link', { name: 'move #3' });
    expect(refused.getAttribute('href')).toBe('/runs/run-1/3');
    expect(strip.textContent).toContain('Refused moves');
    await user.click(refused);
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 3'));
    expect(steps[1]!.getAttribute('aria-current')).toBe('step');
  });

  it('a historical run says so', async () => {
    const old = summary({ historical: true });
    const { root } = await openRun(undefined, { 'GET /api/runs/run-1': detail(old, { gates: [{ ...detail(old).gates[0]!, prompt: 'The prompt as the earlier tree said it.' }] }) });
    expect(root.textContent).toContain('Started on an earlier factory revision.');
    // Its gate cannot be answered from here.
    expect(screen.queryByRole('button', { name: 'Review decision' })).toBeNull();
    const { user } = { user: userEvent.setup() };
    await user.click(eventLinks()[4]!);
    await waitFor(() => expect(inspectorEl().getAttribute('aria-label')).toBe('Inside event 5'));
    expect(inspectorEl().querySelector('.factory-quote q')?.textContent).toBe('The prompt as the earlier tree said it.');
    // The tree line is the earlier tree's: shown, not linked into the loaded tree.
    expect(within(inspectorEl()).queryByRole('link', { name: /factory\.yaml/ })).toBeNull();
    expect(inspectorEl().textContent).toContain('factory.yaml · line 14');
  });

  it('a waiting run on the loaded tree offers its decision', async () => {
    await openRun();
    expect(screen.getByRole('button', { name: 'Review decision' })).toBeTruthy();
  });

  it('mode badge and status on the run page', async () => {
    const { root } = await openRun();
    const head = root.querySelector('.pagehead') as HTMLElement;
    expect(head.querySelector('h1')?.textContent).toBe('Tighten the onboarding copy');
    expect(head.querySelector('.pill.waiting')?.textContent).toBe('Waiting for review');
    expect(head.querySelector('.pill.mode')?.textContent).toBe('supervised');
  });

  it('a script outside the repo is listed by its file name with a note, never a directory or a source button', () => {
    const ctx = makeCtx({ api: fakeApi({}) });
    document.body.replaceChildren(scriptSteps(ctx, [{ key: 'gate-demo/review@later', file: 'later-review.yaml', outside: true }]));
    const item = screen.getByRole('listitem');
    expect(item.textContent).toContain('later-review.yaml');
    expect(within(item).getByText('outside the repo')).toBeTruthy();
    expect(within(item).queryByRole('button')).toBeNull();
  });

  it('the transcript shows the session turns and opens the tree scripts', async () => {
    const { user, api } = await openRun(1, { 'GET /api/source?file=examples%2Fscripts%2Fgate-approve.yaml': 'turns:\n  - say: hello\n' });
    await user.click(screen.getByRole('button', { name: 'Transcript' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('link', { name: /Turn 1 · writer · #6/ }).getAttribute('href')).toBe('/runs/run-1/6');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'gate-demo/review' })).toBeTruthy());
    expect(within(dialog).getByRole('button', { name: 'gate-demo/review@reject' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'city-demo/city' })).toBeNull();
    // Said once for the turns, not on each.
    expect(dialog.textContent!.split(NOT_SPEC).length - 1).toBe(2);
    expect(dialog.querySelector('.worker-turn')!.textContent).not.toContain(NOT_SPEC);
    await user.click(within(dialog).getByRole('button', { name: 'gate-demo/review' }));
    await waitFor(() => expect(api.calls.some((c) => c.path === '/api/source?file=examples%2Fscripts%2Fgate-approve.yaml')).toBe(true));
  });

  it('event payloads render as text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const { root } = await openRun(6, { ...teachingRoutes('run-1', { 6: { event: event(6, { payload: { message: evil, text: evil } }), teaching: teaching() } }) });
    expect(inspectorEl().textContent).toContain(evil);
    expect(root.querySelector('img')).toBeNull();
  });

  // -------------------------------------------------------------------------------------------------------------
  // The run's files (D-31)

  const PICTURE = { name: 'city.png', contentType: 'image/png', bytes: 10035, sha256: 'a'.repeat(64), stage: 'draw', seq: 4 };
  const PAGE = { name: 'city.html', contentType: 'text/html; charset=utf-8', bytes: 52000, sha256: 'b'.repeat(64), stage: 'draw', seq: 5 };
  const pictureRun = (over: Partial<RunDetail> = {}) => ({ 'GET /api/runs/run-1': detail(summary({ request: `/city for ${ana.handle}` }), { files: [PICTURE, PAGE], subject: `Gion for ${ana.handle}`, ...over }) });
  const filesEl = () => screen.getByRole('region', { name: 'Run files' });

  it('a published PNG shows as a figure on the run page, from the file route, with its place in the alt text', async () => {
    const { root } = await openRun(6, pictureRun());
    const img = within(filesEl()).getByRole('img');
    const src = new URL(img.getAttribute('src')!, 'http://surface.test');
    expect(src.pathname).toBe('/api/runs/run-1/files/city.png');
    // The latest version: a redraw publishes the same name again, so the event's seq keeps the browser from showing the old one.
    expect(src.searchParams.get('v')).toBe('4');
    // Names are shown, never handles; the subject is text.
    expect(img.getAttribute('alt')).toBe('Pocket City drawing of Gion for Ana Lima');
    // No layout shift: the box is sized before the picture arrives.
    expect(img.getAttribute('width')).toBe('1200');
    expect(img.getAttribute('height')).toBe('750');
    expect(img.closest('figure')!.querySelector('figcaption')!.textContent).toContain('city.png');
    expect(root.querySelectorAll('iframe, object, embed')).toHaveLength(0);
  });

  it('the HTML page is only a download, labelled as one, never framed', async () => {
    const { root } = await openRun(6, pictureRun());
    const download = within(filesEl()).getByRole('link', { name: 'Download the interactive page' });
    expect(download.hasAttribute('download')).toBe(true);
    const href = new URL(download.getAttribute('href')!, 'http://surface.test');
    expect(href.pathname).toBe('/api/runs/run-1/files/city.html');
    expect(href.searchParams.get('v')).toBe('5');
    expect(root.querySelectorAll('iframe, object, embed')).toHaveLength(0);
    expect(within(filesEl()).getAllByRole('img')).toHaveLength(1);
  });

  it('a run with no file shows no files region; a run with only a page shows its download alone', async () => {
    await openRun(6);
    expect(screen.queryByRole('region', { name: 'Run files' })).toBeNull();
    document.body.replaceChildren();
    await openRun(6, pictureRun({ files: [PAGE] }));
    expect(within(filesEl()).queryByRole('img')).toBeNull();
    expect(within(filesEl()).getByRole('link', { name: 'Download the interactive page' })).toBeTruthy();
  });

  it('a run id the file route cannot carry (a dot in it) shows no picture and no download, and the page never throws (T7-P)', async () => {
    const id = 'run.9';
    const { root } = await openRun(6, {
      'GET /api/runs/run.9': detail(summary({ id, request: '/city Gion' }), { files: [PICTURE, PAGE], subject: 'Gion' }),
      ...teachingRoutes(id),
    }, id);
    expect(root.querySelector('.timeline')).not.toBeNull();
    expect(screen.queryByRole('region', { name: 'Run files' })?.querySelectorAll('img, a[download]') ?? []).toHaveLength(0);
  });

  it('a value from an event stays text: a subject with markup is the alt text, as written', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await openRun(6, pictureRun({ subject: evil }));
    const imgs = within(filesEl()).getAllByRole('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.getAttribute('alt')).toBe(`Pocket City drawing of ${evil}`);
    expect(imgs[0]!.getAttribute('src')).not.toContain('x');
  });

  it('a redraw published live replaces the picture with its new version, with no read', async () => {
    const { api, live } = await openRun(6, pictureRun());
    const before = api.calls.length;
    const img = within(filesEl()).getByRole('img');
    live.emit({
      type: 'event',
      event: event(9, { kind: 'file.published', source: 'runtime', stage: 'draw', payload: { name: 'city.png', contentType: 'image/png', sha256: 'c'.repeat(64), stage: 'draw' } }),
      item: item(9, { kind: 'file.published', source: 'runtime', stage: 'draw', title: 'Run file published', scripted: false }),
    });
    await waitFor(() => expect(new URL(within(filesEl()).getByRole('img').getAttribute('src')!, 'http://surface.test').searchParams.get('v')).toBe('9'));
    // The same figure, its picture swapped: nothing around it moves.
    expect(within(filesEl()).getByRole('img')).toBe(img);
    expect(api.calls.length).toBe(before);
  });

  it('the files region holds no stat tile or big number (R-15)', async () => {
    const { root } = await openRun(6, pictureRun());
    expect(root.querySelectorAll('.stat, .tile, .kpi, .stat-tile, .metric')).toHaveLength(0);
    expect(filesEl().querySelectorAll('h1, h2').length).toBeLessThanOrEqual(1);
  });

  it('an unknown run shows the server copy with a way back', async () => {
    history.replaceState(null, '', '/runs/nope');
    const { root } = mount((c) => runPage(c, 'nope'), { api: fakeApi(routes()) });
    await waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toBe('No fake route for GET /api/runs/nope'));
    expect(within(root).getByRole('link', { name: 'All runs' }).getAttribute('href')).toBe('/runs');
  });

  it('the shell routes /runs and /runs/:id/:seq to the runs tab', async () => {
    screens.runs = runsTab;
    history.replaceState(null, '', '/runs/run-1/5');
    const api = fakeApi({ ...routes(), 'GET /api/cost': { run: null, day: { spent: 0, cap: 1 }, total: { spent: 0, cap: 1 } }, 'GET /api/cost?run=run-1': { run: { spent: 0, cap: 1 }, day: { spent: 0, cap: 1 }, total: { spent: 0, cap: 1 } }, 'GET /api/revision': { stale: false } });
    document.body.replaceChildren();
    await boot(document.body, makeCtx({ api, live: new FakeLive() }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Inside event 5' })).toBeTruthy());
    delete screens.runs;
  });
});

describe('runs header', () => {
  it('the summary under the title is one line, so the status tabs never move when the totals change', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/trace.css'), 'utf8');
    const body = /\.runs-summary \{([^}]*)\}/.exec(css)![1]!;
    expect(body).toMatch(/white-space: nowrap/);
    expect(body).toMatch(/text-overflow: ellipsis/);
    expect(body).toMatch(/overflow: hidden/);
  });
});
