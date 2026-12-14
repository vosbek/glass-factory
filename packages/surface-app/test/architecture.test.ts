// @vitest-environment jsdom
import type { RunEvent } from '@glass-factory/runtime';
import { correspondence } from '@glass-factory/surface/browser';
import type { TimelineItem } from '@glass-factory/surface';
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { architectureTab } from '../src/architecture.ts';
import { route } from '../src/router.ts';
import type { FactoryTree } from '../src/state.ts';
import { discussion } from '../src/ui.ts';
import { fakeApi, FakeLive, mount } from './harness.ts';
import { architecturePayload, RUNTIME, SPEC } from './graphs.ts';

const enc = encodeURIComponent;
const BLUEPRINT = 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint';
const DATA = architecturePayload();
const INDEX = correspondence(DATA.spec, DATA.runtime, DATA.sections);

const TREE = (name: string): FactoryTree => ({
  name, commit: 'c'.repeat(40), check: { ok: true, findings: [] }, files: [{ path: 'factory.yaml', kind: 'factory' }],
  automations: { supervised: [], twilight: [], dark: [], none: [] }, scripts: [],
});

function routes(extra: Record<string, unknown> = {}) {
  return fakeApi({
    '/api/architecture': () => architecturePayload(),
    '/api/factory': [TREE('gate-demo'), TREE('city-demo')],
    '/api/source?file=DEVIATIONS.md': 'line\n'.repeat(400),
    ...extra,
  });
}

/** Opens the Architecture tab at `path`, and waits for the graphs to be drawn. */
async function open(path: string, opts: { api?: ReturnType<typeof routes>; live?: FakeLive } = {}) {
  history.replaceState(null, '', path);
  const api = opts.api ?? routes();
  const live = opts.live ?? new FakeLive();
  const mounted = mount((ctx) => architectureTab(ctx, route()), { api, live });
  await waitFor(() => expect(document.querySelector('.architecture-view')).not.toBeNull());
  return { ...mounted, api, live };
}

const pane = (side: 'spec' | 'app') => document.querySelector<HTMLElement>(`.paired-pane[data-side="${side}"]`)!;
const mapNode = (id: string) => document.querySelector<SVGElement>(`.system-map [data-node="${CSS.escape(id)}"]`)!;
const query = () => new URLSearchParams(location.search);
/** Statements the register shows before Show all. */
const SHOWN = 25;
/** Presses Tab until `target` has focus, as a keyboard reader would; fails if Tab never reaches it. */
async function tabTo(user: ReturnType<typeof userEvent.setup>, target: Element): Promise<void> {
  for (let i = 0; i < 400 && document.activeElement !== target; i++) await user.tab();
  expect(document.activeElement).toBe(target);
}

beforeEach(() => {
  discussion.reference = null;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.querySelector('dialog')?.close();
});

