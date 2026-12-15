// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandInfo, RunDetail, RunSummary, TimelineItem, ToolCard } from '@glass-factory/surface';
import { runTotals } from '@glass-factory/surface/browser';
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { blueprintView, BLUEPRINT_SECTION, drawingFrom } from '../src/blueprint.ts';
import { factoryPage, factoryTab } from '../src/factory.ts';
import { filePath, route } from '../src/router.ts';
import type { FactoryTree } from '../src/state.ts';
import { fakeApi, mount } from './harness.ts';

const NOT_SPEC = 'not spec semantics';
const enc = encodeURIComponent;

const command = (over: Partial<CommandInfo>): CommandInfo => ({ command: 'review', tree: 'gate-demo', automation: 'review', displayName: 'Change review · Supervised', mode: 'supervised', ...over });

const GATE_DEMO: FactoryTree = {
  name: 'gate-demo',
  commit: 'c0ffee1234567890c0ffee1234567890c0ffee12',
  check: { ok: true, findings: [] },
  files: [
    { path: 'automations/review/automation.md', kind: 'automation' },
    { path: 'automations/ship/automation.md', kind: 'automation' },
    { path: 'automations/tidy/automation.md', kind: 'automation' },
    { path: 'factory.yaml', kind: 'factory' },
    { path: 'notes/readme.txt', kind: 'other' },
    { path: 'skills/copy/SKILL.md', kind: 'skill' },
    { path: 'workers/doer/worker.md', kind: 'worker' },
    { path: 'workers/foreman/worker.md', kind: 'worker' },
  ],
  automations: {
    supervised: [command({})],
    twilight: [],
    dark: [command({ command: 'ship', automation: 'ship', displayName: 'Ship it · Dark', mode: 'dark' })],
    none: [command({ command: 'tidy', automation: 'tidy', displayName: 'tidy', mode: null })],
  },
  scripts: [],
};
const BROKEN: FactoryTree = {
  name: 'broken', commit: 'b'.repeat(40), check: { ok: false, findings: ['factory.yaml: schemaVersion must be "0.1"'] },
  files: [{ path: 'factory.yaml', kind: 'factory' }], automations: { supervised: [], twilight: [], dark: [], none: [command({ tree: 'broken', displayName: 'review', mode: null })] }, scripts: [],
};
const CITY: FactoryTree = {
  name: 'city-demo', commit: 'd'.repeat(40), check: { ok: true, findings: [] },
  files: [{ path: 'factory.yaml', kind: 'factory' }, { path: 'automations/city/automation.md', kind: 'automation' }, { path: 'workers/foreman/worker.md', kind: 'worker' }],
  automations: { supervised: [], twilight: [], dark: [], none: [command({ command: 'city', tree: 'city-demo', automation: 'city', displayName: 'City sketch', mode: null })] }, scripts: [],
};

const STAGES = [
  {
    key: 'draft', label: 'Draft the change', description: '', worker: 'foreman', prompt: 'Draft the change.', line: 15,
    gates: [{ name: 'approval', prompt: 'Show the draft.', alternatives: ['approve', 'reject'], line: 18 }],
    to: [
      { when: 'the approval gate answered approve', to: 'ship', line: 21 },
      { when: 'the approval gate answered reject', to: 'end', line: 23 },
    ],
  },
  { key: 'ship', label: 'Ship', description: '', worker: 'doer', prompt: 'Do this stage.', line: 27, gates: [], to: [{ when: null, to: 'end', line: 28 }] },
];
const WALK = [{ trigger: { automation: 'review', command: 'review', file: 'automations/review/automation.md' }, start: 'draft', stages: STAGES }];
const CITY_WALK = [{
  trigger: { automation: 'city', command: 'city', file: 'automations/city/automation.md' }, start: 'map',
  stages: [
    { key: 'map', label: 'Find the preset', description: '', worker: 'foreman', prompt: 'Match the city name to a preset.', line: 16, gates: [], to: [{ when: null, to: 'draw', line: 17 }] },
    { key: 'draw', label: 'Sketch the city', description: '', worker: 'foreman', prompt: 'Turn the preset into a city.', line: 21, gates: [], to: [{ when: null, to: 'end', line: 22 }] },
  ],
}];

const md = (text: string) => ({ type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }] });
const workerRead = (tree: string, worker: string) => `/api/factory/${tree}/file?path=${enc(`workers/${worker}/worker.md`)}&read=1`;

const HISTORY = [
  { sha: 'abc1234def5678abc1234def5678abc1234def56', author: 'Ana Lima', date: '2026-12-10T10:00:00+00:00', subject: 'Tighten the gate prompt (#12)', body: '', pr: 12 },
  { sha: '0123456789abcdef0123456789abcdef01234567', author: 'Sam Ortiz', date: '2026-12-01T09:30:00+00:00', subject: 'Add the review tree', body: 'First cut.', pr: null },
];

const YAML = ['schemaVersion: "0.1"', 'name: case', 'blueprint:', '  worker: foreman', '  start:', '    to: draft'].join('\n');
const FIELD = 'spec:field:factory#/properties/schemaVersion';
const fileRead = (text = YAML) => ({
  file: { path: 'factory.yaml', kind: 'factory', text },
  annotations: [
    { line: 1, keyPath: 'schemaVersion', node: FIELD, label: 'schemaVersion' },
    { line: 3, keyPath: 'blueprint', node: 'spec:field:factory#/properties/blueprint', label: 'blueprint' },
    { line: 4, keyPath: 'blueprint.stages.draft', node: 'spec:field:factory#/$defs/scope/properties/stages/additionalProperties', label: 'additionalProperties' },
  ],
});

