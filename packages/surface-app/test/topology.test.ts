// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAP_TYPE, textWidth } from '../src/map-type.ts';
import { columnsFor, mapLayout, packageImports, wrap } from '../src/topology.ts';
import type { Box, MapLayout } from '../src/topology.ts';
import { GRAPHS, RUNTIME, SPEC } from './graphs.ts';

const SIDES = ['spec', 'app'] as const;
/** Pane widths the browser gives a map: 340 on a 390 phone, 452 each at 1024, 595 each at 1440, 650 at 720; and between. */
const PANES = [340, 350, 452, 470, 595, 640, 650, 700] as const;

const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

type Point = { x: number; y: number };
/** The points a drawn wire passes through, one per px along each of its segments, read from its `d`. */
function trail(d: string): Point[] {
  const corners = [...d.matchAll(/(-?\d+(?:\.\d+)?)[ ,](-?\d+(?:\.\d+)?)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
  const out: Point[] = [];
  for (let i = 1; i < corners.length; i++) {
    const a = corners[i - 1]!;
    const b = corners[i]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y)));
    for (let k = 0; k <= steps; k++) out.push({ x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps });
  }
  return out;
}
const within = (p: Point, b: Box): boolean => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;

/**
 * What the reader would see wrong in a drawn map: a wire through a node that is not one of its ends, a wire through
 * another relation's label, or a label not on its own wire (its box does not touch it).
 */
function faults(layout: MapLayout): string[] {
  const out: string[] = [];
  const title = new Map(layout.nodes.map((n) => [n.id, n.label]));
  const named = (e: MapLayout['edges'][number]) => `${title.get(e.from)} → ${title.get(e.to)}`;
  const trails = layout.edges.map((e) => trail(e.path));
  layout.edges.forEach((e, i) => {
    const pts = trails[i]!;
    for (const n of layout.nodes) {
      if (n.id === e.from || n.id === e.to) continue;
      if (pts.some((p) => within(p, n.box))) out.push(`wire ${named(e)} crosses node ${n.label}`);
    }
    layout.edges.forEach((f, j) => {
      if (j !== i && pts.some((p) => within(p, f.box))) out.push(`wire ${named(e)} crosses label of ${named(f)}`);
    });
    const near = pts.some((p) => p.x >= e.box.x - 2 && p.x <= e.box.x + e.box.w + 2 && p.y >= e.box.y - 2 && p.y <= e.box.y + e.box.h + 2);
    if (!near) out.push(`label of ${named(e)} is off its wire`);
    for (const n of layout.nodes) if (overlap(e.box, n.box)) out.push(`label of ${named(e)} covers node ${n.label}`);
  });
  return out;
}