describe('architecture: maps', () => {
  it('renders the spec map and the application map from the graphs', async () => {
    await open('/architecture/maps');
    const spec = within(pane('spec')).getByRole('group', { name: 'Spec concepts and the relations the spec records' });
    const app = within(pane('app')).getByRole('group', { name: 'Application packages and their module imports' });
    // Every SPEC.md §5 resource section is on the spec map; every package is on the application map.
    for (const caption of ['§ 5.1', '§ 5.2', '§ 5.3', '§ 5.4', '§ 5.5', '§ 5.6', '§ 5.7', '§ 5.8']) expect(spec.querySelector(`[data-caption="${caption}"]`), caption).not.toBeNull();
    const packages = RUNTIME.nodes.filter((n) => n.kind === 'package').map((n) => n.id);
    expect([...app.querySelectorAll<SVGElement>('.system-node')].map((n) => n.dataset.node).sort()).toEqual(packages.sort());
    expect(spec.querySelector(`[data-node="${CSS.escape(BLUEPRINT)}"]`)?.getAttribute('aria-label')).toBe('Blueprint · § 5.3');
    // A graph label is text: the relation an arrow records is shown as written.
    expect(spec.textContent).toContain('names the foreman');
  });

  it('selecting a map item shows its counterparts on the other map and its evidence', async () => {
    const user = userEvent.setup();
    await open('/architecture/maps');
    // From the application side.
    await user.click(mapNode('rt:package:runtime'));
    expect(query().get('node')).toBe('rt:package:runtime');
    expect(location.pathname).toBe('/architecture/maps');
    const trace = INDEX.trace('rt:package:runtime')!;
    expect(trace.counterparts.length).toBeGreaterThan(0);
    expect(mapNode('rt:package:runtime').classList.contains('selected')).toBe(true);
    expect(mapNode('rt:package:runtime').getAttribute('aria-current')).toBe('true');
    expect(pane('spec').querySelectorAll('.system-node.matched').length).toBeGreaterThan(0);
    const counterparts = document.querySelector<HTMLElement>('.map-paper[data-counterparts="true"]')!;
    expect(counterparts.closest('.paired-pane')).toBe(pane('spec'));
    const listed = [...counterparts.querySelectorAll<HTMLElement>('[data-node]')].map((a) => a.dataset.node!);
    expect(listed.length).toBeGreaterThan(0);
    for (const id of listed) expect(trace.counterparts.map((n) => n.id)).toContain(id);
    expect(within(document.querySelector<HTMLElement>('.map-evidence')!).getByText('Run engine')).toBeTruthy();

    // From the spec side.
    await user.click(mapNode(BLUEPRINT));
    expect(query().get('node')).toBe(BLUEPRINT);
    expect(mapNode(BLUEPRINT).classList.contains('selected')).toBe(true);
    expect(mapNode('rt:package:runtime').classList.contains('matched')).toBe(true);
    expect(document.querySelector('.map-paper[data-counterparts="true"]')!.closest('.paired-pane')).toBe(pane('app'));
  });

  it('hover or focus previews, click or Enter selects', async () => {
    const user = userEvent.setup();
    await open(`/architecture/maps?node=${enc('rt:package:tools')}`);
    const evidence = document.querySelector('.map-evidence')!.textContent;
    const before = location.href;
    await user.hover(mapNode(BLUEPRINT));
    expect(mapNode(BLUEPRINT).classList.contains('is-preview')).toBe(true);
    expect(pane('app').querySelectorAll('.system-node.is-preview').length).toBeGreaterThan(0);
    expect(document.querySelector('.map-evidence')!.textContent).toBe(evidence);
    expect(location.href).toBe(before);
    await user.keyboard('{Escape}');
    expect(document.querySelectorAll('.is-preview')).toHaveLength(0);
    await user.hover(mapNode(BLUEPRINT));
    await user.unhover(mapNode(BLUEPRINT));
    expect(document.querySelectorAll('.is-preview')).toHaveLength(0);

    // Focus previews too; Enter selects.
    await tabTo(user, mapNode('rt:package:runtime'));
    expect(mapNode('rt:package:runtime').classList.contains('is-preview')).toBe(true);
    expect(location.href).toBe(before);
    await user.keyboard('{Enter}');
    expect(query().get('node')).toBe('rt:package:runtime');
    expect(document.activeElement).toBe(mapNode('rt:package:runtime'));
  });

  it('an item with no link says No recorded counterpart', async () => {
    const lonely = SPEC.nodes.find((n) => n.kind === 'field' && INDEX.trace(n.id)!.links.length === 0)!;
    await open(`/architecture/maps?node=${enc(lonely.id)}`);
    expect(screen.getByText('No recorded counterpart')).toBeTruthy();
  });

  it('a symbol that inherits its module’s rules says so', async () => {
    const symbol = RUNTIME.nodes.find((n) => n.kind === 'symbol' && INDEX.trace(n.id)!.inherited && INDEX.trace(n.id)!.links.length > 0)!;
    await open(`/architecture/maps?node=${enc(symbol.id)}`);
    const module = INDEX.trace(symbol.id)!.module!;
    expect(document.querySelector('.map-evidence')!.textContent).toContain(`No links of its own: showing those of its module, ${module.label}.`);
  });

  it('the picker finds an item by name, rule id or path', async () => {
    const user = userEvent.setup();
    await open('/architecture/maps');
    const spec = within(pane('spec')).getByRole('combobox', { name: 'Find a specification item' });
    const app = within(pane('app')).getByRole('combobox', { name: 'Find an application component' });
    // By rule id. Each field is reached with Tab, as a keyboard reader reaches it.
    await tabTo(user, spec);
    await user.keyboard('S-079');
    expect(spec.getAttribute('aria-expanded')).toBe('true');
    expect(within(pane('spec')).getAllByRole('option')[0]!.textContent).toContain('S-079');
    await user.keyboard('{Enter}');
    expect(query().get('node')).toBe('spec:statement:S-079');
    // By source path.
    await tabTo(user, app);
    await user.keyboard('runtime/src/carrier/carrier.ts');
    await user.keyboard('{Enter}');
    expect(query().get('node')).toBe('rt:module:packages/runtime/src/carrier/carrier.ts');
    // By name, moving with the arrows. Focus selects what the field holds, so typing replaces it.
    await user.tab({ shift: true });
    await user.tab();
    expect(document.activeElement).toBe(app);
    await user.keyboard('Run engine');
    await user.keyboard('{ArrowDown}{ArrowUp}{Enter}');
    expect(query().get('node')).toBe('rt:package:runtime');
    // Escape closes the list and keeps the choice.
    const href = location.href;
    await user.tab({ shift: true });
    await user.tab();
    await user.keyboard('tree');
    await user.keyboard('{Escape}');
    expect(app.getAttribute('aria-expanded')).toBe('false');
    expect(location.href).toBe(href);
  });

  it('a live event lights its component, on the map and in the outline', async () => {
    const live = new FakeLive();
    await open('/architecture/maps', { live });
    vi.useFakeTimers();
    const event = { type: 'event' as const, event: { component: 'carrier', kind: 'dispatch.validated', seq: 4 } as unknown as RunEvent, item: {} as TimelineItem };
    live.emit(event);
    // The carrier's module is in the runtime package, so the package lights on the map.
    expect(mapNode('rt:package:runtime').classList.contains('is-live')).toBe(true);
    expect(mapNode('rt:package:tree').classList.contains('is-live')).toBe(false);
    vi.advanceTimersByTime(1499);
    expect(mapNode('rt:package:runtime').classList.contains('is-live')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(mapNode('rt:package:runtime').classList.contains('is-live')).toBe(false);
    vi.useRealTimers();

    // In the outline, each module in componentNodes.carrier lights.
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: 'Full outline' }));
    expect(location.pathname).toBe('/architecture/outline');
    vi.useFakeTimers();
    live.emit(event);
    for (const id of DATA.componentNodes.carrier!) expect(document.querySelector(`.outline-item[data-node="${CSS.escape(id)}"]`)!.classList.contains('is-live'), id).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(document.querySelectorAll('.is-live')).toHaveLength(0);
  });

  it('under reduced motion a live event lights without motion', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('prefers-reduced-motion'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const live = new FakeLive();
    await open('/architecture/maps', { live });
    live.emit({ type: 'event', event: { component: 'engine' } as unknown as RunEvent, item: {} as TimelineItem });
    expect(mapNode('rt:package:runtime').classList.contains('is-live-static')).toBe(true);
    expect(mapNode('rt:package:runtime').classList.contains('is-live')).toBe(false);
  });

  it('a live event never moves the selection or closes the source viewer', async () => {
    const user = userEvent.setup();
    const live = new FakeLive();
    const api = routes({ '/api/source?file=packages%2Fruntime%2Fsrc%2Fcarrier%2Fcarrier.ts': 'export class Carrier {}\n' });
    await open(`/architecture/maps?node=${enc('rt:module:packages/runtime/src/carrier/carrier.ts')}`, { api, live });
    await user.click(within(document.querySelector<HTMLElement>('.map-evidence')!).getByRole('button', { name: 'Open source' }));
    const dialog = document.querySelector('dialog')!;
    await waitFor(() => expect(dialog.textContent).toContain('export class Carrier'));
    const href = location.href;
    const board = document.querySelector('.paired-board');
    live.emit({ type: 'event', event: { component: 'carrier' } as unknown as RunEvent, item: {} as TimelineItem });
    expect(dialog.open).toBe(true);
    expect(location.href).toBe(href);
    expect(document.querySelector('.paired-board')).toBe(board);
    expect(mapNode('rt:package:runtime').classList.contains('selected')).toBe(true);
  });

  it('deep link from factory selects the node', async () => {
    await open(`/architecture/maps?node=${enc('spec:statement:S-079')}`);
    expect(document.querySelector('.compare-summary strong')!.textContent).toBe('S-079');
    // The rule sits in §5.3, so the Blueprint section is the selected area of the spec map.
    expect(mapNode(BLUEPRINT).classList.contains('selected')).toBe(true);
    expect(within(pane('spec')).getByRole('combobox', { name: 'Find a specification item' })).toHaveProperty('value', expect.stringContaining('S-079'));
  });

  it('the §5.3 blueprint section links to the tree’s blueprint', async () => {
    await open(`/architecture/maps?node=${enc(BLUEPRINT)}&tree=city-demo`);
    expect(screen.getByRole('link', { name: 'Open the blueprint' }).getAttribute('href')).toBe('/factory/city-demo/blueprint');
    // With no tree named, the first loaded tree.
    await open(`/architecture/maps?node=${enc('spec:field:factory#/properties/blueprint')}`);
    expect(screen.getByRole('link', { name: 'Open the blueprint' }).getAttribute('href')).toBe('/factory/gate-demo/blueprint');
    // Any other node offers none.
    await open(`/architecture/maps?node=${enc('spec:statement:S-087')}`);
    expect(screen.queryByRole('link', { name: 'Open the blueprint' })).toBeNull();
    // The Blueprint view links back to that section for its tree: factory.test.ts, "the blueprint draws stages…".
  });

  it('discuss in room attaches the selected node', async () => {
    const user = userEvent.setup();
    await open(`/architecture/maps?node=${enc('rt:package:runtime')}`);
    await user.click(screen.getByRole('button', { name: 'Discuss selection' }));
    expect(discussion.reference).toEqual({ kind: 'architecture', key: 'rt:package:runtime', label: 'Run engine' });
    expect(location.pathname).toBe('/room');
  });
});

