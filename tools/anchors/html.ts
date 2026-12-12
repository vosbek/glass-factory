// The side-by-side page of the spec and our architecture: the spec's sections with their statements on the left,
// our packages, modules, ports, adapters, AWS resources (by stack) and proofs on the right. Selecting a row highlights what it is linked to
// in both graphs. The page is one self-contained document (only the Geist stylesheet is fetched): both graphs go in
// a JSON block, and the page's script builds the rows from it once, inserting all graph text with textContent.
// It seeds the Architecture tab of the teaching surface.
// @anchor support: the side-by-side page of the spec and our architecture that gf anchors html writes
import type { Graph, GraphEdge, GraphNode } from './graph.ts';
import { PAGE_CSS, PAGE_SCRIPT } from './html-client.ts';
import type { ModuleTag } from './runtime-graph.ts';

export type RowType = 'doc' | 'section' | 'group' | 'statement' | 'deviation' | 'package' | 'module' | 'port' | 'adapter' | 'aws' | 'test' | 'check';
export interface ViewRow {
  /** A graph node id, or `group:<name>` for a heading the page adds. */
  id: string;
  type: RowType;
  depth: number;
  /** The index of the row this one sits under, or -1. */
  parent: number;
  /** The heading of a `group:` row. */
  label?: string;
}
export interface AnchorsView {
  left: ViewRow[];
  right: ViewRow[];
  /** What a selectable row highlights when selected, by node id. */
  related: Record<string, string[]>;
  /** The `location.hash` key of each selectable row, by node id. */
  keys: Record<string, string>;
}
export type PageTag = Omit<ModuleTag, 'module' | 'line'>;
export interface RenderOptions {
  /** The `@anchor` tags of each module, by repo path. */
  tags?: Record<string, PageTag[]>;
}

export const STATUSES = ['carried', 'planned', 'limit', 'gap-fill', 'extension', 'deviation'] as const;
const SELECTABLE = new Set<RowType>(['statement', 'deviation', 'package', 'module', 'port', 'adapter', 'aws', 'test', 'check']);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** D-2 before D-10, and every D before every L. */
const natural = (a: string, b: string): number => {
  const [, pa = a, na = '0'] = /^(.*?)(\d+)$/.exec(a) ?? [];
  const [, pb = b, nb = '0'] = /^(.*?)(\d+)$/.exec(b) ?? [];
  return cmp(pa, pb) || Number(na) - Number(nb) || cmp(a, b);
};
const slug = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const shortPath = (p: string): string => p.replace(/^packages\//, '');

/** 32-bit FNV-1a of a string, as 8 hex digits: a short stable tag for an id. */
const fnv1a = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
};

/** The hash key of a node: `S-013` and `D-5` as they are, else a prefix and a slug of the path or name. */
export function hashKey(id: string): string {
  const m = /^(spec|rt):([a-z]+):(.*)$/.exec(id);
  if (!m) return slug(id);
  const [, , kind, rest] = m as unknown as [string, string, string, string];
  switch (kind) {
    case 'statement':
    case 'deviation':
      return slug(rest);
    case 'module':
      return `m-${slug(shortPath(rest))}`;
    case 'package':
      return `p-${slug(rest)}`;
    case 'test':
      return `t-${slug(shortPath(rest))}`;
    case 'check':
      return `c-${slug(rest)}`;
    case 'symbol':
      return `y-${slug(shortPath(rest))}`;
    default:
      return `${kind}-${slug(rest)}`;
  }
}

