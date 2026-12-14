// The paired maps of the Architecture tab, ported from Codex's topology.js (R-10). Codex placed nine spec concepts and
// eight packages by hand and chose which arrows to draw; here both maps are computed from the committed graphs:
// - the spec map shows the concepts SPEC.md §5 names (each section's file or blueprint key, matched against the schema
//   resources), plus any definition two or more of them point at, with the relation each `links` edge records;
// - the application map shows the runtime graph's packages, with the count of module imports between each pair.
// `mapLayout` is the pure part: a fixed grid, the busiest node in the middle and each next one beside its neighbours,
// wires bent round any node they would cross, and labels placed clear of every node and every other label. The
// drawing, the selection paint and the hover preview only read it. Symbols are decoration keyed by concept or package.
// @anchor support: the paired maps' layout, drawing, selection paint and preview, computed from the anchor graphs
import type { correspondence, GraphLike, GraphNode, Trace } from '@glass-factory/surface/browser';
import { PACKAGE_TITLES } from '@glass-factory/surface/browser';
import { it, txt, vec } from './ui.ts';

export type Side = 'spec' | 'app';
export type Index = ReturnType<typeof correspondence>;
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface MapNode {
  /** The node selecting it selects: a SPEC.md section, or the concept itself when no section names it. */
  id: string;
  /** The graph node it stands for: a schema resource or definition, or a package. */
  alias: string;
  label: string;
  caption: string;
  /** The symbol's key: the concept's or the package's name. */
  symbol: string;
  x: number;
  y: number;
  box: Box;
}
export interface MapEdge {
  /** Map node ids. */
  from: string;
  to: string;
  /** The relation the graph records (`runs on`), or the import count (`3 imports`). */
  label: string;
  /** What the wire shows: the relation in lines, or the bare count. */
  lines: string[];
  /** The graph edge it draws: a `links` edge between the aliases, or the module imports between the packages. */
  relation: { kind: 'links'; from: string; to: string } | { kind: 'imports'; count: number };
  path: string;
  label_at: { x: number; y: number };
  box: Box;
}
export interface MapLayout {
  side: Side;
  columns: number;
  width: number;
  height: number;
  nodes: MapNode[];
  edges: MapEdge[];
}

/**
 * Column pitch: the natural one, and the narrowest that still holds a wrapped label and the relation labels between
 * columns. A map is drawn at full size (one viewBox unit per pixel) so its text is never scaled below the size it is
 * set at; the pitch narrows to fit the pane instead.
 */
const GRID = { 3: { col: 206, min: 180, row: 150 }, 2: { col: 176, min: 168, row: 150 } } as const;

/** The columns a map is laid out in for a pane `width` px wide: three where they fit at their narrowest pitch, else two. */
export const columnsFor = (width: number): 2 | 3 => (width >= GRID[3].min * 3 ? 3 : 2);
const TOP = 46;
/** Approximate advance widths, in px, of the map's type: Geist 15 px semibold, Geist Mono 12 px, Geist 12 px. */
const W_TITLE = 8.3;
const W_MONO = 7.3;
const W_VERB = 6.7;
const LINE = 15;

const clean = (s: string) => s.replaceAll('`', '');
/** `blueprintStage` or `benchmark-suite` as words. */
const words = (name: string): string => {
  const w = name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]/g, ' ').toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
};
const tail = (id: string): string => id.split(/[:/]/).pop() ?? id;