describe('architecture: full outline', () => {
  it('full outline lists every graph node exactly once, as two trees with aria-expanded', async () => {
    const user = userEvent.setup();
    await open('/architecture/outline');
    for (const [name, graph] of [['Specification outline', SPEC], ['Implementation outline', RUNTIME]] as const) {
      const tree = screen.getByRole('region', { name });
      const ids = [...tree.querySelectorAll<HTMLElement>('.outline-item[data-node]')].map((a) => a.dataset.node!);
      expect(ids.length, name).toBe(graph.nodes.length);
      expect(new Set(ids).size, name).toBe(ids.length);
      expect(new Set(ids)).toEqual(new Set(graph.nodes.map((n) => n.id)));
      const toggles = tree.querySelectorAll('button[aria-expanded]');
      expect(toggles.length).toBeGreaterThan(5);
    }
    // A toggle opens its branch, and is named for what it does.
    const tests = within(screen.getByRole('region', { name: 'Implementation outline' })).getByRole('button', { name: 'Expand Test files' });
    expect(tests.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(tests.getAttribute('aria-controls')!)!.hidden).toBe(true);
    await user.click(tests);
    expect(tests.getAttribute('aria-expanded')).toBe('true');
    expect(tests.getAttribute('aria-label')).toBe('Collapse Test files');
    expect(document.getElementById(tests.getAttribute('aria-controls')!)!.hidden).toBe(false);
    // Every toggle is named for its branch; the scrolling list is a named group.
    for (const t of document.querySelectorAll<HTMLButtonElement>('.outline-toggle')) expect(t.getAttribute('aria-label')).toMatch(/^(Expand|Collapse) \S/);
    for (const l of document.querySelectorAll<HTMLElement>('.outline-list')) expect(l.getAttribute('role')).toBe('group');
  });

  it('selecting a name reveals its counterpart, and switching views keeps the selection', async () => {
    const user = userEvent.setup();
    await open('/architecture/outline');
    const item = document.querySelector<HTMLElement>('.outline-item[data-node="spec:statement:S-079"]')!;
    await user.click(item);
    expect(query().get('node')).toBe('spec:statement:S-079');
    expect(location.pathname).toBe('/architecture/outline');
    const selected = document.querySelector<HTMLElement>('.outline-item[data-node="spec:statement:S-079"]')!;
    expect(selected.getAttribute('aria-current')).toBe('true');
    // Each counterpart is marked in the implementation outline, and its branch is open.
    const trace = INDEX.trace('spec:statement:S-079')!;
    const matched = [...document.querySelectorAll<HTMLElement>('.outline-item.matched')].map((a) => a.dataset.node);
    expect(matched.sort()).toEqual(trace.counterparts.map((n) => n.id).sort());
    const first = document.querySelector<HTMLElement>(`.outline-item.matched`)!;
    expect(first.closest('[hidden]')).toBeNull();
    // Diagrams keeps it.
    await user.click(screen.getByRole('link', { name: 'Diagrams' }));
    expect(location.pathname).toBe('/architecture/maps');
    expect(query().get('node')).toBe('spec:statement:S-079');
    expect(document.querySelector('.compare-summary strong')!.textContent).toBe('S-079');
    await user.click(screen.getByRole('link', { name: 'Full outline' }));
    expect(document.querySelector('.outline-item[data-node="spec:statement:S-079"]')!.getAttribute('aria-current')).toBe('true');
  });

  it('the spec side keeps local decisions and limits apart from the spec’s own text', async () => {
    await open('/architecture/outline');
    const spec = screen.getByRole('region', { name: 'Specification outline' });
    const decisions = within(spec).getByRole('button', { name: 'Expand Project decisions and limits' }).closest<HTMLElement>('.outline-branch')!;
    const deviations = SPEC.nodes.filter((n) => n.kind === 'deviation').map((n) => n.id);
    const inside = [...decisions.querySelectorAll<HTMLElement>('.outline-item[data-node]')].map((a) => a.dataset.node!);
    expect(inside.sort()).toEqual([...deviations].sort());
    const specText = spec.querySelector<HTMLElement>('.outline-branch[data-key="spec:root"]')!;
    expect(specText.querySelector('[data-node^="spec:deviation:"]')).toBeNull();
    // On the maps, a module's decisions are listed apart from the rules it implements.
    const module = RUNTIME.nodes.find((n) => n.kind === 'module' && INDEX.trace(n.id)!.links.some((e) => e.kind === 'realizes') && INDEX.trace(n.id)!.links.some((e) => e.kind === 'carries'))!;
    await open(`/architecture/maps?node=${enc(module.id)}`);
    const groups = [...document.querySelectorAll<HTMLElement>('.map-paper[data-counterparts="true"] .tree-group')];
    const named = (label: string) => groups.find((g) => g.querySelector('.tree-relation')!.textContent === label)!;
    expect([...named('Project decisions').querySelectorAll<HTMLElement>('[data-node]')].every((a) => a.dataset.node!.startsWith('spec:deviation:'))).toBe(true);
    expect([...named('Implemented rules').querySelectorAll<HTMLElement>('[data-node]')].every((a) => a.dataset.node!.startsWith('spec:statement:'))).toBe(true);
  });
});

