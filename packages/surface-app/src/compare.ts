// Spec & app, ported from Codex's compare.js (R-10, R-14): the paired maps with a searchable picker above each, the
// full outline of both graphs, and the evidence for one selection, traced through the committed graphs by the core's
// `correspondence`. Nothing here is drawn by hand: the maps come from topology.ts and the outline from the graphs.
// A selection is `?node=` on /architecture/maps or /architecture/outline. Selecting writes the URL and repaints in
// place; the maps and the outline are built once per view, so focus and scroll stay where the reader left them.
// Fixes made in the port: hash routes become paths; the hand-kept titles come from browser.ts (RULE_TITLES,
// PACKAGE_TITLES); the outline is a disclosure tree whose toggles carry aria-expanded; hover previews never change the
// evidence or the URL; rows carry no icon (R-15).
// The guided review (Codex's guide, runExample, examplePanel) and the class detail (classDiagram, classPanel) live
// here too, as they did in Codex. Their fixes: the steps, their events and outcomes come from /api/guide; describeLink
// reads LINK_NOTES and exampleFor ranks by EXAMPLE_ORDER; configurationLink finds the tree line in the annotations of
// /api/factory/:tree/file; the run picker offers runs of every tree.
// @anchor support: the Spec & app view: paired maps, pickers, full outline and the evidence for one selection
// @anchor support: the guided review, the example for a selection, and the class detail of a module
import { correspondence, EXAMPLE_ORDER, LINK_NOTES, PACKAGE_TITLES, RULE_TITLES } from '@glass-factory/surface/browser';
import type { GraphEdge, GraphNode, GuideStep, Trace } from '@glass-factory/surface/browser';
import type { RunSummary } from '@glass-factory/surface';
import type { AppContext } from './app.ts';
import { graphSource, pretty } from './architecture.ts';
import { filePath, mapsPath, mapsQuery, runPath } from './router.ts';
import type { MapsQuery } from './router.ts';
import type { ArchitectureData, FactoryTree, Status } from './state.ts';
import { columnsFor, drawMap, mapLayout, paintTopology, previewTopology } from './topology.ts';
import type { Example, Index, Side } from './topology.ts';
import { announce, architecturePicker, btn, code, discuss, el, errorNote, human, icon, it, link, modal, pill, scopeOf, showSource, txt } from './ui.ts';
import { short as shortCommit } from './versions.ts';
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
  /** Shows `q` in place: writes the URL and repaints. */
  navigate: (q: MapsQuery) => void;
  /** The guided review's reads: the runs of every tree, and each run's guide. */
  guide: Guide;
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
  // A toggle is named for what it does to its branch: "Expand Test files", "Collapse Test files".
  const setOpen = (button: HTMLButtonElement, group: HTMLElement, open: boolean) => {
    button.setAttribute('aria-expanded', String(open));
    if (button.dataset.name) button.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} ${button.dataset.name}`);
    group.hidden = !open;
  };
  const disclosure = (key: string, label: Child, labelText: string | null, count: number, children: HTMLElement[], open: boolean, item?: HTMLAnchorElement): HTMLElement => {
    const group = el('div', { class: 'outline-children', role: 'group', id: `${prefix}-${toggles.length}` }, children);
    const button = el(
      'button',
      { type: 'button', class: `outline-toggle${item ? '' : ' outline-group'}`, 'aria-controls': group.id, 'data-name': labelText },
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
  // The list scrolls on its own, so it takes focus; as a named group, not an unnamed box with a label.
  const list = el('div', { class: 'outline-list', role: 'group', tabindex: 0, 'aria-label': spec ? 'Specification items' : 'Implementation items' });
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

// ---------------------------------------------------------------------------------------------------------------
// The guided review (Codex's guide, runExample, examplePanel, copyView)

/** One step of /api/guide: the curated step, and the event that shows it in the run asked about, if it recorded one. */
export interface GuideEntry {
  step: GuideStep;
  event: { seq: number; kind: string; outcome: string } | null;
}
/** A line of a tree file tied to a spec node (/api/factory/:tree/file). */
interface Annotation {
  line: number;
  keyPath: string;
  node: string;
  label: string;
}
/** What the guided review has read for one view: the runs of every tree, each run's guide, and tree annotations. */
export interface Guide {
  /** Runs of every tree on the loaded commits, newest first; null until read (or when the read failed). */
  runs: RunSummary[] | null;
  /** The runs could not be read. */
  runsFailed: boolean;
  /** /api/guide by run id; `''` is the guide with no run. */
  entries: Map<string, GuideEntry[]>;
  /** Runs whose guide could not be read. */
  failed: Set<string>;
  annotations: Map<string, Promise<Annotation[]>>;
  /** The spec and runtime commits the maps were drawn from. */
  build: { spec: string; runtime: string };
  /** The run the examples come from: the one `q` names, else the newest on the current build, else the newest. */
  runOf(q: MapsQuery): RunSummary | null;
  /** Whether a run started on another build than the maps were drawn from. */
  earlier(run: RunSummary): boolean;
  /** Reads what `q` needs and is not held: the runs, then its run's guide. Resolves true when it read something. */
  load(q: MapsQuery): Promise<boolean>;
  /** Forgets a failed read of the runs and of `run`'s guide, so the next load reads them again. */
  retry(run: string): void;
}

export function newGuide(ctx: Pick<AppContext, 'api'>, build: { spec: string; runtime: string }): Guide {
  let runsRead: Promise<void> | null = null;
  const reads = new Map<string, Promise<void>>();
  const g: Guide = {
    runs: null,
    runsFailed: false,
    entries: new Map(),
    failed: new Set(),
    annotations: new Map(),
    build,
    earlier: (r) => !!r.build?.runtime && (r.build.runtime !== build.runtime || r.build.spec !== build.spec),
    runOf: (q) => {
      if (q.run) return (g.runs ?? []).find((r) => r.id === q.run) ?? null;
      return (g.runs ?? []).find((r) => !g.earlier(r)) ?? g.runs?.[0] ?? null;
    },
    async load(q) {
      let read = false;
      if (g.runs === null && !g.runsFailed) {
        read = true;
        runsRead ??= ctx.api.get<{ runs: RunSummary[] }>('/api/runs').then(
          (r) => void (g.runs = r.runs.filter((x) => !x.historical)),
          () => {
            g.runsFailed = true;
            runsRead = null;
          },
        );
        await runsRead;
      }
      const run = g.runOf(q)?.id ?? '';
      if (g.entries.has(run) || g.failed.has(run)) return read;
      let pending = reads.get(run);
      if (!pending) {
        pending = ctx.api
          .get<GuideEntry[]>(run ? `/api/guide?run=${encodeURIComponent(run)}` : '/api/guide')
          .then((e) => void g.entries.set(run, e))
          .finally(() => reads.delete(run));
        reads.set(run, pending);
      }
      try {
        await pending;
      } catch (error) {
        // Without the steps there is no guided review; a run that cannot be read is shown as such in its example.
        if (!run) throw error;
        g.failed.add(run);
        if (!stepsOf(g)) g.entries.set('', await ctx.api.get<GuideEntry[]>('/api/guide'));
      }
      return true;
    },
    retry(run) {
      g.runsFailed = false;
      g.failed.delete(run);
    },
  };
  return g;
}

const ruleId = (key: string): string => `spec:statement:${key}`;
/** The steps, from any guide read so far (they are the same for every run). */
const stepsOf = (g: Guide): GuideStep[] | null => [...g.entries.values()][0]?.map((e) => e.step) ?? null;
/** A step's symbol as the definition and member of the class detail: `Carrier.validateGateAnswer`, or a function's own name twice. */
const symbolParts = (symbol: string | undefined): { definition?: string; member?: string } => {
  if (!symbol) return {};
  const [definition, member] = symbol.split('.');
  return { definition, member: member ?? definition };
};
/** Where a step goes: its rule selected (and preferred), its symbol in the class detail, the run kept. */
const stepQuery = (v: View, s: GuideStep): MapsQuery => ({ node: ruleId(s.statement), via: ruleId(s.statement), step: s.key, ...symbolParts(s.symbol), run: v.q.run, tree: v.q.tree });

/** Writes the view's URL to the clipboard, with the example's run when a step is shown (Codex's copyView). */
export function copyView(v: View): void {
  const view = new URL(location.href);
  const run = v.guide.runOf(v.q);
  if (v.q.step && run && !view.searchParams.has('run')) view.searchParams.set('run', run.id);
  const url = view.href;
  const fallback = () => {
    const input = el('input', { value: url, readonly: true, 'aria-label': 'View link' });
    modal('Copy view link', it('dialogbody', input));
    input.select();
  };
  const clipboard = (globalThis.navigator as Navigator | undefined)?.clipboard;
  if (!clipboard) return fallback();
  clipboard.writeText(url).then(() => announce('Link copied.'), fallback);
}

export type GuideStrip = HTMLElement & {
  /** Draws the steps once they are read, and marks the chosen one. */
  mark(): void;
};

/**
 * The "Follow a review" strip (Codex's guide): five numbered steps, each selecting its rule and its code, labelled as
 * curated (L-23), with Copy view link. The steps come from /api/guide.
 */
export function guidedReview(v: View): GuideStrip {
  const title = txt('guide-title', icon('flow', 16), 'Follow a review');
  const nav = el(
    'nav',
    { class: 'compare-guide', 'aria-label': 'Follow a review' },
    title,
    txt('guide-note', 'Curated walk-through. The maps and the outline come from the graphs.'),
    btn('Copy view link', () => copyView(v), 'text-link guide-copy', 'link'),
  ) as GuideStrip;
  nav.mark = () => {
    const steps = stepsOf(v.guide);
    if (!steps) return;
    if (!nav.querySelector('a[data-step]'))
      title.after(...steps.map((s, i) => el('a', { href: mapsPath(stepQuery(v, s), v.outline), 'data-step': s.key, 'data-rule': ruleId(s.statement) }, txt('step-index', String(i + 1)), s.title)));
    for (const a of nav.querySelectorAll<HTMLAnchorElement>('a[data-step]')) {
      const s = steps.find((x) => x.key === a.dataset.step)!;
      a.setAttribute('href', mapsPath(stepQuery(v, s), v.outline));
      if (s.key === v.q.step) a.setAttribute('aria-current', 'step');
      else a.removeAttribute('aria-current');
    }
  };
  return nav;
}

/** The schema field or definition a rule constrains, as a source button at its pointer (Codex's originFor). */
function originFor(v: View, rule: GraphNode): HTMLElement | null {
  const field = v.data.spec.edges.filter((e) => e.from === rule.id && e.kind === 'constrains').map((e) => v.index.nodes.get(e.to)).find((n) => n?.source?.file);
  if (!field) return null;
  const pointer = field.source?.pointer;
  return graphSource(v.ctx, field, pointer ? `Schema · ${pointer.split('/').pop()}` : `Schema · ${field.label}`);
}

/** The line of the tree's factory.yaml that the rule's field annotates (Codex's configurationLink, from the annotations). */
function configurationLink(v: View, rule: GraphNode, tree: string | undefined): HTMLElement | null {
  const fields = new Set(v.data.spec.edges.filter((e) => e.from === rule.id && e.kind === 'constrains').map((e) => e.to));
  if (!tree || !fields.size) return null;
  const slot = txt('config-link');
  let read = v.guide.annotations.get(tree);
  if (!read) {
    read = v.ctx.api.get<{ annotations: Annotation[] }>(`/api/factory/${encodeURIComponent(tree)}/file?path=factory.yaml`).then((f) => f.annotations ?? []);
    read.catch(() => v.guide.annotations.delete(tree));
    v.guide.annotations.set(tree, read);
  }
  read.then(
    (annotations) => {
      const at = annotations.find((a) => fields.has(a.node));
      if (at && slot.isConnected) slot.replaceChildren(link(`factory.yaml:${at.line}`, filePath(tree, 'factory.yaml', at.line), 'text-link', 'file'));
    },
    () => undefined,
  );
  return slot;
}

/** Why the app end of an example is linked to its rule (Codex's describeLink, its notes from LINK_NOTES). */
export function describeLink(app: GraphNode, edge: GraphEdge, key: string): string {
  if (edge.kind === 'proves') return 'The register lists this check as evidence for the rule.';
  if (app.kind === 'aws') return `The infrastructure graph maps this ${typeof app.data?.type === 'string' ? app.data.type : 'AWS'} resource to ${key}.`;
  if (LINK_NOTES[key]) return LINK_NOTES[key]!;
  if (app.kind === 'module') return `The register assigns ${key} to ${app.source?.file ?? app.label}.`;
  if (app.kind === 'package') return 'The register assigns this rule to the package as a whole.';
  return `This ${(kindTitles[app.kind] ?? 'component').toLowerCase()} is linked to ${key}.`;
}

/** The run behind a step: the run picker, the step's event in it and the blueprint (Codex's runExample). */
function runExample(v: View, step: GuideStep): HTMLElement {
  const head = txt('inline-icon', icon('runs', 15), 'Run example');
  const runs = v.guide.runs;
  const again = (run: string) => () => {
    v.guide.retry(run);
    v.navigate(v.q);
  };
  if (v.guide.runsFailed) return it('example-run', head, errorNote('The runs could not be read.', again('')));
  if (runs === null) return it('example-run', head, txt('muted', 'Reading the runs…'));
  const run = v.guide.runOf(v.q);
  const entries = v.guide.entries.get(run?.id ?? '');
  const entry = entries?.find((e) => e.step.key === step.key);
  const tree = run?.tree ?? v.q.tree ?? v.ctx.state.factory?.[0]?.name;
  const selector = runs.length
    ? el(
        'select',
        { class: 'example-selector', 'aria-label': 'Example run', onchange: (e: Event) => v.navigate({ ...v.q, run: (e.target as HTMLSelectElement).value }) },
        !run && el('option', { value: '', selected: true, disabled: true }, 'Choose a run'),
        runs.map((r) => el('option', { value: r.id, selected: r.id === run?.id }, `${r.id} · ${human(v.ctx.state.people, r.request)}${v.guide.earlier(r) ? ' · earlier build' : ''}`)),
      )
    : null;
  const body: Child = !runs.length
    ? [txt('muted', 'No example run yet. Start one in Room.'), link('Open Room', '/room', 'quiet-link')]
    : !run
      ? txt('muted', 'Choose a run to see its recorded events.')
      : v.guide.failed.has(run.id)
        ? errorNote('The run’s events could not be read.', again(run.id))
        : !entries
          ? txt('muted', 'Reading the run…')
          : entry?.event
            ? [link(`#${entry.event.seq} ${entry.event.kind}`, runPath(run.id, entry.event.seq), 'quiet-link mono'), txt('', entry.event.outcome)]
            : v.guide.earlier(run)
              ? [
                  txt('muted', `This run ran on an earlier build (${shortCommit(run.build.runtime !== v.guide.build.runtime ? run.build.runtime : run.build.spec)}). Start a new run to see this step.`),
                  link('Open Room', '/room', 'quiet-link'),
                ]
              : [txt('muted', 'This run did not record this step.'), link('Inspect run', runPath(run.id), 'quiet-link')];
  return it(
    'example-run',
    head,
    selector,
    body,
    tree && link('Blueprint', `/factory/${encodeURIComponent(tree)}/blueprint${run ? `?run=${encodeURIComponent(run.id)}` : ''}`, 'quiet-link', 'flow'),
  );
}

