// The Runs tab's list, ported from Codex's workspace.js (`runsPage`, `runStatus`) and guide.js (`statusBar`, as
// `totals`), reshaped by R-15: one quiet summary line under the title, status tabs with counts in the table's header,
// and the runs as a dense table, with "not spec semantics" said once above it. The filters are tree, workflow, mode,
// status, person and text: they are read from the URL on every render (the Room's read clears the held filter),
// written back to it, and sent as the /api/runs query; Codex filtered the whole list in the browser by command. A live
// run message replaces one row and the totals follow it (the state's runMatches and runTotals); nothing is read again.
// @anchor support: the Runs tab's run list: URL filters, status tabs with counts, a summary line and a dense runs table
import type { RunFilter, RunSummary, RunTotals } from '@glass-factory/surface';
import { DARK_NOTICE, runMatches } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { route, runPath } from './router.ts';
import type { Route } from './router.ts';
import { runsQuery } from './state.ts';
import { btn, code, el, errorState, human, it, link, loading, modeBadge, money, NOT_SPEC, pill, scopeOf, scriptLabel, time, title, txt, who } from './ui.ts';

export { NOT_SPEC, scriptLabel };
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
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A run's status as Codex's state pill; `short` is the table's word. */
export const runStatus = (status: RunSummary['status'], short = false): HTMLSpanElement =>
  pill(isStatus(status) ? (short ? STATUS_SHORT : STATUS_LABELS)[status] : status, status);
