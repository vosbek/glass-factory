// Spec & app, ported from Codex's compare.js (R-10, R-14): the paired maps with a searchable picker above each, the
// full outline of both graphs, and the evidence for one selection, traced through the committed graphs by the core's
// `correspondence`. Nothing here is drawn by hand: the maps come from topology.ts and the outline from the graphs.
// A selection is `?node=` on /architecture/maps or /architecture/outline. Selecting writes the URL and repaints in
// place; the maps and the outline are built once per view, so focus and scroll stay where the reader left them.
// Fixes made in the port: hash routes become paths; the hand-kept titles come from browser.ts (RULE_TITLES,
// PACKAGE_TITLES); the outline is a disclosure tree whose toggles carry aria-expanded; hover previews never change the
// evidence or the URL; rows carry no icon (R-15).
// @anchor support: the Spec & app view: paired maps, pickers, full outline and the evidence for one selection
import { correspondence, EXAMPLE_ORDER, PACKAGE_TITLES, RULE_TITLES } from '@glass-factory/surface/browser';
import type { GraphEdge, GraphNode, Trace } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { graphSource, pretty } from './architecture.ts';
import { mapsPath } from './router.ts';
import type { MapsQuery } from './router.ts';
import type { ArchitectureData, FactoryTree, Status } from './state.ts';
import { columnsFor, drawMap, mapLayout, paintTopology, previewTopology } from './topology.ts';
import type { Example, Index, Side } from './topology.ts';
import { architecturePicker, btn, code, discuss, el, icon, it, link, pill, scopeOf, showSource, txt } from './ui.ts';
import type { Child, IconName, Picker, PickerChoice, Scope } from './ui.ts';

export const BLUEPRINT_SECTION = 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint';

/** Plain names for each kind of graph node (Codex's kindTitles). */
export const kindTitles: Record<string, string> = {
  spec: 'Specification',
  doc: 'Guide',
  resource: 'Schema',
  def: 'Schema definition',
  field: 'Field',
  section: 'Section',
  statement: 'Rule',
  deviation: 'Project decision',
  package: 'Package',
  module: 'Module',
  symbol: 'Declaration',
  port: 'Interface',
  adapter: 'Implementation',
  aws: 'Stack resource',
  test: 'Test file',
  check: 'Validation check',
};
/** What a link edge means, read from the spec side (Codex's relations). */
export const relations: Record<string, string> = { carries: 'Implements', proves: 'Verifies', realizes: 'Implements a decision' };
/** The same edges read from the application side. */
const appRelations: Record<string, string> = { carries: 'Implemented rules', proves: 'Verified rules', realizes: 'Project decisions' };

const short = (file: string): string => file.split('/').pop() ?? file;
const endId = (n: GraphNode): string => n.id.split(':').pop() ?? n.id;
export const clean = (s: string): string => s.replaceAll('`', '').replace(/; ([a-z])/g, (_, c: string) => `. ${c.toUpperCase()}`);
const unique = (items: GraphNode[]): GraphNode[] => [...new Map(items.map((n) => [n.id, n])).values()];

const indexes = new WeakMap<ArchitectureData, Index>();
/** The correspondence over the session's graphs, built once per architecture read. */
export function indexOf(data: ArchitectureData): Index {
  let index = indexes.get(data);
  if (!index) indexes.set(data, (index = correspondence(data.spec, data.runtime, data.sections)));
  return index;
}
const asNodes = (index: Index, ids: readonly string[] | undefined): GraphNode[] =>
  (ids ?? []).map((id) => index.nodes.get(id)).filter((n): n is GraphNode => n !== undefined);

/** A node's name for a reader (Codex's nameOf): a rule by its id and title, a package by its title, a module by its file. */
export function nameOf(n: GraphNode): string {
  if (n.kind === 'statement') return `${endId(n)} · ${Object.hasOwn(RULE_TITLES, endId(n)) ? RULE_TITLES[endId(n)] : clean(n.label)}`;
  if (n.kind === 'package') return Object.hasOwn(PACKAGE_TITLES, n.label) ? PACKAGE_TITLES[n.label]! : n.label;
  if (n.kind === 'section') return n.label.split(' (')[0]!;
  if (n.kind === 'deviation') return `${endId(n)} · ${clean(n.label)}`;
  if (n.kind === 'module' || n.kind === 'test') return short(n.label);
  return clean(n.label);
}
/** The icon a kind of node is shown with, where one helps (the selected item's heading). */
export const glyph = (n: GraphNode): IconName =>
  (({ section: 'book', resource: 'file', statement: 'book', deviation: 'book', package: 'stack', module: 'code', test: 'check', check: 'check', aws: 'architecture', port: 'flow', field: 'code', adapter: 'stack' }) as Record<string, IconName>)[n.kind] ?? 'file';
/** Where a node lives: its schema pointer, its file, or its label. */
export const specificLabel = (n: GraphNode): string => n.source?.pointer ?? n.source?.file ?? n.label;
/** The second line of a node link: a module's path, a package's name, otherwise the kind. */
const subOf = (n: GraphNode): string => (n.kind === 'module' || n.kind === 'test' ? (n.source?.file ?? n.label) : n.kind === 'package' ? n.label : (kindTitles[n.kind] ?? n.kind));

