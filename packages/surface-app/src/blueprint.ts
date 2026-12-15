// The Factory tab's Blueprint view, ported from Codex's atlas.js (`blueprint`, `plate`, `interactive`, `highlight`,
// `label`, `path`, `defLink`, `heading`) and guide.js (`blueprints`, `drawing`, `result`). It lives in the Factory tab,
// where the spec defines the blueprint (R-10), and links back to SPEC.md §5.3.
// Fixes made in the port: every tree gets the same drawing, laid out from its walkthrough (Codex drew the review tree
// and the city tree by hand and chose between them by command); a run's path is overlaid from its recorded path steps,
// and only runs on the loaded tree commit are offered; a city sketch is drawn only from a recorded tool call whose
// arguments hold a preset of exactly the expected shape (R-11), captioned with the call's own stand-in note and the
// preset's name, never the city the person asked for. The sketch uses token colours through classes; the preset's
// accent is used only as a fill attribute that is a six-digit hex colour, else the brand blue (a class) stands in.
// @anchor support: the Factory tab's Blueprint view: the drawn route, the run overlay, the inspector and the recorded sketch
import type { RunDetail, RunSummary, RunTotals, walkthrough } from '@glass-factory/surface';
import { RULE_TITLES } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { filePath, mapsPath, nodePath, runPath } from './router.ts';
import { runsQuery } from './state.ts';
import { el, errorState, factoryQuote, human, icon, it, link, loading, scopeOf, scriptLabel, txt, vec } from './ui.ts';
import type { Child } from './ui.ts';

export type Walk = ReturnType<typeof walkthrough>;
export type WalkEntry = Walk[number];
export type WalkStage = WalkEntry['stages'][number];
type WalkGate = WalkStage['gates'][number];

/** SPEC.md §5.3, the section that defines the blueprint: the Blueprint view links back to it (R-10). Checked against the graph by a test. */
export const BLUEPRINT_SECTION = 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint';

const enc = encodeURIComponent;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A curated rule link (RULE_TITLES, checked against the graphs), or nothing when the id is not curated. */
export const ruleLink = (id: string): HTMLAnchorElement | null =>
  Object.hasOwn(RULE_TITLES, id) ? link(`${id} · ${RULE_TITLES[id]}`, nodePath(`spec:statement:${id}`), 'text-link', 'book') : null;

/**
 * Curated rule links shown apart from the definition, as Related (L-23: chosen by hand and checked against the
 * graphs), or nothing when none of the ids is curated.
 */
export function relatedBlock(ids: readonly string[]): HTMLElement | null {
  const linked = ids.map(ruleLink).filter((r): r is HTMLAnchorElement => r !== null);
  if (!linked.length) return null;
  return el(
    'div',
    { class: 'teach-block related-block', role: 'group', 'aria-label': 'Related rules' },
    txt('micro', 'Related rule'),
    txt('small muted', 'Suggested reading, chosen by hand, not part of the definition.'),
    linked,
  );
}

/** The run a tree's views trace by default: the newest run waiting at a gate (the decision at hand), else the newest. */
export function defaultRun(runs: readonly RunSummary[]): string {
  const newest = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  return (newest.find((r) => r.status === 'waiting') ?? newest[0])?.id ?? '';
}

/** Codex's stageOf: a stage of the walkthrough by key. */
export const stageOf = (entry: WalkEntry | undefined, key: string): WalkStage | undefined => entry?.stages.find((s) => s.key === key);
/** Codex's runDefinition: the walkthrough entry of the automation a run started, else the tree's first. */
export const runDefinition = (walk: Walk, run?: Pick<RunSummary, 'automation'> | null): WalkEntry | undefined =>
  walk.find((w) => w.trigger.automation === run?.automation) ?? walk[0];

// ---------------------------------------------------------------------------------------------------------------
// The recorded sketch (R-11)