/** Wraps a relation into lines of at most `max` characters, at spaces. */
export function wrap(text: string, max = 20): string[] {
  const lines: string[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= max) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

interface Concept {
  id: string;
  alias: string;
  label: string;
  caption: string;
  symbol: string;
}

/**
 * The spec map's concepts: each SPEC.md §5.n section, standing for the schema resource its heading names (or, for
 * `factory.yaml → blueprint`, the definition the `blueprint` key refers to); then every definition or resource that two
 * or more of those concepts point at with a `links` edge.
 */
export function specConcepts(spec: GraphLike): Concept[] {
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  const resources = spec.nodes.filter((n) => n.kind === 'resource');
  const resourceFor = (file: string): GraphNode | undefined => resources.find((r) => r.label.startsWith(`${file} `));
  const out: Concept[] = [];
  const sections = spec.nodes
    .filter((n) => n.kind === 'section' && n.source?.file === 'SPEC.md' && /^5\.\d+ /.test(n.label))
    .sort((a, b) => (a.source?.line ?? 0) - (b.source?.line ?? 0));
  for (const s of sections) {
    const m = /^(5\.\d+) (.+?) \((.+)\)$/.exec(s.label);
    if (!m) continue;
    const first = m[3]!.split(/\s+&\s+/)[0]!;
    let alias: string | undefined;
    const keyed = /^(.+?) → (\w+)$/.exec(first);
    if (keyed) {
      const res = resourceFor(keyed[1]!);
      const field = res && `spec:field:${res.id.slice('spec:resource:'.length)}#/properties/${keyed[2]}`;
      alias = field ? spec.edges.find((e) => e.kind === 'refers' && e.from === field)?.to : undefined;
    } else alias = resourceFor(first)?.id;
    if (!alias || !byId.has(alias) || out.some((c) => c.alias === alias)) continue;
    out.push({ id: s.id, alias, label: m[2]!, caption: `§ ${m[1]}`, symbol: tail(alias) });
  }
  const aliases = new Set(out.map((c) => c.alias));
  const pointedAt = new Map<string, Set<string>>();
  for (const e of spec.edges) {
    if (e.kind !== 'links' || !aliases.has(e.from) || aliases.has(e.to) || !byId.has(e.to)) continue;
    let set = pointedAt.get(e.to);
    if (!set) pointedAt.set(e.to, (set = new Set()));
    set.add(e.from);
  }
  for (const [id, from] of [...pointedAt].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (from.size < 2) continue;
    const n = byId.get(id)!;
    out.push({ id, alias: id, label: words(tail(id)), caption: n.kind === 'def' ? 'Definition' : 'Schema', symbol: tail(id) });
  }
  return out;
}

/** The package that holds a runtime node: itself, or the package that contains it. */
export function packageOf(runtime: GraphLike): (id: string) => string | undefined {
  const owner = new Map<string, string>();
  for (const e of runtime.edges) if (e.kind === 'contains' && e.from.startsWith('rt:package:')) owner.set(e.to, e.from);
  for (const e of runtime.edges) if (e.kind === 'contains' && !e.from.startsWith('rt:package:') && owner.has(e.from)) owner.set(e.to, owner.get(e.from)!);
  return (id) => (id.startsWith('rt:package:') ? id : owner.get(id));
}

/** The module imports between each ordered pair of packages, keyed `from>to`. */
export function packageImports(runtime: GraphLike): Map<string, number> {
  const pkg = packageOf(runtime);
  const counts = new Map<string, number>();
  for (const e of runtime.edges) {
    if (e.kind !== 'imports') continue;
    const a = pkg(e.from);
    const b = pkg(e.to);
    if (a && b && a !== b) counts.set(`${a}>${b}`, (counts.get(`${a}>${b}`) ?? 0) + 1);
  }
  return counts;
}

// ---------------------------------------------------------------------------------------------------------------
// Geometry

const overlaps = (a: Box, b: Box, pad = 0): boolean =>
  a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
const inside = (p: { x: number; y: number }, b: Box, pad = 0): boolean => p.x > b.x - pad && p.x < b.x + b.w + pad && p.y > b.y - pad && p.y < b.y + b.h + pad;

function nodeBox(x: number, y: number, label: string, caption: string): Box {
  const half = Math.max(30, (Math.max(label.length * W_TITLE, caption.length * W_MONO) + 8) / 2);
  return { x: x - half, y: y - 27, w: half * 2, h: 27 + 64 };
}

/**
 * Places nodes on a `columns`-wide grid: cells are taken from the middle outwards, the node with most neighbours first,
 * then each next one (by neighbours, then in the given order) in the free cell nearest the neighbours already placed.
 */
function place(ids: string[], pairs: [string, string][], columns: number): Map<string, [number, number]> {
  const rows = Math.max(1, Math.ceil(ids.length / columns));
  const neighbours = new Map(ids.map((id) => [id, new Set<string>()]));
  for (const [a, b] of pairs) {
    neighbours.get(a)?.add(b);
    neighbours.get(b)?.add(a);
  }
  const mid = [(rows - 1) / 2, (columns - 1) / 2];
  const cells: [number, number][] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) cells.push([r, c]);
  const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!);
  cells.sort((a, b) => dist(a, mid) - dist(b, mid) || a[0] - b[0] || a[1] - b[1]);
  const order = ids.map((id, i) => ({ id, i, n: neighbours.get(id)!.size })).sort((a, b) => b.n - a.n || a.i - b.i);
  const at = new Map<string, [number, number]>();
  const free = [...cells];
  for (const { id } of order) {
    const placed = [...neighbours.get(id)!].map((n) => at.get(n)).filter((p): p is [number, number] => p !== undefined);
    let best = 0;
    let score = Infinity;
    free.forEach((cell, i) => {
      const s = placed.reduce((sum, p) => sum + dist(cell, p), 0);
      if (s < score - 1e-9) {
        score = s;
        best = i;
      }
    });
    at.set(id, free.splice(best, 1)[0]!);
  }
  return at;
}