/** The rule a §5.3 or blueprint node is about, for "Open the blueprint". */
export const isBlueprint = (id: string): boolean => id === BLUEPRINT_SECTION || /^spec:(field|def):factory#\/(properties\/blueprint|\$defs\/blueprint)/.test(id);

// ---------------------------------------------------------------------------------------------------------------
// The view's state

export interface View {
  ctx: AppContext;
  data: ArchitectureData;
  index: Index;
  outline: boolean;
  q: MapsQuery;
  scope: Scope;
}
const href = (v: View, id: string): string => mapsPath({ node: id, run: v.q.run, tree: v.q.tree }, v.outline);

/** A link to select a node, drawn as Codex's map point: its name over its path or kind. */
export function nodeLink(v: View, n: GraphNode, mode: 'context' | 'selected' | 'matched' = 'context'): HTMLAnchorElement {
  const a = link(txt('node-copy', txt('node-title', nameOf(n)), txt('node-sub', subOf(n))), href(v, n.id), `map-point ${mode}`);
  a.dataset.node = n.id;
  a.dataset.state = mode;
  if (mode === 'selected') a.setAttribute('aria-current', 'true');
  return a;
}

/** A labelled group of node links: the first `limit`, then the rest behind Show more. */
export function branch(v: View, label: string, nodes: GraphNode[], mode: 'context' | 'matched' = 'context', limit = 3): HTMLElement | null {
  if (!nodes.length) return null;
  const more = nodes.slice(limit);
  return it(
    'tree-group',
    txt('tree-relation', label),
    it(
      'tree-twigs',
      nodes.slice(0, limit).map((n) => nodeLink(v, n, mode)),
      more.length > 0 && el('details', { class: 'more-nodes' }, el('summary', {}, `Show ${more.length} more`), more.map((n) => nodeLink(v, n, mode))),
    ),
  );
}

