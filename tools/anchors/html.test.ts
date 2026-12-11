import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAnchors } from './commands.ts';
import type { Graph } from './graph.ts';
import { anchorsView, hashKey, renderAnchorsHtml } from './html.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const readGraph = (name: 'spec' | 'runtime'): Graph => JSON.parse(fs.readFileSync(path.join(REPO, 'architecture', `${name}.graph.json`), 'utf8')) as Graph;

// An invented spec and runtime: a widget factory with two sections, three statements and one deviation.
const HOSTILE = '<script>alert(1)</script> & `x`';
const spec: Graph = {
  schemaVersion: 1,
  name: 'spec',
  pin: '0123456789abcdef0123456789abcdef01234567',
  nodes: [
    { id: 'spec:root', kind: 'spec', label: 'Widget Spec', source: { file: 'SPEC.md' } },
    { id: 'spec:section:SPEC.md#widget-spec', kind: 'section', label: 'Widget Spec', source: { file: 'SPEC.md', line: 1 }, data: { depth: 1 } },
    { id: 'spec:section:SPEC.md#1-gears', kind: 'section', label: '1. Gears', source: { file: 'SPEC.md', line: 5 }, data: { depth: 2 } },
    { id: 'spec:section:SPEC.md#2-sprockets', kind: 'section', label: '2. Sprockets', source: { file: 'SPEC.md', line: 9 }, data: { depth: 2 } },
    { id: 'spec:resource:widget', kind: 'resource', label: 'widget.yaml', source: { file: 'schemas/widget.schema.json' } },
    { id: 'spec:field:widget#/properties/teeth', kind: 'field', label: 'teeth', source: { file: 'schemas/widget.schema.json', pointer: '/properties/teeth' } },
    { id: 'spec:statement:S-001', kind: 'statement', label: HOSTILE, data: { status: 'carried', kind: 'format', carrier: 'acme', tests: ['packages/acme/test/gear.test.ts::gears > turn'] } },
    { id: 'spec:statement:S-002', kind: 'statement', label: 'A sprocket turns `left`.', data: { status: 'deviation', kind: 'execution', carrier: 'acme.sprocket' } },
    { id: 'spec:statement:S-003', kind: 'statement', label: 'Teeth are counted.', data: { status: 'planned', kind: 'format', milestone: 4 } },
    { id: 'spec:deviation:D-1', kind: 'deviation', label: 'Sprockets turn right', source: { file: 'DEVIATIONS.md', line: 3 }, data: { class: ['deviation'], status: 'approved' } },
  ],
  edges: [
    { from: 'spec:root', to: 'spec:section:SPEC.md#widget-spec', kind: 'contains' },
    { from: 'spec:root', to: 'spec:resource:widget', kind: 'contains' },
    { from: 'spec:resource:widget', to: 'spec:field:widget#/properties/teeth', kind: 'contains' },
    { from: 'spec:section:SPEC.md#widget-spec', to: 'spec:section:SPEC.md#2-sprockets', kind: 'contains' },
    { from: 'spec:section:SPEC.md#widget-spec', to: 'spec:section:SPEC.md#1-gears', kind: 'contains' },
    { from: 'spec:statement:S-001', to: 'spec:section:SPEC.md#1-gears', kind: 'in' },
    { from: 'spec:statement:S-002', to: 'spec:section:SPEC.md#2-sprockets', kind: 'in' },
    { from: 'spec:statement:S-003', to: 'spec:field:widget#/properties/teeth', kind: 'constrains' },
    { from: 'spec:deviation:D-1', to: 'spec:statement:S-002', kind: 'deviates' },
  ],
};
const M = 'packages/acme/src';
const runtime: Graph = {
  schemaVersion: 1,
  name: 'runtime',
  nodes: [
    { id: 'rt:package:acme', kind: 'package', label: 'acme', source: { file: M } },
    { id: `rt:module:${M}/gear.ts`, kind: 'module', label: `${M}/gear.ts`, source: { file: `${M}/gear.ts` } },
    { id: `rt:module:${M}/sprocket.ts`, kind: 'module', label: `${M}/sprocket.ts`, source: { file: `${M}/sprocket.ts` } },
    { id: `rt:symbol:${M}/gear.ts#Turner`, kind: 'port', label: 'Turner', source: { file: `${M}/gear.ts`, line: 3 } },
    { id: `rt:symbol:${M}/sprocket.ts#Sprocket`, kind: 'adapter', label: 'Sprocket', source: { file: `${M}/sprocket.ts`, line: 4 } },
    { id: 'rt:test:packages/acme/test/gear.test.ts', kind: 'test', label: 'packages/acme/test/gear.test.ts', source: { file: 'packages/acme/test/gear.test.ts' } },
  ],
  edges: [
    { from: 'rt:package:acme', to: `rt:module:${M}/gear.ts`, kind: 'contains' },
    { from: 'rt:package:acme', to: `rt:module:${M}/sprocket.ts`, kind: 'contains' },
    { from: 'rt:package:acme', to: 'spec:statement:S-001', kind: 'carries' },
    { from: `rt:module:${M}/gear.ts`, to: `rt:symbol:${M}/gear.ts#Turner`, kind: 'contains' },
    { from: `rt:module:${M}/sprocket.ts`, to: `rt:symbol:${M}/sprocket.ts#Sprocket`, kind: 'contains' },
    { from: `rt:module:${M}/sprocket.ts`, to: 'spec:statement:S-002', kind: 'carries' },
    { from: `rt:module:${M}/sprocket.ts`, to: 'spec:deviation:D-1', kind: 'realizes' },
    { from: `rt:symbol:${M}/sprocket.ts#Sprocket`, to: `rt:symbol:${M}/gear.ts#Turner`, kind: 'implements' },
    { from: 'rt:test:packages/acme/test/gear.test.ts', to: 'spec:statement:S-001', kind: 'proves' },
  ],
};