/**
 * The example for a selection (Codex's examplePanel): the rule's summary and where it comes from beside the spec, the
 * linked code and why it is linked beside the application, and, for a guided step, the run that shows it.
 */
export function examplePanel(v: View, trace: Trace, example: Example | null): HTMLElement {
  if (!example) {
    const n = trace.selection;
    return it(
      'bridge-empty',
      icon('link'),
      it('', el('strong', {}, clean(nameOf(n))), el('p', {}, 'No link to the opposite side is recorded for this selection.'), n.kind === 'statement' ? it('example-links', originFor(v, n)) : null),
    );
  }
  const { rule, app, edge } = example;
  const key = endId(rule);
  const section = v.data.sections[key];
  const step = stepsOf(v.guide)?.find((s) => s.statement === key);
  const status = rule.kind === 'statement' ? (pretty[rule.data?.status as Status] ?? 'Rule') : (kindTitles[rule.kind] ?? rule.kind);
  const run = v.guide.runOf(v.q);
  const tree = run?.tree ?? v.q.tree ?? v.ctx.state.factory?.[0]?.name;
  const counterparts = v.index.trace(rule.id)?.counterparts ?? [];
  const test = app.kind === 'test' ? app : counterparts.find((n) => n.kind === 'test');
  const testFile = test?.source?.file;
  const testLine = testFile ? v.data.testLines[key]?.[testFile] : undefined;
  const method = step && edge.kind === 'carries' && app.kind === 'module' ? step.symbol : undefined;
  const deviation = step?.deviation ?? v.data.spec.edges.find((e) => e.to === rule.id && e.kind === 'deviates')?.from.split(':').pop();
  const appFile = app.source?.file;
  const action = edge.kind === 'proves' ? 'Verification' : edge.kind === 'realizes' ? 'Project decision' : 'Implementation';
  const panel = el(
    'section',
    { class: 'example-panel', 'aria-label': `Evidence for ${key}` },
    it(
      'example-spec',
      it('example-kicker', txt('', rule.kind === 'statement' ? 'Rule summary' : 'Local decision'), link(`${section ? `§${section} · ` : ''}${key}`, href(v, rule.id))),
      el('p', {}, step?.summary ?? clean(rule.label)),
      it('example-links', originFor(v, rule), rule.kind === 'statement' && configurationLink(v, rule, tree)),
    ),
    it(
      'example-app',
      it(
        'example-kicker',
        txt('', action),
        status !== 'Implemented' && rule.kind === 'statement' && txt('example-status', status),
        link(app.kind === 'aws' && typeof app.data?.type === 'string' ? app.data.type : nameOf(app), mapsPath({ node: app.id, via: rule.id, run: v.q.run, tree: v.q.tree }, v.outline), 'text-link mono'),
        deviation && link(deviation, mapsPath({ node: `spec:deviation:${deviation}` })),
      ),
      el('p', {}, describeLink(app, edge, key)),
      step?.local && (step.deviation ? [el('h4', { class: 'local-heading' }, 'Local interpretation'), el('p', { class: 'local-text' }, step.local)] : el('p', { class: 'local-text' }, step.local)),
      it(
        'example-links',
        method && link(method, mapsPath({ ...v.q, ...symbolParts(method) }, v.outline), 'text-link', 'code'),
        !method && app.kind === 'module' && appFile?.endsWith('.ts') && btn('Read file', () => void showSource(appFile, { api: v.ctx.api, ...(app.source?.line ? { line: app.source.line } : {}) }), 'source-link', 'file'),
        testFile && btn(short(testFile), () => void showSource(testFile, { api: v.ctx.api, ...(testLine ? { line: testLine } : {}) }), 'source-link', 'check'),
      ),
    ),
  );
  if (step) panel.append(runExample(v, step));
  return panel;
}