export interface Drawing {
  seq: number;
  name: string;
  river: string;
  accent: string;
  heights: number[][];
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const PRESET_KEYS = new Set(['id', 'name', 'river', 'accent', 'heights']);
/** At most this many rows and columns of blocks, and storeys per block: the sketch's plot holds no more. */
const ROWS = 4;
const COLS = 6;
const STOREYS = 16;
const HEX = /^#[0-9a-f]{6}$/i;

/** A preset of exactly the recorded shape: name, river, accent and heights (and its id); nothing else. */
function presetOf(v: unknown): Omit<Drawing, 'seq'> | null {
  if (!isObj(v) || Object.keys(v).some((k) => !PRESET_KEYS.has(k))) return null;
  const { name, river, accent, heights, id } = v;
  if (typeof name !== 'string' || typeof river !== 'string' || typeof accent !== 'string' || (id !== undefined && typeof id !== 'string')) return null;
  if (!name.trim() || name.length > 80 || river.length > 80 || accent.length > 80) return null;
  if (!Array.isArray(heights) || heights.length === 0 || heights.length > ROWS) return null;
  for (const row of heights) {
    if (!Array.isArray(row) || row.length === 0 || row.length > COLS) return null;
    if (!row.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= STOREYS)) return null;
  }
  return { name, river, accent, heights: (heights as number[][]).map((r) => [...r]) };
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

interface Recorded {
  drawing: Drawing;
  /** The call's own note, when it recorded one (the scripted stand-in says what it is). */
  note: string | null;
}

/** The newest tool card of the run whose arguments (or result) hold a preset of exactly the recorded shape. */
function recorded(detail: RunDetail): Recorded | null {
  for (const card of [...detail.tools].reverse()) {
    if (card.truncated) continue;
    for (const raw of [card.args, card.result]) {
      const doc = parse(raw);
      if (!isObj(doc)) continue;
      const preset = presetOf(doc.preset);
      if (!preset) continue;
      const note = typeof doc.note === 'string' && doc.note.trim() && doc.note.length <= 400 ? doc.note.trim() : null;
      return { drawing: { seq: card.seq, ...preset }, note };
    }
  }
  return null;
}

/** The sketch a run recorded: the preset of its newest tool call that carries one of exactly the recorded shape. */
export function drawingFrom(detail: RunDetail): Drawing | null {
  return recorded(detail)?.drawing ?? null;
}

/** Codex's drawing: an isometric block of the preset's heights beside its river, coloured from tokens (style sheets). */
export function drawing(d: Pick<Drawing, 'name' | 'river' | 'accent' | 'heights'>): SVGSVGElement {
  const svg = vec('svg', { class: 'city-art', viewBox: '0 0 320 236', role: 'img', 'aria-label': `Sketch of the ${d.name} preset on the ${d.river}` });
  const accent = HEX.test(d.accent) ? d.accent : null;
  const point = (x: number, y: number, z = 0): [number, number] => [160 + (x - y) * 24, 85 + (x + y) * 12 - z];
  const at = (p: [number, number]) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
  /** A face in a token class, or in the accent: as a fill attribute when it is a hex colour, else the brand class. */
  const face = (cls: string, peak: boolean, ...points: [number, number, number?][]) => {
    const attrs: Record<string, string> = { points: points.map(([x, y, z]) => at(point(x, y, z))).join(' ') };
    if (peak && accent) attrs.fill = accent;
    else attrs.class = peak ? 'city-accent' : cls;
    svg.append(vec('polygon', attrs));
  };
  const tile = (x: number, y: number, w: number, h: number, z: number, cls: string, peak = false) =>
    face(cls, peak, [x, y, z], [x + w, y, z], [x + w, y + h, z], [x, y + h, z]);
  tile(0, 0, 6, 6, 0, 'city-ground');
  tile(0, 2, 6, 2, 0, 'city-river');
  for (const x of [1, 4.5]) {
    tile(x, 2, 0.48, 2, 1, 'city-bridge');
    tile(x, 2, 0.48, 2, 4, 'city-bridge-top');
  }
  const peak = Math.max(...d.heights.flat());
  d.heights.forEach((row, i) =>
    row.forEach((level, j) => {
      const x = j + 0.1;
      const y = i + (i < 2 ? 0.1 : 2.1);
      const w = 0.8;
      const h = level * 7;
      tile(x, y, w, w, 0, level ? 'city-plot' : 'city-garden');
      if (!level) {
        for (const [u, v] of [[0.2, 0.2], [0.6, 0.5]] as const) {
          const [cx, cy] = point(x + u, y + v, 6);
          svg.append(vec('ellipse', { class: 'city-tree', cx: cx.toFixed(1), cy: cy.toFixed(1), rx: 5, ry: 8 }));
        }
        return;
      }
      const top = level === peak;
      face('city-side', top, [x + w, y], [x + w, y + w], [x + w, y + w, h], [x + w, y, h]);
      face('city-front', top, [x, y + w], [x + w, y + w], [x + w, y + w, h], [x, y + w, h]);
      tile(x, y, w, w, h, 'city-roof', top);
      for (let z = 3; z < h; z += 7)
        for (let k = 0.13; k < 0.8; k += 0.24) {
          const [cx, cy] = point(x + k, y + w, z);
          svg.append(vec('rect', { class: top ? 'city-window-lit' : 'city-window', x: cx.toFixed(1), y: cy.toFixed(1), width: 2.5, height: 3 }));
        }
      if (top) {
        // The mast is a thin bar, so the accent stays a fill.
        const [cx, cy] = point(x + 0.4, y + 0.4, h);
        const mast: Record<string, string | number> = { x: (cx - 1).toFixed(1), y: (cy - 18).toFixed(1), width: 2, height: 18 };
        if (accent) mast.fill = accent;
        else mast.class = 'city-accent';
        svg.append(vec('rect', mast));
      }
    }),
  );
  return svg;
}

/** Codex's result: the recorded sketch with its caption, from the recorded call alone. It always carries the not-spec label (R-11). */
export function result(run: RunSummary, rec: Recorded): HTMLElement {
  const d = rec.drawing;
  return el(
    'figure',
    { class: 'panel city-result', 'aria-label': `Recorded sketch · ${d.name}` },
    drawing(d),
    el(
      'figcaption',
      { class: 'read-copy' },
      txt('micro', 'Recorded tool call'),
      el('h2', {}, `${d.name} · ${d.river}`),
      rec.note && el('p', {}, rec.note),
      el('p', { class: 'small muted' }, `Drawn from the ${d.name} preset recorded in event ${d.seq}. Building heights are illustrative.`, ' ', scriptLabel()),
      link(`Event ${d.seq} · the recorded call`, runPath(run.id, d.seq), 'text-link', 'runs'),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The drawn blueprint

/** Codex's heading: the plate's title and its line of explanation. */
const heading = (a: string, b: Child, extra?: Child) => it('plate-heading', it('', el('h2', {}, a), el('p', {}, b)), extra);
/** Codex's label: a text in the drawing. */
const label = (x: number, y: number, t: string, c = 'svg-label', anchor = 'middle') => vec('text', { x, y, class: c, 'text-anchor': anchor }, t);
/** Codex's path: a stroked line in the drawing. */
const path = (d: string, cls = 'wire') => vec('path', { d, class: cls, fill: 'none' });

/**
 * Codex's plate: the drawing's ground, a faint grid in a token colour, and registration marks at its corners. It is
 * drawn at its natural size (width and height equal the viewBox), so a wide tree scrolls in the plate and its text keeps its size.
 */
function plate(w: number, h: number, description: string): SVGSVGElement {
  const svg = vec('svg', { viewBox: `0 0 ${w} ${h}`, width: w, height: h, class: 'drawing', role: 'group', 'aria-label': description });
  const grid = `blueprint-grid-${Math.random().toString(36).slice(2, 8)}`;
  svg.append(
    vec('defs', {}, vec('pattern', { id: grid, width: 24, height: 24, patternUnits: 'userSpaceOnUse' }, vec('path', { d: 'M24 0H0V24', class: 'plate-grid', fill: 'none' }))),
    vec('rect', { width: w, height: h, fill: `url(#${grid})` }),
  );
  for (const [x, y] of [[12, 12], [w - 12, 12], [12, h - 12], [w - 12, h - 12]] as const) svg.append(path(`M${x - 4} ${y}h8M${x} ${y - 4}v8`, 'registration'));
  return svg;
}

/** Codex's interactive: a point of the drawing as a button that opens it in the inspector. */
function interactive(node: SVGGElement, key: string, name: string, choose: (key: string) => void): SVGGElement {
  node.setAttribute('role', 'button');
  node.setAttribute('tabindex', '0');
  node.setAttribute('aria-label', name);
  node.dataset.key = key;
  node.append(vec('title', {}, name));
  node.addEventListener('click', () => choose(key));
  node.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      choose(key);
    }
  });
  return node;
}

/** Codex's highlight: the chosen point is pressed, the others not. */
function highlight(svg: SVGSVGElement, key: string): void {
  for (const n of svg.querySelectorAll<SVGElement>('[data-key]')) n.setAttribute('aria-pressed', String(n.dataset.key === key));
}

/** Codex's defLink: a line of factory.yaml in the Source view (the walkthrough's line, never a text search). */
const defLink = (tree: string, line: number | null): HTMLElement =>
  line === null ? txt('small muted', 'No line recorded in factory.yaml.') : link(`factory.yaml · line ${line}`, filePath(tree, 'factory.yaml', line), 'text-link', 'file');

interface Point {
  key: string;
  kind: 'start' | 'stage' | 'gate' | 'end';
  name: string;
  stage?: WalkStage;
  gate?: WalkGate;
}
interface Route {
  /** The stage the route leaves (`null` for the start edge), and the points it joins (`to` is -1 when the drawing has no point for its target). */
  stage: string | null;
  from: number;
  to: number;
  toKey: string;
  when: string | null;
  line: number | null;
}

/** Start, then each stage in declared order followed by its gates, then End. */
function pointsOf(entry: WalkEntry): Point[] {
  const out: Point[] = [{ key: 'start', kind: 'start', name: 'Start' }];
  for (const s of entry.stages) {
    out.push({ key: `stage:${s.key}`, kind: 'stage', name: s.label, stage: s });
    for (const g of s.gates) out.push({ key: `gate:${s.key}:${g.name}`, kind: 'gate', name: g.name, stage: s, gate: g });
  }
  out.push({ key: 'end', kind: 'end', name: 'End' });
  return out;
}

/**
 * The start edge, then every stage's routes in declared order; a route leaves after the stage's last gate. Every declared
 * route is kept: one whose target is neither End nor a stage of this scope (a nested scope, drawn flat) has `to` -1.
 */
function routesOf(entry: WalkEntry, points: Point[]): Route[] {
  const index = (key: string) => points.findIndex((p) => p.key === key);
  const target = (to: string) => (to === 'end' ? points.length - 1 : index(`stage:${to}`));
  const out: Route[] = [];
  const first = target(entry.start);
  if (first >= 0) out.push({ stage: null, from: 0, to: first, toKey: entry.start, when: null, line: null });
  for (const s of entry.stages) {
    const last = s.gates.length ? index(`gate:${s.key}:${s.gates.at(-1)!.name}`) : index(`stage:${s.key}`);
    for (const r of s.to) out.push({ stage: s.key, from: last, to: target(r.to), toKey: r.to, when: r.when, line: r.line });
  }
  return out;
}

const nameOf = (entry: WalkEntry, key: string | null): string => (key === null ? 'Start' : key === 'end' ? 'End' : (stageOf(entry, key)?.label ?? key));
const routeText = (entry: WalkEntry, r: Route): string => `${nameOf(entry, r.stage)} → ${nameOf(entry, r.toKey)}${r.when ? ` · if ${r.when}` : ''}`;
const routeTitle = (r: Route): string => `${r.stage ?? 'Start'} → ${r.toKey}${r.when ? `: if ${r.when}` : ''}`;
/** A `when` text short enough for the drawing: its last words, after an ellipsis. The full text is in the title and the list. */
function shortWhen(when: string, max = 18): string {
  if (when.length <= max) return when;
  const words = when.split(/\s+/);
  let out = '';
  for (let i = words.length - 1; i >= 0; i--) {
    const next = out ? `${words[i]} ${out}` : words[i]!;
    if (next.length > max - 1) break;
    out = next;
  }
  return `…${out || when.slice(-(max - 1))}`;
}

/**
 * Each route above or below the line gets a lane, so spans that overlap never share one. The first route to the next
 * point runs straight; a second route between the same two points bends to a lane like any other.
 */
function lanes(routes: Route[]): Map<Route, number> {
  const out = new Map<Route, number>();
  const placed: { lo: number; hi: number; lane: number; up: boolean }[] = [];
  const span = (r: Route) => Math.abs(r.to - r.from);
  const straight = new Set<number>();
  const bent = routes.filter((x) => {
    if (x.to !== x.from + 1 || straight.has(x.from)) return true;
    straight.add(x.from);
    return false;
  });
  for (const r of bent.sort((a, b) => span(a) - span(b))) {
    const lo = Math.min(r.from, r.to);
    const hi = Math.max(r.from, r.to);
    const up = r.to > r.from;
    const lane = 1 + Math.max(0, ...placed.filter((p) => p.up === up && p.lo < hi && lo < p.hi).map((p) => p.lane));
    placed.push({ lo, hi, lane, up });
    out.set(r, lane);
  }
  return out;
}

interface Visit {
  seq: number;
}
/** The points a run's recorded path visited, each with the seq of its first event there, and the routes it took. */
function visitsOf(points: Point[], d: RunDetail): { seen: Map<string, Visit>; steps: string[] } {
  const seen = new Map<string, Visit>();
  const steps: string[] = [];
  let stage: string | null = null;
  for (const p of d.path) {
    let key: string | undefined;
    if (p.kind === 'request') key = 'start';
    else if (p.kind === 'stage') {
      stage = p.key;
      key = `stage:${p.key}`;
    } else if (p.kind === 'gate') key = points.find((x) => x.key === `gate:${stage}:${p.key}`)?.key ?? points.find((x) => x.kind === 'gate' && x.gate?.name === p.key)?.key;
    else if (p.kind === 'end' && p.key === 'end') key = 'end';
    if (!key || !points.some((x) => x.key === key)) continue;
    if (!seen.has(key)) seen.set(key, { seq: p.seq });
    steps.push(key);
  }
  return { seen, steps };
}

interface Plate {
  svg: SVGSVGElement;
  routes: Route[];
}

/** Codex's blueprint, for any tree: the points along one line, each route a wire with its `when` text, the run's path in the teal tint. */
function drawBlueprint(tree: string, entry: WalkEntry, points: Point[], run: { detail: RunDetail; visits: ReturnType<typeof visitsOf> } | null, choose: (key: string) => void, narrow: boolean): Plate {
  const routes = routesOf(entry, points);
  const drawable = routes.filter((r) => r.to >= 0);
  const lane = lanes(drawable);
  const above = Math.max(0, ...drawable.filter((r) => r.to > r.from && lane.has(r)).map((r) => lane.get(r)!));
  const below = Math.max(0, ...drawable.filter((r) => r.to <= r.from && lane.has(r)).map((r) => lane.get(r)!));
  const n = points.length;
  // Along the main axis: x when wide, y when narrow. Across it, routes that skip a point bend away in lanes.
  const step = narrow ? 92 : 190;
  const lead = narrow ? 64 : 70;
  const laneGap = narrow ? 22 : 30;
  const base = narrow ? 62 : 70 + (above ? above * laneGap + 40 : 0);
  const w = narrow ? 340 + Math.max(0, above + below - 2) * laneGap : lead * 2 + (n - 1) * step;
  const h = narrow ? lead * 2 + (n - 1) * step : base + 116 + below * 26 + (below ? 20 : 0);
  const along = (i: number) => lead + i * step;
  const svg = plate(w, h, `Blueprint of ${tree}, automation ${entry.trigger.automation}. Select a stage or gate to inspect it.`);
  if (narrow) svg.classList.add('narrow');
  const across = narrow ? 60 : base;
  const pos = (i: number): [number, number] => (narrow ? [across, along(i)] : [along(i), across]);

  /**
   * The path of a route: straight to the next point, else bent out to its lane (forward on one side, back on the other).
   * `max` is how many characters of its `when` fit where its label sits.
   */
  const routePath = (r: Route): { d: string; at: [number, number]; anchor: string; max: number } => {
    const [x1, y1] = pos(r.from);
    const [x2, y2] = pos(r.to);
    const k = lane.get(r);
    if (k === undefined) {
      if (narrow) return { d: `M${x1} ${y1 + 36}V${y2 - 36}M${x2 - 5} ${y2 - 42}l5 6 5-6`, at: [x1 + 12, (y1 + y2) / 2 + 4], anchor: 'start', max: 16 };
      // The label starts past the leaving point's halo (r 34) and stops short of the next one's: 13px mono is about 8px a character.
      return { d: `M${x1 + 36} ${y1}H${x2 - 36}M${x2 - 42} ${y2 - 5}l6 5-6 5`, at: [x1 + 40, y1 - 12], anchor: 'start', max: Math.floor((step - 40 - 36) / 8) };
    }
    const forward = r.to > r.from;
    if (narrow) {
      // Forward routes bend right of the names; back routes further right still.
      // A bend leaves under the point's kind and arrives over the next point's name, so it never strikes a label.
      const x = w - 24 - (forward ? k - 1 : above + k - 1) * laneGap;
      const dir = forward ? 1 : -1;
      const from = y1 + 30 * dir;
      const to = y2 - 30 * dir;
      return {
        d: `M${x1 + 24} ${from}H${x - 9}Q${x} ${from} ${x} ${from + 9 * dir}V${to - 9 * dir}Q${x} ${to} ${x - 9} ${to}H${x2 + 30}M${x2 + 36} ${to - 5}l-6 5 6 5`,
        at: [x - 10, from + 20 * dir],
        anchor: 'end',
        max: 16,
      };
    }
    if (forward) {
      const y = base - 60 - (k - 1) * laneGap;
      return { d: `M${x1} ${y1 - 30}V${y + 9}Q${x1} ${y} ${x1 + 9} ${y}H${x2 - 9}Q${x2} ${y} ${x2} ${y + 9}V${y2 - 36}M${x2 - 5} ${y2 - 42}l5 6 5-6`, at: [(x1 + x2) / 2, y - 8], anchor: 'middle', max: 17 };
    }
    // Back routes run under the labels and the gate brackets.
    const y = base + 114 + (k - 1) * 26;
    return { d: `M${x1} ${y1 + 88}V${y - 9}Q${x1} ${y} ${x1 - 9} ${y}H${x2 + 9}Q${x2} ${y} ${x2} ${y - 9}V${y2 + 92}M${x2 - 5} ${y2 + 98}l5-6 5 6`, at: [(x1 + x2) / 2, y + 16], anchor: 'middle', max: 17 };
  };
  /** The wire from a stage to its gate, and between its gates: the gates sit inside the stage. */
  const innerPath = (a: number, b: number): string => {
    const [x1, y1] = pos(a);
    const [x2, y2] = pos(b);
    return narrow ? `M${x1} ${y1 + 36}V${y2 - 34}` : `M${x1 + 36} ${y1}H${x2 - 34}`;
  };

  // The wires between each pair of points. Every route keeps its own wire; two routes may join the same pair.
  const paths = new Map<string, string[]>();
  const join = (key: string, d: string) => paths.set(key, [...(paths.get(key) ?? []), d]);
  points.forEach((p, i) => {
    const next = points[i + 1];
    if (p.kind !== 'end' && next?.kind === 'gate' && next.stage === p.stage) {
      const d = innerPath(i, i + 1);
      svg.append(path(d, 'wire inner'));
      join(`${p.key}>${next.key}`, d);
    }
  });
  for (const r of drawable) {
    const { d, at, anchor, max } = routePath(r);
    join(`${r.stage === null ? 'start' : `stage:${r.stage}`}>${r.to === points.length - 1 ? 'end' : `stage:${r.toKey}`}`, d);
    svg.append(
      vec(
        'g',
        { class: 'route' },
        vec('title', {}, routeTitle(r)),
        path(d),
        r.when && label(at[0], at[1], shortWhen(r.when, max), 'edge-label', anchor),
      ),
    );
  }
  // A gate's bracket: the stage it sits inside.
  if (!narrow)
    for (const s of entry.stages) {
      if (!s.gates.length) continue;
      const a = points.findIndex((p) => p.key === `stage:${s.key}`);
      const b = a + s.gates.length;
      const [x1] = pos(a);
      const [x2] = pos(b);
      svg.append(path(`M${x1} ${base + 90}v9H${x2}v-9`, 'scope-bracket'));
    }

  // The run's path: each step it took between two points, over the declared wire. The path names points, not routes,
  // so a step between two points that several routes join is not pinned to one of them (the points stay marked).
  if (run) {
    const { steps } = run.visits;
    for (let i = 1; i < steps.length; i++) {
      const from = steps[i - 1]!;
      const to = steps[i]!;
      const fromStage = points.find((p) => p.key === from)?.stage;
      const wires = paths.get(`${from}>${to}`) ?? (fromStage ? paths.get(`stage:${fromStage.key}>${to}`) : undefined);
      if (wires?.length === 1) svg.append(path(wires[0]!, 'observed'));
    }
  }

  const kinds: Record<Point['kind'], string> = { start: 'Entry', stage: 'Stage', gate: 'Human gate', end: 'Exit' };
  points.forEach((p, i) => {
    const [x, y] = pos(i);
    const visit = run?.visits.seen.get(p.key);
    const node = vec('g', { class: `diagram-node ${p.kind}${visit ? ' visited' : ''}`, transform: `translate(${x} ${y})` });
    node.append(vec('rect', { x: -36, y: -36, width: narrow ? 220 : 72, height: narrow ? 72 : 120, fill: 'transparent' }));
    node.append(vec('circle', { r: 34, class: 'node-halo' }));
    if (p.kind === 'gate') node.append(path('M0 -27 27 0 0 27 -27 0Z', 'gate-glyph'), path('M-4 -7V7M4 -7V7', 'glyph-line'));
    else if (p.kind === 'start' || p.kind === 'end')
      node.append(vec('circle', { r: 17, class: 'endpoint' }), p.kind === 'end' ? vec('circle', { r: 8, class: 'end-core' }) : path('m-3 -6 9 6-9 6Z', 'start-core'));
    else
      node.append(
        path('m-21 -12 23-9 20 10-23 10Z', 'stage-top'),
        path('m-21 -5 20 10 23-9v8l-23 9-20-10Z', 'stage-mid'),
        path('m-21 7 20 10 23-9v5l-23 9-20-10Z', 'stage-low'),
      );
    const dx = narrow ? 48 : 0;
    const anchor = narrow ? 'start' : 'middle';
    const kind = visit ? `${kinds[p.kind]} · #${visit.seq}` : kinds[p.kind];
    node.append(label(dx, narrow ? -1 : 57, shortName(p.name, narrow ? 20 : 22), 'node-name', anchor), label(dx, narrow ? 18 : 78, kind, 'node-kind', anchor));
    svg.append(interactive(node, p.key, `${p.name} · ${kind}`, choose));
  });
  return { svg, routes };
}

const shortName = (name: string, max: number): string => (name.length <= max ? name : `${name.slice(0, max - 1)}…`);

/** The inspector's account of one point: what it is, its definition, the related rule, and the run's event there. */
function inspectPoint(tree: string, entry: WalkEntry, p: Point, routes: Route[], run: { detail: RunDetail; visits: ReturnType<typeof visitsOf> } | null): Child[] {
  const visit = run?.visits.seen.get(p.key);
  const types: Record<Point['kind'], [string, 'flow' | 'gate' | 'stack' | 'check']> = {
    start: ['Scope entry', 'flow'],
    stage: ['Worker stage', 'stack'],
    gate: ['Human gate', 'gate'],
    end: ['Scope exit', 'check'],
  };
  const [type, glyph] = types[p.kind];
  const leaving = p.kind === 'start' ? routes.filter((r) => r.stage === null) : pointIsLast(p, entry) ? routes.filter((r) => r.stage === p.stage?.key) : [];
  const ending = routes.filter((r) => r.toKey === 'end');
  const s = p.stage;
  let body: Child[];
  let file: Child;
  let rules: string[] = [];
  switch (p.kind) {
    case 'start':
      body = [el('p', {}, `A run of the ${entry.trigger.automation} automation enters the blueprint at ${nameOf(entry, entry.start)}.`)];
      file = link('factory.yaml', filePath(tree, 'factory.yaml'), 'text-link', 'file');
      break;
    case 'stage':
      body = [el('p', {}, s!.prompt || 'This stage has no prompt.'), txt('small muted', el('code', {}, s!.key), ` · worker ${s!.worker || 'not named'}`)];
      file = defLink(tree, s!.line);
      rules = ['S-082'];
      break;
    case 'gate':
      body = [
        el('p', {}, `Work pauses inside ${s!.label} until a person gives an answer that satisfies the gate.`),
        factoryQuote(p.gate!.prompt),
        p.gate!.alternatives.length > 0 && txt('small muted', `Answers: ${p.gate!.alternatives.join(' · ')}`),
      ];
      file = defLink(tree, p.gate!.line);
      rules = ['S-079', 'S-081'];
      break;
    case 'end':
      body = [el('p', {}, ending.length ? 'The scope ends when a route reaches here.' : 'No declared route reaches the end.')];
      file = link('factory.yaml', filePath(tree, 'factory.yaml'), 'text-link', 'file');
      rules = ['S-080'];
      break;
  }
  const shown = p.kind === 'end' ? ending : leaving;
  return [
    txt('inspector-type', icon(glyph, 15), type),
    el('h3', {}, p.name),
    ...body,
    shown.length > 0 &&
      el(
        'ul',
        { class: 'inspector-routes', 'aria-label': p.kind === 'end' ? 'Routes that end the scope' : 'Routes from here' },
        shown.map((r) => el('li', {}, routeText(entry, r), r.line !== null && [' · ', link(`line ${r.line}`, filePath(tree, 'factory.yaml', r.line), 'quiet-link')])),
      ),
    it('teach-block', txt('micro', 'Factory definition'), file),
    relatedBlock(rules),
    run &&
      (visit
        ? link(`Inspect event ${visit.seq}`, runPath(run.detail.summary.id, visit.seq), 'button', 'runs')
        : txt('muted small', 'This point has no recorded event in the selected run.')),
  ];
}

/** A stage's routes leave after its last gate, so they belong to that gate (or to the stage when it has none). */
function pointIsLast(p: Point, entry: WalkEntry): boolean {
  const s = stageOf(entry, p.stage?.key ?? '');
  if (!s) return false;
  return s.gates.length ? p.kind === 'gate' && p.gate?.name === s.gates.at(-1)!.name : p.kind === 'stage';
}

// ---------------------------------------------------------------------------------------------------------------
// The view

/** Narrow screens draw the route top to bottom (Codex's mobile plate), so its text keeps its size. */
const NARROW = '(max-width: 760px)';
const narrowQuery = (): MediaQueryList | null => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(NARROW) : null);

