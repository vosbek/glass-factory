// The Runs tab's list, ported from Codex's workspace.js (`runsPage`, `runStatus`) and guide.js (`statusBar`, as
// `totals`). The filters are tree, workflow, mode, status, person and text: they are read from the URL on every render
// (the Room's read clears the held filter), written back to it, and sent as the /api/runs query; Codex filtered the
// whole list in the browser by command. A live run message replaces one row and the totals follow it (the state's
// runMatches and runTotals); nothing is read again for it.
// @anchor support: the Runs tab's run list: URL filters, totals by status and tree, and rows that follow live run changes
import type { RunFilter, RunSummary, RunTotals } from '@glass-factory/surface';
import { DARK_NOTICE } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { route, runPath } from './router.ts';
import type { Route } from './router.ts';
import { runsQuery } from './state.ts';
import { btn, code, el, errorState, human, icon, it, link, loading, modeBadge, money, pill, scopeOf, time, title, txt, who } from './ui.ts';

/** F6: every scripted run, row and event says this, where Codex said "Scripted". */
export const NOT_SPEC = 'not spec semantics';
/** A run made on a tree commit other than the loaded one. */
export const HISTORICAL = 'Started on an earlier factory revision.';
export const NO_MATCH = 'No runs match these filters.';

const STATUSES = ['waiting', 'running', 'completed', 'stopped'] as const;
type Status = (typeof STATUSES)[number];
const MODES = ['supervised', 'twilight', 'dark'] as const;
const STATUS_LABELS: Record<Status, string> = { waiting: 'Waiting for review', running: 'Running', completed: 'Completed', stopped: 'Stopped' };
const STATUS_SHORT: Record<Status, string> = { waiting: 'Waiting', running: 'Running', completed: 'Completed', stopped: 'Stopped' };
/** How long the find box waits after the last key before it asks the server. */
const TYPING_MS = 250;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isStatus = (v: string | null): v is Status => (STATUSES as readonly (string | null)[]).includes(v);

/** A run's status as Codex's state pill. */
export const runStatus = (status: RunSummary['status']): HTMLSpanElement => pill(isStatus(status) ? STATUS_LABELS[status] : status, status);
/** The label beside every scripted run and event. */
export const scriptLabel = (): HTMLSpanElement => txt('script-label', NOT_SPEC);
/** `2026-12-14 · 09:00 UTC` */
export const when = (iso: string): string => `${iso.slice(0, 10)} · ${time(iso)} UTC`;

/** The filter a /runs URL names: the API's own keys (`q` for the text, `mode=none` for no mode). Unknown values are dropped. */
export function filterOf(query: URLSearchParams): RunFilter {
  const f: RunFilter = {};
  for (const k of ['tree', 'workflow', 'requester'] as const) {
    const v = query.get(k);
    if (v) f[k] = v;
  }
  const status = query.get('status');
  if (isStatus(status)) f.status = status;
  const mode = query.get('mode');
  if (mode === 'none') f.mode = null;
  else if ((MODES as readonly (string | null)[]).includes(mode)) f.mode = mode as (typeof MODES)[number];
  const text = query.get('q');
  if (text) f.text = text;
  return f;
}

/** The /runs URL of a filter: the /api/runs query on the tab's own path, so a filtered list can be copied as a link. */
export const runsUrl = (filter: RunFilter): string => runsQuery(filter).replace(/^\/api\/runs/, '/runs');

/**
 * Codex's statusBar: a button per status that filters the list, then the runs, cost and open gates of the list as
 * filtered, and one row per tree when more than one tree has runs in it.
 */