describe('architecture: conformance', () => {
  it('scorecard shows counts by status', async () => {
    const user = userEvent.setup();
    await open('/architecture/conformance');
    const card = screen.getByRole('navigation', { name: 'Filter statements by status' });
    const entries = within(card).getAllByRole('link');
    const statements = SPEC.nodes.filter((n) => n.kind === 'statement');
    expect(entries.map((a) => a.textContent)).toEqual([
      `All statements${statements.length}`,
      ...(['carried', 'planned', 'limit', 'gap-fill', 'extension', 'deviation'] as const).map((s) => expect.stringContaining(String(DATA.scorecard[s]))),
    ]);
    await user.click(within(card).getByRole('link', { name: /^Limited/ }));
    expect(`${location.pathname}${location.search}`).toBe('/architecture/conformance?status=limit');
    const after = screen.getByRole('navigation', { name: 'Filter statements by status' });
    expect(within(after).getByRole('link', { name: /^Limited/ }).getAttribute('aria-current')).toBe('true');
    const rows = within(screen.getByRole('table', { name: 'Limited statements' })).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(statements.filter((n) => n.data?.status === 'limit').length);
    // The status is said once, in the heading, not on every row.
    expect(rows.some((r) => r.textContent!.includes('Limited'))).toBe(false);
    // A statement opens on the maps.
    const s = statements.find((n) => n.data?.status === 'limit')!;
    expect(within(rows[0]!).getByRole('link', { name: s.id.split(':').pop() }).getAttribute('href')).toBe(`/architecture/maps?node=${enc(s.id)}`);
  });

  it('the register shows the first 25 statements with Show all, and the decision log is one step away', async () => {
    const user = userEvent.setup();
    await open('/architecture/conformance');
    const statements = SPEC.nodes.filter((n) => n.kind === 'statement');
    expect(statements.length).toBeGreaterThan(SHOWN);
    const table = screen.getByRole('table', { name: 'All statements' });
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(SHOWN);
    await user.click(screen.getByRole('button', { name: `Show all ${statements.length}` }));
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(statements.length);
    expect(screen.queryByRole('button', { name: /^Show all/ })).toBeNull();
    // Focus goes to the first statement the button revealed.
    expect(document.activeElement).toBe(within(within(table).getAllByRole('row')[SHOWN + 1]!).getByRole('link'));
    // The decision log is reached from the top of the report.
    await user.click(screen.getByRole('button', { name: `Decision and limit log · ${DATA.deviations.length}` }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Decision and limit log' }));
  });

  it('deviation log lists id, label, class and status, filterable by class', async () => {
    const user = userEvent.setup();
    await open('/architecture/conformance');
    const table = screen.getByRole('table', { name: 'Decision and limit log' });
    const head = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    expect(head).toEqual(['ID', 'Decision', 'Class', 'Status', '']);
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(DATA.deviations.length);
    const classes = screen.getByRole('group', { name: 'Filter by class' });
    const limits = DATA.deviations.filter((d) => d.class.includes('limit'));
    await user.click(within(classes).getByRole('button', { name: `limit ${limits.length}` }));
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(limits.length);
    const d = limits[0]!;
    expect(rows[0]!.textContent).toContain(d.id);
    expect(rows[0]!.textContent).toContain(d.label);
    // The full decision opens in the source viewer at its line in DEVIATIONS.md.
    const line = SPEC.nodes.find((n) => n.id === `spec:deviation:${d.id}`)!.source!.line!;
    await user.click(within(rows[0]!).getByRole('button', { name: 'Read the full decision' }));
    const dialog = document.querySelector('dialog')!;
    await waitFor(() => expect(dialog.querySelector('.source-mark')).not.toBeNull());
    expect(dialog.querySelector('#dialog-title')!.textContent).toBe('DEVIATIONS.md');
    expect(dialog.querySelector('.source-mark')!.textContent!.trim().startsWith(String(line))).toBe(true);
  });

  it('reads /api/architecture once per session', async () => {
    const user = userEvent.setup();
    const { api } = await open('/architecture/conformance');
    await user.click(screen.getByRole('link', { name: 'Spec & app' }));
    await waitFor(() => expect(document.querySelector('.paired-board')).not.toBeNull());
    expect(api.calls.filter((c) => c.path === '/api/architecture')).toHaveLength(1);
  });
});
