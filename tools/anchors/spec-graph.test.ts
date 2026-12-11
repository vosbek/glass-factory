import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEVIATIONS_FILE } from '../conformance/deviations.ts';
import { loadStatements, STATEMENTS_FILE, VENDOR_DIR } from '../conformance/statements.ts';
import { serialize } from './graph.ts';
import type { Graph } from './graph.ts';
import { buildSpecGraph, LINKS_FILE } from './spec-graph.ts';

// An invented vendor directory (fixtures/spec), so most tests do not depend on the wording of the real spec.
const FIXTURE = fileURLToPath(new URL('./fixtures/spec/', import.meta.url));
const opts = (dir: string, links = path.join(dir, 'spec-links.yaml')) => ({
  vendorDir: path.join(dir, 'vendor'),
  statementsFile: path.join(dir, 'statements.yaml'),
  deviationsFile: path.join(dir, 'DEVIATIONS.md'),
  linksFile: links,
});

let tmp: string;
let g: Graph;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-spec-graph-'));
  g = buildSpecGraph(opts(FIXTURE));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const node = (id: string) => g.nodes.find((n) => n.id === id);
const edges = (q: { from?: string; to?: string; kind?: string }) =>
  g.edges.filter((e) => (q.from === undefined || e.from === q.from) && (q.to === undefined || e.to === q.to) && (q.kind === undefined || e.kind === q.kind));
const parentsOf = (id: string) => edges({ to: id, kind: 'contains' }).map((e) => e.from);

/** Copy a directory, giving every text file a byte order mark and CRLF line endings. */
function crlfCopy(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) crlfCopy(src, dst);
    else fs.writeFileSync(dst, `﻿${fs.readFileSync(src, 'utf8').replace(/\r?\n/g, '\r\n')}`);
  }
}

