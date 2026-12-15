// The paired maps of the Architecture tab, ported from Codex's topology.js (R-10). Codex placed nine spec concepts and
// eight packages by hand and chose which arrows to draw; here both maps are computed from the committed graphs:
// - the spec map shows the concepts SPEC.md §5 names (each section's file or blueprint key, matched against the schema
//   resources), plus any definition two or more of them point at, with the relation each `links` edge records;
// - the application map shows the runtime graph's packages, with the count of module imports between each pair.
// `mapLayout` is the pure part: a layered drawing (rows in the direction relations point, the order in each row the one
// with fewest crossings), orthogonal wires that run only in the channels between rows and columns, so never across a
// node or a label, and each label on its own wire in a band under its source. Where even two columns are wider than
// the pane it lists the same nodes and relations instead. The drawing, the selection paint and the preview only read it. Symbols are decoration keyed by concept or package.
// @anchor support: the paired maps' layout, drawing, selection paint and preview, computed from the anchor graphs
import type { correspondence, GraphLike, GraphNode, Trace } from '@glass-factory/surface/browser';
import { PACKAGE_TITLES } from '@glass-factory/surface/browser';
import { textWidth } from './map-type.ts';
import { el, it, txt, vec } from './ui.ts';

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
  /** A drawing, or (where even two columns are wider than the pane) the same nodes and relations as a list. */
  mode: 'drawing' | 'list';
  side: Side;
  columns: number;
  width: number;
  height: number;
  nodes: MapNode[];
  edges: MapEdge[];
}

/** The columns a map is drawn in for a pane `width` px wide: three from 540 px, else two (fewer where they do not fit). */
export const columnsFor = (width: number): 2 | 3 => (width >= 540 ? 3 : 2);
/** A wrapped relation's line height, in px. */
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
// Layout

/** A node's box, from its symbol's centre: 27 px above it to 64 px below, over its title and key. */
const NODE_TOP = 27;
const NODE_H = 91;
/** Between two parallel wires. */
const TRACK = 8;
/** Between a channel's outermost wire and the nodes or labels beside it. */
const PAD = 9;
/** Between two labels under one node, and between a node and the labels under it. */
const LABEL_GAP = 6;
/** Between two wires arriving at one node. */
const IN_GAP = 9;
/** The least room between two columns, or two rows, that no wire runs through. */
const SPACE = 18;
const MARGIN = 4;
/** A relation wraps at this many characters. */
const RELATION_CHARS = 16;

const round = (n: number) => Math.round(n * 10) / 10;

interface Relation {
  from: string;
  to: string;
  label: string;
  relation: MapEdge['relation'];
}

/**
 * The rows of a layered drawing: each relation points down a row or more, but for the fewest that close a cycle
 * (found by a depth-first walk in the given order), which point back up. A node sits in the first row below every
 * node pointing at it that still has room for it; a node with no relation in the last row with room.
 */
function layers(ids: string[], relations: Relation[], columns: number): string[][] {
  const index = new Map(ids.map((id, i) => [id, i]));
  const out = new Map(ids.map((id) => [id, [] as string[]]));
  for (const r of relations) if (r.from !== r.to && !out.get(r.from)!.includes(r.to)) out.get(r.from)!.push(r.to);
  for (const list of out.values()) list.sort((x, y) => index.get(x)! - index.get(y)!);
  const state = new Map<string, number>();
  const back = new Set<string>();
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const n of out.get(id)!) {
      if (state.get(n) === 1) back.add(`${id}>${n}`);
      else if (!state.get(n)) visit(n);
    }
    state.set(id, 2);
  };
  for (const id of ids) if (!state.get(id)) visit(id);
  const preds = new Map(ids.map((id) => [id, [] as string[]]));
  for (const [id, list] of out) for (const n of list) if (!back.has(`${id}>${n}`)) preds.get(n)!.push(id);
  const rank = new Map<string, number>();
  const rankOf = (id: string): number => {
    if (!rank.has(id)) rank.set(id, Math.max(0, ...preds.get(id)!.map((p) => rankOf(p) + 1)));
    return rank.get(id)!;
  };
  const linked = new Set(relations.flatMap((r) => (r.from === r.to ? [] : [r.from, r.to])));
  const rows: string[][] = [];
  const row = new Map<string, number>();
  for (const id of ids.filter((i) => linked.has(i)).sort((x, y) => rankOf(x) - rankOf(y) || index.get(x)! - index.get(y)!)) {
    let r = Math.max(0, ...preds.get(id)!.map((p) => row.get(p)! + 1));
    while ((rows[r]?.length ?? 0) >= columns) r++;
    (rows[r] ??= []).push(id);
    row.set(id, r);
  }
  for (const id of ids.filter((i) => !linked.has(i))) {
    let r = rows.length - 1;
    while (r >= 0 && rows[r]!.length >= columns) r--;
    if (r < 0) rows.push([id]);
    else rows[r]!.push(id);
  }
  return rows.filter((r) => r.length);
}

