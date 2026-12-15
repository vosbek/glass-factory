// The Architecture tab, ported from Codex's atlas.js (R-10, R-14): the tab with its sub-navigation (Spec & app,
// Conformance and Versions) and the provenance strip, the conformance scorecard and the deviation log (Codex's
// `coverage`), and the live lighting that Codex's app.js ran in `boot`. Spec & app is compare.ts; Versions is
// versions.ts. /api/architecture (about 900 KB) is read once per session through the state.
// Fixes made in the port: Codex's `event-seen` becomes `is-live` (`is-live-static` under reduced motion), and a live
// event only toggles classes: it never re-renders the view, moves the selection or closes the source viewer. The
// scorecard is a compact status → count list and the log a dense table (R-15). Codex's rule map, ports, component
// page and wiring views are not ported (R-10 keeps three views); rule and package titles come from browser.ts.
// @anchor support: the Architecture tab: sub-navigation, provenance, conformance scorecard, deviation log and live lighting
import type { GraphNode } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { comparison } from './compare.ts';
import { ARCHITECTURE_VIEWS, mapsQuery, nodePath } from './router.ts';
import type { Route } from './router.ts';
import type { ArchitectureData, Status } from './state.ts';
import { packageOf } from './topology.ts';
import { versions } from './versions.ts';
import { btn, code, el, errorState, icon, it, link, loading, scopeOf, showSource, title, txt } from './ui.ts';
import type { Child, IconName, Scope } from './ui.ts';

export type ArchitectureView = (typeof ARCHITECTURE_VIEWS)[number];
export const STATUSES: readonly Status[] = ['carried', 'planned', 'limit', 'gap-fill', 'extension', 'deviation'];

/** A status as a reader says it (Codex's pretty). */
export const pretty: Record<Status, string> = {
  carried: 'Implemented',
  planned: 'Planned',
  limit: 'Limited',
  'gap-fill': 'Runtime interpretation',
  extension: 'Extension',
  deviation: 'Deviation',
};
/** What a status means, said once above its list (Codex's meaning). */
export const meaning: Record<Status, string> = {
  carried: 'The project records a carrier and supporting tests.',
  planned: 'The project has scheduled this work.',
  limit: 'The project records a boundary on support.',
  'gap-fill': 'The implementation makes a choice where the specification leaves room.',
  extension: 'The project adds behavior beyond the specification.',
  deviation: 'The project records a difference from the specification.',
};

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sid = (n: { id: string }): string => n.id.split(':').pop() ?? n.id;
const short = (sha: string): string => (/^[0-9a-f]{40}$/i.test(sha) ? sha.slice(0, 7) : sha);
const natural = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

/**
 * A graph node's source in the source viewer (Codex's graphSource): a spec node in the vendored spec at its line or
 * pointer, a decision in DEVIATIONS.md at its line, a runtime node in its file. Packages, stack resources and checks
 * have no one file, so they have none.
 */
export function graphSource(ctx: Pick<AppContext, 'api'>, n: GraphNode, label?: string): HTMLButtonElement | null {
  const file = n.source?.file;
  if (!file || ['aws', 'package', 'check'].includes(n.kind)) return null;
  const path = n.kind === 'deviation' || !n.id.startsWith('spec:') ? file : `vendor/open-factory-spec/${file}`;
  const options = { api: ctx.api, ...(n.source?.line ? { line: n.source.line } : {}), ...(n.source?.pointer !== undefined ? { pointer: n.source.pointer } : {}) };
  return btn(label ?? (n.kind === 'deviation' ? 'Read the full decision' : 'Open source'), () => void showSource(path, options), 'source-link', 'file');
}