describe('mapLayout', () => {
  it('every map node is a graph node and every arrow a graph relation', () => {
    const nodes = new Map([...SPEC.nodes, ...RUNTIME.nodes].map((n) => [n.id, n]));
    for (const side of SIDES) {
      const layout = mapLayout(GRAPHS, side, columnsFor(595), 595);
      expect(layout.nodes.length, side).toBeGreaterThan(5);
      for (const n of layout.nodes) {
        expect(nodes.has(n.id), n.id).toBe(true);
        expect(nodes.has(n.alias), n.alias).toBe(true);
      }
      const byId = new Map(layout.nodes.map((n) => [n.id, n]));
      for (const e of layout.edges) {
        const a = byId.get(e.from)!;
        const b = byId.get(e.to)!;
        expect(a && b, `${e.from} → ${e.to}`).toBeTruthy();
        if (side === 'spec') {
          // The arrow is a `links` edge between the concepts the two nodes stand for, with the relation it records.
          const held = SPEC.edges.filter((g) => g.kind === 'links' && g.from === a.alias && g.to === b.alias).map((g) => (g as { label?: string }).label);
          expect(held, `${a.alias} → ${b.alias}`).toContain(e.label);
          expect(e.lines.join(' ')).toBe(e.label);
        } else {
          // The arrow's count is the module imports from one package to the other.
          const count = packageImports(RUNTIME).get(`${a.id}>${b.id}`);
          expect(count, `${a.id} → ${b.id}`).toBeGreaterThan(0);
          expect(e.label).toBe(`${count} ${count === 1 ? 'import' : 'imports'}`);
        }
      }
      // Nothing is left out: every relation between two drawn nodes is an arrow.
      if (side === 'spec') {
        const aliases = new Map(layout.nodes.map((n) => [n.alias, n.id]));
        const want = SPEC.edges.filter((g) => g.kind === 'links' && aliases.has(g.from) && aliases.has(g.to) && g.from !== g.to);
        expect(layout.edges).toHaveLength(want.length);
      } else {
        expect(layout.edges).toHaveLength(packageImports(RUNTIME).size);
      }
    }
  });

  it('the spec map shows the concepts SPEC.md §5 names, by section, and the application map every package', () => {
    const spec = mapLayout(GRAPHS, 'spec');
    expect(spec.nodes.map((n) => n.caption).filter((c) => c.startsWith('§'))).toEqual(['§ 5.1', '§ 5.2', '§ 5.3', '§ 5.4', '§ 5.5', '§ 5.6', '§ 5.7', '§ 5.8']);
    expect(spec.nodes.find((n) => n.caption === '§ 5.3')).toMatchObject({ id: 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint', alias: 'spec:def:factory#/$defs/blueprint', label: 'Blueprint' });
    expect(spec.nodes.find((n) => n.caption === '§ 5.2')).toMatchObject({ alias: 'spec:resource:worker', label: 'Workers' });
    // A definition two or more concepts point at is drawn too.
    expect(spec.nodes.find((n) => n.id === 'spec:def:factory#/$defs/blueprintStage')).toMatchObject({ label: 'Blueprint stage', caption: 'Definition' });
    const app = mapLayout(GRAPHS, 'app');
    expect(app.nodes.map((n) => n.id).sort()).toEqual(RUNTIME.nodes.filter((n) => n.kind === 'package').map((n) => n.id).sort());
    expect(app.nodes.find((n) => n.id === 'rt:package:runtime')).toMatchObject({ label: 'Run engine', caption: 'runtime' });
  });

  it('the layout sets text at the sizes compare.css draws it, at every width', () => {
    // Boxes are sized for these; a media query that sets map text larger would draw it past its box.
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/compare.css'), 'utf8');
    const sizes = (selector: RegExp): number[] => {
      const out: number[] = [];
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!selector.test(m[1]!)) continue;
        for (const f of m[2]!.matchAll(/font(?:-size)?:[^;]*?(\d+(?:\.\d+)?)px/g)) out.push(Number(f[1]));
      }
      return out;
    };
    expect(new Set(sizes(/\.system-label\b/))).toEqual(new Set([MAP_TYPE.title]));
    expect(new Set(sizes(/\.system-key\b/))).toEqual(new Set([MAP_TYPE.key]));
    expect(new Set(sizes(/\.wire-verb\b/))).toEqual(new Set([MAP_TYPE.verb]));
    expect(MAP_TYPE).toEqual({ title: 15, key: 12, verb: 12 });
  });

  it('a dimmed relation keeps AA contrast: wires and labels step back in colour, never in opacity', () => {
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/compare.css'), 'utf8');
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/wire-verb|system-wire|list-wire|verb-ground/.test(m[1]!)) continue;
      expect(m[2], m[1]!.trim()).not.toMatch(/opacity:\s*0?\.\d/);
    }
    // The label ground stays opaque.
    expect(css).toMatch(/\.wire-verb \.verb-ground \{\s*fill: var\(--surface-0\);/);
  });

  it('every node box holds its title and key, and every label box its lines, at the sizes they are drawn', () => {
    for (const pane of PANES) {
      for (const side of SIDES) {
        const layout = mapLayout(GRAPHS, side, columnsFor(pane), pane);
        if (layout.mode === 'list') continue;
        for (const n of layout.nodes) {
          const need = Math.max(textWidth('title', n.label), textWidth('key', n.caption));
          expect(n.box.w, `${side} at ${pane}: ${n.label}`).toBeGreaterThanOrEqual(need);
          expect(n.box.x, `${side} at ${pane}: ${n.label}`).toBeLessThanOrEqual(n.x - need / 2);
        }
        for (const e of layout.edges) {
          const need = Math.max(...e.lines.map((l) => textWidth('verb', l)));
          expect(e.box.w, `${side} at ${pane}: ${e.label}`).toBeGreaterThanOrEqual(need);
          expect(e.box.h, `${side} at ${pane}: ${e.label}`).toBeGreaterThanOrEqual(e.lines.length * 15);
        }
      }
    }
  });

  it('fits its pane at full size, with no wire through a node or a label and every label on its own wire', () => {
    // Pane widths the browser gives a map: 340 on a 390 phone, 452 each at 1024, 595 each at 1440, 650 at 720.
    for (const pane of PANES) {
      for (const side of SIDES) {
        const layout = mapLayout(GRAPHS, side, columnsFor(pane), pane);
        const name = `${side} at ${pane}`;
        if (layout.mode === 'list') {
          // Too narrow to draw: the same nodes and relations, listed.
          expect(layout.nodes.length, name).toBeGreaterThan(5);
          continue;
        }
        expect(layout.width, name).toBeLessThanOrEqual(pane);
        const bad = faults(layout);
        expect(bad, name).toEqual([]);
      }
    }
  });

  it('three columns where the pane is wide, and a drawing (not the list) from 452 px up', () => {
    for (const pane of [452, 595, 650]) {
      for (const side of SIDES) {
        const layout = mapLayout(GRAPHS, side, columnsFor(pane), pane);
        expect(layout.mode, `${side} at ${pane}`).toBe('drawing');
        if (pane >= 595) expect(layout.columns, `${side} at ${pane}`).toBe(3);
      }
    }
  });

  it('no two nodes or labels overlap', () => {
    for (const pane of PANES) {
      for (const side of SIDES) {
        const layout: MapLayout = mapLayout(GRAPHS, side, columnsFor(pane), pane);
        if (layout.mode === 'list') continue;
        const boxes = [...layout.nodes.map((n) => ({ name: n.id, box: n.box })), ...layout.edges.map((e) => ({ name: `${e.from} → ${e.to}`, box: e.box }))];
        for (let i = 0; i < boxes.length; i++) {
          const a = boxes[i]!;
          expect(a.box.x >= 0 && a.box.y >= 0 && a.box.x + a.box.w <= layout.width && a.box.y + a.box.h <= layout.height, `${pane} ${side} ${a.name} inside the map`).toBe(true);
          for (let j = i + 1; j < boxes.length; j++) expect(overlap(a.box, boxes[j]!.box), `${pane} ${side}: ${a.name} and ${boxes[j]!.name}`).toBe(false);
        }
      }
    }
  });

  it('layout is stable', () => {
    for (const side of SIDES) {
      for (const columns of [2, 3]) {
        const one = mapLayout(GRAPHS, side, columns);
        const two = mapLayout(structuredClone(GRAPHS), side, columns);
        expect(two).toEqual(one);
        // Positions sit on the grid.
        expect(new Set(one.nodes.map((n) => n.x)).size).toBeLessThanOrEqual(columns);
      }
    }
  });

  it('wraps a long relation at spaces', () => {
    expect(wrap('requiredRepos match repositories of')).toEqual(['requiredRepos match', 'repositories of']);
    expect(wrap('runs on')).toEqual(['runs on']);
  });
});