/** `2026-12-14 · 09:00 UTC` */
export const when = (iso: string): string => `${iso.slice(0, 10)} · ${time(iso)} UTC`;
/** `14 Dec 09:00`, in UTC: the table's start column. */
const started = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })} ${time(iso)}`;
};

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

/** Codex's statusBar, as one quiet line (R-15): runs, cost and open gates of the list as filtered, then each tree's share. */
export function totals(t: RunTotals): string {
  const parts = [plural(t.runs, 'run'), money(t.costUsd), plural(t.openGates, 'open gate')];
  if (t.byTree.length > 1) for (const x of t.byTree) parts.push(`${x.tree} ${x.runs} (${money(x.costUsd)})`);
  return parts.join(' · ');
}

/**
 * The status tabs: All and each status, with its count where it is known. Arrow keys, Home and End move between them
 * and choose (a tablist with automatic activation); the chosen one is the only tab stop.
 */
function statusTabs(panel: HTMLElement, choose: (status: Status | undefined) => void) {
  const values: (Status | undefined)[] = [undefined, ...STATUSES];
  const tabs = values.map((value) => {
    const tab = el('button', { type: 'button', role: 'tab', id: `status-tab-${value ?? 'all'}`, class: 'status-tab', 'aria-controls': panel.id, 'data-status': value ?? '' });
    tab.addEventListener('click', () => choose(value));
    return tab;
  });
  const list = el('div', { role: 'tablist', 'aria-label': 'Run status', class: 'status-tabs' }, tabs);
  list.addEventListener('keydown', (e: KeyboardEvent) => {
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = e.key === 'ArrowRight' ? (at + 1) % tabs.length : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    tabs[to]!.focus();
    choose(values[to]);
  });
  return {
    node: list,
    paint(current: Status | undefined, counts: Partial<Record<Status | 'all', number>>) {
      // The panel is labelled by the chosen tab.
      panel.setAttribute('aria-labelledby', `status-tab-${current ?? 'all'}`);
      tabs.forEach((tab, i) => {
        const value = values[i];
        const n = counts[value ?? 'all'];
        tab.replaceChildren(txt('', value ? STATUS_SHORT[value] : 'All'), n === undefined ? '' : el('span', { class: 'tab-count' }, String(n)));
        tab.setAttribute('aria-selected', String(value === current));
        tab.tabIndex = value === current ? 0 : -1;
      });
    },
  };
}

/** One run as a table row: request (with its id, its observed path and the newest decision), automation, requester, status, events, cost, start. */
function runRow(ctx: AppContext, s: RunSummary, labelEach: boolean): HTMLTableRowElement {
  const people = ctx.state.people;
  const n = s.openGates;
  const answer = s.answers.at(-1);
  const darkId = `dark-${s.id}`.replace(/[^\w-]/g, '-');
  const dark = s.mode === 'dark';
  const go = link(human(people, s.request) || s.id, runPath(s.id), 'run-link');
  if (dark) go.setAttribute('aria-describedby', darkId);
  // Explicit roles: at 740 px and under the table is laid out as blocks and grids, which drops its implicit ones.
  return el(
    'tr',
    { class: 'run-row', role: 'row', 'data-run': s.id },
    el(
      'td',
      { class: 'cell-request', role: 'cell' },
      go,
      txt('run-id mono', s.id),
      // Codex's row: the observed path, step by step.
      s.path.length > 0 && txt('small run-path', s.path.join(' → ')),
      s.historical && txt('small historical-note', HISTORICAL),
      answer && txt('small muted run-decision', `${who(people, answer.by)} · ${answer.decision} · ${human(people, answer.reason)}`),
    ),
    el('td', { class: 'cell-automation', role: 'cell' }, txt('', s.displayName), s.mode && modeBadge(s.mode)),
    el('td', { class: 'cell-requester', role: 'cell' }, s.requester ? who(people, s.requester) : 'An unknown member'),
    el(
      'td',
      { class: 'cell-status', role: 'cell' },
      runStatus(s.status, true),
      n > 0 && txt('small', ` · ${plural(n, 'gate')}`),
      // The dark notice stays with a dark run's row: a short flag, with the whole sentence as the link's description.
      dark && [txt('dark-flag', 'Dark'), el('span', { id: darkId, class: 'visually-hidden dark-notice' }, DARK_NOTICE)],
      labelEach && s.scripted && [' ', scriptLabel()],
    ),
    el('td', { class: 'cell-events num', role: 'cell' }, String(s.events)),
    el('td', { class: 'cell-cost num', role: 'cell' }, money(s.costUsd)),
    el('td', { class: 'cell-started num', role: 'cell' }, started(s.startedAt)),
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
  /** The query of the filter without its status: the list the status tabs count. */
  const base = () => runsQuery({ ...filter, status: undefined });

  const find = el('input', { type: 'search', placeholder: 'Find a request or run ID', 'aria-label': 'Find a run', value: filter.text ?? '' });
  const tree = select('Factory tree', 'All trees', filter.tree);
  const workflow = select('Workflow', 'All workflows', filter.workflow);
  const mode = select('Mode', 'All modes', filter.mode === null ? 'none' : filter.mode);
  const person = select('Person', 'Anyone', filter.requester);
  options(mode, [...MODES.map((m): [string, string] => [m, m[0]!.toUpperCase() + m.slice(1)]), ['none', 'No mode']]);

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

  /**
   * Each run's status, per list without a status filter: what the tabs count. It is filled by any read of that list and
   * kept by live run messages, so a tab shows every status's count while one status is chosen.
   */
  const known = new Map<string, Map<string, Status>>();
  const counts = (): Partial<Record<Status | 'all', number>> => {
    const m = known.get(base());
    if (!m) {
      const held = ctx.state.runs;
      return filter.status && held ? { [filter.status]: held.runs.length } : {};
    }
    const out: Partial<Record<Status | 'all', number>> = { all: m.size };
    for (const s of STATUSES) out[s] = 0;
    for (const s of m.values()) out[s] = (out[s] ?? 0) + 1;
    return out;
  };

  // The status tabs' panel: the list as the chosen tab filters it.
  const panel = el('div', { id: 'runs-tabpanel', role: 'tabpanel', class: 'runs-tabpanel' });
  const tabs = statusTabs(panel, (s) => {
    filter = { ...read(), ...(s ? { status: s } : {}) };
    if (!s) delete filter.status;
    commit();
  });
  const summaryLine = txt('runs-summary', '');
  const note = el('p', { class: 'table-note' });
  const body = el('tbody', { role: 'rowgroup' });
  const table = el(
    'table',
    { id: 'runs-table', class: 'runs-table', role: 'table', 'aria-label': 'Factory runs' },
    el(
      'thead',
      { role: 'rowgroup' },
      el(
        'tr',
        { role: 'row' },
        ['Request', 'Automation', 'Requester', 'Status', 'Events', 'Cost', 'Started'].map((h, i) =>
          el('th', { scope: 'col', role: 'columnheader', class: i >= 4 ? `num col-${h.toLowerCase()}` : `col-${h.toLowerCase()}` }, h),
        ),
      ),
    ),
    body,
  );
  const state = it('run-list', loading('Loading runs…'));
  // A click anywhere on a row opens its run, as its link does; the link is the row's keyboard stop. A click with a
  // modifier or another button is the browser's (a new tab, a new window), and one that ends a text selection in the
  // table (begun in this row or another) selects.
  body.addEventListener('click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const target = e.target as Element | null;
    if (target?.closest('a, button, input, select')) return;
    const selection = getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim() !== '' && (body.contains(selection.anchorNode) || body.contains(selection.focusNode))) return;
    target?.closest('tr')?.querySelector<HTMLAnchorElement>('a.run-link')?.click();
  });
  /** Shown rows by run id, each with the summary and names it was drawn from: an unchanged run keeps its node. */
  const drawn = new Map<string, { stamp: string; node: HTMLTableRowElement }>();
  let ready = false;

  const show = () => {
    const held = ctx.state.runs;
    // Another screen's list (the room reads every run) is not this filter's.
    if (!ready || !held || runsQuery(ctx.state.runFilter) !== want()) return;
    offer();
    if (!filter.status) known.set(base(), new Map(held.runs.filter((s) => isStatus(s.status)).map((s) => [s.id, s.status as Status])));
    else for (const s of held.runs) if (isStatus(s.status)) known.get(base())?.set(s.id, s.status);
    tabs.paint(filter.status as Status | undefined, counts());
    summaryLine.textContent = totals(held.totals);
    // One line, cut with an ellipsis where it does not fit, so the tabs below never move; the whole line on hover.
    summaryLine.title = summaryLine.textContent;
    const scripted = held.runs.filter((s) => s.scripted).length;
    // Said once above the table when it covers every run; with a mix, each scripted row carries it.
    const labelEach = scripted > 0 && scripted < held.runs.length;
    note.replaceChildren(...(scripted === 0 ? [] : labelEach ? ['Scripted runs are marked · ', NOT_SPEC] : ['Scripted runs · ', NOT_SPEC]));
    note.hidden = scripted === 0;
    const names = ctx.state.people.map((p) => `${p.handle}=${p.name}`).join(',');
    const seen = new Set<string>();
    const nodes = held.runs.map((s) => {
      seen.add(s.id);
      const stamp = `${JSON.stringify(s)}|${names}|${labelEach}`;
      const had = drawn.get(s.id);
      if (had && had.stamp === stamp) return had.node;
      const node = runRow(ctx, s, labelEach);
      drawn.set(s.id, { stamp, node });
      return node;
    });
    for (const id of [...drawn.keys()]) if (!seen.has(id)) drawn.delete(id);
    body.replaceChildren(...nodes);
    table.hidden = nodes.length === 0;
    if (nodes.length) state.replaceChildren();
    else {
      const filtered = Object.keys(filter).length > 0;
      state.replaceChildren(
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
    state.setAttribute('aria-busy', 'true');
    // Whether the read ended is learned from its promise, never from a state notification.
    ctx.state.load('runs', filter).then(
      () => {
        if (mine !== reads || !scope.alive()) return;
        state.removeAttribute('aria-busy');
        ready = true;
        show();
      },
      (e: unknown) => {
        if (mine !== reads || !scope.alive()) return;
        state.removeAttribute('aria-busy');
        table.hidden = true;
        state.replaceChildren(errorState(messageOf(e), load));
      },
    );
  };

  /** The filter the controls show, with the status the tabs hold. */
  const read = (): RunFilter => {
    const f: RunFilter = {};
    if (tree.value) f.tree = tree.value;
    if (workflow.value) f.workflow = workflow.value;
    if (filter.status) f.status = filter.status;
    if (person.value) f.requester = person.value;
    if (mode.value) f.mode = mode.value === 'none' ? null : (mode.value as (typeof MODES)[number]);
    if (find.value.trim()) f.text = find.value.trim();
    return f;
  };
  function commit(): void {
    // Codex replaced the entry too: the filter is part of this view, and Back leaves the tab.
    history.replaceState(history.state, '', runsUrl(filter));
    tabs.paint(filter.status as Status | undefined, counts());
    load();
  }
  function apply(): void {
    filter = read();
    commit();
  }
  function clear(): void {
    for (const s of [tree, workflow, mode, person]) s.value = '';
    find.value = '';
    filter = {};
    commit();
  }
  for (const s of [tree, workflow, mode, person]) s.addEventListener('change', apply);
  let typing: ReturnType<typeof setTimeout> | undefined;
  find.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => scope.alive() && apply(), TYPING_MS);
  });
  tabs.paint(filter.status as Status | undefined, {});
  panel.append(note, table, state);

  root.append(
    title('Runs', summaryLine, link('Open room', '/room', 'button', 'room')),
    el(
      'section',
      { class: 'panel runs-panel', 'aria-label': 'Factory runs' },
      it('runs-head', tabs.node),
      it('filterbar', find, tree, workflow, mode, person),
      panel,
    ),
  );

  load();
  if (!ctx.state.factory) void ctx.state.load('factory').then(() => scope.alive() && offer(), () => undefined);
  scope.hold(ctx.state.on('runs', () => scope.alive() && show()));
  // A live run keeps the tab counts of the list without its status, which the held (status-filtered) list cannot.
  scope.hold(
    ctx.live.subscribe('run', (m) => {
      if (!scope.alive() || !filter.status) return;
      const held = known.get(base());
      if (!held) return;
      if (runMatches(m.summary, { ...filter, status: undefined }) && isStatus(m.summary.status)) held.set(m.summary.id, m.summary.status);
      else held.delete(m.summary.id);
      tabs.paint(filter.status as Status | undefined, counts());
    }),
  );
  scope.hold(
    ctx.state.on('people', () => {
      if (!scope.alive()) return;
      offerPeople();
      show();
    }),
  );
  return root;
}