/** The parsed `<script type="application/json">` block of a page. */
function dataBlock(html: string): { spec: Graph; runtime: Graph; tags: Record<string, unknown> } {
  const m = /<script type="application\/json" id="anchors-data">([\s\S]*?)<\/script>/.exec(html);
  expect(m).not.toBeNull();
  return JSON.parse(m![1]!) as { spec: Graph; runtime: Graph; tags: Record<string, unknown> };
}

describe('renderAnchorsHtml', () => {
  it('escapes graph text', () => {
    const tags = { [`${M}/gear.ts`]: [{ kind: 'support' as const, ids: [], reason: '</script><b>x</b> ' }] };
    const html = renderAnchorsHtml(spec, runtime, { tags });
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('</script><b>');
    expect(html).not.toContain(' ');
    // the only `</script` in the page close its own script elements
    expect(html.match(/<\/script/g)?.length).toBe(html.match(/<script/g)?.length);
    const data = dataBlock(html);
    expect(data.spec.nodes.find((n) => n.id === 'spec:statement:S-001')?.label).toBe(HOSTILE);
    expect(data.tags).toEqual(tags);
  });

  it('escapes the pin where the page shows it', () => {
    const html = renderAnchorsHtml({ ...spec, pin: '<img src=x onerror=alert(1)>' }, runtime);
    expect(html).not.toContain('<img src=x');
  });

  it('embeds both graphs', () => {
    const s = readGraph('spec');
    const r = readGraph('runtime');
    const data = dataBlock(renderAnchorsHtml(s, r));
    expect(data.spec.name).toBe('spec');
    expect(data.runtime.name).toBe('runtime');
    expect(data.spec.nodes.length).toBe(s.nodes.length);
    expect(data.runtime.nodes.length).toBe(r.nodes.length);
    expect(data.spec.edges.length).toBe(s.edges.length);
  });

  it('is self-contained', () => {
    const html = renderAnchorsHtml(readGraph('spec'), readGraph('runtime'));
    const urls = html.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(new URL(u).host).toBe('fonts.googleapis.com');
    expect(html).not.toMatch(/<(?:img|iframe|object|embed)\b|<script[^>]*\bsrc=/);
    expect(html).toMatch(/^<!DOCTYPE html>/);
  });

  it('shows the spec pin and the counts by status in the header', () => {
    const html = renderAnchorsHtml(spec, runtime);
    expect(html).toContain('0123456789ab');
    expect(html).toMatch(/data-status="carried"[^>]*>[\s\S]*?>1</);
    expect(html).toMatch(/data-status="planned"[^>]*>[\s\S]*?>1</);
  });
});