/** The rows of both columns, what each selectable row is linked to, and its hash key. */
export function anchorsView(spec: Graph, runtime: Graph): AnchorsView {
  const nodes = new Map<string, GraphNode>([...spec.nodes, ...runtime.nodes].map((n) => [n.id, n]));
  const edges = [...spec.edges, ...runtime.edges];
  const from = (id: string, kind: GraphEdge['kind']) => edges.filter((e) => e.from === id && e.kind === kind).map((e) => e.to);
  const to = (id: string, kind: GraphEdge['kind']) => edges.filter((e) => e.to === id && e.kind === kind).map((e) => e.from);
  const line = (id: string) => nodes.get(id)?.source?.line ?? 0;
  const kindOf = (id: string) => nodes.get(id)?.kind;

  // ---- left: the spec ----
  const left: ViewRow[] = [];
  const add = (rows: ViewRow[], id: string, type: RowType, depth: number, parent: number, label?: string): number => {
    rows.push({ id, type, depth, parent, ...(label !== undefined && { label }) });
    return rows.length - 1;
  };
  const statements = spec.nodes.filter((n) => n.kind === 'statement').map((n) => n.id).sort(natural);
  const inSection = new Map<string, string[]>();
  const placed = new Set<string>();
  for (const s of statements) {
    const sec = from(s, 'in')[0];
    if (sec === undefined) continue;
    inSection.set(sec, [...(inSection.get(sec) ?? []), s]);
    placed.add(s);
  }
  const section = (id: string, depth: number, parent: number): void => {
    const i = add(left, id, 'section', depth, parent);
    for (const s of inSection.get(id) ?? []) add(left, s, 'statement', depth + 1, i);
    for (const c of from(id, 'contains').filter((c) => kindOf(c) === 'section').sort((a, b) => line(a) - line(b) || cmp(a, b))) section(c, depth + 1, i);
  };
  const roots = from('spec:root', 'contains');
  for (const s of roots.filter((c) => kindOf(c) === 'section').sort((a, b) => line(a) - line(b) || cmp(a, b))) section(s, 0, -1);
  for (const d of roots.filter((c) => kindOf(c) === 'doc').sort(cmp)) {
    const i = add(left, d, 'doc', 0, -1);
    for (const s of from(d, 'contains').filter((c) => kindOf(c) === 'section').sort((a, b) => line(a) - line(b) || cmp(a, b))) section(s, 1, i);
  }
  // A statement on a schema field or def, in no section, sits under its schema file.
  const bySchema = new Map<string, string[]>();
  const unplaced: string[] = [];
  for (const s of statements.filter((s) => !placed.has(s))) {
    const file = from(s, 'constrains').map((t) => nodes.get(t)?.source?.file).find((f) => f !== undefined);
    if (file === undefined) unplaced.push(s);
    else bySchema.set(file, [...(bySchema.get(file) ?? []), s]);
  }
  if (bySchema.size > 0) {
    const g = add(left, 'group:schemas', 'group', 0, -1, 'Schemas');
    for (const file of [...bySchema.keys()].sort(cmp)) {
      const f = add(left, `group:schema:${file}`, 'group', 1, g, file);
      for (const s of bySchema.get(file)!) add(left, s, 'statement', 2, f);
    }
  }
  if (unplaced.length > 0) {
    const g = add(left, 'group:unplaced', 'group', 0, -1, 'Not placed');
    for (const s of unplaced) add(left, s, 'statement', 1, g);
  }
  const deviations = spec.nodes.filter((n) => n.kind === 'deviation').map((n) => n.id).sort(natural);
  if (deviations.length > 0) {
    const g = add(left, 'group:deviations', 'group', 0, -1, 'Logged differences');
    for (const d of deviations) add(left, d, 'deviation', 1, g);
  }

  // ---- right: our architecture ----
  const right: ViewRow[] = [];
  const pkgs = runtime.nodes.filter((n) => n.kind === 'package');
  const workspace = (n: GraphNode) => (n.source?.file.startsWith('packages/') ? 0 : 1);
  pkgs.sort((a, b) => workspace(a) - workspace(b) || cmp(a.id, b.id));
  const symbols = (m: string) => from(m, 'contains').filter((c) => kindOf(c) === 'port' || kindOf(c) === 'adapter').sort(cmp);
  const module = (m: string, depth: number, parent: number): void => {
    const i = add(right, m, 'module', depth, parent);
    for (const s of symbols(m)) add(right, s, kindOf(s) as 'port' | 'adapter', depth + 1, i);
  };
  const inPackage = new Set<string>();
  for (const p of pkgs) {
    const i = add(right, p.id, 'package', 0, -1);
    for (const m of from(p.id, 'contains').filter((c) => kindOf(c) === 'module').sort(cmp)) {
      inPackage.add(m);
      module(m, 1, i);
    }
  }
  const loose = runtime.nodes.filter((n) => n.kind === 'module' && !inPackage.has(n.id)).map((n) => n.id).sort(cmp);
  if (loose.length > 0) {
    const g = add(right, 'group:modules', 'group', 0, -1, 'Other modules');
    for (const m of loose) module(m, 1, g);
  }
  // AWS resources of the synthesized templates, by stack (an id is rt:aws:<stack>/<logicalId>)
  const aws = runtime.nodes.filter((n) => n.kind === 'aws').map((n) => n.id).sort(cmp);
  if (aws.length > 0) {
    const g = add(right, 'group:aws', 'group', 0, -1, 'AWS resources');
    const stackOf = (id: string) => id.slice('rt:aws:'.length).split('/')[0]!;
    for (const stack of [...new Set(aws.map(stackOf))]) {
      const s = add(right, `group:aws:${stack}`, 'group', 1, g, stack);
      for (const id of aws.filter((a) => stackOf(a) === stack)) add(right, id, 'aws', 2, s);
    }
  }
  const tests = runtime.nodes.filter((n) => n.kind === 'test').map((n) => n.id).sort(cmp);
  const checks = runtime.nodes.filter((n) => n.kind === 'check').map((n) => n.id).sort(cmp);
  if (tests.length + checks.length > 0) {
    const g = add(right, 'group:proofs', 'group', 0, -1, 'Proofs');
    if (tests.length > 0) {
      const t = add(right, 'group:tests', 'group', 1, g, 'Test files');
      for (const id of tests) add(right, id, 'test', 2, t);
    }
    if (checks.length > 0) {
      const c = add(right, 'group:checks', 'group', 1, g, 'Checks');
      for (const id of checks) add(right, id, 'check', 2, c);
    }
  }

  // ---- links and keys ----
  const related: Record<string, string[]> = {};
  const keys: Record<string, string> = {};
  const selectable = [...left, ...right].filter((r) => SELECTABLE.has(r.type));
  // Paths that slug alike (a-b.ts, a/b.ts) both take a hash of their id, so neither key depends on the other's order.
  const uses = new Map<string, number>();
  for (const r of selectable) uses.set(hashKey(r.id), (uses.get(hashKey(r.id)) ?? 0) + 1);
  for (const r of selectable) {
    const base = hashKey(r.id);
    keys[r.id] = uses.get(base)! > 1 ? `${base}-${fnv1a(r.id)}` : base;
    const id = r.id;
    let rel: string[];
    switch (r.type) {
      case 'statement': {
        const devs = to(id, 'deviates');
        rel = [...to(id, 'carries'), ...to(id, 'proves'), ...devs, ...devs.flatMap((d) => to(d, 'realizes'))];
        break;
      }
      case 'deviation':
        rel = [...from(id, 'deviates'), ...to(id, 'realizes')];
        break;
      case 'package':
      case 'module':
      case 'aws':
        rel = [...from(id, 'carries'), ...from(id, 'realizes')];
        break;
      case 'test':
      case 'check':
        rel = from(id, 'proves');
        break;
      default:
        rel = [...from(id, 'implements'), ...to(id, 'implements')];
    }
    related[id] = [...new Set(rel)].filter((x) => x !== id && nodes.has(x)).sort(cmp);
  }
  return { left, right, related, keys };
}