const cross = (p: number[], q: number[], r: number[], s: number[]): boolean => {
  const d = (a: number[], b: number[], c: number[]) => (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
  return d(p, q, r) * d(p, q, s) < 0 && d(r, s, p) * d(r, s, q) < 0;
};

/** Every way to put `k` nodes in `columns` slots, in a stable order. */
function arrangements(k: number, columns: number): number[][] {
  const out: number[][] = [];
  const walk = (taken: number[]): void => {
    if (taken.length === k) out.push(taken);
    else for (let c = 0; c < columns; c++) if (!taken.includes(c)) walk([...taken, c]);
  };
  walk([]);
  return out;
}

/**
 * The column of each node: row by row, the arrangement with the fewest crossing relations (drawn straight between
 * cells) and then the shortest, until no row changes. Deterministic: ties keep the earlier arrangement.
 */
function columnsOf(rows: string[][], relations: Relation[], columns: number): Map<string, number> {
  const col = new Map<string, number>();
  const rowOf = new Map<string, number>();
  rows.forEach((row, r) => {
    const off = Math.floor((columns - row.length) / 2);
    row.forEach((id, i) => {
      col.set(id, off + i);
      rowOf.set(id, r);
    });
  });
  const pairs = relations.filter((r) => r.from !== r.to);
  const cost = (): number => {
    const seg = pairs.map((r) => [
      [col.get(r.from)!, rowOf.get(r.from)!],
      [col.get(r.to)!, rowOf.get(r.to)!],
    ]);
    let c = 0;
    for (let i = 0; i < seg.length; i++) {
      c += Math.abs(seg[i]![0]![0]! - seg[i]![1]![0]!) * 0.01;
      for (let j = i + 1; j < seg.length; j++) if (cross(seg[i]![0]!, seg[i]![1]!, seg[j]![0]!, seg[j]![1]!)) c += 1;
    }
    return c;
  };
  for (let sweep = 0; sweep < 8; sweep++) {
    let changed = false;
    for (const row of rows) {
      let best = cost();
      let keep = row.map((id) => col.get(id)!);
      for (const option of arrangements(row.length, columns)) {
        row.forEach((id, i) => col.set(id, option[i]!));
        const c = cost();
        if (c < best - 1e-9) {
          best = c;
          keep = option;
          changed = true;
        }
      }
      row.forEach((id, i) => col.set(id, keep[i]!));
    }
    if (!changed) break;
  }
  return col;
}

/** Gives each interval the first track whose last interval ends before it starts; returns the track count. */
function tracks<T extends { lo: number; hi: number; track: number }>(items: T[], gap: number): number {
  const ends: number[] = [];
  for (const it of [...items].sort((a, b) => a.lo - b.lo || a.hi - b.hi)) {
    let t = ends.findIndex((end) => end + gap < it.lo);
    if (t < 0) t = ends.push(-Infinity) - 1;
    ends[t] = it.hi;
    it.track = t;
  }
  return ends.length;
}

interface Wire {
  r: Relation;
  a: string;
  b: string;
  lines: string[];
  w: number;
  h: number;
  /** Where it leaves its source (under it) and reaches its target (above it). */
  out: number;
  in: number;
  /**
   * Straight down to the next row; or, past the rows between, down an empty column (`lane`) or round them by a gap
   * between columns (`gap`): the index and the track in it.
   */
  via: { kind: 'lane' | 'gap'; index: number; track: number } | null;
  h1: { lo: number; hi: number; track: number; channel: number } | null;
  h2: { lo: number; hi: number; track: number; channel: number } | null;
}

/**
 * Draws a layered map in `columns` columns: rows top to bottom in the direction relations point, each node's
 * outgoing wires leaving from under it with their labels side by side in a band of their own, running in the
 * channels between rows and between columns (never across a node or a label), and arriving at the top of the target.
 * Returns null when it is wider than `pane`.
 */
function draw(side: Side, concepts: Concept[], relations: Relation[], columns: number, pane: number): MapLayout | null {
  const ids = concepts.map((c) => c.id);
  const rows = layers(ids, relations, columns);
  const col = columnsOf(rows, relations, columns);
  const rowOf = new Map(rows.flatMap((row, r) => row.map((id) => [id, r] as [string, number])));
  const R = rows.length;
  const nodeW = new Map(concepts.map((c) => [c.id, Math.ceil(Math.max(58, textWidth('title', c.label), textWidth('key', c.caption)) + 8)]));

  const wires: Wire[] = relations.map((r) => {
    const lines = side === 'spec' ? wrap(r.label, RELATION_CHARS) : [String((r.relation as { count: number }).count)];
    const w = Math.ceil(Math.max(...lines.map((l) => textWidth('verb', l)))) + 10;
    return { r, a: r.from, b: r.to, lines, w, h: lines.length * LINE + 4, out: 0, in: 0, via: null, h1: null, h2: null };
  });
  const adjacent = (w: Wire) => rowOf.get(w.b)! === rowOf.get(w.a)! + 1;

  // A wire down past rows between runs down a column empty in all of them: its source's, its target's or the nearest.
  // Any other (one back up, or none empty) runs in a gap between columns (0 is left of column 0, `columns` right of
  // the last) beside its source towards its target, the less used one when both are as near.
  const at = new Set(ids.map((id) => `${rowOf.get(id)}:${col.get(id)}`));
  const routes = new Map<string, { lo: number; hi: number; track: number; wire: Wire }[]>();
  const order = wires
    .filter((x) => !adjacent(x))
    .sort((x, y) => Math.abs(rowOf.get(x.b)! - rowOf.get(x.a)!) - Math.abs(rowOf.get(y.b)! - rowOf.get(y.a)!) || wires.indexOf(x) - wires.indexOf(y));
  for (const w of order) {
    const ra = rowOf.get(w.a)!;
    const rb = rowOf.get(w.b)!;
    const ca = col.get(w.a)!;
    const cb = col.get(w.b)!;
    const lo = Math.min(ra + 1, rb);
    const hi = Math.max(ra + 1, rb);
    const busy = (key: string) => (routes.get(key) ?? []).filter((s) => s.lo <= hi && lo <= s.hi).length;
    let key: string;
    const empty = Array.from({ length: columns }, (_, c) => c)
      .filter((c) => rb > ra && Array.from({ length: rb - ra - 1 }, (_, i) => ra + 1 + i).every((r) => !at.has(`${r}:${c}`)))
      .sort((p, q) => (p === ca ? -1 : q === ca ? 1 : 0) || (p === cb ? -1 : q === cb ? 1 : 0) || Math.abs(p - (ca + cb) / 2) - Math.abs(q - (ca + cb) / 2) || p - q);
    if (empty.length) {
      key = `lane:${empty[0]}`;
      w.via = { kind: 'lane', index: empty[0]!, track: 0 };
    } else {
      const options = ca < cb ? [ca + 1] : ca > cb ? [ca] : [ca + 1, ca];
      const g = options.reduce((best, o) => (busy(`gap:${o}`) < busy(`gap:${best}`) ? o : best));
      key = `gap:${g}`;
      w.via = { kind: 'gap', index: g, track: 0 };
    }
    routes.set(key, [...(routes.get(key) ?? []), { lo, hi, track: 0, wire: w }]);
  }
  // Wires to one target down one lane or gap share a track: a trunk that ends in one arrow.
  const trunk = (w: Wire) => `${w.via!.kind}:${w.via!.index}>${w.b}`;
  const count = new Map<string, number>();
  for (const [key, segs] of routes) {
    const shared = new Map<string, { lo: number; hi: number; track: number; wires: Wire[] }>();
    for (const seg of segs) {
      const t = shared.get(trunk(seg.wire));
      if (t) {
        t.lo = Math.min(t.lo, seg.lo);
        t.hi = Math.max(t.hi, seg.hi);
        t.wires.push(seg.wire);
      } else shared.set(trunk(seg.wire), { lo: seg.lo, hi: seg.hi, track: 0, wires: [seg.wire] });
    }
    count.set(key, tracks([...shared.values()], 0));
    for (const t of shared.values()) for (const w of t.wires) w.via!.track = t.track;
  }
  const width_of = (n: number) => 2 * PAD + (n - 1) * TRACK;
  const gapW: number[] = [];
  for (let g = 0; g <= columns; g++) {
    const n = count.get(`gap:${g}`) ?? 0;
    gapW.push(n ? width_of(n) : g === 0 || g === columns ? MARGIN : SPACE);
  }

  // Columns are as wide as their widest node or its labels; a node's labels sit side by side, each over its wire.
  const outs = new Map(ids.map((id) => [id, wires.filter((w) => w.a === id)]));
  const ins = new Map(ids.map((id) => [id, wires.filter((w) => w.b === id)]));
  for (const list of outs.values()) list.sort((x, y) => col.get(x.b)! - col.get(y.b)! || rowOf.get(x.b)! - rowOf.get(y.b)! || wires.indexOf(x) - wires.indexOf(y));
  const spread = (id: string) => {
    const list = outs.get(id)!;
    return list.reduce((s, w) => s + w.w, 0) + LABEL_GAP * Math.max(0, list.length - 1);
  };
  const colW = Array.from({ length: columns }, (_, c) =>
    Math.max(count.has(`lane:${c}`) ? width_of(count.get(`lane:${c}`)!) : 0, ...ids.filter((id) => col.get(id) === c).map((id) => Math.max(nodeW.get(id)!, spread(id), IN_GAP * (ins.get(id)!.length - 1) + 12))),
  );
  const gapX: number[] = [];
  const colX: number[] = [];
  let x = 0;
  for (let c = 0; c <= columns; c++) {
    gapX.push(x);
    x += gapW[c]!;
    if (c < columns) {
      colX.push(x + colW[c]! / 2);
      x += colW[c]!;
    }
  }
  const width = Math.ceil(x);
  if (width > pane) return null;
  const nodeX = (id: string) => colX[col.get(id)!]!;
  const viaX = (w: Wire): number => {
    const v = w.via!;
    if (v.kind === 'gap') return gapX[v.index]! + PAD + v.track * TRACK;
    return colX[v.index]! + (v.track - (count.get(`lane:${v.index}`)! - 1) / 2) * TRACK;
  };

  for (const [id, list] of outs) {
    let at = nodeX(id) - spread(id) / 2;
    for (const w of list) {
      w.out = at + w.w / 2;
      at += w.w + LABEL_GAP;
    }
  }
  // Wires reach a node in the order they come from, left to right.
  // A trunk arrives once.
  const from = (w: Wire) => (w.via === null ? w.out : viaX(w));
  const arrivals = (id: string): Wire[][] => {
    const groups = new Map<string, Wire[]>();
    for (const w of ins.get(id)!) {
      const key = w.via === null ? `direct:${wires.indexOf(w)}` : trunk(w);
      groups.set(key, [...(groups.get(key) ?? []), w]);
    }
    return [...groups.values()].sort((p, q) => from(p[0]!) - from(q[0]!) || wires.indexOf(p[0]!) - wires.indexOf(q[0]!));
  };
  for (const id of ids) {
    const list = arrivals(id);
    list.forEach((group, i) => {
      for (const w of group) w.in = nodeX(id) + (i - (list.length - 1) / 2) * IN_GAP;
    });
    // A wire straight down to the node under it needs no turn.
    const only = list.length === 1 && list[0]!.length === 1 ? list[0]![0]! : null;
    if (only && only.via === null && Math.abs(only.out - nodeX(id)) < nodeW.get(id)! / 2 - 6) only.in = only.out;
  }

  // Channel k runs above row k: first the band with row k-1's labels, then its tracks.
  const flat = new Map<number, { lo: number; hi: number; track: number }[]>();
  const turns = new Map<string, { lo: number; hi: number; track: number; channel: number }>();
  const put = (channel: number, a: number, b: number) => {
    const key = `${channel}:${round(a)}:${round(b)}`;
    if (turns.has(key)) return turns.get(key)!;
    const seg = { lo: Math.min(a, b), hi: Math.max(a, b), track: 0, channel };
    flat.set(channel, [...(flat.get(channel) ?? []), seg]);
    turns.set(key, seg);
    return seg;
  };
  for (const w of wires) {
    const below = rowOf.get(w.a)! + 1;
    const turn = (channel: number, a: number, b: number) => (Math.abs(a - b) < 0.5 ? null : put(channel, a, b));
    if (w.via === null) w.h1 = turn(below, w.out, w.in);
    else {
      w.h1 = turn(below, w.out, viaX(w));
      w.h2 = turn(rowOf.get(w.b)!, viaX(w), w.in);
    }
  }
  const bandH: number[] = [];
  const chanH: number[] = [];
  for (let k = 0; k <= R; k++) {
    const labels = k > 0 ? rows[k - 1]!.flatMap((id) => outs.get(id)!.map((w) => w.h)) : [];
    bandH.push(labels.length ? Math.max(...labels) + 2 * LABEL_GAP : 0);
    const n = tracks(flat.get(k) ?? [], 6);
    chanH.push(bandH[k]! + (n ? 2 * PAD + (n - 1) * TRACK : k === 0 || k === R ? MARGIN : SPACE));
  }
  const chanY: number[] = [];
  const rowY: number[] = [];
  let y = 0;
  for (let k = 0; k <= R; k++) {
    chanY.push(y);
    y += chanH[k]!;
    if (k < R) {
      rowY.push(y);
      y += NODE_H;
    }
  }
  const height = Math.ceil(y);
  const trackY = (h: { track: number; channel: number }) => chanY[h.channel]! + bandH[h.channel]! + PAD + h.track * TRACK;

  const nodes: MapNode[] = concepts.map((c) => {
    const nx = nodeX(c.id);
    const top = rowY[rowOf.get(c.id)!]!;
    const w = nodeW.get(c.id)!;
    return { ...c, x: nx, y: top + NODE_TOP, box: { x: nx - w / 2, y: top, w, h: NODE_H } };
  });
  const node = new Map(nodes.map((n) => [n.id, n]));
  const edges: MapEdge[] = wires.map((w) => {
    const a = node.get(w.a)!;
    const b = node.get(w.b)!;
    const bottom = a.box.y + a.box.h;
    const top = b.box.y;
    const pts: Point[] = [];
    // A wire leaves from under its node; one whose label sits beyond the node's edge runs along under it first.
    const foot = Math.min(Math.max(w.out, a.box.x + 6), a.box.x + a.box.w - 6);
    if (Math.abs(foot - w.out) > 0.5) pts.push({ x: foot, y: bottom }, { x: foot, y: bottom + LABEL_GAP / 2 }, { x: w.out, y: bottom + LABEL_GAP / 2 });
    else pts.push({ x: w.out, y: bottom });
    const via = w.via === null ? w.in : viaX(w);
    if (w.h1) pts.push({ x: w.out, y: trackY(w.h1) }, { x: via, y: trackY(w.h1) });
    if (w.h2) pts.push({ x: via, y: trackY(w.h2) }, { x: w.in, y: trackY(w.h2) });
    pts.push({ x: w.in, y: top });
    const band = chanY[rowOf.get(w.a)! + 1]!;
    const at = { x: w.out, y: band + LABEL_GAP + (bandH[rowOf.get(w.a)! + 1]! - 2 * LABEL_GAP) / 2 };
    return {
      from: w.r.from,
      to: w.r.to,
      label: w.r.label,
      lines: w.lines,
      relation: w.r.relation,
      path: `M${pts.map((p) => `${round(p.x)} ${round(p.y)}`).join(' L')}`,
      label_at: { x: round(at.x), y: round(at.y) },
      box: { x: at.x - w.w / 2, y: at.y - w.h / 2, w: w.w, h: w.h },
    };
  });
  return { mode: 'drawing', side, columns, width, height, nodes, edges };
}

type Point = { x: number; y: number };

/**
 * The map of one side, computed from the graphs: a layered drawing in `columns` columns, or fewer where those are
 * wider than `pane`; where even two are, the same nodes and relations as a list.
 */
export function mapLayout(graphs: { spec: GraphLike; runtime: GraphLike }, side: Side, columns = 3, pane = Infinity): MapLayout {
  let concepts: Concept[];
  let relations: Relation[];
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
  for (let c = Math.max(2, columns); c >= 2; c--) {
    const layout = draw(side, concepts, relations, c, pane);
    if (layout) return layout;
  }
  const lines = (r: Relation) => (side === 'spec' ? wrap(r.label, RELATION_CHARS) : [String((r.relation as { count: number }).count)]);
  const none: Box = { x: 0, y: 0, w: 0, h: 0 };
  return {
    mode: 'list',
    side,
    columns: 1,
    width: 0,
    height: 0,
    nodes: concepts.map((c) => ({ ...c, x: 0, y: 0, box: none })),
    edges: relations.map((r) => ({ ...r, lines: lines(r), path: '', label_at: { x: 0, y: 0 }, box: none })),
  };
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
  const legend = () => it('system-legend', txt('', spec ? 'Relations the spec records' : 'Module imports between packages'), txt('map-swatch', ''));
  if (layout.mode === 'list') return it('topology', drawList(layout, href), legend());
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
  return it('topology', svg, legend());
}

/**
 * A map too wide for its pane, as a list: each node a link to its selection (the same `data-node` and `data-alias`
 * the drawing carries), followed by the relations it points along, each carrying `data-from` and `data-to`.
 */
function drawList(layout: MapLayout, href: (id: string) => string): HTMLElement {
  const spec = layout.side === 'spec';
  const title = new Map(layout.nodes.map((n) => [n.id, n.label]));
  const list = el('ul', {
    class: 'system-list',
    'data-side': layout.side,
    'aria-label': spec ? 'Spec concepts and the relations the spec records' : 'Application packages and their module imports',
  });
  for (const n of layout.nodes) {
    const out = layout.edges.filter((e) => e.from === n.id);
    list.append(
      el(
        'li',
        {},
        el(
          'a',
          { href: href(n.id), class: 'system-node list-node', 'data-node': n.id, 'data-alias': n.alias, 'data-caption': n.caption, 'aria-label': `${n.label} · ${n.caption}` },
          txt('system-label', n.label),
          txt('system-key', n.caption),
        ),
        out.length
          ? el(
              'ul',
              { class: 'list-wires' },
              out.map((e) => el('li', { class: 'list-wire', 'data-from': e.from, 'data-to': e.to }, `→ ${title.get(e.to)} · ${e.label}`)),
            )
          : null,
      ),
    );
  }
  return list;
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
