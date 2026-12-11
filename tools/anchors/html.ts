// The side-by-side page of the spec and our architecture: the spec's sections with their statements on the left,
// our packages, modules, ports, adapters and proofs on the right. Selecting a row highlights what it is linked to
// in both graphs. The page is one self-contained document (only the Geist stylesheet is fetched): both graphs go in
// a JSON block, and the page's script builds the rows from it once, inserting all graph text with textContent.
// It seeds the Architecture tab of the teaching surface.
// @anchor support: the side-by-side page of the spec and our architecture that gf anchors html writes
import type { Graph, GraphEdge, GraphNode } from './graph.ts';
import type { ModuleTag } from './runtime-graph.ts';

export type RowType = 'doc' | 'section' | 'group' | 'statement' | 'deviation' | 'package' | 'module' | 'port' | 'adapter' | 'test' | 'check';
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
const SELECTABLE = new Set<RowType>(['statement', 'deviation', 'package', 'module', 'port', 'adapter', 'test', 'check']);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** D-2 before D-10, and every D before every L. */
const natural = (a: string, b: string): number => {
  const [, pa = a, na = '0'] = /^(.*?)(\d+)$/.exec(a) ?? [];
  const [, pb = b, nb = '0'] = /^(.*?)(\d+)$/.exec(b) ?? [];
  return cmp(pa, pb) || Number(na) - Number(nb) || cmp(a, b);
};
const slug = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const shortPath = (p: string): string => p.replace(/^packages\//, '');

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
  const taken = new Set<string>();
  for (const r of [...left, ...right]) {
    if (!SELECTABLE.has(r.type)) continue;
    let key = hashKey(r.id);
    for (let n = 2; taken.has(key); n++) key = `${hashKey(r.id)}-${n}`;
    taken.add(key);
    keys[r.id] = key;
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
<style>${CSS}</style>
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
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM1 7a6 6 0 1 1 10.74 3.68l2.79 2.79-1.06 1.06-2.79-2.79A6 6 0 0 1 1 7Z" fill="currentColor"/></svg>
      <input id="q" type="search" placeholder="Filter by id or text" autocomplete="off" spellcheck="false">
      <kbd aria-hidden="true">/</kbd>
    </label>
  </div>
  <div class="top-row second">
    <div class="stats" role="group" aria-label="Statements by status">
      ${stat('', 'All statements', statements.length)}
      ${STATUSES.map((st) => stat(st, st, count(st))).join('\n      ')}
    </div>
    <div class="selbar" id="selbar" hidden>
      <span class="sel-kind" id="sel-kind"></span>
      <code class="sel-id" id="sel-id"></code>
      <span class="sel-rel" id="sel-rel"></span>
      <button type="button" class="icon" id="sel-prev" aria-label="Previous linked row"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4.5 10 8 6.5 11.5 10" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>
      <button type="button" class="icon" id="sel-next" aria-label="Next linked row"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4.5 6 8 9.5 11.5 6" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>
      <button type="button" class="btn" id="sel-clear">Clear <kbd>Esc</kbd></button>
    </div>
  </div>
</header>
<main>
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
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// DevPin tokens, light and dark through light-dark().
const CSS = String.raw`
:root {
  color-scheme: light dark;
  --s0: light-dark(#ffffff, #111214);
  --s100: light-dark(#f6f7f9, #16181b);
  --s200: light-dark(#eef0f3, #272a2f);
  --ink: light-dark(#151718, #f3f4f5);
  --muted: light-dark(#60656d, #a9aeb5);
  --hair: light-dark(#e4e7eb, #2a2d32);
  --border: light-dark(#e1e4e8, #2c3036);
  --border-strong: light-dark(#767b82, #80868e);
  --brand: light-dark(#1356c7, #7aa7ff);
  --brand-tint: light-dark(#e7effc, #1a2a47);
  --rel-tint: light-dark(#f4f7fd, #141c2b);
  --ok: light-dark(#1d7a39, #62c785);
  --ok-tint: light-dark(#e3f2e8, #16301f);
  --warn: light-dark(#9a5500, #f0b45a);
  --warn-tint: light-dark(#f8ecdc, #3a2a12);
  --sans: Geist, -apple-system, system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
  display: flex; flex-direction: column; overflow: hidden;
  font: 400 14px/20px var(--sans); color: var(--ink); background: var(--s0);
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
}
h1, h2, p { margin: 0; }
code, kbd { font-family: var(--mono); }
.vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
button { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }

/* header */
.top { position: sticky; top: 0; z-index: 10; background: var(--s0); border-bottom: 1px solid var(--hair); padding: 16px 24px 12px; }
.top-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.top-row.second { margin-top: 12px; min-height: 32px; }
.ident { min-width: 0; }
h1 { font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: -0.01em; }
.sub { display: flex; flex-wrap: wrap; gap: 0 8px; font-size: 12px; line-height: 16px; color: var(--muted); }
.sep { color: var(--border-strong); }
.pin { font-size: 12px; color: var(--ink); }
.search { position: relative; display: flex; align-items: center; width: 360px; max-width: 100%; color: var(--muted); }
.search svg { position: absolute; left: 10px; pointer-events: none; }
.search input {
  width: 100%; height: 32px; padding: 0 36px 0 32px; border: 1px solid var(--border-strong); border-radius: 6px;
  background: var(--s0); color: var(--ink); font: 400 13px/20px var(--sans);
}
.search input::placeholder { color: var(--muted); }
.search input:focus-visible { outline: 2px solid var(--brand); outline-offset: 1px; border-color: var(--brand); }
.search input::-webkit-search-cancel-button { display: none; }
.search kbd, .btn kbd {
  font-size: 11px; line-height: 16px; padding: 0 5px; border: 1px solid var(--border); border-radius: 5px; color: var(--muted); background: var(--s100);
}
.search kbd { position: absolute; right: 8px; pointer-events: none; }
.stats { display: flex; gap: 4px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.stat {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; flex: none;
  border: 1px solid var(--border); border-radius: 6px; background: var(--s0); font-size: 13px; line-height: 20px; cursor: pointer;
}
.stat:hover:not(:disabled) { background: var(--s100); }
.stat[aria-pressed="true"] { background: var(--brand-tint); border-color: var(--brand); }
.stat:disabled { cursor: default; color: var(--muted); opacity: .6; }
.stat-n { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.stat[aria-pressed="true"] .stat-n { color: var(--ink); }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--warn); flex: none; }
.dot.s-carried { background: var(--ok); }
.dot.s-planned { background: var(--border-strong); }
.selbar { display: flex; align-items: center; gap: 8px; min-width: 0; flex: none; font-size: 13px; }
.selbar[hidden] { display: none; }
.sel-kind { color: var(--muted); }
.sel-id { font-size: 12px; color: var(--brand); font-weight: 500; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sel-rel { color: var(--muted); white-space: nowrap; }
.icon, .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; border: 1px solid var(--border);
  border-radius: 6px; background: var(--s0); cursor: pointer;
}
.icon { width: 28px; padding: 0; color: var(--muted); }
.btn { padding: 0 8px 0 10px; font-size: 13px; }
.icon:hover:not(:disabled), .btn:hover { background: var(--s100); color: var(--ink); }
.icon:disabled { opacity: .45; cursor: default; }

/* columns */
main { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.col { min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
.col + .col { border-left: 1px solid var(--hair); }
.col-head {
  position: sticky; top: 0; z-index: 5; display: flex; align-items: baseline; justify-content: space-between; gap: 16px;
  padding: 12px 24px; background: var(--s0); border-bottom: 1px solid var(--hair);
}
h2 { font-size: 14px; line-height: 20px; font-weight: 600; }
.col-meta { font-size: 12px; line-height: 16px; color: var(--muted); text-align: right; }
.list { padding-bottom: 48px; }
.empty { padding: 24px; color: var(--muted); font-size: 13px; }

/* rows */
.row {
  --d: 0; display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; align-items: baseline;
  padding: 6px 24px 6px calc(24px + var(--d) * 16px); color: inherit; text-decoration: none; font-size: 13px; line-height: 20px;
}
.row.is-hidden { display: none; }
a.row { cursor: pointer; }
a.row:hover { background: var(--s100); }
a.row:focus-visible { outline: 2px solid var(--brand); outline-offset: -2px; }
.row.is-rel { background: var(--rel-tint); box-shadow: inset 2px 0 0 var(--brand); }
.row.is-sel { background: var(--brand-tint); box-shadow: inset 3px 0 0 var(--brand); }
.row.is-rel:hover, .row.is-sel:hover { background: var(--brand-tint); }
.hd { padding-top: 10px; padding-bottom: 2px; }
.hd .label { font-weight: 600; }
.hd.empty-hd .label { font-weight: 400; color: var(--muted); }
.hd.top-hd { padding-top: 20px; padding-bottom: 4px; border-top: 1px solid var(--hair); }
.list > .hd.top-hd:first-child { border-top: 0; padding-top: 12px; }
.hd.top-hd .label { font-size: 14px; }
.hd .n, .tail { font-size: 12px; color: var(--muted); white-space: nowrap; }
.hd .n { font-family: var(--mono); }
.label { min-width: 0; overflow-wrap: anywhere; }
.mono { font-family: var(--mono); font-size: 12px; }
.label code, .more code { font-family: var(--mono); font-size: 12px; padding: 0 4px; border-radius: 5px; background: var(--s200); }

/* statement and deviation rows: id, text, status */
.it { grid-template-columns: 52px minmax(0, 1fr) auto; }
.it .id { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.is-sel .id { color: var(--brand); font-weight: 500; }
.it .label { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.is-sel .label { display: block; -webkit-line-clamp: none; }
.tail { display: inline-flex; align-items: center; gap: 8px; justify-self: end; }
.ms { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.pill { font-size: 12px; line-height: 16px; font-weight: 500; padding: 2px 6px; border-radius: 5px; color: var(--warn); background: var(--warn-tint); }
.pill.s-carried { color: var(--ok); background: var(--ok-tint); }
.pill.s-planned { color: var(--muted); background: var(--s200); }

/* architecture rows */
.pkg { padding-top: 16px; padding-bottom: 6px; border-top: 1px solid var(--hair); }
.list > .pkg:first-child { border-top: 0; padding-top: 12px; }
.pkg .label { font-size: 14px; font-weight: 600; }
.pkg .path { margin-left: 8px; font-family: var(--mono); font-size: 12px; font-weight: 400; color: var(--muted); }
.mod .label { font-family: var(--mono); font-size: 12px; }
.tail b { font-weight: 600; color: var(--ink); }
.tags { grid-column: 1 / -1; display: flex; align-items: baseline; gap: 6px; min-width: 0; margin-top: 2px; }
.chip { font-family: var(--mono); font-size: 11px; line-height: 16px; padding: 0 5px; border-radius: 5px; color: var(--warn); background: var(--warn-tint); flex: none; }
.reason { font-size: 12px; line-height: 16px; color: var(--muted); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sym { grid-template-columns: 52px minmax(0, 1fr) auto; padding-top: 2px; padding-bottom: 2px; }
.sym .k { font-size: 12px; color: var(--muted); }
.sym .label { font-family: var(--mono); font-size: 12px; }
.sym .impl { color: var(--muted); }

/* the selected row's detail */
.more { display: none; grid-column: 1 / -1; margin: 8px 0 4px; font-size: 12px; line-height: 18px; }
.it .more { grid-column: 2 / -1; }
.is-sel .more { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 4px 12px; }
.more dt { color: var(--muted); }
.more dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.more ul { margin: 0; padding: 0; list-style: none; }
.more .mono { font-size: 11.5px; }
.more .file { color: var(--muted); }
.more li + li { margin-top: 6px; }
.tail .sep { color: var(--border-strong); }

@media (max-width: 880px) {
  body { display: block; height: auto; overflow: visible; }
  .top { padding: 12px 16px 8px; }
  .top-row { flex-wrap: wrap; gap: 8px; }
  .top-row.second { margin-top: 8px; }
  .search { width: 100%; }
  .stats { width: calc(100% + 32px); margin: 0 -16px; padding: 0 16px; scroll-padding: 0 16px; }
  .selbar { width: 100%; }
  main { display: block; }
  .col { overflow: visible; }
  .col + .col { border-left: 0; border-top: 1px solid var(--hair); }
  .col-head { position: static; padding: 12px 16px; }
  .row { padding-right: 16px; padding-left: calc(16px + var(--d) * 8px); }
  .sel-kind, .pkg .path { display: none; }
  .sel-id { flex: none; }
  .sel-rel { flex: 1; }
  .it, .sym { grid-template-columns: 48px minmax(0, 1fr) auto; column-gap: 8px; }
  .is-sel .more { grid-template-columns: 72px minmax(0, 1fr); }
  .it .more { grid-column: 1 / -1; }
  .list { padding-bottom: 24px; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
`;

// The page's script: plain ES2020, no template literals (this file holds it in one), every graph string through
// textContent. It renders each column once; selection and filtering only toggle classes.
const SCRIPT = String.raw`
(() => {
  'use strict';
  const data = JSON.parse(document.getElementById('anchors-data').textContent);
  const view = data.view;
  const tags = data.tags || {};
  const nodes = new Map();
  for (const n of data.spec.nodes.concat(data.runtime.nodes)) nodes.set(n.id, n);
  const outE = new Map();
  const inE = new Map();
  const push = (m, k, v) => { let a = m.get(k); if (!a) m.set(k, (a = [])); a.push(v); };
  for (const e of data.spec.edges.concat(data.runtime.edges)) { push(outE, e.from, e); push(inE, e.to, e); }
  const outs = (id, kind) => (outE.get(id) || []).filter((e) => e.kind === kind).map((e) => e.to);
  const ins = (id, kind) => (inE.get(id) || []).filter((e) => e.kind === kind).map((e) => e.from);
  const idOfKey = new Map(Object.keys(view.keys).map((id) => [view.keys[id], id]));
  const BT = '\x60';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const narrow = window.matchMedia('(max-width: 880px)');

  const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  };
  /** Text with its backticked runs as code. */
  const rich = (el, text) => {
    String(text).split(BT).forEach((part, i) => {
      if (!part) return;
      el.appendChild(i % 2 ? h('code', null, part) : document.createTextNode(part));
    });
    return el;
  };
  const label = (id) => { const n = nodes.get(id); return n ? n.label : id; };
  const short = (id) => id.replace(/^(spec|rt):[a-z]+:/, '');
  const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const kindName = { statement: 'Statement', deviation: 'Logged difference', package: 'Package', module: 'Module', port: 'Port', adapter: 'Adapter', test: 'Test file', check: 'Check' };

  const COUNTED = /^(statement|deviation|module|test|check)$/;
  const all = new Map();
  const cols = {};
  for (const side of ['left', 'right']) cols[side] = build(side);

  function build(side) {
    const rows = view[side];
    const list = document.getElementById(side + '-list');
    const counted = new Array(rows.length).fill(0);
    rows.forEach((r) => {
      if (!COUNTED.test(r.type)) return;
      for (let p = r.parent; p >= 0; p = rows[p].parent) counted[p]++;
    });
    const frag = document.createDocumentFragment();
    const recs = rows.map((r, i) => {
      const rec = { row: r, i, side, el: null, text: '', status: '', more: false };
      rec.el = renderRow(rec, counted[i]);
      rec.el.style.setProperty('--d', String(r.depth));
      frag.appendChild(rec.el);
      all.set(r.id, rec);
      return rec;
    });
    list.appendChild(frag);
    return { side, rows, recs, list, empty: document.getElementById(side + '-empty'), meta: document.getElementById(side + '-meta') };
  }

  function renderRow(rec, count) {
    const r = rec.row;
    const n = nodes.get(r.id) || { id: r.id, label: r.label || r.id, data: {} };
    const key = view.keys[r.id];
    let el;
    if (!key) {
      el = h('div', 'row hd' + (r.depth === 0 ? ' top-hd' : '') + (count === 0 ? ' empty-hd' : ''));
      el.setAttribute('role', 'heading');
      el.setAttribute('aria-level', String(Math.min(r.depth + 3, 6)));
      const text = r.type === 'group' ? r.label : n.label;
      el.appendChild(h('span', 'label' + (r.type === 'doc' ? ' mono' : ''), text));
      if (count > 0) { rec.n = h('span', 'n', count); rec.total = count; el.appendChild(rec.n); }
      rec.text = (text + ' ' + r.id).toLowerCase();
      return el;
    }
    el = h('a', 'row');
    el.href = '#' + key;
    el.dataset.key = key;
    const d = n.data || {};
    if (r.type === 'statement') {
      el.classList.add('it');
      el.appendChild(h('span', 'id', key));
      el.appendChild(rich(h('span', 'label'), n.label));
      const tail = h('span', 'tail');
      if (d.status === 'planned' && d.milestone !== undefined) {
        const ms = h('span', 'ms', 'M' + d.milestone);
        ms.title = 'Milestone ' + d.milestone;
        tail.appendChild(ms);
      }
      tail.appendChild(h('span', 'pill s-' + d.status, d.status));
      el.appendChild(tail);
      rec.status = String(d.status);
      rec.text = [key, n.label, d.status, d.carrier || ''].join(' ').toLowerCase();
    } else if (r.type === 'deviation') {
      el.classList.add('it');
      el.appendChild(h('span', 'id', key));
      el.appendChild(rich(h('span', 'label'), n.label));
      const tail = h('span', 'tail');
      for (const c of [].concat(d.class || [])) tail.appendChild(h('span', 'pill', c));
      el.appendChild(tail);
      rec.text = [key, n.label].concat(d.class || []).join(' ').toLowerCase();
    } else if (r.type === 'package') {
      el.classList.add('pkg');
      const lab = h('span', 'label', n.label);
      if (n.source) lab.appendChild(h('span', 'path', n.source.file));
      el.appendChild(lab);
      const tail = h('span', 'tail');
      tail.appendChild(document.createTextNode(plural(count, 'module', 'modules')));
      const carried = outs(r.id, 'carries').length;
      if (carried) { tail.appendChild(h('span', 'sep', '·')); tail.appendChild(carriedText(carried, 'by the package')); }
      el.appendChild(tail);
      rec.text = [r.id, n.label, n.source ? n.source.file : ''].join(' ').toLowerCase();
    } else if (r.type === 'module') {
      el.classList.add('mod');
      const pkg = rec.side === 'right' && r.parent >= 0 ? nodes.get(view.right[r.parent].id) : null;
      const base = pkg && pkg.source ? pkg.source.file + '/' : '';
      const path = n.label.startsWith(base) ? n.label.slice(base.length) : n.label;
      const lab = h('span', 'label', path);
      lab.title = n.label;
      el.appendChild(lab);
      const tail = h('span', 'tail');
      const carried = outs(r.id, 'carries').length;
      if (carried) tail.appendChild(carriedText(carried, ''));
      el.appendChild(tail);
      const mt = tags[n.label] || [];
      const devIds = new Set(outs(r.id, 'realizes').map(short));
      for (const t of mt) if (t.kind === 'deviation') t.ids.forEach((x) => devIds.add(x));
      const support = mt.filter((t) => t.kind === 'support');
      if (devIds.size || support.length) {
        const line = h('span', 'tags');
        for (const x of Array.from(devIds).sort(natural)) line.appendChild(h('span', 'chip', x));
        const reason = support.length ? support[0].reason : (mt.find((t) => t.kind === 'deviation') || {}).reason;
        if (reason) { const s = h('span', 'reason', reason); s.title = reason; line.appendChild(s); }
        el.appendChild(line);
      }
      rec.text = [n.label, Array.from(devIds).join(' ')].concat(mt.map((t) => t.reason)).join(' ').toLowerCase();
    } else if (r.type === 'port' || r.type === 'adapter') {
      el.classList.add('sym');
      el.appendChild(h('span', 'k', r.type));
      const lab = h('span', 'label', n.label);
      const impl = outs(r.id, 'implements');
      if (impl.length) lab.appendChild(h('span', 'impl', ' implements ' + impl.map(label).join(', ')));
      el.appendChild(lab);
      el.appendChild(h('span', 'tail', r.type === 'port' ? plural(ins(r.id, 'implements').length, 'adapter', 'adapters') : ''));
      rec.text = [r.type, n.label, r.id].join(' ').toLowerCase();
    } else {
      el.classList.add('mod');
      el.appendChild(h('span', 'label', n.label));
      const tail = h('span', 'tail');
      tail.appendChild(document.createTextNode('proves '));
      tail.appendChild(h('b', null, outs(r.id, 'proves').length));
      el.appendChild(tail);
      rec.text = [r.type, n.label].join(' ').toLowerCase();
    }
    return el;
  }
  function carriedText(n, suffix) {
    const s = h('span', null);
    s.appendChild(h('b', null, n));
    s.appendChild(document.createTextNode(' carried'));
    s.title = plural(n, 'statement', 'statements') + ' carried' + (suffix ? ' ' + suffix : '');
    return s;
  }

  // ---- the selected row's detail, made on first selection ----
  function addMore(rec) {
    if (rec.more) return;
    rec.more = true;
    const r = rec.row;
    const n = nodes.get(r.id);
    const d = (n && n.data) || {};
    const dl = h('dl', 'more');
    const item = (term, value) => {
      if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return;
      dl.appendChild(h('dt', null, term));
      const dd = h('dd');
      if (Array.isArray(value)) {
        const ul = h('ul');
        for (const v of value) { const li = h('li'); li.appendChild(v instanceof Node ? v : h('span', 'mono', v)); ul.appendChild(li); }
        dd.appendChild(ul);
      } else if (value instanceof Node) dd.appendChild(value);
      else dd.textContent = String(value);
      dl.appendChild(dd);
    };
    const named = (id) => { const s = h('span'); s.appendChild(h('span', 'mono', short(id))); const l = label(id); if (l !== short(id)) s.appendChild(rich(h('span'), '  ' + l)); return s; };
    const src = (node) => node && node.source ? node.source.file + (node.source.line ? ':' + node.source.line : '') : '';
    if (r.type === 'statement') {
      item('Kind', d.kind);
      item('Milestone', d.milestone);
      item('Carrier', d.carrier ? [d.carrier].concat(ins(r.id, 'carries').map(short)).join(' → ') : '');
      item('Tests', (d.tests || []).map((t) => {
        const at = String(t).indexOf('::');
        const s = h('span');
        s.appendChild(h('span', 'mono file', at < 0 ? String(t) : String(t).slice(0, at)));
        if (at >= 0) { s.appendChild(document.createElement('br')); s.appendChild(document.createTextNode(String(t).slice(at + 2))); }
        return s;
      }));
      item('Constrains', outs(r.id, 'constrains').map(short));
      item('Difference', ins(r.id, 'deviates').map(named));
    } else if (r.type === 'deviation') {
      item('Class', [].concat(d.class || []).join(', '));
      item('Status', d.status);
      item('Source', src(n));
      item('Statements', outs(r.id, 'deviates').map(short).join('  '));
      item('Realized by', ins(r.id, 'realizes').map(short));
    } else if (r.type === 'module') {
      for (const t of tags[n.label] || []) {
        if (t.kind === 'support') { item('Supports', t.reason); continue; }
        const s = h('span');
        s.appendChild(h('span', 'mono', t.ids.join(' ')));
        s.appendChild(document.createElement('br'));
        s.appendChild(document.createTextNode(t.reason));
        item('Realizes', s);
      }
      item('Carries', outs(r.id, 'carries').map(short).join('  '));
      item('Imports', plural(outs(r.id, 'imports').length, 'module', 'modules') + ', imported by ' + ins(r.id, 'imports').length);
    } else if (r.type === 'package') {
      item('Source', src(n));
      item('Carries', outs(r.id, 'carries').map(short).join('  '));
    } else if (r.type === 'test' || r.type === 'check') {
      item('Proves', outs(r.id, 'proves').map(short).join('  '));
    } else if (r.type === 'port' || r.type === 'adapter') {
      item('Source', src(n));
      item(r.type === 'port' ? 'Adapters' : 'Implements', (r.type === 'port' ? ins(r.id, 'implements') : outs(r.id, 'implements')).map(short));
    }
    if (dl.childNodes.length) rec.el.appendChild(dl);
  }

  // ---- selection ----
  let selected = null;
  let marked = [];
  let linked = [];
  let cursor = -1;
  const selbar = document.getElementById('selbar');
  const selKind = document.getElementById('sel-kind');
  const selId = document.getElementById('sel-id');
  const selRel = document.getElementById('sel-rel');
  const prevBtn = document.getElementById('sel-prev');
  const nextBtn = document.getElementById('sel-next');
  const behavior = () => (reduced.matches ? 'auto' : 'smooth');
  const order = (a, b) => (a.side === b.side ? a.i - b.i : a.side === 'left' ? -1 : 1);

  function select(id, how) {
    for (const rec of marked) { rec.el.classList.remove('is-sel', 'is-rel'); rec.el.removeAttribute('aria-current'); }
    marked = [];
    linked = [];
    cursor = -1;
    const rec = id ? all.get(id) : null;
    selected = rec ? id : null;
    if (!rec) { selbar.hidden = true; return; }
    // a row the filter hides cannot be shown selected: a link to it clears the filter
    if (rec.el.classList.contains('is-hidden')) resetFilter();
    addMore(rec);
    rec.el.classList.add('is-sel');
    rec.el.setAttribute('aria-current', 'true');
    marked.push(rec);
    for (const x of view.related[id] || []) {
      const o = all.get(x);
      if (!o) continue;
      o.el.classList.add('is-rel');
      marked.push(o);
      linked.push(o);
    }
    linked.sort(order);
    selKind.textContent = kindName[rec.row.type] || rec.row.type;
    selId.textContent = /^(statement|deviation)$/.test(rec.row.type) ? view.keys[id] : short(id);
    selId.title = label(id);
    selRel.textContent = plural(linked.length, 'linked row', 'linked rows');
    prevBtn.disabled = nextBtn.disabled = linked.length === 0;
    selbar.hidden = false;
    const other = linked.find((o) => o.side !== rec.side && !o.el.classList.contains('is-hidden'));
    if (how === 'load') {
      rec.el.scrollIntoView({ block: 'center' });
      if (other && !narrow.matches) other.el.scrollIntoView({ block: 'center' });
    } else if (other) {
      other.el.scrollIntoView({ block: 'center', behavior: behavior() });
    }
  }
  function step(dir) {
    const shown = linked.filter((o) => !o.el.classList.contains('is-hidden'));
    if (!shown.length) return;
    cursor = (cursor + dir + shown.length) % shown.length;
    const o = shown[cursor];
    o.el.scrollIntoView({ block: 'center', behavior: behavior() });
    o.el.focus({ preventScroll: true });
  }
  function clear() {
    if (!selected) return;
    history.pushState(null, '', location.pathname + location.search);
    select(null);
  }
  const fromHash = (how) => select(idOfKey.get(decodeURIComponent(location.hash.slice(1))) || null, how);
  window.addEventListener('hashchange', () => fromHash('nav'));
  window.addEventListener('popstate', () => fromHash('nav'));
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));
  document.getElementById('sel-clear').addEventListener('click', clear);
  for (const side of ['left', 'right']) {
    cols[side].list.addEventListener('click', (ev) => {
      const a = ev.target.closest('a.row');
      if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
      if (selected && view.keys[selected] === a.dataset.key) { ev.preventDefault(); clear(); }
    });
  }

  // ---- filter ----
  const q = document.getElementById('q');
  const statButtons = Array.from(document.querySelectorAll('.stat'));
  let status = '';
  let pending = 0;
  const HEAD = /^(doc|section|group)$/;
  function filter() {
    pending = 0;
    const query = q.value.trim().toLowerCase();
    for (const side of ['left', 'right']) {
      const c = cols[side];
      const recs = c.recs;
      const st = side === 'left' ? status : '';
      const n = recs.length;
      const hit = new Array(n);
      const anc = new Array(n);
      const vis = new Array(n).fill(false);
      for (let i = 0; i < n; i++) {
        const r = recs[i].row;
        hit[i] = !query || recs[i].text.includes(query);
        anc[i] = !!query && r.parent >= 0 && (hit[r.parent] || anc[r.parent]);
        const statusOk = !st || (r.type === 'statement' && recs[i].status === st);
        const self = st && HEAD.test(r.type) ? false : statusOk && (hit[i] || anc[i]);
        vis[i] = self;
      }
      for (let i = n - 1; i >= 0; i--) {
        const p = recs[i].row.parent;
        if (vis[i] && p >= 0) vis[p] = true;
      }
      const counted = new Array(n).fill(0);
      for (let i = 0; i < n; i++) {
        if (!vis[i] || !COUNTED.test(recs[i].row.type)) continue;
        for (let p = recs[i].row.parent; p >= 0; p = recs[p].row.parent) counted[p]++;
      }
      let shown = 0;
      let leaves = 0;
      const unit = side === 'left' ? 'statement' : 'module';
      for (let i = 0; i < n; i++) {
        recs[i].el.classList.toggle('is-hidden', !vis[i]);
        if (recs[i].n) recs[i].n.textContent = query || st ? counted[i] + ' of ' + recs[i].total : String(recs[i].total);
        if (vis[i]) shown++;
        if (vis[i] && recs[i].row.type === unit) leaves++;
      }
      c.empty.hidden = shown > 0;
      c.meta.textContent = meta(side, query || st ? leaves : -1);
    }
  }
  function meta(side, shown) {
    const recs = cols[side].recs;
    const count = (t) => recs.filter((r) => r.row.type === t).length;
    if (side === 'left') {
      const s = count('statement');
      return shown >= 0 ? shown + ' of ' + plural(s, 'statement', 'statements') : plural(s, 'statement', 'statements') + ' · ' + plural(count('section'), 'section', 'sections') + ' · ' + plural(count('deviation'), 'logged difference', 'logged differences');
    }
    const m = count('module');
    return shown >= 0 ? shown + ' of ' + plural(m, 'module', 'modules') : plural(count('package'), 'package', 'packages') + ' · ' + plural(m, 'module', 'modules') + ' · ' + (count('port') + count('adapter')) + ' ports and adapters · ' + plural(count('test') + count('check'), 'proof', 'proofs');
  }
  function resetFilter() {
    q.value = '';
    status = '';
    for (const o of statButtons) o.setAttribute('aria-pressed', String(o.dataset.status === status));
    filter();
  }
  const schedule = () => { if (!pending) pending = requestAnimationFrame(filter); };
  q.addEventListener('input', schedule);
  for (const b of statButtons) {
    b.addEventListener('click', () => {
      status = b.dataset.status === status ? '' : b.dataset.status;
      for (const o of statButtons) o.setAttribute('aria-pressed', String(o.dataset.status === status));
      filter();
    });
  }

  // ---- keyboard ----
  document.addEventListener('keydown', (ev) => {
    const t = ev.target;
    const typing = t instanceof HTMLInputElement;
    if (ev.key === '/' && !typing && !ev.metaKey && !ev.ctrlKey) { ev.preventDefault(); q.focus(); q.select(); return; }
    if (ev.key === 'Escape') {
      if (typing && q.value) { q.value = ''; filter(); return; }
      if (selected) { ev.preventDefault(); const rec = all.get(selected); clear(); if (rec) rec.el.focus({ preventScroll: true }); }
      return;
    }
    if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && t instanceof HTMLAnchorElement && t.classList.contains('row')) {
      const side = t.closest('.col').id;
      const recs = cols[side].recs;
      let i = recs.findIndex((r) => r.el === t);
      const dir = ev.key === 'ArrowDown' ? 1 : -1;
      for (i += dir; i >= 0 && i < recs.length; i += dir) {
        const el = recs[i].el;
        if (el.tagName === 'A' && !el.classList.contains('is-hidden')) { ev.preventDefault(); el.focus(); break; }
      }
    }
  });

  filter();
  fromHash('load');
})();
`;