/**
 * Codex's blueprints: the tree's blueprint with a run traced over it. `run` comes from `?run=` (empty for Definition
 * only); without it, the newest run of the tree waiting at a gate (else the newest) is traced, as Codex's page did. A run on another tree commit is never
 * offered or drawn. Choosing a run (or Definition only) replaces the URL's query and redraws in place.
 */
export function blueprintView(ctx: AppContext, tree: string, run?: string): HTMLElement {
  const root = it('blueprint-view', loading('Reading the blueprint…'));
  const scope = scopeOf(root);
  const walkRead = ctx.api.get<Walk>(`/api/factory/${enc(tree)}/walkthrough`);
  const runsRead = ctx.api.get<{ runs: RunSummary[]; totals: RunTotals }>(runsQuery({ tree })).then(
    (r) => r.runs.filter((s) => s.tree === tree && !s.historical),
    () => [] as RunSummary[],
  );
  const load = () => {
    root.replaceChildren(loading('Reading the blueprint…'));
    walkRead.then(
      (walk) => scope.alive() && draw(walk),
      (e: unknown) => scope.alive() && root.replaceChildren(errorState(messageOf(e), () => root.replaceWith(blueprintView(ctx, tree, run)))),
    );
  };

  function draw(walk: Walk): void {
    if (!walk.length) {
      root.replaceChildren(it('empty', el('h2', {}, 'This tree has no automation to draw.'), el('p', {}, 'A blueprint is drawn for each automation the tree declares.')));
      return;
    }
    const select = el('select', { 'aria-label': 'Trace run', disabled: true }, el('option', { value: '' }, 'Definition only'));
    const status = el('span', {}, 'Factory definition');
    const foot = it('plate-foot', txt('inline-icon', icon('runs', 15), status));
    const strip = it('plate-strip');
    const svgSlot = it('plate-svg');
    const legend = it('plate-legend');
    const inspector = el('aside', { class: 'inspector', 'aria-label': 'Blueprint point' });
    const lists = it('blueprint-lists');
    const figure = it('blueprint-result');
    const notice = it('blueprint-notice');
    let current: { detail: RunDetail; visits: ReturnType<typeof visitsOf> } | null = null;
    // null until the runs are read: no run in the URL means the newest one.
    let chosen: string | null = run ?? null;
    let selectedKey: string | null = null;
    let detailReads = 0;

    const entryNow = () => runDefinition(walk, current?.detail.summary) ?? walk[0]!;

    const paint = () => {
      const entry = entryNow();
      const points = pointsOf(entry);
      const narrow = narrowQuery()?.matches ?? false;
      const choose = (key: string) => {
        selectedKey = key;
        highlight(drawn.svg, key);
        const p = points.find((x) => x.key === key);
        if (p) inspector.replaceChildren(...flat(inspectPoint(tree, entry, p, drawn.routes, current)));
      };
      const drawn = drawBlueprint(tree, entry, points, current, choose, narrow);
      strip.replaceChildren(txt('plate-tag', icon('flow', 15), 'Blueprint'), txt('plate-id', `${tree} / ${entry.trigger.automation}`));
      svgSlot.replaceChildren(drawn.svg);
      legend.replaceChildren(
        ...flat([
          entry.stages.some((x) => x.gates.length > 0) && txt('', icon('gate', 14), 'Human gate inside its stage'),
          txt('', 'Blue · declared route'),
          current && txt('observed-key', 'Teal · recorded path'),
        ]),
      );
      lists.replaceChildren(
        ...flat([
          el('h3', { id: 'declared-routes' }, 'Declared routes'),
          el(
            'ol',
            { class: 'route-list', 'aria-label': 'Declared routes' },
            drawn.routes.map((r) =>
              el(
                'li',
                {},
                routeText(entry, r),
                r.line !== null && [' · ', link(`Line ${r.line}`, filePath(tree, 'factory.yaml', r.line), 'quiet-link')],
                r.to < 0 && ' · not in the drawing',
              ),
            ),
          ),
          current && [
            el('h3', {}, 'Recorded path'),
            el(
              'ol',
              { class: 'route-list', 'aria-label': 'Recorded path' },
              current.detail.path.map((p) => el('li', {}, `${p.label} · `, link(`Event ${p.seq}`, runPath(current!.detail.summary.id, p.seq), 'quiet-link'))),
            ),
          ],
        ]),
      );
      const visits = current?.visits;
      const fallback = points.find((p) => p.kind === 'gate' && visits?.seen.has(p.key)) ?? points.find((p) => p.kind === 'gate') ?? points.find((p) => p.key === `stage:${entry.start}`) ?? points[0]!;
      choose(selectedKey && points.some((p) => p.key === selectedKey) ? selectedKey : fallback.key);
      const s = current?.detail.summary;
      status.textContent = !s ? 'Factory definition' : s.status === 'waiting' ? `Run ${s.id} is waiting for a decision` : `Run ${s.id} · ${s.status}`;
      foot.replaceChildren(
        ...flat([
          txt('inline-icon', icon('runs', 15), status),
          s?.scripted && txt('small muted', 'Scripted run · ', scriptLabel()),
          s && link('View run', runPath(s.id), 'quiet-link'),
        ]),
      );
      const rec = current ? recorded(current.detail) : null;
      figure.replaceChildren(...(rec && current ? [result(current.detail.summary, rec)] : []));
    };

    const showRun = (id: string) => {
      const mine = ++detailReads;
      notice.replaceChildren();
      if (!id) {
        current = null;
        paint();
        return;
      }
      ctx.api.get<RunDetail>(`/api/runs/${enc(id)}`).then(
        (d) => {
          if (mine !== detailReads || !scope.alive()) return;
          if (d.summary.historical || d.summary.tree !== tree) {
            current = null;
            notice.replaceChildren(el('p', { class: 'historical-notice' }, `Run ${d.summary.id} was recorded on an earlier tree revision or another tree, so only the definition is drawn.`));
          } else {
            const entry = runDefinition(walk, d.summary) ?? walk[0]!;
            current = { detail: d, visits: visitsOf(pointsOf(entry), d) };
          }
          paint();
        },
        (e: unknown) => {
          if (mine !== detailReads || !scope.alive()) return;
          current = null;
          notice.replaceChildren(el('p', { class: 'form-error' }, messageOf(e)));
          paint();
        },
      );
    };

    select.addEventListener('change', () => {
      chosen = select.value;
      history.replaceState(history.state, '', `/factory/${enc(tree)}/blueprint?run=${enc(chosen)}`);
      showRun(chosen);
    });
    void runsRead.then((runs) => {
      if (!scope.alive()) return;
      select.append(...runs.map((r) => el('option', { value: r.id }, `${r.id} · ${human(ctx.state.people, r.request) || r.automation}`)));
      if (chosen === null) {
        // The newest run waiting at a gate (the decision at hand, as Codex's demo opened on), else the newest run.
        chosen = defaultRun(runs);
        if (chosen) showRun(chosen);
      }
      select.value = runs.some((r) => r.id === chosen) ? chosen : '';
      select.disabled = runs.length === 0;
    });

    root.replaceChildren(
      notice,
      it(
        'map-grid',
        el(
          'section',
          { class: 'plate', 'aria-label': 'Blueprint' },
          heading(
            'Blueprint',
            ['The route declared in ', el('code', {}, `${tree} / factory.yaml`), '. Select a point to read its definition.'],
            link('5.3 Blueprint in the spec', mapsPath({ node: BLUEPRINT_SECTION, tree }), 'text-link', 'book'),
          ),
          el('label', { class: 'blueprint-run' }, 'Trace run', select),
          it('navy-plate', strip, svgSlot, legend),
          foot,
        ),
        inspector,
      ),
      figure,
      el('section', { class: 'panel blueprint-text', 'aria-labelledby': 'declared-routes' }, lists),
    );
    paint();
    if (chosen) showRun(chosen);
    const media = narrowQuery();
    if (media) {
      const redraw = () => scope.alive() && paint();
      media.addEventListener('change', redraw);
      scope.hold(() => media.removeEventListener('change', redraw));
    }
  }

  load();
  return root;
}

/** Children without the ones a condition left out (replaceChildren takes no `false`). */
function flat(xs: Child[]): (Node | string)[] {
  const out: (Node | string)[] = [];
  for (const x of xs) {
    if (x === null || x === undefined || x === false) continue;
    if (Array.isArray(x)) out.push(...flat(x as Child[]));
    else out.push(typeof x === 'number' ? String(x) : (x as Node | string));
  }
  return out;
}

