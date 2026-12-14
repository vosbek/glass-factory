// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { columnsFor, mapLayout, packageImports, wrap } from '../src/topology.ts';
import type { Box, MapLayout } from '../src/topology.ts';
import { GRAPHS, RUNTIME, SPEC } from './graphs.ts';

const SIDES = ['spec', 'app'] as const;
const WIDTHS = [1440, 390] as const;
/** The pane width each page width gives a map: two panes side by side at 1440, one full-width pane at 390. */
const PANE = { 1440: 640, 390: 350 } as const;

const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('mapLayout', () => {
  it('every map node is a graph node and every arrow a graph relation', () => {
    const nodes = new Map([...SPEC.nodes, ...RUNTIME.nodes].map((n) => [n.id, n]));
    for (const side of SIDES) {
      const layout = mapLayout(GRAPHS, side, columnsFor(PANE[1440]));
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

  it('fits its pane at full size: text is never drawn smaller than it is set', () => {
    // Pane widths the browser gives a map: 340 on a 390 phone, 452 each at 1024, 595 each at 1440, 650 at 720.
    for (const pane of [340, 350, 452, 470, 595, 640, 650, 700]) {
      for (const side of SIDES) {
        const layout = mapLayout(GRAPHS, side, columnsFor(pane), pane);
        expect(layout.width, `${side} at ${pane}`).toBeLessThanOrEqual(pane);
        expect(layout.columns, `${side} at ${pane}`).toBe(pane >= 540 ? 3 : 2);
        const boxes = [...layout.nodes.map((n) => n.box), ...layout.edges.map((e) => e.box)];
        for (let i = 0; i < boxes.length; i++) {
          expect(boxes[i]!.x >= 0 && boxes[i]!.x + boxes[i]!.w <= layout.width, `${side} at ${pane}: inside`).toBe(true);
          for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i]!, boxes[j]!), `${side} at ${pane}: ${i} and ${j}`).toBe(false);
        }
      }
    }
  });

  it('no two nodes or labels overlap', () => {
    for (const width of WIDTHS) {
      for (const side of SIDES) {
        const layout: MapLayout = mapLayout(GRAPHS, side, columnsFor(PANE[width]));
        expect(layout.columns).toBe(width === 1440 ? 3 : 2);
        const boxes = [...layout.nodes.map((n) => ({ name: n.id, box: n.box })), ...layout.edges.map((e) => ({ name: `${e.from} → ${e.to}`, box: e.box }))];
        for (let i = 0; i < boxes.length; i++) {
          const a = boxes[i]!;
          expect(a.box.x >= 0 && a.box.y >= 0 && a.box.x + a.box.w <= layout.width && a.box.y + a.box.h <= layout.height, `${width} ${side} ${a.name} inside the map`).toBe(true);
          for (let j = i + 1; j < boxes.length; j++) expect(overlap(a.box, boxes[j]!.box), `${width} ${side}: ${a.name} and ${boxes[j]!.name}`).toBe(false);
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