/** What the graphs record for one statement, by relation: carriers, tests, decisions and stack resources (Codex's evidence). */
export function evidence(data: ArchitectureData, statement: GraphNode): { kind: 'carries' | 'proves' | 'deviates' | 'realizes'; items: GraphNode[] }[] {
  const nodes = new Map([...data.spec.nodes, ...data.runtime.nodes].map((n) => [n.id, n]));
  const edges = [...data.spec.edges, ...data.runtime.edges].filter((e) => e.to === statement.id);
  return (['carries', 'proves', 'deviates', 'realizes'] as const)
    .map((kind) => ({ kind, items: edges.filter((e) => e.kind === kind).map((e) => nodes.get(e.from)).filter((n): n is GraphNode => n !== undefined) }))
    .filter((g) => g.items.length > 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Conformance (Codex's coverage)

/** Statements the register shows before Show all. */
export const STATEMENTS_SHOWN = 25;
const EVIDENCE_WORDS: Record<string, [string, string]> = { carries: ['carrier', 'carriers'], proves: ['test', 'tests'], deviates: ['decision', 'decisions'], realizes: ['resource', 'resources'] };

/** The scorecard (status → count), the statements of the chosen status, and the decision and limit log. */
export function conformance(ctx: AppContext, data: ArchitectureData, status?: string): HTMLElement {
  const statements = data.spec.nodes.filter((n) => n.kind === 'statement').sort((a, b) => natural(a.id, b.id));
  const selected = (STATUSES as readonly string[]).includes(status ?? '') ? (status as Status) : null;
  const included = selected ? statements.filter((n) => n.data?.status === selected) : statements;
  const index = el(
    'nav',
    { class: 'status-index', 'aria-label': 'Filter statements by status' },
    it('register-labels', txt('', 'Statement status'), txt('', 'Count')),
    [null, ...STATUSES].map((k) =>
      el(
        'a',
        { href: k ? `/architecture/conformance?status=${k}` : '/architecture/conformance', class: 'status-entry', 'aria-current': k === selected ? 'true' : null, 'aria-controls': 'statement-evidence' },
        txt('status-name', k ? pretty[k] : 'All statements'),
        txt('status-total', String(k ? (data.scorecard[k] ?? 0) : statements.length)),
      ),
    ),
  );
  const name = selected ? pretty[selected] : 'All';
  const statementRow = (n: GraphNode) =>
    el(
      'tr',
      {},
      el('td', { class: 'mono' }, link(sid(n), nodePath(n.id), 'text-link')),
      el('td', { class: 'statement-wording' }, n.label.replaceAll('`', '')),
      !selected && el('td', { class: 'statement-status' }, pretty[n.data?.status as Status] ?? String(n.data?.status ?? '')),
      el('td', { class: 'small muted' }, evidence(data, n).map((g) => `${g.items.length} ${EVIDENCE_WORDS[g.kind]![g.items.length === 1 ? 0 : 1]}`).join(' · ') || 'None recorded'),
    );
  // The first STATEMENTS_SHOWN rows, then the rest on request; focus goes to the first row it adds.
  const rows = el('tbody', {}, included.slice(0, STATEMENTS_SHOWN).map(statementRow));
  const more =
    included.length > STATEMENTS_SHOWN
      ? btn(
          `Show all ${included.length}`,
          () => {
            const added = included.slice(STATEMENTS_SHOWN).map(statementRow);
            rows.append(...added);
            more?.remove();
            total.textContent = `${included.length} ${included.length === 1 ? 'statement' : 'statements'}`;
            added[0]?.querySelector('a')?.focus();
          },
          'button show-all',
        )
      : null;
  const logHeading = el('h2', { id: 'decision-log', tabindex: -1 }, 'Decision and limit log');
  // Says how many of them show until Show all is pressed.
  const total = txt('register-total', more ? `${STATEMENTS_SHOWN} of ${included.length} statements` : `${included.length} ${included.length === 1 ? 'statement' : 'statements'}`);
  const register = el(
    'section',
    { id: 'statement-evidence', 'aria-label': 'Statement evidence', class: 'evidence-register' },
    it('register-header', el('h3', {}, selected ? pretty[selected] : 'Statement evidence'), total),
    el('p', { class: 'register-caption' }, selected ? meaning[selected] : 'Open a statement to trace it on the maps.'),
    included.length
      ? el(
          'table',
          { class: 'data-table statement-table', 'aria-label': `${name} statements` },
          el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'ID'), el('th', { scope: 'col' }, 'Statement'), !selected && el('th', { scope: 'col' }, 'Status'), el('th', { scope: 'col' }, 'Evidence'))),
          rows,
        )
      : el('p', { class: 'register-empty' }, 'No tracked statements have this status.'),
    more,
  );

  // The decision and limit log: one dense table, filtered by class with the counts on the filter (R-15).
  const lineOf = new Map(data.spec.nodes.filter((n) => n.kind === 'deviation').map((n) => [sid(n), n.source?.line]));
  const classes = [...new Set(data.deviations.flatMap((d) => d.class))].sort();
  const body = el('tbody', {});
  const filters = el('div', { class: 'seg class-filter', role: 'group', 'aria-label': 'Filter by class' });
  const show = (cls: string): void => {
    for (const b of filters.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-pressed', String(b.dataset.class === cls));
    body.replaceChildren(
      ...data.deviations
        .filter((d) => !cls || d.class.includes(cls))
        .map((d) => {
          const line = lineOf.get(d.id);
          return el(
            'tr',
            {},
            el('td', { class: 'mono' }, link(d.id, nodePath(`spec:deviation:${d.id}`), 'text-link')),
            // The decision's title opens it in full, as Codex's log rows did: no action repeated on every row (R-15).
            el('td', {}, btn(d.label.replaceAll('`', ''), () => void showSource('DEVIATIONS.md', { api: ctx.api, ...(line ? { line } : {}) }), 'text-link log-open')),
            el('td', { class: 'mono small' }, d.class.join(' · ')),
            el('td', { class: 'small' }, d.status),
          );
        }),
    );
  };
  for (const [cls, label] of [['', 'All'], ...classes.map((c) => [c, c])] as [string, string][]) {
    const count = cls ? data.deviations.filter((d) => d.class.includes(cls)).length : data.deviations.length;
    const b = el('button', { type: 'button', class: 'segment', 'data-class': cls, onclick: () => show(cls) }, label, ' ', txt('mono', String(count)));
    filters.append(b);
  }
  show('');
  return it(
    'coverage',
    el(
      'section',
      { class: 'conformance-report' },
      it(
        'report-title',
        el('h2', {}, 'Conformance'),
        txt('micro', `${statements.length} tracked statements`),
        btn(
          `Decision and limit log · ${data.deviations.length}`,
          () => {
            logHeading.scrollIntoView?.({ block: 'start' });
            logHeading.focus();
          },
          'text-link log-jump',
          'arrow',
        ),
      ),
      it('report-body', index, register),
    ),
    el(
      'section',
      { class: 'panel decision-log' },
      it('panelhead', logHeading, filters),
      el(
        'table',
        { class: 'data-table log-table', 'aria-label': 'Decision and limit log' },
        el('thead', {}, el('tr', {}, ['ID', 'Decision', 'Class', 'Status'].map((h) => el('th', { scope: 'col' }, h)))),
        body,
      ),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Live lighting (Codex's app.js boot `onmessage`)

/** Light lasts this long after an event, in ms. */
export const LIT_MS = 1500;
const stillMotion = (): boolean => !!(globalThis as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Lights the component behind each live event: every `[data-node]` of the modules `componentNodes` names for it, and
 * the packages that hold them, gets `is-live` (or `is-live-static` under reduced motion) for 1.5 s. Classes only:
 * nothing is re-rendered, the selection does not move and an open dialog stays open.
 */
function lighting(ctx: AppContext, root: HTMLElement, scope: Scope): void {
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();
  let pkg: ((id: string) => string | undefined) | null = null;
  const off = ctx.live.subscribe('event', (m) => {
    if (!scope.alive()) return;
    const data = ctx.state.architecture;
    const component = m.event?.component;
    if (!data || typeof component !== 'string' || !Object.hasOwn(data.componentNodes, component)) return;
    pkg ??= packageOf(data.runtime);
    const ids = new Set(data.componentNodes[component]);
    for (const id of [...ids]) {
      const p = pkg(id);
      if (p) ids.add(p);
    }
    const cls = stillMotion() ? 'is-live-static' : 'is-live';
    for (const node of root.querySelectorAll<HTMLElement | SVGElement>('[data-node]')) {
      if (!ids.has(node.dataset.node ?? '')) continue;
      node.classList.remove('is-live', 'is-live-static');
      node.classList.add(cls);
      clearTimeout(timers.get(node));
      timers.set(
        node,
        setTimeout(() => {
          node.classList.remove('is-live', 'is-live-static');
          timers.delete(node);
        }, LIT_MS),
      );
    }
  });
  scope.hold(() => {
    off();
    for (const t of timers.values()) clearTimeout(t);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The tab

const TABS: [ArchitectureView, string, IconName][] = [
  ['maps', 'Spec & app', 'architecture'],
  ['conformance', 'Conformance', 'scale'],
  ['versions', 'Versions', 'clock'],
];

/**
 * The Architecture tab on one view (Codex's architecture): its title, the sub-navigation, the view and the provenance
 * strip. Links inside it to another Architecture view open in place; the back button re-renders through the router.
 */
export function architecture(ctx: AppContext, view: ArchitectureView = 'maps'): HTMLElement {
  const slot = it('architecture-slot', loading('Loading the architecture graphs…'));
  const pin = txt('pin-label', icon('book', 15), 'Spec ', code('…'), ' · App ', code('…'));
  const nav = el('nav', { class: 'atlas-nav', 'aria-label': 'Architecture views' });
  const provenance = it('provenance');
  const root = it('architecture-page', title('Architecture', 'Trace how the factory is defined, how it runs, and where the evidence lives.', it('trace-actions', pin)), nav, slot, provenance);
  const scope = scopeOf(root);
  let current = view;

  const drawNav = () =>
    nav.replaceChildren(
      ...TABS.map(([id, name, g]) =>
        el('a', { href: `/architecture/${id}`, 'aria-current': id === current || (id === 'maps' && current === 'outline') ? 'page' : null }, icon(g, 16), name),
      ),
    );

  const draw = (data: ArchitectureData) => {
    const search = new URLSearchParams(location.search);
    let content: Child;
    if (current === 'conformance') content = conformance(ctx, data, search.get('status') ?? undefined);
    else if (current === 'versions') content = versions(ctx, data);
    else content = comparison(ctx, data, { outline: current === 'outline', query: mapsQuery(search) });
    slot.replaceChildren(it(`architecture-view view-${current}`, content));
    pin.replaceChildren(icon('book', 15), 'Spec ', code(short(data.commits.spec)), ' · App ', code(short(data.commits.runtime)));
    provenance.replaceChildren(
      txt('inline-icon', icon('link', 14), 'Source revisions'),
      txt('', 'Specification ', code(short(data.commits.spec))),
      txt('', 'Local runtime ', code(short(data.commits.runtime))),
      txt('', 'Local workspace · no deployment'),
    );
  };
  const show = () => {
    drawNav();
    const data = ctx.state.architecture;
    if (data) {
      draw(data);
      return;
    }
    slot.replaceChildren(loading('Loading the architecture graphs…'));
    // Whether the read ended is learned from its promise, never from a state notification. The trees are read
    // beside it for "Open the blueprint"; the tab works without them.
    const trees = ctx.state.factory ? Promise.resolve() : ctx.state.load('factory').catch(() => undefined);
    Promise.all([ctx.state.load('architecture'), trees]).then(
      () => {
        if (scope.alive() && ctx.state.architecture) draw(ctx.state.architecture);
      },
      (e: unknown) => {
        if (scope.alive()) slot.replaceChildren(errorState(messageOf(e), show));
      },
    );
  };

  // Another Architecture view opens in place, keeping the page where it is.
  root.addEventListener('click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a[href]');
    if (!(a instanceof HTMLAnchorElement) || !root.contains(a) || a.closest('dialog')) return;
    const url = new URL(a.href, location.origin);
    const m = /^\/architecture(?:\/([a-z]+))?$/.exec(url.pathname);
    if (url.origin !== location.origin || !m) return;
    const next = (m[1] ?? 'maps') as ArchitectureView;
    if (!(ARCHITECTURE_VIEWS as readonly string[]).includes(next)) return;
    e.preventDefault();
    history.pushState(null, '', `${url.pathname}${url.search}`);
    current = next;
    show();
  });
  lighting(ctx, root, scope);
  show();
  return root;
}

/** The Architecture tab's screen: `/architecture` and `/architecture/:view`. */
export function architectureTab(ctx: AppContext, r: Route): HTMLElement {
  const view = (r.params.view as ArchitectureView | undefined) ?? 'maps';
  return architecture(ctx, view);
}