export function totals(t: RunTotals, status: Status | undefined, choose: (status: Status | undefined) => void): HTMLElement {
  const choices: [string, Status | undefined, number][] = [['All runs', undefined, t.runs], ...STATUSES.map((s): [string, Status, number] => [STATUS_SHORT[s], s, t.byStatus?.[s] ?? 0])];
  const counts = el(
    'nav',
    { class: 'run-counts', 'aria-label': 'Filter by status' },
    choices.map(([label, value, n]) => {
      const b = btn([txt('', label), el('strong', { class: 'mono' }, String(n))], () => choose(value), 'status-filter');
      b.setAttribute('aria-pressed', String(value === status));
      return b;
    }),
  );
  const figure = (label: string, value: string) => it('', el('dt', {}, label), el('dd', { class: 'mono' }, value));
  const figures = el('dl', { class: 'run-figures' }, figure('Runs', String(t.runs)), figure('Cost', money(t.costUsd)), figure('Open gates', String(t.openGates)));
  const trees =
    t.byTree.length > 1 &&
    el(
      'table',
      { class: 'tree-totals', 'aria-label': 'Runs by tree' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Tree'), el('th', { scope: 'col' }, 'Runs'), el('th', { scope: 'col' }, 'Cost'))),
      el('tbody', {}, t.byTree.map((x) => el('tr', {}, el('td', {}, x.tree), el('td', { class: 'mono' }, String(x.runs)), el('td', { class: 'mono' }, money(x.costUsd))))),
    );
  return it('run-totals-body', counts, it('run-figures-row', figures, trees));
}

/** One run as Codex's row: request, automation and mode, requester, its notices, id and time; status, cost. */
function runRow(ctx: AppContext, s: RunSummary): HTMLAnchorElement {
  const people = ctx.state.people;
  const n = s.openGates;
  return el(
    'a',
    { class: 'run-row', href: runPath(s.id), 'data-run': s.id },
    txt('rowicon', icon('runs')),
    it(
      '',
      el('strong', {}, human(people, s.request) || s.id),
      it('run-sub', txt('small', s.displayName), modeBadge(s.mode), txt('small', s.requester ? who(people, s.requester) : 'An unknown member'), s.workflow && code(s.workflow)),
      s.historical && txt('micro historical-note', HISTORICAL),
      s.mode === 'dark' && el('p', { class: 'dark-notice' }, DARK_NOTICE),
      n > 0 && txt('small muted', `${n} open ${n === 1 ? 'gate' : 'gates'}`),
      s.answers.map((a) => txt('small muted', `${who(people, a.by)} · ${a.decision} · ${human(people, a.reason)}`)),
      it('run-sub', code(s.id), txt('micro', `${when(s.startedAt)} · ${s.events} events`), s.scripted && scriptLabel()),
    ),
    runStatus(s.status),
    txt('mono', money(s.costUsd)),
    icon('chevron', 16),
  );
}

function select(label: string, any: string, current: string | null | undefined): HTMLSelectElement {
  const s = el('select', { 'aria-label': label });
  s.append(el('option', { value: '' }, any));
  s.dataset.current = current ?? '';
  return s;
}

/** Fills a select with its options, keeping the value chosen. */
function options(s: HTMLSelectElement, list: readonly [string, string][]): void {
  const keep = s.value || s.dataset.current || '';
  const any = s.options[0]!;
  s.replaceChildren(any, ...list.map(([value, label]) => el('option', { value }, label)));
  s.value = keep;
  if (s.selectedIndex < 0) s.value = '';
  delete s.dataset.current;
}

/** The Runs tab's list. The filter comes from `r`'s query (the URL now, when not given). */
export function runsPage(ctx: AppContext, r: Route = route()): HTMLElement {
  let filter = filterOf(r.query);
  const root = it('runs-page');
  const scope = scopeOf(root);
  const want = () => runsQuery(filter);

  const find = el('input', { type: 'search', placeholder: 'Find a request or run ID', 'aria-label': 'Find a run', value: filter.text ?? '' });
  const tree = select('Factory tree', 'All trees', filter.tree);
  const workflow = select('Workflow', 'All workflows', filter.workflow);
  const mode = select('Mode', 'All modes', filter.mode === null ? 'none' : filter.mode);
  const status = select('Run status', 'All statuses', filter.status);
  const person = select('Person', 'Anyone', filter.requester);
  options(mode, [...MODES.map((m): [string, string] => [m, m[0]!.toUpperCase() + m.slice(1)]), ['none', 'No mode']]);
  options(status, STATUSES.map((s): [string, string] => [s, STATUS_LABELS[s]]));

  // The trees and workflows offered are every one seen: the loaded trees, and those of any list read here.
  const trees = new Set<string>();
  const workflows = new Set<string>();
  const offer = () => {
    for (const t of ctx.state.factory ?? []) trees.add(t.name);
    for (const s of ctx.state.runs?.runs ?? []) {
      trees.add(s.tree);
      if (s.workflow) workflows.add(s.workflow);
    }
    if (filter.tree) trees.add(filter.tree);
    if (filter.workflow) workflows.add(filter.workflow);
    options(tree, [...trees].sort().map((t): [string, string] => [t, t]));
    options(workflow, [...workflows].sort().map((w): [string, string] => [w, w]));
  };
  const offerPeople = () => {
    const list: [string, string][] = ctx.state.people.map((p) => [p.handle, p.name]);
    if (filter.requester && !list.some(([h]) => h === filter.requester)) list.push([filter.requester, filter.requester]);
    options(person, list);
  };
  offer();
  offerPeople();

  const count = txt('count', '');
  const bar = el('section', { class: 'run-totals', 'aria-label': 'Room totals' });
  const list = it('run-list', loading('Loading runs…'));
  /** Shown rows by run id, each with the summary and names it was drawn from: an unchanged run keeps its node. */
  const drawn = new Map<string, { stamp: string; node: HTMLAnchorElement }>();
  let ready = false;

  const show = () => {
    const held = ctx.state.runs;
    // Another screen's list (the room reads every run) is not this filter's.
    if (!ready || !held || runsQuery(ctx.state.runFilter) !== want()) return;
    offer();
    bar.replaceChildren(totals(held.totals, filter.status as Status | undefined, (s) => {
      status.value = s ?? '';
      apply();
    }));
    count.textContent = String(held.runs.length);
    const names = ctx.state.people.map((p) => `${p.handle}=${p.name}`).join(',');
    const seen = new Set<string>();
    const nodes = held.runs.map((s) => {
      seen.add(s.id);
      const stamp = `${JSON.stringify(s)}|${names}`;
      const had = drawn.get(s.id);
      if (had && had.stamp === stamp) return had.node;
      const node = runRow(ctx, s);
      drawn.set(s.id, { stamp, node });
      return node;
    });
    for (const id of [...drawn.keys()]) if (!seen.has(id)) drawn.delete(id);
    if (nodes.length) list.replaceChildren(...nodes);
    else {
      const filtered = Object.keys(filter).length > 0;
      list.replaceChildren(
        it(
          'empty',
          el('p', {}, filtered ? NO_MATCH : 'No runs yet. Start one from the room.'),
          filtered ? btn('Clear filters', () => clear()) : link('Open room', '/room', 'text-link', 'room'),
        ),
      );
    }
  };

  let reads = 0;
  const load = (): void => {
    const mine = ++reads;
    list.setAttribute('aria-busy', 'true');
    // Whether the read ended is learned from its promise, never from a state notification.
    ctx.state.load('runs', filter).then(
      () => {
        if (mine !== reads || !scope.alive()) return;
        list.removeAttribute('aria-busy');
        ready = true;
        show();
      },
      (e: unknown) => {
        if (mine !== reads || !scope.alive()) return;
        list.removeAttribute('aria-busy');
        list.replaceChildren(errorState(messageOf(e), load));
      },
    );
  };

  const read = (): RunFilter => {
    const f: RunFilter = {};
    if (tree.value) f.tree = tree.value;
    if (workflow.value) f.workflow = workflow.value;
    if (status.value && isStatus(status.value)) f.status = status.value;
    if (person.value) f.requester = person.value;
    if (mode.value) f.mode = mode.value === 'none' ? null : (mode.value as (typeof MODES)[number]);
    if (find.value.trim()) f.text = find.value.trim();
    return f;
  };
  function apply(): void {
    filter = read();
    // Codex replaced the entry too: the filter is part of this view, and Back leaves the tab.
    history.replaceState(history.state, '', runsUrl(filter));
    load();
  }
  function clear(): void {
    for (const s of [tree, workflow, mode, status, person]) s.value = '';
    find.value = '';
    apply();
  }
  for (const s of [tree, workflow, mode, status, person]) s.addEventListener('change', apply);
  let typing: ReturnType<typeof setTimeout> | undefined;
  find.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => scope.alive() && apply(), TYPING_MS);
  });

  root.append(
    title('Runs', 'Room totals, observed paths and outstanding decisions across all factories.', link('Open room', '/room', 'button', 'room')),
    bar,
    el(
      'section',
      { class: 'panel', 'aria-labelledby': 'run-list-title' },
      it('panelhead', el('h2', { id: 'run-list-title' }, 'Factory runs'), count),
      it('filterbar', find, tree, workflow, mode, status, person),
      list,
    ),
  );

  load();
  if (!ctx.state.factory) void ctx.state.load('factory').then(() => scope.alive() && offer(), () => undefined);
  scope.hold(ctx.state.on('runs', () => scope.alive() && show()));
  scope.hold(
    ctx.state.on('people', () => {
      if (!scope.alive()) return;
      offerPeople();
      show();
    }),
  );
  return root;
}