// ---------------------------------------------------------------------------------------------------------------
// The class detail (Codex's classDiagram, classPanel, sourceDetail, sourceLink)

/** GET /api/code?file= (tools/surface/code-index.ts). For `calls`, `line` is in the inspected file; for `calledBy`, in `file`. */
export interface CodeRef {
  file: string;
  definition: string;
  member?: string;
  line: number;
}
export interface CodeMember {
  key: string;
  line: number;
  signature: string;
  calls: CodeRef[];
  calledBy: CodeRef[];
}
export interface CodeDefinition {
  key: string;
  kind: 'class' | 'interface' | 'function';
  line: number;
  doc: string;
  heritage: { relation: 'extends' | 'implements'; to: CodeRef }[];
  members: CodeMember[];
}
export interface CodeDetail {
  file: string;
  definitions: CodeDefinition[];
}

const codeReads = new WeakMap<object, Map<string, Promise<CodeDetail>>>();
/** /api/code for a file, read once per api; a failed read is dropped (Codex's sourceDetail). */
export function sourceDetail(ctx: Pick<AppContext, 'api'>, file: string): Promise<CodeDetail> {
  let held = codeReads.get(ctx.api);
  if (!held) codeReads.set(ctx.api, (held = new Map()));
  let read = held.get(file);
  if (!read) {
    read = ctx.api.get<CodeDetail>(`/api/code?file=${encodeURIComponent(file)}`);
    read.catch(() => held!.delete(file));
    held.set(file, read);
  }
  return read;
}