describe('anchorsView', () => {
  const v = anchorsView(spec, runtime);
  const rel = (id: string) => [...(v.related[id] ?? [])].sort();

  it('places statements under their section, and field statements under their schema', () => {
    const left = v.left.map((r) => `${'  '.repeat(r.depth)}${r.id}`);
    expect(left).toEqual([
      'spec:section:SPEC.md#widget-spec',
      '  spec:section:SPEC.md#1-gears',
      '    spec:statement:S-001',
      '  spec:section:SPEC.md#2-sprockets',
      '    spec:statement:S-002',
      'group:schemas',
      '  group:schema:schemas/widget.schema.json',
      '    spec:statement:S-003',
      'group:deviations',
      '  spec:deviation:D-1',
    ]);
    for (const [i, r] of v.left.entries()) if (r.parent >= 0) expect(v.left[r.parent]!.depth).toBe(r.depth - 1), expect(r.parent).toBeLessThan(i);
  });

  it('lists packages, then modules, then their ports and adapters, then the proofs', () => {
    expect(v.right.map((r) => `${'  '.repeat(r.depth)}${r.id}`)).toEqual([
      'rt:package:acme',
      `  rt:module:${M}/gear.ts`,
      `    rt:symbol:${M}/gear.ts#Turner`,
      `  rt:module:${M}/sprocket.ts`,
      `    rt:symbol:${M}/sprocket.ts#Sprocket`,
      'group:proofs',
      '  group:tests',
      '    rt:test:packages/acme/test/gear.test.ts',
    ]);
  });

  it('relates a statement to its carrier, its tests, its deviation and the modules that realize it', () => {
    expect(rel('spec:statement:S-001')).toEqual(['rt:package:acme', 'rt:test:packages/acme/test/gear.test.ts']);
    expect(rel('spec:statement:S-002')).toEqual([`rt:module:${M}/sprocket.ts`, 'spec:deviation:D-1']);
    expect(rel('spec:statement:S-003')).toEqual([]);
  });

  it('relates a module to the statements it carries and the deviations it realizes', () => {
    expect(rel(`rt:module:${M}/sprocket.ts`)).toEqual(['spec:deviation:D-1', 'spec:statement:S-002']);
    expect(rel('spec:deviation:D-1')).toEqual([`rt:module:${M}/sprocket.ts`, 'spec:statement:S-002']);
    expect(rel(`rt:symbol:${M}/sprocket.ts#Sprocket`)).toEqual([`rt:symbol:${M}/gear.ts#Turner`]);
    expect(rel('rt:test:packages/acme/test/gear.test.ts')).toEqual(['spec:statement:S-001']);
  });

  it('gives every selectable row a stable hash key that maps back to it', () => {
    expect(v.keys['spec:statement:S-001']).toBe('S-001');
    expect(v.keys['spec:deviation:D-1']).toBe('D-1');
    expect(v.keys[`rt:module:${M}/gear.ts`]).toBe('m-acme-src-gear-ts');
    const keys = Object.values(v.keys);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9-]+$/);
  });

  it('keeps module keys stable when a module is added', () => {
    const more: Graph = { ...runtime, nodes: [...runtime.nodes, { id: `rt:module:${M}/axle.ts`, kind: 'module', label: `${M}/axle.ts` }] };
    expect(anchorsView(spec, more).keys[`rt:module:${M}/gear.ts`]).toBe('m-acme-src-gear-ts');
  });

  it('gives the real graphs unique keys', () => {
    const real = anchorsView(readGraph('spec'), readGraph('runtime'));
    const keys = Object.values(real.keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect(real.keys['spec:statement:S-013']).toBe('S-013');
    expect(hashKey('rt:module:packages/runtime/src/engine.ts')).toBe('m-runtime-src-engine-ts');
  });
});

describe('gf anchors html', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-anchors-html-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  async function gf(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const code = await runAnchors(args, { repo: REPO, out: (s) => void (out += s), err: (s) => void (err += s) });
    return { code, out, err };
  }

  it('--out writes the page', async () => {
    const file = path.join(tmp, 'nested', 'anchors.html');
    const { code, out } = await gf('html', '--out', file);
    expect(code).toBe(0);
    expect(out).toMatch(/^wrote .*anchors\.html \(\d+ statements, \d+ modules\)$/m);
    const html = fs.readFileSync(file, 'utf8');
    expect(dataBlock(html).runtime.nodes.length).toBe(readGraph('runtime').nodes.length);
    // the support tags are read from each module's leading comment
    expect(JSON.stringify(dataBlock(html).tags['tools/anchors/html.ts'])).toContain('support');
  });

  it('exits 2 without --out', async () => {
    const { code, err } = await gf('html');
    expect(code).toBe(2);
    expect(err).toContain('usage: gf anchors');
    expect((await gf('html', 'x.html')).code).toBe(2);
  });

  it('exits 1 when a committed graph is missing', async () => {
    const empty = fs.mkdtempSync(path.join(tmp, 'repo-'));
    let err = '';
    const code = await runAnchors(['html', '--out', path.join(tmp, 'x.html')], { repo: empty, out: () => {}, err: (s) => void (err += s) });
    expect(code).toBe(1);
    expect(err).toContain('architecture/spec.graph.json');
    expect(fs.existsSync(path.join(tmp, 'x.html'))).toBe(false);
  });
});