type Point = { x: number; y: number };
const bezier = (a: Point, c: Point, b: Point, t: number): Point => ({
  x: (1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t ** 2 * b.x,
  y: (1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t ** 2 * b.y,
});
const SAMPLES = 48;

/** The wire from a to b, bent by `bend` px to its left, as points outside both end boxes. */
function wire(a: MapNode, b: MapNode, bend: number): Point[] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  // Wires meet a node at the middle of its drawn box, not at its symbol, so they never cross its own label.
  const pa = { x: a.x, y: a.box.y + a.box.h / 2 };
  const pb = { x: b.x, y: b.box.y + b.box.h / 2 };
  const c = { x: (pa.x + pb.x) / 2 + (-dy / len) * bend, y: (pa.y + pb.y) / 2 + (dx / len) * bend };
  const pts: Point[] = [];
  for (let i = 0; i <= SAMPLES; i++) {
    const p = bezier(pa, c, pb, i / SAMPLES);
    if (!inside(p, a.box, 3) && !inside(p, b.box, 3)) pts.push(p);
  }
  return pts;
}

const crosses = (pts: Point[], boxes: Box[]): boolean => pts.some((p) => boxes.some((bx) => inside(p, bx, 6)));
const round = (n: number) => Math.round(n * 10) / 10;

/**
 * The map of one side, computed from the graphs: nodes on a fixed grid in a stable order, wires that bend round the
 * nodes they would cross, and each label where it overlaps no node and no other label.
 */
export function mapLayout(graphs: { spec: GraphLike; runtime: GraphLike }, side: Side, columns = 3, pane = Infinity): MapLayout {
  const grid = GRID[columns === 2 ? 2 : 3];
  const g = { row: grid.row, col: Math.max(grid.min, Math.min(grid.col, Math.floor(pane / (columns === 2 ? 2 : 3)))) };
  let concepts: Concept[];
  let relations: { from: string; to: string; label: string; relation: MapEdge['relation'] }[];
  if (side === 'spec') {
    concepts = specConcepts(graphs.spec);
    const byAlias = new Map(concepts.map((c) => [c.alias, c.id]));
    relations = graphs.spec.edges
      .filter((e) => e.kind === 'links' && byAlias.has(e.from) && byAlias.has(e.to) && e.from !== e.to)
      .map((e) => ({ from: byAlias.get(e.from)!, to: byAlias.get(e.to)!, label: clean((e as { label?: string }).label ?? e.kind), relation: { kind: 'links' as const, from: e.from, to: e.to } }));
  } else {
    concepts = graphs.runtime.nodes
      .filter((n) => n.kind === 'package')
      .sort((a, b) => (a.label < b.label ? -1 : 1))
      .map((n) => ({ id: n.id, alias: n.id, label: Object.hasOwn(PACKAGE_TITLES, n.label) ? PACKAGE_TITLES[n.label]! : words(n.label), caption: n.label, symbol: n.label }));
    relations = [...packageImports(graphs.runtime)]
      .filter(([key]) => {
        const [a, b] = key.split('>');
        return concepts.some((c) => c.id === a) && concepts.some((c) => c.id === b);
      })
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, count]) => {
        const [from, to] = key.split('>') as [string, string];
        return { from, to, label: `${count} ${count === 1 ? 'import' : 'imports'}`, relation: { kind: 'imports' as const, count } };
      });
  }

  const cells = place(concepts.map((c) => c.id), relations.map((r) => [r.from, r.to]), columns);
  const rows = Math.max(1, Math.ceil(concepts.length / columns));
  const width = g.col * columns;
  const height = TOP + g.row * (rows - 1) + 64 + 30;
  const nodes: MapNode[] = concepts.map((c) => {
    const [r, col] = cells.get(c.id)!;
    const x = g.col / 2 + g.col * col;
    const y = TOP + g.row * r;
    return { ...c, x, y, box: nodeBox(x, y, c.label, c.caption) };
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const placed: Box[] = [];
  const edges: MapEdge[] = [];
  for (const r of relations) {
    const a = byId.get(r.from)!;
    const b = byId.get(r.to)!;
    const others = nodes.filter((n) => n !== a && n !== b).map((n) => n.box);
    const pair = relations.some((o) => o.from === r.to && o.to === r.from);
    let pts: Point[] = [];
    for (const bend of pair ? [22, 44, 70, 100] : [0, 34, -34, 60, -60, 90, -90, 120, -120]) {
      pts = wire(a, b, bend);
      if (!crosses(pts, others)) break;
    }
    if (pts.length < 2) pts = [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
    const lines = side === 'spec' ? wrap(r.label) : [String((r.relation as { count: number }).count)];
    const w = Math.max(...lines.map((l) => l.length)) * W_VERB + 10;
    const h = lines.length * LINE + 4;
    const boxAt = (p: Point): Box => ({ x: p.x - w / 2, y: p.y - h / 2, w, h });
    const fits = (bx: Box) =>
      bx.x >= 0 && bx.y >= 0 && bx.x + bx.w <= width && bx.y + bx.h <= height && !nodes.some((n) => overlaps(bx, n.box, 2)) && !placed.some((p) => overlaps(bx, p, 2));
    let at: Point | null = null;
    search: for (const t of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.12, 0.88]) {
      const p = pts[Math.min(pts.length - 1, Math.round(t * (pts.length - 1)))]!;
      for (const [ox, oy] of [[0, 0], [0, -(h / 2 + 3)], [0, h / 2 + 3], [-(w / 2 + 3), 0], [w / 2 + 3, 0], [0, -h], [0, h], [-w, 0], [w, 0]] as const) {
        const q = { x: p.x + ox, y: p.y + oy };
        if (fits(boxAt(q))) {
          at = q;
          break search;
        }
      }
    }
    // Nothing on the wire is free: the nearest free spot in the map, scanning outwards from the wire's middle.
    if (!at) {
      const mid = pts[Math.floor(pts.length / 2)]!;
      for (let d = 8; d < Math.max(width, height) && !at; d += 8) {
        for (let k = 0; k < 16 && !at; k++) {
          const q = { x: mid.x + Math.cos((k * Math.PI) / 8) * d, y: mid.y + Math.sin((k * Math.PI) / 8) * d };
          if (fits(boxAt(q))) at = q;
        }
      }
    }
    at ??= pts[Math.floor(pts.length / 2)]!;
    const box = boxAt(at);
    placed.push(box);
    edges.push({
      from: r.from,
      to: r.to,
      label: r.label,
      lines,
      relation: r.relation,
      path: `M${pts.map((p) => `${round(p.x)} ${round(p.y)}`).join(' L')}`,
      label_at: { x: round(at.x), y: round(at.y) },
      box,
    });
  }
  return { side, columns, width, height, nodes, edges };
}

// ---------------------------------------------------------------------------------------------------------------
// Drawing

/** Codex's symbols, a filled silhouette and its detail on a 32-unit square, keyed by concept or package name. */
const SYMBOLS: Record<string, [string, string]> = {
  factory: ['M2 28V14l9-5v6l9-5v6h3l1-12h4l2 24Z', 'M6 21h3m4 0h3m5 0h4M6 24h3m4 0h3m5 0h4'],
  blueprint: ['M6 5h20v19H9a4 4 0 0 1 0-8V5ZM9 24h18a3 3 0 0 0 3-3v6H9a5 5 0 0 1-5-5V9a4 4 0 0 1 5-4', 'M13 9h8v4h4m-12-1v7h6v-3h5'],
  blueprintStage: ['M16 2 29 9v14l-13 7L3 23V9Z', 'M3 9l13 7 13-7M16 16v14M10 5l13 7'],
  runner: ['M4 4h24v9H4ZM4 18h24v9H4Z', 'M8 8h2m4 0h9M8 22h2m4 0h9M8 13v5m16-5v5'],
  worker: ['M6 9h20v15H6ZM2 13h4v7H2Zm24 0h4v7h-4Z', 'M16 9V5m-2-2h4M11 14h1m8 0h1m-9 5h8M9 28h14'],
  automation: ['M17 2 7 17h8l-1 13 12-18h-9Z', 'M2 8h7M2 12h4m18 10h6m-9 4h6'],
  webhook: [
    'M9 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm-6 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm20-2a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
    'M11 9 6 19m3 7 13-2m2-5L15 7M6 14a8 8 0 0 1 7-13m16 16a7 7 0 0 1-9 12m-6-4a8 8 0 0 1-13 3',
  ],
  scorer: ['M3 25a14 14 0 1 1 26 0h-9a5 5 0 0 0-8 0Z', 'M16 8v3M7 13l3 2m15-2-3 2m-6 5 5-8M12 28h8'],
  'benchmark-suite': ['M7 6q5-4 11 0t10 0v14q-6 4-11 0t-10 0Z', 'M7 3v26m-4 0h9M14 5v7m7-5v7m-14-2q5-4 11 0t10 0m-14 0v6m7-4v7'],
  infra: ['M12 3h8v7h-8ZM2 23h9v6H2Zm19 0h9v6h-9Z', 'M16 10v6M6 23v-7h20v7'],
  aws: ['M8 25a7 7 0 0 1-1-14A10 10 0 0 1 26 12a7 7 0 0 1-2 13Z', 'M10 18h12m-9-4-4 4 4 4m7-8 4 4-4 4'],
  'agent-host': ['M3 4h26v19H3ZM12 24h8v4h-8Z', 'M9 29h14M8 10l4 4-4 4m7 0h5'],
  tools: ['M18 4a8 8 0 0 0-6 11L3 24a3 3 0 1 0 5 4l10-10a8 8 0 0 0 10-11l-6 6-4-3 5-6Z', 'M6 25l1-1'],
  runtime: ['M16 2 28 9v14l-12 7-12-7V9Z', 'M12 9l10 7-10 7ZM2 12h3m-4 7h4m22-7h4m-4 7h4'],
  'harness-claude': ['M7 12h17v5a8 8 0 0 1-6 8v4h-5v-4a8 8 0 0 1-6-8Z', 'M11 12V3m9 9V3M5 12h21m-13 6h6'],
  surface: ['M3 4h20v14H11l-6 5v-5H3ZM14 21h12V10h3v14h-3v4l-6-4h-6Z', 'M7 9h12m-12 4h8'],
  'surface-app': ['M3 5h26v18H3Z', 'M3 10h26M8 15h7m-7 4h10m4-4h3'],
  tree: ['M3 4h7v6H3Zm19 8h7v6h-7Zm0 12h7v6h-7Z', 'M7 10v17h15M7 15h15'],
};
const GENERIC: [string, string] = ['M5 5h22v22H5Z', 'M10 12h12m-12 5h8'];

/**
 * Draws a layout as an SVG map. Each node is a link to its selection (`href(id)`), carrying `data-node` and
 * `data-alias`; each wire and label carries `data-from` and `data-to`. Labels are text, never markup.
 */
export function drawMap(layout: MapLayout, href: (id: string) => string): HTMLElement {
  const spec = layout.side === 'spec';
  const mark = `arrow-${layout.side}`;
  const svg = vec('svg', {
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: layout.width,
    height: layout.height,
    class: 'system-map',
    'data-columns': layout.columns,
    role: 'group',
    'aria-label': spec ? 'Spec concepts and the relations the spec records' : 'Application packages and their module imports',
  });
  svg.append(
    vec('defs', {}, vec('marker', { id: mark, viewBox: '0 0 7 8', refX: 6, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto' }, vec('path', { d: 'm1 1 5 3-5 3', class: 'wire-head' }))),
  );
  const title = new Map(layout.nodes.map((n) => [n.id, n.label]));
  for (const e of layout.edges) {
    svg.append(
      vec('path', { d: e.path, 'data-from': e.from, 'data-to': e.to, class: 'system-wire', 'marker-end': `url(#${mark})` }, vec('title', {}, `${title.get(e.from)} → ${title.get(e.to)} · ${e.label}`)),
    );
  }
  for (const e of layout.edges) {
    const top = e.label_at.y - ((e.lines.length - 1) * LINE) / 2 + 4;
    svg.append(
      vec(
        'g',
        { class: 'wire-verb', 'data-from': e.from, 'data-to': e.to },
        vec('rect', { x: round(e.box.x), y: round(e.box.y), width: round(e.box.w), height: round(e.box.h), rx: 3, class: 'verb-ground' }),
        vec('text', { x: e.label_at.x, y: round(top), 'text-anchor': 'middle' }, e.lines.map((l, i) => vec('tspan', { x: e.label_at.x, dy: i ? LINE : 0 }, l))),
        vec('title', {}, `${title.get(e.from)} → ${title.get(e.to)} · ${e.label}`),
      ),
    );
  }
  for (const n of layout.nodes) {
    const [face, lines] = SYMBOLS[n.symbol] ?? GENERIC;
    svg.append(
      vec(
        'a',
        {
          href: href(n.id),
          tabindex: 0,
          transform: `translate(${n.x} ${n.y})`,
          class: 'system-node',
          'data-node': n.id,
          'data-alias': n.alias,
          'data-caption': n.caption,
          'aria-label': `${n.label} · ${n.caption}`,
        },
        vec('rect', { x: round(n.box.x - n.x), y: -27, width: round(n.box.w), height: 91, class: 'node-hit' }),
        vec('rect', { x: round(n.box.x - n.x), y: 25, width: round(n.box.w), height: 38, rx: 6, class: 'label-hit' }),
        vec('circle', { cx: 0, cy: 0, r: 22, class: 'node-selection' }),
        vec('circle', { cx: 0, cy: 0, r: 25, class: 'preview-ring', 'pointer-events': 'none' }),
        vec('circle', { cx: 0, cy: 0, r: 29, class: 'select-ring', 'pointer-events': 'none' }),
        vec('circle', { cx: 0, cy: 0, r: 26, class: 'live-ring', 'pointer-events': 'none' }),
        vec('g', { transform: 'translate(-17 -17) scale(1.0625)', class: 'component-symbol' }, vec('path', { d: face, class: 'symbol-face' }), vec('path', { d: lines, class: 'symbol-lines' })),
        vec('text', { x: 0, y: 42, 'text-anchor': 'middle', class: 'system-label' }, n.label),
        vec('text', { x: 0, y: 59, 'text-anchor': 'middle', class: 'system-key' }, n.caption),
      ),
    );
  }
  return it('topology', svg, it('system-legend', txt('', spec ? 'Relations the spec records' : 'Module imports between packages'), txt('map-swatch', '')));
}

// ---------------------------------------------------------------------------------------------------------------
// Selection and preview

/**
 * A node and everything above it in the graphs. A rule stops at its section (the register's chapter), never at the
 * schema it constrains, so a rule lights the section it belongs to.
 */
export function ancestors(nodes: readonly GraphNode[], index: Index): Set<string> {
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const parents = index.parents.get(id) ?? [];
    const sections = id.startsWith('spec:statement:') ? parents.filter((p) => p.startsWith('spec:section:')) : [];
    for (const p of sections.length ? sections : parents) visit(p);
  };
  for (const n of nodes) visit(n.id);
  return seen;
}

/** The example pair a selection is shown with: one link edge, its rule and its application end. */
export interface Example {
  edge: { from: string; to: string; kind: string };
  rule: GraphNode;
  app: GraphNode;
}

/**
 * Paints the selection on both maps: the selected side's areas as `selected`, the other side's linked areas as
 * `matched`, the example's areas as `featured`; the wires next to a lit area as `adjacent`. Ported from Codex's
 * paintTopology. Test files and checks have no package, so they never colour one.
 */
export function paintTopology(board: HTMLElement, index: Index, trace: Trace | null, example: Example | null): void {
  for (const pane of board.querySelectorAll<HTMLElement>('.paired-pane')) {
    const spec = pane.dataset.side === 'spec';
    const active = !!trace && spec === trace.fromSpec;
    const scope = ancestors(trace ? (active ? [trace.selection] : trace.counterparts) : [], index);
    const focus = ancestors(example ? [spec ? example.rule : example.app] : [], index);
    const lit = new Set<string>();
    for (const node of pane.querySelectorAll<SVGElement>('.system-node')) {
      const id = node.dataset.node ?? '';
      const alias = node.dataset.alias ?? '';
      const matches = scope.has(id) || scope.has(alias);
      const featured = focus.has(id) || focus.has(alias);
      const kind = matches ? (active ? 'selected' : 'matched') : 'context';
      for (const k of ['selected', 'matched', 'context']) node.classList.toggle(k, k === kind);
      node.classList.toggle('featured', featured);
      node.dataset.state = kind;
      if (kind === 'selected') node.setAttribute('aria-current', 'true');
      else node.removeAttribute('aria-current');
      if (matches || featured) lit.add(id);
      const label = node.querySelector('.system-label')?.textContent ?? '';
      node.setAttribute('aria-label', `${label} · ${node.dataset.caption ?? ''}${matches ? ` · ${kind}` : ''}${featured ? ' · example' : ''}`);
    }
    for (const w of pane.querySelectorAll<SVGElement>('[data-from]')) w.classList.toggle('adjacent', lit.has(w.dataset.from ?? '') || lit.has(w.dataset.to ?? ''));
    pane.classList.toggle('tracing', !!trace && lit.size > 0);
    const swatch = pane.querySelector('.map-swatch');
    if (swatch)
      swatch.textContent = !trace ? '' : !lit.size ? 'Outside this overview' : active ? 'Selected area' : lit.size === 1 ? 'Linked area' : `${lit.size} linked areas`;
  }
}

/**
 * The hover or focus preview, on its own layer so the selection never disappears: the previewed areas get
 * `is-preview` (and Codex's preview-origin, preview-link and preview-example), and the wires beside them preview-wire.
 * A null trace clears it. It never changes the evidence, the selection or the URL.
 */
export function previewTopology(board: HTMLElement, index: Index, trace: Trace | null, example: Example | null): void {
  for (const pane of board.querySelectorAll<HTMLElement>('.paired-pane')) {
    const spec = pane.dataset.side === 'spec';
    const origin = !!trace && trace.fromSpec === spec;
    const scope = trace ? ancestors(origin ? [trace.selection] : trace.counterparts, index) : new Set<string>();
    const focus = example ? ancestors([spec ? example.rule : example.app], index) : new Set<string>();
    const targets = new Set<string>();
    for (const node of pane.querySelectorAll<SVGElement>('.system-node')) {
      const id = node.dataset.node ?? '';
      const alias = node.dataset.alias ?? '';
      const hit = scope.has(id) || scope.has(alias);
      node.classList.toggle('is-preview', hit);
      node.classList.toggle('preview-origin', origin && hit);
      node.classList.toggle('preview-link', !origin && hit);
      node.classList.toggle('preview-example', !origin && hit && (focus.has(id) || focus.has(alias)));
      if (hit) targets.add(id);
    }
    for (const w of pane.querySelectorAll<SVGElement>('.system-wire')) w.classList.toggle('preview-wire', targets.has(w.dataset.from ?? '') || targets.has(w.dataset.to ?? ''));
  }
}