export interface ClassOptions {
  /** The view's query, kept by the links the detail makes; `node` is the selection. */
  base?: MapsQuery;
  outline?: boolean;
  /** Shows a query in place; without it the declaration chooser is a link list only. */
  navigate?: (q: MapsQuery) => void;
  /** Focus the chosen member (or declaration chooser) once drawn, as when the reader chose it in the detail. */
  focus?: boolean;
}

/** A link to a declaration (or member) of the indexed code: its module selected, its class shown (Codex's sourceLink). */
export function sourceLink(ref: Omit<CodeRef, 'line'>, label: Child, base: MapsQuery = {}, outline = false, cls = 'text-link'): HTMLAnchorElement {
  return link(label, mapsPath({ node: `rt:module:${ref.file}`, definition: ref.definition, member: ref.member, run: base.run, tree: base.tree }, outline), cls);
}

/** The diagram of one declaration of a module: its members, heritage, and a member's calls and callers (Codex's classDiagram). */
export function classDiagram(ctx: Pick<AppContext, 'api'>, model: CodeDetail, definitionKey?: string, memberKey?: string, options: ClassOptions = {}): HTMLElement {
  const { file, definitions } = model;
  const base = options.base ?? { node: `rt:module:${file}` };
  const outline = options.outline ?? false;
  const read = (label: string) => btn(label, () => void showSource(file, { api: ctx.api }), 'source-link', 'file');
  if (!definitions.length) return it('code-empty', txt('muted', 'This module has no named classes, interfaces or functions to inspect.'), read('Read module'));
  const definition = definitions.find((d) => d.key === definitionKey) ?? definitions.find((d) => d.kind === 'class') ?? definitions[0]!;
  if (definitionKey && definition.key !== definitionKey) return it('code-empty', txt('muted', 'That declaration is unavailable in this revision.'), read('Read module'));
  const members = definition.members;
  const member = members.find((m) => m.key === memberKey) ?? (definition.kind === 'function' ? members[0] : undefined);
  if (memberKey && !member) return it('code-empty', txt('muted', 'That member is unavailable in this revision.'), link('Open declaration', mapsPath({ ...base, definition: definition.key, member: undefined }, outline)));
  const at = (q: MapsQuery) => mapsPath({ ...base, ...q }, outline);

  const choose = el(
    'select',
    { 'aria-label': 'Choose a declaration', onchange: (e: Event) => options.navigate?.({ ...base, definition: (e.target as HTMLSelectElement).value, member: undefined }) },
    definitions.map((d) => el('option', { value: d.key, selected: d.key === definition.key }, `${d.key} · ${d.kind}`)),
  );
  const menu = it('class-controls', el('label', {}, 'Declaration', choose));
  const box = it(
    'class-box',
    it('class-name', txt('class-kind', definition.kind), el('h4', {}, definition.key)),
    definition.heritage.length > 0 && it('class-bases', definition.heritage.map((h) => txt('', `${h.relation} `, sourceLink(h.to, h.to.definition, base, outline)))),
    it(
      'class-members',
      members.map((m) => {
        const a = link([txt('member-marker', 'ƒ'), txt('member-key', m.key), code(m.signature)], at({ definition: definition.key, member: m.key }), 'class-member');
        if (m.key === member?.key) a.setAttribute('aria-current', 'true');
        return a;
      }),
    ),
  );
  const controls = it('seg small-seg');
  const lists = it('calls-list');
  const wire = it('call-wire', icon('arrow', 22));
  const show = (direction: 'calls' | 'calledBy') => {
    for (const b of controls.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-pressed', String(b.dataset.dir === direction));
    wire.classList.toggle('incoming', direction === 'calledBy');
    if (!member) {
      lists.replaceChildren(el('p', { class: 'muted' }, 'Select a member to see its call sites and the code that calls it.'));
      return;
    }
    const outgoing = direction === 'calls';
    const refs = member[direction];
    lists.replaceChildren(
      ...(refs.length
        ? refs.map((to) => {
            // A call site is a line of the inspected file; a caller's line is in the caller's file.
            const where = outgoing ? file : to.file;
            return it(
              'call-target',
              sourceLink(to, to.member ? `${to.definition}.${to.member}` : to.definition, base, outline),
              btn(`Call site · ${short(where)} line ${to.line}`, () => void showSource(where, { api: ctx.api, line: to.line }), 'source-link', 'file'),
            );
          })
        : [el('p', { class: 'muted' }, `No resolved ${outgoing ? 'outgoing calls' : 'callers'} in the indexed modules.`)]),
    );
  };
  for (const [dir, name] of [
    ['calls', 'Calls'],
    ['calledBy', 'Called by'],
  ] as const) {
    const b = btn(name, () => show(dir), 'segment');
    b.dataset.dir = dir;
    controls.append(b);
  }
  show('calls');
  const inspected = member ?? definition;
  return it(
    'code-detail-body',
    menu,
    it('class-drawing', box, wire, it('calls-pane', it('call-heading', el('strong', {}, member?.key ?? definition.key), controls), lists)),
    it(
      'member-description',
      member && it('inline-icon', icon('code', 16), code(member.signature)),
      btn(`Definition · line ${inspected.line}`, () => void showSource(file, { api: ctx.api, line: inspected.line }), 'source-link', 'file'),
      btn(
        'Discuss in Room',
        () => discuss({ kind: 'architecture', key: `rt:module:${file}`, definition: definition.key, ...(member ? { member: member.key } : {}), label: [definition.key, member?.key].filter(Boolean).join('.') }),
        'text-link',
        'room',
      ),
      definition.doc && el('p', {}, definition.doc),
    ),
  );
}

/** The class detail of a module (Codex's classPanel): read from /api/code, its 404 shown as the server words it. */
export function classPanel(ctx: Pick<AppContext, 'api'>, file: string, definition?: string, member?: string, options: ClassOptions = {}): HTMLElement {
  const content = it('code-empty', txt('muted', 'Reading TypeScript declarations and call sites…'));
  const load = () => {
    sourceDetail(ctx, file).then(
      (model) => {
        content.replaceChildren(classDiagram(ctx, model, definition, member, options));
        if (options.focus && content.isConnected) content.querySelector<HTMLElement>('.class-member[aria-current], select')?.focus({ preventScroll: true });
      },
      (e: unknown) => content.replaceChildren(el('p', {}, e instanceof Error ? e.message : String(e)), btn('Try again', load)),
    );
  };
  load();
  return el(
    'section',
    { class: 'panel class-panel', 'aria-label': 'Class detail' },
    it(
      'panelhead',
      it('', txt('inspector-type', icon('code', 15), 'Class detail'), el('h2', {}, `Inside ${short(file)}`)),
      btn('Open module', () => void showSource(file, { api: ctx.api }), 'source-link', 'file'),
    ),
    it('class-caption', code(file), txt('muted small', 'Source declarations and call sites. The links above name the component the graphs record.')),
    content,
  );
}

/** The module whose class detail the view shows: the selected module, or a guided step's code. */
function classFile(v: View, trace: Trace | null, example: Example | null): string | null {
  const n = trace?.selection;
  const mod = n?.kind === 'module' ? n : v.q.definition && example?.app.kind === 'module' ? example.app : null;
  const file = mod?.source?.file;
  return file && /\.tsx?$/.test(file) ? file : null;
}

/**
 * Spec & app (Codex's comparison): the Diagrams | Full outline switch, the summary of the selection, the paired board
 * and the evidence. `node` is the selection; the rest of the query comes from the URL.
 */
export function comparison(ctx: AppContext, data: ArchitectureData, options: { outline?: boolean; query?: MapsQuery } = {}): HTMLElement {
  const index = indexOf(data);
  const q: MapsQuery = { ...(options.query ?? {}) };
  const root = it('comparison');
  const scope = scopeOf(root);
  const v: View = { ctx, data, index, outline: options.outline === true, q, scope, navigate: (next) => navigate(next), guide: newGuide(ctx, data.commits) };
  const strip = guidedReview(v);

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
  let classKey = '';

  function paint(): void {
    if (v.outline) for (const o of outlines.values()) o.select(trace, example);
    else paintTopology(board, index, trace, example);
  }

  const select = (id: string) => {
    v.q = { node: id || undefined, run: v.q.run, tree: v.q.tree };
    history.pushState(null, '', mapsPath(v.q, v.outline));
    apply();
  };
  /** Shows any query of this view in place (a guided step, a run, a class member), then reads what it needs. */
  function navigate(next: MapsQuery): void {
    v.q = next;
    // Showing the same view again (Try again) reads again without a second history entry.
    const path = mapsPath(v.q, v.outline);
    if (path !== `${location.pathname}${location.search}`) history.pushState(null, '', path);
    apply();
    v.guide.load(v.q).then(
      (read) => read && scope.alive() && apply(),
      () => undefined,
    );
  }

  /** Shows the selection in the URL now: paints the maps or outline and rebuilds the panels that depend on it. */
  function apply(): void {
    const id = v.q.node;
    trace = id ? index.trace(id) : null;
    const rules = trace ? unique(asNodes(index, trace.links.map((e) => e.to))).sort((a, b) => endId(a).localeCompare(endId(b), 'en', { numeric: true })) : [];
    example = trace ? exampleFor(index, trace, v.q.via && trace.links.some((e) => e.to === v.q.via) ? v.q.via : undefined) : null;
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
    // The example and the class detail are rebuilt; a control the reader was using in them gets focus back.
    const active = document.activeElement;
    const inDetail = !!active && detail.contains(active) ? active.getAttribute('aria-label') : null;
    const inClass = !!active?.closest('.class-panel');
    detail.replaceChildren(...(trace ? [examplePanel(v, trace, example)] : []));
    if (inDetail) detail.querySelector<HTMLElement>(`[aria-label="${CSS.escape(inDetail)}"]`)?.focus({ preventScroll: true });
    evidenceSlot.replaceChildren(...(trace ? [evidence(v, trace)] : []));
    // The class detail is kept while its file and the view's query are unchanged (a run read, say).
    const file = classFile(v, trace, example);
    const key = file ? `${file} ${mapsPath(v.q, v.outline)}` : '';
    if (key !== classKey) {
      classKey = key;
      afterSlot.replaceChildren(...(file ? [classPanel(ctx, file, v.q.definition, v.q.member, { base: v.q, outline: v.outline, navigate: v.navigate, focus: inClass })] : []));
    }
    strip.mark();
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
  const panel = it('panel compare-panel', views, strip, summary, detail, board, evidenceSlot);
  root.append(panel, afterSlot);

  // Selecting: a click on any node link, or Enter on a map node, selects in place; any other link to this view (a
  // guided step, a class member) shows its query in place.
  root.addEventListener('click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a[data-node], a[href]');
    if (!a || !root.contains(a) || a.closest('dialog')) return;
    if (a instanceof HTMLAnchorElement && !a.dataset.node) {
      const url = new URL(a.href, location.origin);
      if (url.origin !== location.origin || url.pathname !== (v.outline ? '/architecture/outline' : '/architecture/maps')) return;
      e.preventDefault();
      preview(null);
      navigate(mapsQuery(url.searchParams));
      return;
    }
    if (!(a as HTMLElement | SVGElement).dataset.node) return;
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
  v.guide.load(v.q).then(
    (read) => read && scope.alive() && apply(),
    () => strip.querySelector('.guide-note')?.replaceWith(txt('guide-note', 'The guided review is unavailable: its steps could not be read.')),
  );
  return root;
}