// ---- the page ----
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** JSON that cannot end its `<script>` block or break a script parser: `<`, U+2028 and U+2029 as escapes. */
const scriptJson = (v: unknown): string =>
  JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const FONTS = 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap';
const ICON = {
  search: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM1 7a6 6 0 1 1 10.74 3.68l2.79 2.79-1.06 1.06-2.79-2.79A6 6 0 0 1 1 7Z" fill="currentColor"/></svg>',
  up: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4.5 10 8 6.5 11.5 10" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  down: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4.5 6 8 9.5 11.5 6" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
};

/** The page: a header with the counts and the spec pin, the two columns, and the script that fills them. */
export function renderAnchorsHtml(spec: Graph, runtime: Graph, opts: RenderOptions = {}): string {
  const view = anchorsView(spec, runtime);
  const statements = spec.nodes.filter((n) => n.kind === 'statement');
  const count = (st: string) => statements.filter((n) => n.data?.status === st).length;
  const title = spec.nodes.find((n) => n.id === 'spec:root')?.label ?? 'Spec';
  const pin = spec.pin ?? '';
  const stat = (st: string, label: string, n: number) =>
    `<button type="button" class="stat" data-status="${esc(st)}" aria-pressed="${st === '' ? 'true' : 'false'}"${n === 0 ? ' disabled' : ''}>` +
    `${st === '' ? '' : `<span class="dot s-${esc(st)}" aria-hidden="true"></span>`}<span class="stat-label">${esc(label)}</span><span class="stat-n">${n}</span></button>`;
  const data = { spec, runtime, tags: opts.tags ?? {}, view };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Architecture anchors</title>
<link rel="stylesheet" href="${FONTS}">
<style>${PAGE_CSS}</style>
</head>
<body>
<header class="top">
  <div class="top-row">
    <div class="ident">
      <h1>Architecture anchors</h1>
      <p class="sub"><span>${esc(title)}</span><span class="sep" aria-hidden="true">·</span><span>pin <code class="pin" title="${esc(pin)}">${esc(pin.slice(0, 12)) || 'none'}</code></span></p>
    </div>
    <label class="search">
      <span class="vh">Filter both columns by id or text</span>
      ${ICON.search}
      <input id="q" type="search" placeholder="Filter by id or text" autocomplete="off" spellcheck="false">
      <kbd class="hint" aria-hidden="true">/</kbd>
    </label>
  </div>
  <p class="vh" id="sel-live" aria-live="polite"></p>
  <div class="top-row second">
    <div class="filter" id="filter">
      <button type="button" class="filter-btn" id="filter-btn" aria-expanded="false" aria-controls="stats"><span id="filter-label">All statements</span><span class="stat-n" id="filter-n">${statements.length}</span>${ICON.down}</button>
      <div class="stats" id="stats" role="group" aria-label="Statements by status">
        ${stat('', 'All statements', statements.length)}
        ${STATUSES.map((st) => stat(st, st, count(st))).join('\n        ')}
      </div>
    </div>
    <div class="selbar" id="selbar" hidden>
      <span class="sel-kind" id="sel-kind"></span>
      <code class="sel-id" id="sel-id"></code>
      <span class="sel-label" id="sel-label"></span>
      <span class="sel-rel" id="sel-rel"></span>
      <button type="button" class="icon" id="sel-prev" aria-label="Previous linked row">${ICON.up}</button>
      <button type="button" class="icon" id="sel-next" aria-label="Next linked row">${ICON.down}</button>
      <button type="button" class="btn" id="sel-clear">Clear <kbd class="hint">Esc</kbd></button>
    </div>
  </div>
</header>
<div class="tabs" role="tablist" aria-label="Columns">
  <button type="button" role="tab" class="tab" id="tab-left" data-side="left" aria-controls="left" aria-selected="true" tabindex="0">Spec <span class="tab-n" id="tab-left-n"></span></button>
  <button type="button" role="tab" class="tab" id="tab-right" data-side="right" aria-controls="right" aria-selected="false" tabindex="-1">Architecture <span class="tab-n" id="tab-right-n"></span></button>
</div>
<main id="main" data-tab="left">
  <section class="col" id="left" aria-labelledby="left-title">
    <div class="col-head"><h2 id="left-title">Spec</h2><span class="col-meta" id="left-meta"></span></div>
    <div class="list" id="left-list"></div>
    <p class="empty" id="left-empty" hidden>No spec rows match.</p>
  </section>
  <section class="col" id="right" aria-labelledby="right-title">
    <div class="col-head"><h2 id="right-title">Architecture</h2><span class="col-meta" id="right-meta"></span></div>
    <div class="list" id="right-list"></div>
    <p class="empty" id="right-empty" hidden>No architecture rows match.</p>
  </section>
</main>
<script type="application/json" id="anchors-data">${scriptJson(data)}</script>
<script>${PAGE_SCRIPT}</script>
</body>
</html>
`;
}