const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: 'run-1', tree: 'gate-demo', automation: 'review', displayName: 'Change review · Supervised', workflow: 'change', mode: 'supervised', status: 'completed',
  startedAt: '2026-12-14T09:00:00Z', updatedAt: '2026-12-14T09:05:00Z', costUsd: 0.25, openGates: 0, scripted: true,
  requester: 'member-aaaaaa', request: 'Tighten the onboarding copy', events: 9, historical: false, build: { spec: 'spec-0', runtime: 'runtime-0' }, answers: [], path: [], ...over,
});
const item = (seq: number, over: Partial<TimelineItem> = {}): TimelineItem => ({
  seq, time: '2026-12-14T09:01:00Z', kind: 'turn', source: 'scripted', stage: null, title: 'Worker turn', summary: '', explanation: '', scripted: true, call: null, component: 'harness', tool: null, ...over,
});
const detail = (s: RunSummary, over: Partial<RunDetail> = {}): RunDetail => ({
  summary: s, darkNotice: null, revisions: { spec: 'b'.repeat(40), tree: 't'.repeat(40), runtime: 'a'.repeat(40) },
  path: [
    { kind: 'request', key: 'request', label: 'Request', seq: 1 },
    { kind: 'stage', key: 'draft', label: 'Draft the change', seq: 2 },
    { kind: 'gate', key: 'approval', label: 'approval', seq: 5 },
    { kind: 'stage', key: 'ship', label: 'Ship', seq: 7 },
    { kind: 'end', key: 'end', label: 'Complete', seq: 9 },
  ],
  refused: [], stages: [{ key: '', label: 'Start', items: [item(1)] }], decisions: [], sessions: [], tools: [], gates: [], ...over,
});

const HEIGHTS = [[3, 4, 0, 4, 3, 5], [4, 0, 11, 0, 3, 3], [2, 3, 4, 3, 0, 3], [3, 0, 2, 3, 2, 4]];
const NOTE = 'Scripted stand-in: this demo always sketches Paris. A real worker would look up the requested city.';
const sketch = (preset: Record<string, unknown>, seq = 8): ToolCard => ({
  seq, tool: 'city_sketch', args: JSON.stringify({ skill: 'city-sketch', scripted: true, note: NOTE, preset }),
  result: 'not executed: local runs have no tool sandbox (scripted)', truncated: false, fullChars: 56, ms: null, costUsd: null, verdicts: [],
});
const PARIS = { id: 'paris', name: 'Paris', river: 'Seine', accent: '#ad542a', heights: HEIGHTS };
const cityRun = summary({ id: 'run-city', tree: 'city-demo', automation: 'city', displayName: 'City sketch', mode: null, request: 'Tokyo, please' });
const cityDetail = (tools: ToolCard[]) =>
  detail(cityRun, {
    path: [
      { kind: 'request', key: 'request', label: 'Request', seq: 1 },
      { kind: 'stage', key: 'map', label: 'Find the preset', seq: 3 },
      { kind: 'stage', key: 'draw', label: 'Sketch the city', seq: 6 },
      { kind: 'end', key: 'end', label: 'Complete', seq: 12 },
    ],
    stages: [{ key: 'draw', label: 'Sketch the city', items: [item(8, { kind: 'tool.call', stage: 'draw', call: 'c1' })] }],
    tools,
  });

const BASE = {
  '/api/factory': [BROKEN, CITY, GATE_DEMO],
  '/api/factory/gate-demo/walkthrough': WALK,
  '/api/factory/gate-demo/history': HISTORY,
  [workerRead('gate-demo', 'foreman')]: { file: { path: 'workers/foreman/worker.md', kind: 'worker', text: '' }, annotations: [], meta: { description: 'Routes the work.' }, body: md('You are the foreman.') },
  [workerRead('gate-demo', 'doer')]: { file: { path: 'workers/doer/worker.md', kind: 'worker', text: '' }, annotations: [], meta: {}, body: md('You do the work.') },
  '/api/factory/broken/walkthrough': [],
  '/api/factory/broken/history': [],
  '/api/factory/city-demo/walkthrough': CITY_WALK,
  '/api/factory/city-demo/history': [],
  [`/api/factory/gate-demo/file?path=${enc('factory.yaml')}`]: fileRead(),
};

const at = (href: string) => history.replaceState(null, '', href);