/** The picker of one side: every node of its graph, by kind. Matches names, rule ids and source paths. */
export function picker(v: View, side: Side, id: string | undefined, onSelect: (id: string) => void): Picker {
  const nodes = side === 'spec' ? v.data.spec.nodes : v.data.runtime.nodes;
  const choices: PickerChoice[] = Object.entries(kindTitles).flatMap(([kind, title]) =>
    nodes
      .filter((n) => n.kind === kind)
      .map((n) => ({
        value: n.id,
        kind: title,
        label: kind === 'module' || kind === 'test' ? (n.source?.file ?? n.label) : ['def', 'field', 'symbol', 'port', 'adapter', 'section'].includes(kind) ? `${nameOf(n)} · ${specificLabel(n)}` : nameOf(n),
      })),
  );
  const own = id && (side === 'spec') === id.startsWith('spec:') ? id : undefined;
  choices.unshift({ value: '', label: 'Show both diagram overviews' });
  return architecturePicker({
    id: `${side}-map-picker`,
    label: side === 'spec' ? 'Find a specification item' : 'Find an application component',
    placeholder: side === 'spec' ? 'Find a spec item…' : 'Find a component…',
    choices,
    value: own,
    onSelect,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The full outline

interface Outline {
  root: HTMLElement;
  select(trace: Trace | null, example: Example | null): void;
  highlight(trace: Trace | null): void;
}

let outlineIds = 0;

/**
 * Every node of one graph, once, as a disclosure tree (Codex's fullOutline). Each node sits under one parent: a rule
 * under its section, anything else under the first thing that holds it. The spec side keeps the project's decisions
 * and limits in a group of their own, apart from the spec's text.
 */
export function fullOutline(v: View, side: Side): Outline {
  const spec = side === 'spec';
  const nodes = spec ? v.data.spec.nodes : v.data.runtime.nodes;
  const index = v.index;
  const own = new Set(nodes.map((n) => n.id));
  const parentOf = (n: GraphNode): string | undefined => {
    const ps = (index.parents.get(n.id) ?? []).filter((p) => own.has(p) && p !== n.id);
    return (n.kind === 'statement' ? ps.find((p) => p.startsWith('spec:section:')) : undefined) ?? ps[0];
  };
  const kids = new Map<string, GraphNode[]>();
  const roots: GraphNode[] = [];
  for (const n of nodes) {
    const p = parentOf(n);
    if (p === undefined) roots.push(n);
    else kids.set(p, [...(kids.get(p) ?? []), n]);
  }
  const rank: Record<string, number> = { section: 0, resource: 1, doc: 2, module: 3, aws: 4 };
  const byName = (a: GraphNode, b: GraphNode) => a.label.localeCompare(b.label, 'en', { numeric: true });
  const order = (a: GraphNode, b: GraphNode): number => {
    if (a.kind === 'section' && b.kind === 'section') return (a.source?.line ?? 0) - (b.source?.line ?? 0) || byName(a, b);
    if (a.kind === 'statement' && b.kind === 'statement') return a.id.localeCompare(b.id, 'en', { numeric: true });
    if (a.kind !== b.kind) return (rank[a.kind] ?? 5) - (rank[b.kind] ?? 5) || a.kind.localeCompare(b.kind);
    return byName(a, b);
  };
  const prefix = `outline-${side}-${++outlineIds}`;
  const rows = new Map<string, { item: HTMLAnchorElement; container: HTMLElement; search: string }>();
  const toggles: { button: HTMLButtonElement; group: HTMLElement; key: string }[] = [];
  const placed = new Set<string>();
  const setOpen = (button: HTMLButtonElement, group: HTMLElement, open: boolean) => {
    button.setAttribute('aria-expanded', String(open));
    group.hidden = !open;
  };
  const disclosure = (key: string, label: Child, labelText: string | null, count: number, children: HTMLElement[], open: boolean, item?: HTMLAnchorElement): HTMLElement => {
    const group = el('div', { class: 'outline-children', role: 'group', id: `${prefix}-${toggles.length}` }, children);
    const button = el(
      'button',
      { type: 'button', class: `outline-toggle${item ? '' : ' outline-group'}`, 'aria-controls': group.id, 'aria-label': labelText },
      icon('chevron', 14),
      item ? null : label,
    );
    button.addEventListener('click', () => setOpen(button, group, button.getAttribute('aria-expanded') !== 'true'));
    setOpen(button, group, open);
    toggles.push({ button, group, key });
    return el('div', { class: 'outline-branch', 'data-key': key }, it('outline-row', button, item ?? null, txt('outline-count', String(count))), group);
  };
  const row = (n: GraphNode): HTMLElement => {
    placed.add(n.id);
    const label =
      n.kind === 'test' ? (n.source?.file ?? n.label) : n.kind === 'resource' ? short(n.source?.file ?? n.label) : n.kind === 'section' && n.source?.file === 'SPEC.md' && n.source.line === 1 ? 'SPEC.md' : nameOf(n);
    const item = el(
      'a',
      { class: 'outline-item', href: href(v, n.id), 'data-node': n.id, title: `${label} · ${n.source?.file ?? n.id}` },
      txt('outline-name', label),
      txt('outline-kind', n.kind === 'statement' ? (pretty[n.data?.status as Status] ?? 'Rule') : (kindTitles[n.kind] ?? n.kind)),
    );
    const children = (kids.get(n.id) ?? []).filter((c) => !placed.has(c.id)).sort(order);
    const expanded = n.kind === 'spec' || (n.kind === 'section' && n.source?.file === 'SPEC.md' && (n.source.line === 1 || n.label.startsWith('5. ')));
    let container: HTMLElement;
    if (!children.length) container = it('outline-leaf', item);
    else if (n.kind === 'spec') {
      // The spec's own root: its SPEC.md text first, then the schemas and the guides in groups of their own.
      const rest = children.filter((c) => c.kind !== 'resource' && c.kind !== 'doc');
      const grouped = (['resource', 'doc'] as const).map((kind) => {
        const inGroup = children.filter((c) => c.kind === kind);
        return inGroup.length ? disclosure(`${n.id}:${kind}`, txt('outline-section', kind === 'resource' ? 'Schemas' : 'Guides'), kind === 'resource' ? 'Schemas' : 'Guides', inGroup.length, inGroup.map(row), false) : null;
      });
      container = disclosure(n.id, null, label, children.length, [...rest.map(row), ...grouped.filter((g): g is HTMLElement => g !== null)], expanded, item);
    } else container = disclosure(n.id, null, label, children.length, children.map(row), expanded, item);
    rows.set(n.id, { item, container, search: [label, n.id, n.source?.file ?? '', n.label, n.kind].join(' ').toLowerCase() });
    return container;
  };
  const groups: [string, (n: GraphNode) => boolean, boolean][] = spec
    ? [
        ['Open Factory Spec', (n) => n.kind === 'spec', true],
        ['Project decisions and limits', (n) => n.kind === 'deviation', false],
      ]
    : [
        ['Packages', (n) => n.kind === 'package', true],
        ['Test files', (n) => n.kind === 'test', false],
        ['Validation checks', (n) => n.kind === 'check', false],
      ];
  const list = el('div', { class: 'outline-list', tabindex: 0, 'aria-label': spec ? 'Specification items' : 'Implementation items' });
  for (const [title, test, open] of groups) {
    const members = roots.filter(test).sort(order);
    if (!members.length) continue;
    if (title === 'Open Factory Spec') list.append(...members.map(row));
    else list.append(disclosure(`group:${title}`, txt('outline-section', title), title, members.length, members.map(row), open));
  }
  // Whatever no group took (a root of another kind, or a node in a cycle), so every node is listed once.
  const left = nodes.filter((n) => !placed.has(n.id)).sort(order);
  if (left.length) list.append(disclosure('group:other', txt('outline-section', 'Other items'), 'Other items', left.length, left.flatMap((n) => (placed.has(n.id) ? [] : [row(n)])), false));

  // Filter (Codex's outline search): matching rows and the branches above them stay; the rest is hidden.
  const search = el('input', { type: 'search', placeholder: spec ? 'Filter rules, sections and schemas…' : 'Filter packages, files and declarations…', 'aria-label': spec ? 'Filter spec outline' : 'Filter app outline' });
  const total = txt('outline-total');
  const none = it('outline-empty', 'No matches. ');
  none.append(
    btn(
      'Clear filter',
      () => {
        search.value = '';
        filter();
        search.focus();
      },
      'text-link',
    ),
  );
  list.append(none);
  let beforeSearch: Map<HTMLButtonElement, boolean> | null = null;
  const ancestorsOf = (node: Element): { button: HTMLButtonElement; group: HTMLElement }[] => {
    const out: { button: HTMLButtonElement; group: HTMLElement }[] = [];
    for (let g = node.parentElement?.closest<HTMLElement>('.outline-children'); g && list.contains(g); g = g.parentElement?.closest<HTMLElement>('.outline-children')) {
      const t = toggles.find((x) => x.group === g);
      if (t) out.push(t);
    }
    return out;
  };
  function filter(): void {
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length && !beforeSearch) beforeSearch = new Map(toggles.map((t) => [t.button, t.button.getAttribute('aria-expanded') === 'true']));
    let count = 0;
    const keep = new Set<Element>();
    for (const { item, container, search: text } of rows.values()) {
      const hit = terms.every((t) => text.includes(t));
      item.classList.toggle('outline-hit', terms.length > 0 && hit);
      if (hit) {
        count++;
        keep.add(container);
        for (const a of ancestorsOf(container)) keep.add(a.group.parentElement!);
      }
    }
    for (const { container } of rows.values()) container.hidden = terms.length > 0 && !keep.has(container);
    for (const t of toggles) {
      const branchEl = t.group.parentElement!;
      if (!rows.has(t.key)) branchEl.hidden = terms.length > 0 && ![...keep].some((k) => branchEl.contains(k));
    }
    if (terms.length) {
      for (const t of toggles) if (keep.has(t.group.parentElement!) || [...t.group.children].some((c) => keep.has(c))) setOpen(t.button, t.group, true);
    } else if (beforeSearch) {
      for (const t of toggles) setOpen(t.button, t.group, beforeSearch.get(t.button) ?? false);
      beforeSearch = null;
    }
    none.hidden = count > 0;
    total.textContent = terms.length ? `${count} of ${nodes.length}` : `${nodes.length.toLocaleString('en-US')} items`;
  }
  search.addEventListener('input', filter);
  filter();
  const root = el(
    'section',
    { class: 'outline', 'aria-label': spec ? 'Specification outline' : 'Implementation outline' },
    it(
      'outline-controls',
      search,
      btn('Expand all', () => toggles.forEach((t) => setOpen(t.button, t.group, true)), 'text-link'),
      btn('Collapse all', () => toggles.forEach((t) => setOpen(t.button, t.group, false)), 'text-link'),
    ),
    list,
    it('outline-footer', total, txt('', 'Select a name to trace its links')),
  );
  const reveal = (item: Element) => {
    if (item.closest('[hidden]') && search.value) {
      search.value = '';
      filter();
    }
    for (const a of ancestorsOf(item)) setOpen(a.button, a.group, true);
  };
  return {
    root,
    select(trace, example) {
      const active = !!trace && spec === trace.fromSpec;
      const linked = new Set(trace && !active ? trace.counterparts.map((n) => n.id) : []);
      const endpoint = example ? (spec ? example.rule : example.app) : null;
      const selected = active ? trace!.selection : null;
      for (const [id, { item }] of rows) {
        const current = id === selected?.id;
        item.classList.toggle('selected', current);
        item.classList.toggle('matched', linked.has(id));
        item.classList.toggle('featured', id === endpoint?.id);
        if (current) item.setAttribute('aria-current', 'true');
        else item.removeAttribute('aria-current');
      }
      for (const id of [...(selected ? [selected.id] : []), ...linked]) {
        const r = rows.get(id);
        if (r) reveal(r.item);
      }
      const target = rows.get(selected?.id ?? endpoint?.id ?? [...linked][0] ?? '')?.item;
      requestAnimationFrame(() => {
        if (!target || !list.isConnected) return;
        const rect = target.getBoundingClientRect();
        const box = list.getBoundingClientRect();
        if (rect.top < box.top || rect.bottom > box.bottom) list.scrollTop += rect.top - box.top - box.height / 3;
      });
    },
    highlight(trace) {
      for (const item of list.querySelectorAll('.outline-preview')) item.classList.remove('outline-preview', 'is-preview');
      if (!trace) return;
      const targets = spec === trace.fromSpec ? [trace.selection] : trace.counterparts;
      for (const n of targets) {
        const item = rows.get(n.id)?.item;
        if (!item || item.closest('.outline-leaf[hidden], .outline-branch[hidden]')) continue;
        // A row inside a closed branch is shown on the nearest open row above it.
        let visible: Element = item;
        for (const a of ancestorsOf(item)) if (a.button.getAttribute('aria-expanded') !== 'true') visible = a.button.closest('.outline-row')!;
        visible.classList.add('outline-preview', 'is-preview');
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// What a selection shows

/** The selected item, what holds it, what it contains and what it refers to or imports (Codex's activeTree). */
export function activeTree(v: View, trace: Trace): HTMLElement {
  const n = trace.selection;
  const parents = unique(asNodes(v.index, v.index.parents.get(n.id)));
  const children = unique(asNodes(v.index, v.index.children.get(n.id)));
  const local = (trace.fromSpec ? v.data.spec : v.data.runtime).edges.filter((e) => e.from === n.id && ['imports', 'implements', 'links', 'refers'].includes(e.kind));
  const nearby = unique(asNodes(v.index, local.map((e) => e.to)));
  return it(
    'map-hierarchy',
    parents.length > 0 && it('map-parents', parents.map((p) => {
      const a = link(nameOf(p), href(v, p.id), 'map-parent');
      a.dataset.node = p.id;
      return a;
    })),
    nodeLink(v, n, 'selected'),
    branch(v, 'Contains', children),
    branch(v, trace.fromSpec ? 'References' : 'Imports or implements', nearby),
    !children.length && !nearby.length && txt('map-note', n.kind === 'statement' ? clean(n.label) : specificLabel(n)),
  );
}

/** The selection's counterparts, by the relation of their link edges, or No recorded counterpart (Codex's matchesTree). */
export function matchesTree(v: View, trace: Trace, example: Example | null): HTMLElement {
  const { fromSpec, links } = trace;
  if (!links.length)
    return it(
      'no-mapping',
      el('strong', {}, 'No recorded counterpart'),
      el('p', {}, fromSpec ? 'The anchor graph has no implementation, test or project-decision edge for this selection.' : 'The anchor graph has no rule or project-decision edge for this selection.'),
    );
  const groups = new Map<string, Set<string>>();
  for (const e of links) {
    const id = fromSpec ? e.from : e.to;
    if (!groups.has(e.kind)) groups.set(e.kind, new Set());
    groups.get(e.kind)!.add(id);
  }
  const first = example ? [example.app.id, example.rule.id] : [];
  const priority = (n: GraphNode) => (first.includes(n.id) ? -1 : n.kind === 'aws' ? 2 : n.kind === 'check' ? 1 : 0);
  return it(
    'map-hierarchy',
    it('map-origin', icon('link'), txt('', `Linked ${fromSpec ? 'application components' : 'rules and decisions'}`)),
    [...groups].map(([kind, ids]) =>
      branch(v, (fromSpec ? relations : appRelations)[kind] ?? kind, asNodes(v.index, [...ids]).sort((a, b) => priority(a) - priority(b)), 'matched', 4),
    ),
  );
}

/**
 * The example a selection is shown with: one of its link edges, ranked by the preferred rule, then implementation
 * before verification before decision, a module before a package, then the curated EXAMPLE_ORDER.
 */
export function exampleFor(index: Index, trace: Trace | null, preferred?: string): Example | null {
  if (!trace?.links.length) return null;
  const rank = (e: GraphEdge): number => {
    const from = index.nodes.get(e.from);
    const at = EXAMPLE_ORDER.indexOf(e.to.split(':').pop() ?? '');
    return (
      (preferred && (e.from === preferred || e.to === preferred) ? -200 : 0) +
      ({ carries: 0, proves: 50, realizes: 100 } as Record<string, number>)[e.kind]! +
      (from?.kind === 'module' ? 0 : from?.kind === 'package' ? 10 : 20) +
      (at < 0 ? 21 : at)
    );
  };
  const edge = trace.links.reduce((a, b) => (rank(a) <= rank(b) ? a : b));
  const rule = index.nodes.get(edge.to);
  const app = index.nodes.get(edge.from);
  return rule && app ? { edge, rule, app } : null;
}

/** The evidence for a selection: where its links come from, its source, its section, and Discuss (Codex's evidence). */
export function evidence(v: View, trace: Trace): HTMLElement {
  const n = trace.selection;
  const section = n.kind === 'statement' ? asNodes(v.index, v.index.parents.get(n.id)).find((p) => p.kind === 'section' && p.source) : undefined;
  const trees = v.ctx.state.factory ?? [];
  const tree = trees.find((t) => t.name === v.q.tree) ?? trees[0];
  const status = n.kind === 'statement' ? (n.data?.status as Status | undefined) : undefined;
  const body = it(
    'map-evidence',
    el('strong', {}, nameOf(n)),
    status && pill(pretty[status] ?? status, `status-${status}`),
    txt(
      'muted',
      trace.inherited && trace.module
        ? `No links of its own: showing those of its module, ${trace.module.label}.`
        : n.kind === 'package' || v.index.children.has(n.id)
          ? 'Includes links on this item and its contained items.'
          : 'Links recorded for this item.',
    ),
    graphSource(v.ctx, n),
    section?.source?.file && btn('Read spec section', () => void showSpec(v, section), 'source-link', 'book'),
    isBlueprint(n.id) && tree && link('Open the blueprint', `/factory/${encodeURIComponent((tree as FactoryTree).name)}/blueprint`, 'text-link', 'flow'),
    status && link('Conformance', `/architecture/conformance?status=${status}`, 'text-link', 'scale'),
    btn('Discuss selection', () => discuss({ kind: 'architecture', key: n.id, label: nameOf(n) }), 'source-link', 'room'),
  );
  if (trace.links.length)
    body.append(
      el(
        'details',
        {},
        el('summary', {}, `Inspect ${trace.links.length} recorded ${trace.links.length === 1 ? 'edge' : 'edges'}`),
        it(
          'edge-list',
          trace.links.map((e) => {
            const from = v.index.nodes.get(e.from);
            const to = v.index.nodes.get(e.to);
            return it('edge-line', link(from?.label ?? e.from, href(v, e.from)), code(e.kind), link(to ? endId(to) : e.to, href(v, e.to)));
          }),
        ),
      ),
    );
  return body;
}

const showSpec = (v: View, section: GraphNode): Promise<void> =>
  showSource(`vendor/open-factory-spec/${section.source!.file}`, { ...(section.source?.line ? { line: section.source.line } : {}), api: v.ctx.api });

/** The summary line above the maps: what is selected, and a way to its counterparts (Codex's selectionText). */
export function selectionText(trace: Trace, chooser: HTMLElement | null, board: HTMLElement): HTMLElement[] {
  const { selection: n, fromSpec, counterparts } = trace;
  const total = counterparts.length;
  const sentence = n.kind === 'statement' ? (pretty[n.data?.status as Status] ?? 'Rule') : typeof n.data?.description === 'string' ? n.data.description : specificLabel(n);
  const label = total ? `${total} linked ${fromSpec ? 'application' : 'specification'} ${total === 1 ? 'item' : 'items'}` : 'No linked items';
  const show = () => {
    const paper = board.querySelector<HTMLElement>('[data-counterparts="true"]');
    if (!paper) return;
    const target = paper.querySelector<HTMLElement>('.example-point') ?? paper.querySelector<HTMLElement>('a') ?? paper;
    const group = target.closest('details');
    if (group) group.open = true;
    target.scrollIntoView?.({ block: 'center' });
    target.focus({ preventScroll: true });
  };
  return [
    it('summary-body', txt('summary-type', 'Selected'), el('strong', {}, n.kind === 'statement' ? endId(n) : nameOf(n)), chooser ?? txt('summary-blurb', clean(sentence))),
    btn(total ? `Show ${label}` : 'Inspect missing link', show, 'text-link', 'arrow'),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The view

/**
 * One side of the board: its heading, its picker (on the maps), the rail naming the selection's end on this side, its
 * map or outline, and the selection's tree on this side.
 */
function pane(v: View, side: Side, body: HTMLElement, pick: HTMLElement | null): HTMLElement {
  const spec = side === 'spec';
  const version = spec ? `Spec ${(v.data.commits.spec ?? '').slice(0, 7)}` : `App ${v.data.commits.runtime.slice(0, 7)}`;
  return el(
    'section',
    { class: 'paired-pane', 'data-side': side, 'aria-label': `${spec ? 'Open Factory Spec' : 'Glass Factory application'}${v.outline ? ' outline' : ' diagram'}` },
    it('paired-heading', it('inline-icon', icon(spec ? 'book' : 'architecture'), el('h3', {}, spec ? 'Open Factory Spec' : 'Glass Factory')), txt('micro mono', version)),
    pick && el('div', { class: 'pane-picker' }, pick),
    el('a', { class: 'pair-end' }),
    body,
    el('div', { class: 'map-paper', hidden: true, tabindex: -1 }),
  );
}

/** Extra content the guided review (Task 12b) adds to the view. */
export interface Extras {
  /** Under the view switch: the guided strip. */
  strip?: (v: View, apply: () => void) => HTMLElement | null;
  /** Between the summary and the board: the example for the selection. */
  detail?: (v: View, trace: Trace | null, example: Example | null) => HTMLElement | null;
  /** Under the panel: the class detail of the selected module. */
  after?: (v: View, trace: Trace | null) => HTMLElement | null;
}
export const extras: Extras = {};

/**
 * Spec & app (Codex's comparison): the Diagrams | Full outline switch, the summary of the selection, the paired board
 * and the evidence. `node` is the selection; the rest of the query comes from the URL.
 */
export function comparison(ctx: AppContext, data: ArchitectureData, options: { outline?: boolean; query?: MapsQuery } = {}): HTMLElement {
  const index = indexOf(data);
  const q: MapsQuery = { ...(options.query ?? {}) };
  const root = it('comparison');
  const scope = scopeOf(root);
  const v: View = { ctx, data, index, outline: options.outline === true, q, scope };

  const summary = it('compare-summary');
  const detail = it('reading');
  const evidenceSlot = it('evidence-slot');
  const afterSlot = it('after-slot');
  const pickers = new Map<Side, Picker>();
  const slots = { spec: it('picker-slot'), app: it('picker-slot') };
  const outlines = new Map<Side, Outline>();
  const maps = new Map<Side, HTMLElement>();

  const bodyOf = (side: Side): HTMLElement => {
    if (v.outline) {
      const o = fullOutline(v, side);
      outlines.set(side, o);
      return o.root;
    }
    const slot = it('map-slot');
    maps.set(side, slot);
    return slot;
  };
  const board = it('paired-board', pane(v, 'spec', bodyOf('spec'), v.outline ? null : slots.spec), pane(v, 'app', bodyOf('app'), v.outline ? null : slots.app));

  // The maps are drawn at the columns their pane fits, and again when the pane's width crosses that line.
  const columns = new Map<Side, number>(); // the pane width each map was last drawn for
  // A map is drawn at full size, its pitch fitted to the pane: redrawn when the pane width changes by a few pixels.
  const drawMaps = (side: Side, width: number) => {
    const want = Math.floor(width);
    const had = columns.get(side);
    if (had !== undefined && Math.abs(had - want) < 4) return;
    columns.set(side, want);
    maps.get(side)!.replaceChildren(drawMap(mapLayout(data, side, columnsFor(want), want), (id) => href(v, id)));
    paint();
  };
  const guess = typeof window !== 'undefined' && window.innerWidth ? (window.innerWidth > 880 ? window.innerWidth / 2 - 80 : window.innerWidth - 64) : 640;
  if (!v.outline) {
    for (const side of ['spec', 'app'] as const) {
      maps.get(side)!.replaceChildren(drawMap(mapLayout(data, side, columnsFor(guess), guess), (id) => href(v, id)));
    }
    if (typeof ResizeObserver !== 'undefined') {
      const watch = new ResizeObserver((entries) => {
        if (!scope.alive()) return watch.disconnect();
        for (const e of entries) {
          const side = (e.target as HTMLElement).closest<HTMLElement>('.paired-pane')?.dataset.side as Side | undefined;
          if (side && e.contentRect.width > 0) drawMaps(side, e.contentRect.width);
        }
      });
      for (const slot of maps.values()) watch.observe(slot);
      scope.hold(() => watch.disconnect());
    }
  }

  let trace: Trace | null = null;
  let example: Example | null = null;

  function paint(): void {
    if (v.outline) for (const o of outlines.values()) o.select(trace, example);
    else paintTopology(board, index, trace, example);
  }

  const select = (id: string) => {
    v.q = { node: id || undefined, run: v.q.run, tree: v.q.tree };
    history.pushState(null, '', mapsPath(v.q, v.outline));
    apply();
  };

  /** Shows the selection in the URL now: paints the maps or outline and rebuilds the panels that depend on it. */
  function apply(): void {
    const id = v.q.node;
    trace = id ? index.trace(id) : null;
    const rules = trace ? unique(asNodes(index, trace.links.map((e) => e.to))).sort((a, b) => endId(a).localeCompare(endId(b), 'en', { numeric: true })) : [];
    example = exampleFor(index, trace ?? index.trace('spec:statement:S-079'), v.q.via && trace?.links.some((e) => e.to === v.q.via) ? v.q.via : undefined);
    if (!trace) example = null;
    paint();
    // Each picker shows the selection when it is on its side; it is built once, so focus stays in it.
    if (!v.outline)
      for (const side of ['spec', 'app'] as const) {
        const own = id && (side === 'spec') === id.startsWith('spec:') ? id : undefined;
        let p = pickers.get(side);
        if (!p) {
          p = picker(v, side, own, (key) => select(key));
          pickers.set(side, p);
          slots[side].replaceChildren(p);
        } else p.choose(own);
      }
    // The selection's tree on its side, its counterparts on the other.
    for (const p of board.querySelectorAll<HTMLElement>('.paired-pane')) {
      const spec = p.dataset.side === 'spec';
      const paper = p.querySelector<HTMLElement>('.map-paper')!;
      if (!trace) {
        paper.hidden = true;
        paper.replaceChildren();
        paper.removeAttribute('data-counterparts');
      } else {
        paper.hidden = false;
        paper.dataset.counterparts = String(spec !== trace.fromSpec);
        paper.replaceChildren(it('map-sheet', spec === trace.fromSpec ? activeTree(v, trace) : matchesTree(v, trace, example)));
      }
      rail(p, spec);
    }
    // The summary: the selection, or the way in.
    const chooser =
      trace && rules.length > 1
        ? el(
            'select',
            {
              'aria-label': 'Explore a linked rule',
              class: 'rule-choice',
              onchange: (e: Event) => {
                v.q = { ...v.q, via: (e.target as HTMLSelectElement).value };
                history.replaceState(null, '', mapsPath(v.q, v.outline));
                apply();
              },
            },
            rules.map((r) => el('option', { value: r.id, selected: r.id === example?.rule.id }, clean(nameOf(r)))),
          )
        : null;
    summary.replaceChildren(
      ...(id && !trace
        ? [it('summary-body', el('strong', {}, 'This item is not in the current graphs.')), link('Open maps', mapsPath({}, v.outline), 'text-link', 'arrow')]
        : trace
          ? selectionText(trace, chooser && el('label', { class: 'choose-rule' }, `${rules.length} linked rules`, chooser), board)
          : [
              it('summary-body', icon('gate', 18), el('strong', {}, 'How does a gate stop work?'), txt('summary-blurb', 'Follow a review from the first request to the chosen route.')),
              link('Trace a gate', href(v, 'spec:statement:S-079'), 'text-link', 'arrow'),
            ]),
    );
    detail.replaceChildren(...(extras.detail ? [extras.detail(v, trace, example)].filter((x): x is HTMLElement => !!x) : []));
    evidenceSlot.replaceChildren(...(trace ? [evidence(v, trace)] : []));
    afterSlot.replaceChildren(...(extras.after ? [extras.after(v, trace)].filter((x): x is HTMLElement => !!x) : []));
    for (const a of views.querySelectorAll<HTMLAnchorElement>('a.segment')) a.setAttribute('href', mapsPath(v.q, a.dataset.view === 'outline'));
  }

  /** The rail under a pane's picker: which end of the example sits on this side. */
  function rail(p: HTMLElement, spec: boolean): void {
    const end = p.querySelector<HTMLAnchorElement>('.pair-end')!;
    const endpoint = example ? (spec ? example.rule : example.app) : null;
    if (!trace) {
      const count = (spec ? data.spec : data.runtime).nodes.length;
      end.replaceChildren(txt('pair-role', `${count.toLocaleString('en-US')} items /`), txt('pair-name', spec ? 'Open Factory Spec and local decisions' : 'Packages, tests and checks'));
      end.removeAttribute('href');
      end.removeAttribute('data-node');
      return;
    }
    const selection = spec === trace.fromSpec;
    const shown = selection ? trace.selection : endpoint;
    const title = shown ? (shown.kind === 'aws' && typeof shown.data?.type === 'string' ? shown.data.type : nameOf(shown)) : 'No linked item';
    const role = selection ? 'Selected /' : ({ carries: 'Implementation /', proves: 'Verification /', realizes: 'Decision /' } as Record<string, string>)[example?.edge.kind ?? ''] ?? 'Linked /';
    end.replaceChildren(txt('pair-role', role), txt('pair-name', title));
    end.title = title;
    if (shown) {
      end.setAttribute('href', href(v, shown.id));
      end.dataset.node = shown.id;
    } else {
      end.removeAttribute('href');
      end.removeAttribute('data-node');
    }
    end.dataset.example = example?.edge.kind ?? '';
  }

  const views = it(
    'compare-views',
    it(
      'seg',
      ([
        ['Diagrams', 'architecture', 'maps'],
        ['Full outline', 'runs', 'outline'],
      ] as const).map(([label, g, view]) =>
        el('a', { href: mapsPath(q, view === 'outline'), class: 'segment inline-icon', 'data-view': view, 'aria-current': (view === 'outline') === v.outline ? 'page' : null }, icon(g, 15), label),
      ),
    ),
    txt('view-hint', v.outline ? 'Open a group with its arrow. Select a name to trace it across both outlines.' : 'Hover to highlight connections. Select an item to pin its evidence.'),
  );
  const panel = it('panel compare-panel', views, extras.strip?.(v, apply) ?? null, summary, detail, board, evidenceSlot);
  root.append(panel, afterSlot);

  // Selecting: a click on any node link, or Enter on a map node, selects in place.
  root.addEventListener('click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a[data-node]');
    if (!a || !root.contains(a)) return;
    e.preventDefault();
    preview(null);
    select((a as HTMLElement | SVGElement).dataset.node ?? '');
  });
  root.addEventListener('keydown', (e: KeyboardEvent) => {
    const a = (e.target as Element | null)?.closest?.('.system-node');
    if (e.key !== 'Enter' || !a) return;
    e.preventDefault();
    preview(null);
    select((a as SVGElement).dataset.node ?? '');
  });

  // Hover is an overlay only: navigation, focus, evidence and the URL stay as they are until something is selected.
  let previewing: string | null = null;
  const targetOf = (node: EventTarget | null): HTMLElement | SVGElement | null =>
    (node as Element | null)?.closest?.('.system-node, .compare-guide [data-rule], .map-point, .outline-item') as HTMLElement | SVGElement | null;
  function preview(target: HTMLElement | SVGElement | null): void {
    const id = target?.dataset.node ?? target?.dataset.rule ?? null;
    if (previewing === id) return;
    previewing = id;
    const t = id ? index.trace(id) : null;
    if (v.outline) for (const o of outlines.values()) o.highlight(t);
    else previewTopology(board, index, t, t && exampleFor(index, t, example?.rule.id));
  }
  panel.addEventListener('pointermove', (e: PointerEvent) => {
    if (e.pointerType !== 'touch' && !e.buttons) preview(targetOf(e.target));
  });
  panel.addEventListener('pointerover', (e: PointerEvent) => {
    if (e.pointerType !== 'touch' && !e.buttons) preview(targetOf(e.target));
  });
  panel.addEventListener('pointerout', (e: PointerEvent) => {
    if (targetOf(e.target) && !targetOf(e.relatedTarget)) preview(null);
  });
  panel.addEventListener('focusin', (e: FocusEvent) => preview(targetOf(e.target)));
  panel.addEventListener('focusout', (e: FocusEvent) => {
    if (!targetOf(e.relatedTarget)) preview(null);
  });
  // A pointer preview can be on while focus is elsewhere: Escape anywhere clears it.
  const escape = (e: KeyboardEvent) => {
    if (!scope.alive()) return;
    if (e.key === 'Escape') preview(null);
  };
  document.addEventListener('keydown', escape);
  scope.hold(() => document.removeEventListener('keydown', escape));

  apply();
  return root;
}