describe('buildSpecGraph', () => {
  it('sections nest by depth', () => {
    const s52 = 'spec:section:SPEC.md#52-workers-workersnameworkermd';
    expect(node(s52)).toMatchObject({ kind: 'section', label: '5.2 Workers (workers/<name>/worker.md)', source: { file: 'SPEC.md', line: 11 }, data: { depth: 3 } });
    expect(parentsOf(s52)).toEqual(['spec:section:SPEC.md#5-resources']);
    expect(parentsOf('spec:section:SPEC.md#5-resources')).toEqual(['spec:section:SPEC.md#widget-spec-v01']);
    expect(parentsOf('spec:section:SPEC.md#widget-spec-v01')).toEqual(['spec:root']);
    // a repeated heading gets -1, and each copy nests under its own section
    expect(parentsOf('spec:section:SPEC.md#notes')).toEqual([s52]);
    expect(parentsOf('spec:section:SPEC.md#notes-1')).toEqual(['spec:section:SPEC.md#53-runners']);
    // a "# " line inside a code block is not a heading
    expect(g.nodes.filter((n) => n.kind === 'section' && n.label.includes('Not a heading'))).toEqual([]);
    // a doc is contained by the root and contains its own top-level headings
    expect(parentsOf('spec:doc:docs/widgets.md')).toEqual(['spec:root']);
    expect(parentsOf('spec:section:docs/widgets.md#widgets')).toEqual(['spec:doc:docs/widgets.md']);
    expect(parentsOf('spec:section:docs/widgets.md#colours')).toEqual(['spec:section:docs/widgets.md#widgets']);
  });

  it('a line source lands in the deepest section', () => {
    expect(edges({ from: 'spec:statement:S-T1', kind: 'in' }).map((e) => e.to)).toEqual(['spec:section:SPEC.md#52-workers-workersnameworkermd']);
    expect(edges({ from: 'spec:statement:S-T3', kind: 'in' }).map((e) => e.to)).toEqual(['spec:section:docs/widgets.md#colours']);
    expect(node('spec:statement:S-T1')).toMatchObject({ kind: 'statement', label: 'A worker declares a name.', data: { status: 'carried', kind: 'format', carrier: 'tree', tests: ['schema:worker'] } });
    expect(node('spec:statement:S-T2')?.data).toEqual({ status: 'planned', kind: 'format', milestone: 3 });
  });

  it('a schema source constrains its field', () => {
    expect(edges({ from: 'spec:statement:S-T2' })).toEqual([{ from: 'spec:statement:S-T2', to: 'spec:field:worker#/properties/harness', kind: 'constrains' }]);
    expect(node('spec:field:worker#/properties/harness')).toMatchObject({
      kind: 'field',
      label: 'harness',
      source: { file: 'schemas/worker.schema.json', pointer: '/properties/harness' },
      data: { required: false, description: 'The harness the worker uses.' },
    });
    expect(node('spec:field:worker#/properties/name')?.data).toEqual({ required: true, description: 'The worker name.' });
    expect(parentsOf('spec:field:worker#/properties/tags/items')).toEqual(['spec:field:worker#/properties/tags']);
    expect(parentsOf('spec:field:worker#/properties/name')).toEqual(['spec:resource:worker']);
    expect(node('spec:resource:worker')?.label).toBe('workers/<name>/worker.md frontmatter');
    expect(node('spec:resource:common')?.label).toBe('common'); // no title: the basename
    expect(g.nodes.filter((n) => n.id.includes('patternProperties'))).toEqual([]); // ^x- is skipped
  });

  it('a $ref is an edge, not an expansion', () => {
    expect(edges({ from: 'spec:field:worker#/properties/harness', kind: 'refers' }).map((e) => e.to)).toEqual(['spec:def:common#/$defs/harness']);
    expect(g.nodes.filter((n) => n.id.startsWith('spec:field:worker#/properties/harness/'))).toEqual([]);
    expect(parentsOf('spec:def:common#/$defs/harness')).toEqual(['spec:resource:common']);
    expect(parentsOf('spec:field:common#/$defs/harness/properties/model')).toEqual(['spec:def:common#/$defs/harness']);
    // a member of oneOf is walked under its owner, with the member in the pointer
    expect(parentsOf('spec:field:common#/$defs/pick/oneOf/1/properties/when')).toEqual(['spec:def:common#/$defs/pick']);
    expect(edges({ from: 'spec:def:common#/$defs/pick', kind: 'refers' }).map((e) => e.to)).toEqual(['spec:def:common#/$defs/harness']);
  });

  it('a cyclic $ref terminates', () => {
    const self = 'spec:def:common#/$defs/loop';
    expect(edges({ kind: 'refers' }).filter((e) => e.from === e.to)).toEqual([{ from: self, to: self, kind: 'refers' }]);
  });

  it('CRLF and BOM give identical output', () => {
    const dir = path.join(tmp, 'crlf');
    crlfCopy(FIXTURE, dir);
    expect(fs.readFileSync(path.join(dir, 'vendor', 'SPEC.md'), 'utf8').startsWith('﻿# Widget')).toBe(true);
    expect(serialize(buildSpecGraph(opts(dir)))).toBe(serialize(buildSpecGraph(opts(FIXTURE))));
  });

  it('a link adds a links edge between the nodes it names', () => {
    expect(edges({ kind: 'links' })).toEqual([{ from: 'spec:resource:worker', to: 'spec:def:common#/$defs/harness', kind: 'links', label: 'uses' }]);
  });

  it('a link whose source does not name both ends throws anchors.link', () => {
    const bad = path.join(tmp, 'bad-links.yaml');
    fs.writeFileSync(bad, '- from: worker\n  to: harness\n  label: uses\n  source: SPEC.md:12\n');
    expect(() => buildSpecGraph(opts(FIXTURE, bad))).toThrow(/^anchors\.link: .*source line does not mention harness$/);
    fs.writeFileSync(bad, '- from: worker\n  to: gadget\n  label: uses\n  source: SPEC.md:13\n');
    expect(() => buildSpecGraph(opts(FIXTURE, bad))).toThrow(/^anchors\.link: /);
  });

  it('a source that points at nothing throws anchors.source', () => {
    const file = path.join(tmp, 'bad-statements.yaml');
    fs.writeFileSync(file, fs.readFileSync(path.join(FIXTURE, 'statements.yaml'), 'utf8').replace('#/properties/harness', '#/properties/nope'));
    expect(() => buildSpecGraph({ ...opts(FIXTURE), statementsFile: file })).toThrow(/^anchors\.source: S-T2 /);
  });

  it('deviation edges', () => {
    expect(edges({ kind: 'deviates' })).toEqual([{ from: 'spec:deviation:D-T1', to: 'spec:statement:S-T3', kind: 'deviates' }]);
    expect(node('spec:deviation:D-T1')).toMatchObject({ kind: 'deviation', data: { class: ['deviation'], status: 'approved' } });
    expect(node('spec:deviation:L-T1')?.data).toEqual({ class: ['limit'], status: 'proposed' });
  });

  it('serialize is deterministic', () => {
    const a = serialize(buildSpecGraph(opts(FIXTURE)));
    expect(serialize(buildSpecGraph(opts(FIXTURE)))).toBe(a);
    expect(a.endsWith('}\n')).toBe(true);
    const parsed = JSON.parse(a) as Graph;
    const ids = parsed.nodes.map((n) => n.id);
    expect(ids).toEqual([...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(parsed).toMatchObject({ schemaVersion: 1, name: 'spec', pin: '0123456789abcdef0123456789abcdef01234567' });
  });

  it('the vendored spec builds', () => {
    const real = buildSpecGraph({ vendorDir: VENDOR_DIR, statementsFile: STATEMENTS_FILE, deviationsFile: DEVIATIONS_FILE, linksFile: LINKS_FILE });
    const statements = loadStatements(STATEMENTS_FILE);
    const nodes = real.nodes.filter((n) => n.kind === 'statement');
    expect(nodes.length).toBe(statements.length);
    expect(nodes.length).toBe(127);
    const anchored = new Set(real.edges.filter((e) => e.kind === 'in' || e.kind === 'constrains').map((e) => e.from));
    expect(nodes.filter((n) => !anchored.has(n.id)).map((n) => n.id)).toEqual([]);
    // every edge joins two nodes that exist
    const ids = new Set(real.nodes.map((n) => n.id));
    expect(real.edges.filter((e) => !ids.has(e.from) || !ids.has(e.to))).toEqual([]);
    expect(real.edges.some((e) => e.kind === 'links')).toBe(true);
  });
});