beforeEach(() => {
  at('/factory');
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('factory tab', () => {
  it('the page carries the reference\'s title and subtitle', async () => {
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi(BASE) });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Factory definition');
    expect(screen.getByText('Choose a type of work, follow its stages and inspect the source that defines them.')).toBeTruthy();
  });

  it('a tree opens on its walkthrough', async () => {
    const api = fakeApi(BASE);
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    // The trigger with its command, and its file in Source.
    const trigger = await within(walk).findByRole('region', { name: 'Trigger' });
    expect(within(trigger).getByText('/review')).toBeTruthy();
    expect(within(trigger).getByRole('link', { name: /automations\/review\/automation\.md/ }).getAttribute('href')).toBe(filePath('gate-demo', 'automations/review/automation.md'));
    // The worker's instructions, rendered through prose (a paragraph from the syntax tree).
    const instructions = await within(walk).findByText('You are the foreman.');
    expect(instructions.tagName).toBe('P');
    // Each stage in order, with its label, key, worker, prompt, gates and routes, each with a Line link.
    const stages = within(walk).getAllByRole('article');
    expect(stages.map((s) => within(s).getByRole('heading', { level: 3 }).textContent)).toEqual(['Draft the change', 'Ship']);
    const draft = stages[0]!;
    expect(within(draft).getByText('draft').tagName).toBe('CODE');
    expect(within(draft).getByRole('link', { name: 'foreman' }).getAttribute('href')).toBe(filePath('gate-demo', 'workers/foreman/worker.md'));
    expect(within(draft).getByText('Draft the change.')).toBeTruthy();
    expect(within(draft).getByRole('link', { name: /^Line 15\b/ }).getAttribute('href')).toBe('/factory/gate-demo/source?file=factory.yaml&line=15');
    const gate = within(draft).getByRole('group', { name: 'Gate approval' });
    expect(within(gate).getByText('Show the draft.')).toBeTruthy();
    expect(within(gate).getByText('approve · reject')).toBeTruthy();
    expect(within(gate).getByRole('link', { name: /^Line 18\b/ }).getAttribute('href')).toBe(filePath('gate-demo', 'factory.yaml', 18));
    const routes = within(within(draft).getByRole('list', { name: 'Routes from draft' })).getAllByRole('listitem');
    expect(routes.map((r) => r.textContent)).toEqual([
      expect.stringContaining('If the approval gate answered approve → ship'),
      expect.stringContaining('If the approval gate answered reject → end'),
    ]);
    expect(within(routes[1]!).getByRole('link', { name: /^Line 23\b/ }).getAttribute('href')).toBe(filePath('gate-demo', 'factory.yaml', 23));
    expect(within(stages[1]!).getByRole('link', { name: 'doer' })).toBeTruthy();
    expect(within(within(stages[1]!).getByRole('list', { name: 'Routes from ship' })).getByRole('listitem').textContent).toContain('Next → end');
    // A tree that passed its check says how to start it, and that it passed.
    expect(screen.getByText('Check passed')).toBeTruthy();
    expect(screen.getByText(/Start it from the room/)).toBeTruthy();
  });

  it('the walkthrough gives each section one Related block of curated rules, apart from the definition', async () => {
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi(BASE) });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    const trigger = await within(walk).findByRole('region', { name: 'Trigger' });
    // The trigger section's block follows its triggers (one block, however many automations there are).
    const triggerRules = within(walk).getAllByRole('group', { name: 'Related rules' })[0]!;
    expect(trigger.compareDocumentPosition(triggerRules) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(triggerRules).getByRole('link', { name: /^S-083 · / }).getAttribute('href')).toBe('/architecture/maps?node=spec%3Astatement%3AS-083');
    expect(triggerRules.textContent).toContain('Suggested reading, chosen by hand, not part of the definition.');
    // The stages share one block: S-062 and S-079 once each, never on a stage or gate row.
    const groups = within(walk).getAllByRole('group', { name: 'Related rules' });
    expect(groups).toHaveLength(2);
    expect(within(groups[1]!).getAllByRole('link').map((a) => a.textContent!.split(' · ')[0])).toEqual(['S-062', 'S-079']);
    for (const article of within(walk).getAllByRole('article')) expect(within(article).queryByRole('link', { name: /^S-\d+/ })).toBeNull();
  });

  it('a tree with no leaf stage prompt or gate gets no S-062 or S-079', async () => {
    const scopes = [{ ...WALK[0]!, stages: [{ ...STAGES[1]!, prompt: '', gates: [] }] }];
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi({ ...BASE, '/api/factory/gate-demo/walkthrough': scopes }) });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    await within(walk).findByRole('region', { name: 'Trigger' });
    expect(within(walk).getAllByRole('group', { name: 'Related rules' })).toHaveLength(1);
    expect(within(walk).queryByRole('link', { name: /^S-062|^S-079/ })).toBeNull();
  });

  it('the walkthrough links each stage to its event in the Blueprint\'s default run, and traces that run', async () => {
    const waiting = summary({ id: 'run-0', status: 'waiting', openGates: 1, startedAt: '2026-12-14T08:00:00Z' });
    const stopped = summary({ id: 'run-1', status: 'stopped', startedAt: '2026-12-14T09:00:00Z' });
    const runs = [stopped, waiting];
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs, totals: runTotals(runs) }, '/api/runs/run-0': detail(waiting) });
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    const trace = await within(walk).findByRole('link', { name: 'Trace run-0' });
    expect(trace.getAttribute('href')).toBe('/factory/gate-demo/blueprint?run=run-0');
    const draft = within(walk).getByRole('article', { name: 'Draft the change' });
    expect(within(draft).getByRole('link', { name: 'Event #2' }).getAttribute('href')).toBe('/runs/run-0/2');
    const ship = within(walk).getByRole('article', { name: 'Ship' });
    expect(within(ship).getByRole('link', { name: 'Event #7' }).getAttribute('href')).toBe('/runs/run-0/7');
  });

  it('a stage the run has not reached, and a tree with no run, leave no empty slot in the row', async () => {
    const waiting = summary({ id: 'run-0', status: 'waiting', openGates: 1 });
    const partial = detail(waiting, { path: [{ kind: 'request', key: 'request', label: 'Request', seq: 1 }, { kind: 'stage', key: 'draft', label: 'Draft the change', seq: 2 }] });
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs: [waiting], totals: runTotals([waiting]) }, '/api/runs/run-0': partial });
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    await within(walk).findByRole('link', { name: 'Event #2' });
    const ship = within(walk).getByRole('article', { name: 'Ship' });
    // The row ends with its line link: nothing empty after it.
    expect(ship.querySelector('.flow-entry')!.lastElementChild!.textContent).toBe('Line 27');
    expect(walk.querySelectorAll('.flow-entry > :empty:not(svg)').length).toBe(0);
  });

  it('two automations share one S-083 Related block for the trigger section', async () => {
    const two = [WALK[0]!, { ...WALK[0]!, trigger: { automation: 'ship', command: 'ship', file: 'automations/ship/automation.md' } }];
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi({ ...BASE, '/api/factory/gate-demo/walkthrough': two }) });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    await within(walk).findByRole('region', { name: 'Trigger ship' });
    expect(within(walk).getAllByRole('link', { name: /^S-083 · / })).toHaveLength(1);
  });

  it('with no run of this tree, the walkthrough shows no event or trace links', async () => {
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs: [], totals: runTotals([]) } });
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api });
    const walk = await screen.findByRole('region', { name: 'Walkthrough' });
    await within(walk).findByRole('region', { name: 'Trigger' });
    await waitFor(() => expect(api.calls.some((c) => c.path === '/api/runs?tree=gate-demo')).toBe(true));
    expect(within(walk).queryByRole('link', { name: /^Trace |^Event #/ })).toBeNull();
  });

  it('a tree that failed its check shows its findings', async () => {
    mount((ctx) => factoryPage(ctx, 'broken'), { api: fakeApi(BASE) });
    expect(await screen.findByText('Check failed')).toBeTruthy();
    expect(screen.getByText('factory.yaml: schemaVersion must be "0.1"')).toBeTruthy();
    expect(screen.queryByText(/Start it from the room/)).toBeNull();
  });

  it('the tree tabs offer every loaded tree, the open one marked', async () => {
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi(BASE) });
    const nav = await screen.findByRole('navigation', { name: 'Factory trees' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/factory/broken', '/factory/city-demo', '/factory/gate-demo']);
    expect(links[2]!.getAttribute('aria-current')).toBe('page');
  });

  it('the blueprint draws stages, gates and routes from the walkthrough', async () => {
    mount((ctx) => blueprintView(ctx, 'gate-demo'), { api: fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs: [], totals: runTotals([]) } }) });
    const svg = await waitFor(() => {
      const found = document.querySelector('svg.drawing');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(svg.getAttribute('role')).toBe('group');
    // The drawing keeps its natural size: its width and height are its viewBox's, so wide trees scroll, never shrink.
    const [, , vw, vh] = svg.getAttribute('viewBox')!.split(' ');
    expect([svg.getAttribute('width'), svg.getAttribute('height')]).toEqual([vw, vh]);
    expect([...svg.querySelectorAll('[data-key]')].map((n) => n.getAttribute('data-key'))).toEqual(['start', 'stage:draft', 'gate:draft:approval', 'stage:ship', 'end']);
    // Each declared route is a wire carrying its `when` text.
    const wires = [...svg.querySelectorAll('.route')].map((w) => w.querySelector('title')?.textContent);
    expect(wires).toEqual([
      'Start → draft',
      'draft → ship: if the approval gate answered approve',
      'draft → end: if the approval gate answered reject',
      'ship → end',
    ]);
    // The same route as a text list, in declared order.
    const list = screen.getByRole('list', { name: 'Declared routes' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Start → Draft the change',
      'Draft the change → Ship · if the approval gate answered approve · Line 21',
      'Draft the change → End · if the approval gate answered reject · Line 23',
      'Ship → End · Line 28',
    ]);
    expect(within(list).getByRole('link', { name: 'Line 21' }).getAttribute('href')).toBe(filePath('gate-demo', 'factory.yaml', 21));
    // A straight wire's `when` text starts past the halo of the point it leaves (r 34).
    const approve = [...svg.querySelectorAll('.route')].find((g) => g.querySelector('title')?.textContent?.startsWith('draft → ship'))!;
    const text = approve.querySelector('text')!;
    const gateX = Number(svg.querySelector('[data-key="gate:draft:approval"]')!.getAttribute('transform')!.match(/\((\d+)/)![1]);
    expect(text.getAttribute('text-anchor')).toBe('start');
    expect(Number(text.getAttribute('x'))).toBeGreaterThanOrEqual(gateX + 40);
    // A node opens its definition in the inspector.
    await userEvent.click(svg.querySelector('[data-key="gate:draft:approval"]')!);
    const inspector = screen.getByRole('complementary', { name: 'Blueprint point' });
    expect(within(inspector).getByRole('heading', { name: 'approval' })).toBeTruthy();
    expect(within(inspector).getByText('Show the draft.')).toBeTruthy();
    expect(within(inspector).getByRole('link', { name: /factory\.yaml · line 18/ }).getAttribute('href')).toBe(filePath('gate-demo', 'factory.yaml', 18));
    // The blueprint links back to the spec section that defines it (R-10).
    expect(screen.getByRole('link', { name: /5\.3 Blueprint/ }).getAttribute('href')).toBe(`/architecture/maps?node=${enc(BLUEPRINT_SECTION)}&tree=gate-demo`);
  });

  it('a route back to an earlier stage is drawn under the line and listed in order', async () => {
    const loop = [{ ...WALK[0]!, stages: [STAGES[0]!, { ...STAGES[1]!, to: [{ when: 'the change needs work', to: 'draft', line: 29 }, { when: null, to: 'end', line: 30 }] }] }];
    mount((ctx) => blueprintView(ctx, 'gate-demo'), { api: fakeApi({ ...BASE, '/api/factory/gate-demo/walkthrough': loop, '/api/runs?tree=gate-demo': { runs: [], totals: runTotals([]) } }) });
    const list = await screen.findByRole('list', { name: 'Declared routes' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Start → Draft the change',
      'Draft the change → Ship · if the approval gate answered approve · Line 21',
      'Draft the change → End · if the approval gate answered reject · Line 23',
      'Ship → Draft the change · if the change needs work · Line 29',
      'Ship → End · Line 30',
    ]);
    const back = [...document.querySelectorAll('.route')].find((g) => g.querySelector('title')?.textContent === 'ship → draft: if the change needs work')!;
    expect(back.querySelector('text')?.textContent).toBe('…needs work');
    // It bends below the points, which sit on the line at the plate's middle.
    const d = back.querySelector('path')!.getAttribute('d')!;
    const ys = [...d.matchAll(/[VQ]\S*?(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    expect(Math.max(...ys)).toBeGreaterThan(Number(document.querySelector('[data-key="stage:draft"]')!.getAttribute('transform')!.match(/ (\d+)\)/)![1]) + 100);
  });

  it('a wide tree keeps its text at full size and scrolls inside the plate', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...STAGES[1]!, key: `s${i}`, label: `Stage ${i}`, line: 40 + i, to: [{ when: null, to: i < 6 ? `s${i + 1}` : 'end', line: 50 + i }] }));
    mount((ctx) => blueprintView(ctx, 'gate-demo'), { api: fakeApi({ ...BASE, '/api/factory/gate-demo/walkthrough': [{ ...WALK[0]!, start: 's0', stages: many }], '/api/runs?tree=gate-demo': { runs: [], totals: runTotals([]) } }) });
    const svg = await waitFor(() => {
      const found = document.querySelector('.plate-svg > svg.drawing');
      expect(found).not.toBeNull();
      return found!;
    });
    const width = Number(svg.getAttribute('viewBox')!.split(' ')[2]);
    expect(width).toBeGreaterThan(1200);
    expect(Number(svg.getAttribute('width'))).toBe(width);
    // The style sheets let the plate's drawing keep that width: the last rule for it sets no 100% width and lifts the cap.
    const css = ['style.css', 'guide.css'].map((f) => readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../src/${f}`), 'utf8')).join('\n');
    const rules = [...css.matchAll(/(^|\})\s*([^{}]*\.plate-svg\s*>\s*\.drawing[^{}]*)\{([^}]*)\}/g)].map((m) => m[3]!);
    expect(rules.length).toBeGreaterThan(0);
    const last = rules.at(-1)!;
    expect(last).toMatch(/width:\s*auto/);
    expect(last).toMatch(/max-width:\s*none/);
  });

  it('every declared route is listed, even one the drawing cannot place, and parallel routes keep their own wires', async () => {
    const twin = [{ ...WALK[0]!, stages: [
      { ...STAGES[0]!, to: [{ when: 'the approval gate answered approve', to: 'ship', line: 21 }, { when: 'the approval gate answered later', to: 'ship', line: 22 }, { when: 'the approval gate answered reject', to: 'end', line: 23 }] },
      { ...STAGES[1]!, to: [{ when: 'a nested scope asks', to: 'inner.review', line: 29 }, { when: null, to: 'end', line: 30 }] },
    ] }];
    const runs = [summary()];
    const api = fakeApi({ ...BASE, '/api/factory/gate-demo/walkthrough': twin, '/api/runs?tree=gate-demo': { runs, totals: runTotals(runs) }, '/api/runs/run-1': detail(summary()) });
    at('/factory/gate-demo/blueprint?run=run-1');
    mount((ctx) => blueprintView(ctx, 'gate-demo', 'run-1'), { api });
    const list = await screen.findByRole('list', { name: 'Declared routes' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Start → Draft the change',
      'Draft the change → Ship · if the approval gate answered approve · Line 21',
      'Draft the change → Ship · if the approval gate answered later · Line 22',
      'Draft the change → End · if the approval gate answered reject · Line 23',
      'Ship → inner.review · if a nested scope asks · Line 29 · not in the drawing',
      'Ship → End · Line 30',
    ]);
    await waitFor(() => expect(document.querySelectorAll('.drawing .observed').length).toBeGreaterThan(0));
    // The two routes from Draft to Ship are two wires, and the run's step between them is not pinned to either.
    const twins = [...document.querySelectorAll('.route')].filter((g) => g.querySelector('title')?.textContent?.startsWith('draft → ship')).map((g) => g.querySelector('path')!.getAttribute('d'));
    expect(twins).toHaveLength(2);
    expect(new Set(twins).size).toBe(2);
    const observed = [...document.querySelectorAll('.drawing .observed')].map((p) => p.getAttribute('d'));
    for (const d of twins) expect(observed).not.toContain(d);
  });

  it('the spec section the blueprint links to is in the committed spec graph', () => {
    const graph = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../architecture/spec.graph.json'), 'utf8')) as { nodes: { id: string }[] };
    expect(graph.nodes.some((n) => n.id === BLUEPRINT_SECTION)).toBe(true);
  });

  it('a run overlays its path on the blueprint', async () => {
    const old = summary({ id: 'run-old', historical: true, request: 'An earlier tree' });
    const runs = [summary(), old];
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs, totals: runTotals(runs) }, '/api/runs/run-1': detail(summary()) });
    at('/factory/gate-demo/blueprint?run=run-1');
    mount((ctx) => blueprintView(ctx, 'gate-demo', 'run-1'), { api });
    const draft = await waitFor(() => {
      const node = document.querySelector('[data-key="stage:draft"]');
      expect(node?.classList.contains('visited')).toBe(true);
      return node!;
    });
    // Visited steps are marked and numbered with their event seq, and linked to the event.
    expect(draft.textContent).toContain('#2');
    expect(document.querySelector('[data-key="gate:draft:approval"]')!.textContent).toContain('#5');
    expect(document.querySelector('[data-key="end"]')!.textContent).toContain('#9');
    expect(document.querySelectorAll('.drawing .observed').length).toBeGreaterThan(0);
    const recorded = screen.getByRole('list', { name: 'Recorded path' });
    expect(within(recorded).getByRole('link', { name: /Event 5/ }).getAttribute('href')).toBe('/runs/run-1/5');
    // The run on another tree commit is not offered.
    const select = screen.getByRole('combobox', { name: 'Trace run' }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['', 'run-1']);
    expect(select.value).toBe('run-1');
    // The scripted run's label, said once.
    expect(screen.getAllByText(NOT_SPEC)).toHaveLength(1);
    // Definition only removes the overlay.
    await userEvent.selectOptions(select, '');
    await waitFor(() => expect(document.querySelectorAll('.visited')).toHaveLength(0));
    expect(document.querySelectorAll('.drawing .observed')).toHaveLength(0);
    expect(screen.queryByRole('list', { name: 'Recorded path' })).toBeNull();
    // Definition only is kept in the URL, so the page does not trace the newest run again when opened from it.
    expect(location.search).toBe('?run=');
  });

  it('with no run in the URL, the newest current run of the tree is traced, as the reference does', async () => {
    const older = summary({ id: 'run-0', startedAt: '2026-12-14T08:00:00Z' });
    const newer = summary({ id: 'run-1', startedAt: '2026-12-14T09:00:00Z' });
    const old = summary({ id: 'run-old', historical: true, startedAt: '2026-12-14T10:00:00Z' });
    const runs = [older, old, newer];
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs, totals: runTotals(runs) }, '/api/runs/run-1': detail(newer) });
    at('/factory/gate-demo/blueprint');
    mount((ctx) => blueprintView(ctx, 'gate-demo'), { api });
    await waitFor(() => expect(document.querySelector('[data-key="stage:draft"]')?.classList.contains('visited')).toBe(true));
    expect((screen.getByRole('combobox', { name: 'Trace run' }) as HTMLSelectElement).value).toBe('run-1');
    // The URL is left as it was: the default is not written into it.
    expect(location.search).toBe('');
  });

  it('with no run in the URL, a run waiting at a gate is traced before a newer finished one', async () => {
    const waiting = summary({ id: 'run-0', status: 'waiting', openGates: 1, startedAt: '2026-12-14T08:00:00Z' });
    const stopped = summary({ id: 'run-1', status: 'stopped', startedAt: '2026-12-14T09:00:00Z' });
    const runs = [stopped, waiting];
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs, totals: runTotals(runs) }, '/api/runs/run-0': detail(waiting) });
    mount((ctx) => blueprintView(ctx, 'gate-demo'), { api });
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Trace run' }) as HTMLSelectElement).value).toBe('run-0'));
  });

  it('Definition only in the URL draws no run', async () => {
    const runs = [summary()];
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs, totals: runTotals(runs) }, '/api/runs/run-1': detail(summary()) });
    mount((ctx) => blueprintView(ctx, 'gate-demo', ''), { api });
    const select = (await screen.findByRole('combobox', { name: 'Trace run' })) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('');
    expect(document.querySelectorAll('.visited')).toHaveLength(0);
    expect(api.calls.some((c) => c.path === '/api/runs/run-1')).toBe(false);
  });

  it('a historical run named in the URL is not drawn', async () => {
    const old = summary({ id: 'run-old', historical: true });
    const api = fakeApi({ ...BASE, '/api/runs?tree=gate-demo': { runs: [old], totals: runTotals([old]) }, '/api/runs/run-old': detail(old) });
    mount((ctx) => blueprintView(ctx, 'gate-demo', 'run-old'), { api });
    expect(await screen.findByText(/earlier tree revision/)).toBeTruthy();
    expect(document.querySelectorAll('.visited')).toHaveLength(0);
  });

  it('a city-demo run shows its drawing from the recorded event', async () => {
    const d = cityDetail([sketch(PARIS)]);
    expect(drawingFrom(d)).toEqual({ seq: 8, name: 'Paris', river: 'Seine', accent: '#ad542a', heights: HEIGHTS });
    const api = fakeApi({ ...BASE, '/api/runs?tree=city-demo': { runs: [cityRun], totals: runTotals([cityRun]) }, '/api/runs/run-city': d });
    mount((ctx) => blueprintView(ctx, 'city-demo', 'run-city'), { api });
    const figure = await screen.findByRole('figure', { name: /Paris/ });
    const art = within(figure).getByRole('img');
    expect(art.getAttribute('aria-label')).toBe('Sketch of the Paris preset on the Seine');
    // The preset's accent is used only as a fill attribute value.
    expect(art.querySelectorAll('[fill="#ad542a"]').length).toBeGreaterThan(0);
    // The caption is the recorded stand-in note and the preset's name, never the city the person asked for.
    expect(within(figure).getByText(NOTE)).toBeTruthy();
    expect(within(figure).getByText(NOT_SPEC)).toBeTruthy();
    expect(within(figure).getByText('Recorded tool call')).toBeTruthy();
    expect(figure.textContent).not.toContain('Tokyo');
    expect(within(figure).getByRole('link', { name: /Event 8/ }).getAttribute('href')).toBe('/runs/run-city/8');
  });

  it('the drawing carries the not-spec label even when nothing marks the run scripted', async () => {
    const plainRun = { ...cityRun, scripted: false };
    const card = { ...sketch(PARIS), args: JSON.stringify({ skill: 'city-sketch', note: NOTE, preset: PARIS }) };
    const d = { ...cityDetail([card]), summary: plainRun, stages: [{ key: 'draw', label: 'Sketch the city', items: [item(8, { kind: 'tool.call', stage: 'draw', call: 'c1', scripted: false })] }] };
    const api = fakeApi({ ...BASE, '/api/runs?tree=city-demo': { runs: [plainRun], totals: runTotals([plainRun]) }, '/api/runs/run-city': d });
    mount((ctx) => blueprintView(ctx, 'city-demo', 'run-city'), { api });
    const figure = await screen.findByRole('figure', { name: /Paris/ });
    expect(within(figure).getByText(NOT_SPEC)).toBeTruthy();
  });

  it('a run with no preset in its events shows no drawing', async () => {
    const plain = cityDetail([{ ...sketch(PARIS), args: JSON.stringify({ skill: 'city-sketch' }) }]);
    expect(drawingFrom(plain)).toBeNull();
    // A preset of any other shape is not one.
    expect(drawingFrom(cityDetail([sketch({ ...PARIS, extra: 1 })]))).toBeNull();
    expect(drawingFrom(cityDetail([sketch({ ...PARIS, heights: [[1, 'x']] })]))).toBeNull();
    expect(drawingFrom(cityDetail([sketch({ name: 'Paris', river: 'Seine', accent: '#ad542a' })]))).toBeNull();
    const api = fakeApi({ ...BASE, '/api/runs?tree=city-demo': { runs: [cityRun], totals: runTotals([cityRun]) }, '/api/runs/run-city': plain });
    mount((ctx) => blueprintView(ctx, 'city-demo', 'run-city'), { api });
    await waitFor(() => expect(document.querySelectorAll('.visited').length).toBeGreaterThan(0));
    expect(document.querySelector('.city-art')).toBeNull();
    expect(screen.queryByRole('figure')).toBeNull();
  });

  it('a preset accent that is not a hex colour falls back to the brand blue', async () => {
    const d = cityDetail([sketch({ ...PARIS, accent: 'url(#x)' })]);
    expect(drawingFrom(d)?.accent).toBe('url(#x)');
    const api = fakeApi({ ...BASE, '/api/runs?tree=city-demo': { runs: [cityRun], totals: runTotals([cityRun]) }, '/api/runs/run-city': d });
    mount((ctx) => blueprintView(ctx, 'city-demo', 'run-city'), { api });
    const art = within(await screen.findByRole('figure', { name: /Paris/ })).getByRole('img');
    expect([...art.querySelectorAll('[fill]')].map((n) => n.getAttribute('fill'))).not.toContain('url(#x)');
    expect(art.querySelectorAll('.city-accent').length).toBeGreaterThan(0);
  });

  it('file tree lists files by kind', async () => {
    at('/factory/gate-demo/source');
    mount((ctx) => factoryPage(ctx, 'gate-demo', 'source'), { api: fakeApi(BASE) });
    const nav = await screen.findByRole('navigation', { name: 'Factory files' });
    const groups = within(nav).getAllByRole('list');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Factory', 'Automations', 'Workers', 'Skills', 'Other files']);
    expect(within(groups[2]!).getAllByRole('link').map((a) => a.textContent)).toEqual(['workers/doer/worker.md', 'workers/foreman/worker.md']);
    expect(within(groups[0]!).getByRole('link', { name: 'factory.yaml' }).getAttribute('aria-current')).toBe('page');
    expect(within(groups[4]!).getByRole('link', { name: 'notes/readme.txt' }).getAttribute('href')).toBe(filePath('gate-demo', 'notes/readme.txt'));
  });

  it('file view shows line numbers and spec annotations in the gutter', async () => {
    at('/factory/gate-demo/source?file=factory.yaml');
    mount((ctx) => factoryPage(ctx, 'gate-demo', 'source'), { api: fakeApi(BASE) });
    const code = await screen.findByRole('region', { name: 'factory.yaml' });
    const lines = await waitFor(() => {
      const found = code.querySelectorAll('[data-line]');
      expect(found).toHaveLength(6);
      return [...found];
    });
    expect(within(lines[0] as HTMLElement).getByRole('link', { name: '1' }).getAttribute('href')).toBe(filePath('gate-demo', 'factory.yaml', 1));
    expect(lines[2]!.textContent).toContain('blueprint:');
    const field = within(lines[0] as HTMLElement).getByRole('link', { name: /schemaVersion/ });
    expect(field.getAttribute('href')).toBe(`/architecture/maps?node=${enc(FIELD)}`);
    expect(within(lines[2] as HTMLElement).getByRole('link', { name: /blueprint/ }).getAttribute('href')).toBe(`/architecture/maps?node=${enc('spec:field:factory#/properties/blueprint')}`);
    expect(lines[1]!.querySelector('.annotation a')).toBeNull();
    // A map entry's field is named by its map: `stages.*`, not `additionalProperties`.
    expect(within(lines[3] as HTMLElement).getByRole('link', { name: 'stages.*' })).toBeTruthy();
  });

  it('lines from a teaching link are highlighted and scrolled into view', async () => {
    const scrolled: Element[] = [];
    const had = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    const options: unknown[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element, arg?: unknown) {
      scrolled.push(this);
      options.push(arg);
    };
    onTestFinished(() => {
      if (had) Object.defineProperty(Element.prototype, 'scrollIntoView', had);
      else delete (Element.prototype as Partial<Element>).scrollIntoView;
    });
    // The Room and the event inspector link a file this way (filePath).
    const href = filePath('gate-demo', 'factory.yaml', 3);
    at(href);
    mount((ctx) => factoryTab(ctx, route()), { api: fakeApi(BASE) });
    const marked = await waitFor(() => {
      const found = document.querySelectorAll('.source-mark');
      expect(found).toHaveLength(1);
      return found[0]!;
    });
    expect(marked.getAttribute('data-line')).toBe('3');
    expect(marked.textContent).toContain('blueprint:');
    expect(scrolled).toContain(marked);
    // Only up and down: the gutter stays in view on a narrow screen.
    expect(options.at(-1)).toEqual({ block: 'center', inline: 'start' });
    // A range marks every line in it.
    at('/factory/gate-demo/source?file=factory.yaml&line=4-5');
    mount((ctx) => factoryTab(ctx, route()), { api: fakeApi(BASE) });
    await waitFor(() => expect([...document.querySelectorAll('.source-mark')].map((n) => n.getAttribute('data-line'))).toEqual(['4', '5']));
  });

  it('history shows author, date, subject and PR number', async () => {
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi(BASE) });
    const history = await screen.findByRole('list', { name: 'Tree history' });
    await waitFor(() => expect(within(history).getAllByRole('listitem')).toHaveLength(2));
    const [first, second] = within(history).getAllByRole('listitem');
    expect(first!.textContent).toContain('Tighten the gate prompt (#12)');
    expect(within(first!).getByText('Ana Lima')).toBeTruthy();
    expect(within(first!).getByText('2026-12-10')).toBeTruthy();
    expect(within(first!).getByText('#12')).toBeTruthy();
    expect(within(first!).getByText('abc1234')).toBeTruthy();
    expect(within(second!).getByText('Sam Ortiz')).toBeTruthy();
    expect(within(second!).queryByText(/^#\d+$/)).toBeNull();
  });

  it('automations grouped by mode', async () => {
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api: fakeApi(BASE) });
    const panel = await screen.findByRole('region', { name: 'Automations' });
    expect(within(panel).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Supervised', 'Dark', 'No mode']);
    const dark = within(panel).getByRole('list', { name: 'Dark' });
    expect(within(dark).getByText('Ship it · Dark')).toBeTruthy();
    expect(within(dark).getByText('/ship')).toBeTruthy();
    expect(within(dark).getByRole('link', { name: /automation\.md/ }).getAttribute('href')).toBe(filePath('gate-demo', 'automations/ship/automation.md'));
  });

  it('large file notice', async () => {
    at('/factory/gate-demo/source?file=factory.yaml');
    const big = fileRead('(file too large to show: 300 KB)');
    const api = fakeApi({ ...BASE, [`/api/factory/gate-demo/file?path=${enc('factory.yaml')}`]: { file: { ...big.file, tooLarge: 300 }, annotations: [] } });
    mount((ctx) => factoryPage(ctx, 'gate-demo', 'source'), { api });
    expect(await screen.findByText('This file is 300 KB, larger than the surface shows.')).toBeTruthy();
    expect(document.querySelectorAll('[data-line]')).toHaveLength(0);
    // The server's flag says so, not the text: a small file holding that text is shown as it is.
    document.body.replaceChildren();
    mount((ctx) => factoryPage(ctx, 'gate-demo', 'source'), { api: fakeApi({ ...BASE, [`/api/factory/gate-demo/file?path=${enc('factory.yaml')}`]: { ...big, annotations: [] } }) });
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(1));
    expect(screen.queryByText(/larger than the surface shows/)).toBeNull();
  });

  it('an unknown tree or file says so, and a failed read can be tried again', async () => {
    mount((ctx) => factoryPage(ctx, 'nowhere'), { api: fakeApi(BASE) });
    expect(await screen.findByText('No tree with that name is loaded.')).toBeTruthy();
    at('/factory/gate-demo/source?file=missing.yaml');
    mount((ctx) => factoryPage(ctx, 'gate-demo', 'source'), { api: fakeApi(BASE) });
    expect(await screen.findByText('This tree has no file at that path.')).toBeTruthy();
    let fail = true;
    const api = fakeApi({ ...BASE, '/api/factory/gate-demo/walkthrough': () => (fail ? Promise.reject(new Error('The surface could not be reached.')) : WALK) });
    mount((ctx) => factoryPage(ctx, 'gate-demo'), { api });
    expect(await screen.findByText('The surface could not be reached.')).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Draft the change' })).toBeTruthy();
  });
});
