import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATEMENTS_FILE } from '../conformance/statements.ts';
import { serialize } from './graph.ts';
import type { Graph } from './graph.ts';
import { buildRuntimeGraph, readAnchorTags } from './runtime-graph.ts';
import type { RuntimeGraph } from './runtime-graph.ts';

// An invented project (fixtures/rt): packages alpha and beta, a tools tree, and a statements file.
const FIXTURE = fileURLToPath(new URL('./fixtures/rt/', import.meta.url));
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const fixtureOpts = (repo: string) => ({ repo, statementsFile: path.join(repo, 'statements.yaml') });

const P = 'packages/alpha/src';
let r: RuntimeGraph;
let g: Graph;
let tmp: string;
beforeAll(() => {
  r = buildRuntimeGraph(fixtureOpts(FIXTURE));
  g = r.graph;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-runtime-graph-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const node = (id: string) => g.nodes.find((n) => n.id === id);
const edges = (q: { from?: string; to?: string; kind?: string }) =>
  g.edges.filter((e) => (q.from === undefined || e.from === q.from) && (q.to === undefined || e.to === q.to) && (q.kind === undefined || e.kind === q.kind));
const targets = (from: string, kind: string) => edges({ from, kind }).map((e) => e.to);

/** Copy a directory, giving every text file a byte order mark and CRLF line endings. */
function crlfCopy(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) crlfCopy(src, dst);
    else fs.writeFileSync(dst, `\uFEFF${fs.readFileSync(src, 'utf8').replace(/\r?\n/g, '\r\n')}`);
  }
}

describe('buildRuntimeGraph', () => {
  it('modules and packages', () => {
    expect(g.name).toBe('runtime');
    expect(g.nodes.filter((n) => n.kind === 'package').map((n) => n.id)).toEqual(['rt:package:alpha', 'rt:package:beta', 'rt:package:tools']);
    expect(targets('rt:package:alpha', 'contains')).toEqual([
      `rt:module:${P}/file-store.ts`,
      `rt:module:${P}/index.ts`,
      `rt:module:${P}/port.ts`,
      `rt:module:${P}/util/index.ts`,
    ]);
    expect(targets('rt:package:beta', 'contains')).toEqual(['rt:module:packages/beta/src/index.ts']);
    expect(targets('rt:package:tools', 'contains')).toEqual(['rt:module:tools/x/cmd.ts']);
    // no test file, no fixture, no declaration file
    const modules = g.nodes.filter((n) => n.kind === 'module').map((n) => n.id);
    expect(modules).toHaveLength(6);
    expect(modules.filter((m) => /\.test\.ts$|\/fixtures\/|\.d\.ts$/.test(m))).toEqual([]);
    expect(node(`rt:module:${P}/port.ts`)).toEqual({ id: `rt:module:${P}/port.ts`, kind: 'module', label: `${P}/port.ts`, source: { file: `${P}/port.ts` } });
  });

  it('exported declarations become symbols', () => {
    expect(targets(`rt:module:${P}/file-store.ts`, 'contains')).toEqual([
      `rt:symbol:${P}/file-store.ts#DEFAULT_FILE`,
      `rt:symbol:${P}/file-store.ts#FileStore`,
      `rt:symbol:${P}/file-store.ts#open`,
    ]);
    expect(node(`rt:symbol:${P}/file-store.ts#open`)).toEqual({ id: `rt:symbol:${P}/file-store.ts#open`, kind: 'symbol', label: 'open', source: { file: `${P}/file-store.ts` } });
    expect(node(`rt:symbol:${P}/port.ts#Key`)?.kind).toBe('symbol');
    expect(node(`rt:symbol:${P}/port.ts#Hidden`)).toBeUndefined(); // not exported
  });

  it('port and adapter', () => {
    const port = `rt:symbol:${P}/port.ts#Store`;
    expect(node(port)).toMatchObject({ kind: 'port', label: 'Store', source: { file: `${P}/port.ts` } });
    expect(node(`rt:symbol:${P}/file-store.ts#FileStore`)?.kind).toBe('adapter');
    expect(edges({ kind: 'implements' })).toEqual([
      { from: `rt:symbol:${P}/file-store.ts#FileStore`, to: port, kind: 'implements' },
      // beta imports Store from @glass-factory/alpha: resolved through alpha's index.ts re-export
      { from: 'rt:symbol:packages/beta/src/index.ts#MemoryStore', to: port, kind: 'implements' },
    ]);
  });

  it('imports resolve', () => {
    expect(targets(`rt:module:${P}/file-store.ts`, 'imports')).toEqual([`rt:module:${P}/port.ts`, `rt:module:${P}/util/index.ts`]);
    expect(targets(`rt:module:${P}/index.ts`, 'imports')).toEqual([`rt:module:${P}/file-store.ts`, `rt:module:${P}/port.ts`]); // export … from
    expect(targets('rt:module:packages/beta/src/index.ts', 'imports')).toEqual(['rt:package:alpha']);
    // across roots; an import of a file that does not exist adds no edge
    expect(targets('rt:module:tools/x/cmd.ts', 'imports')).toEqual([`rt:module:${P}/util/index.ts`]);
  });

  it('anchor tags', () => {
    expect(targets(`rt:module:${P}/file-store.ts`, 'realizes')).toEqual(['spec:deviation:D-1']);
    expect(edges({ kind: 'realizes' })).toHaveLength(1);
    expect(r.tags).toEqual([
      { module: `${P}/file-store.ts`, kind: 'deviation', ids: ['D-1'], reason: 'caps', line: 2 },
      { module: `${P}/index.ts`, kind: 'support', ids: [], reason: 'the package entry', line: 2 },
      { module: `${P}/util/index.ts`, kind: 'support', ids: [], reason: 'widget helpers', line: 1 },
    ]);
  });

  it('readAnchorTags parses each tag form and reports malformed lines', () => {
    const text = [
      '/* a block comment */',
      '// @anchor deviation D-1 L-2: two ids',
      '// @anchor support:   spaced reason  ',
      '// @anchor bogus: x',
      '// @anchor support D-1: a support tag takes no ids',
      '// @anchor deviation: no ids',
      '// @anchor support:',
      '// @anchored is not a tag',
      'import x from "./x.ts";',
      '// @anchor support: after the import',
    ].join('\n');
    expect(readAnchorTags(text)).toEqual({
      tags: [
        { kind: 'deviation', ids: ['D-1', 'L-2'], reason: 'two ids', line: 2 },
        { kind: 'support', ids: [], reason: 'spaced reason', line: 3 },
      ],
      malformed: [
        { line: 4, text: '// @anchor bogus: x' },
        { line: 5, text: '// @anchor support D-1: a support tag takes no ids' },
        { line: 6, text: '// @anchor deviation: no ids' },
        { line: 7, text: '// @anchor support:' },
      ],
    });
    // a file of comments only: the whole file is its leading block
    expect(readAnchorTags('// @anchor support: alone\n').tags).toHaveLength(1);
  });

  it('an @anchor in a block or /// comment is malformed, never ignored', () => {
    const text = [
      '/* @anchor deviation D-1: caps */',
      '/**',
      ' * The module.',
      ' * @anchor support: in a doc comment',
      ' */',
      '/// @anchor support: triple slash',
      '/* mentions @anchor mid-line, which is prose */',
      '// @anchor support: the real tag',
      'export const x = 1;',
    ].join('\n');
    expect(readAnchorTags(text)).toEqual({
      tags: [{ kind: 'support', ids: [], reason: 'the real tag', line: 8 }],
      malformed: [
        { line: 1, text: '/* @anchor deviation D-1: caps */' },
        { line: 4, text: ' * @anchor support: in a doc comment' },
        { line: 6, text: '/// @anchor support: triple slash' },
      ],
    });
  });

  it('carrier ids', () => {
    expect(edges({ kind: 'carries' })).toEqual([
      { from: `rt:module:${P}/file-store.ts`, to: 'spec:statement:S-T1', kind: 'carries' },
      { from: 'rt:module:tools/x/cmd.ts', to: 'spec:statement:S-T5', kind: 'carries' },
      { from: 'rt:package:alpha', to: 'spec:statement:S-T2', kind: 'carries' },
    ]);
    expect(r.unresolved).toEqual([
      { id: 'alpha.index', statement: 'S-T3', reason: 'ambiguous', matches: [`${P}/index.ts`, `${P}/util/index.ts`] },
      { id: 'alpha.nope', statement: 'S-T4', reason: 'missing', matches: [] },
    ]);
    // the committed graph stays clean: nothing unresolved is stored on it
    expect(g.nodes.filter((n) => n.data !== undefined)).toEqual([]);
  });

  it('tests become proves edges', () => {
    expect(node('rt:test:packages/alpha/test/a.test.ts')).toEqual({
      id: 'rt:test:packages/alpha/test/a.test.ts',
      kind: 'test',
      label: 'packages/alpha/test/a.test.ts',
      source: { file: 'packages/alpha/test/a.test.ts' },
    });
    // two tests in one file prove the statement once
    expect(edges({ kind: 'proves', to: 'spec:statement:S-T1' })).toEqual([
      { from: 'rt:check:schema:worker', to: 'spec:statement:S-T1', kind: 'proves' },
      { from: 'rt:test:packages/alpha/test/a.test.ts', to: 'spec:statement:S-T1', kind: 'proves' },
    ]);
    expect(node('rt:check:schema:worker')).toEqual({ id: 'rt:check:schema:worker', kind: 'check', label: 'schema:worker' });
    expect(targets('rt:check:crossfile:widgets.name-unique', 'proves')).toEqual(['spec:statement:S-T2']);
  });

  it('a backslash test path becomes POSIX; an empty test path is unresolved, never a check', () => {
    const file = path.join(tmp, 'test-ids.yaml');
    fs.writeFileSync(file, [
      '- id: S-T1',
      '  carrier: alpha.file-store',
      '  tests:',
      '    - packages\\alpha\\test\\b.test.ts::x > y',
      '    - ::no path',
    ].join('\n'));
    const t = buildRuntimeGraph({ repo: FIXTURE, statementsFile: file });
    expect(t.graph.edges.filter((e) => e.kind === 'proves')).toEqual([
      { from: 'rt:test:packages/alpha/test/b.test.ts', to: 'spec:statement:S-T1', kind: 'proves' },
    ]);
    expect(t.graph.nodes.filter((n) => n.kind === 'check')).toEqual([]);
    expect(t.unresolvedTests).toEqual([{ id: '::no path', statement: 'S-T1' }]);
    expect(r.unresolvedTests).toEqual([]);
  });

  it('a carrier that is present but not a non-empty string is unresolved as missing', () => {
    const file = path.join(tmp, 'bad-carriers.yaml');
    fs.writeFileSync(file, [
      '- id: S-T1',
      '  carrier: [alpha, beta]',
      '- id: S-T2',
      "  carrier: ''",
      '- id: S-T3',
      '  carrier: 5',
      '- id: S-T4',
      '  carrier:',
      '- id: S-T5',
    ].join('\n'));
    const t = buildRuntimeGraph({ repo: FIXTURE, statementsFile: file });
    expect(t.graph.edges.filter((e) => e.kind === 'carries')).toEqual([]);
    expect(t.unresolved).toEqual([
      { id: '["alpha","beta"]', statement: 'S-T1', reason: 'missing', matches: [] },
      { id: '', statement: 'S-T2', reason: 'missing', matches: [] },
      { id: '5', statement: 'S-T3', reason: 'missing', matches: [] },
      { id: 'null', statement: 'S-T4', reason: 'missing', matches: [] },
    ]);
  });

  it('nodes carry their file only, so moving a declaration leaves the graph unchanged', () => {
    expect(g.nodes.filter((n) => n.source?.line !== undefined)).toEqual([]);
    const dir = path.join(tmp, 'moved');
    fs.cpSync(FIXTURE, dir, { recursive: true });
    const port = path.join(dir, P, 'port.ts');
    fs.writeFileSync(port, fs.readFileSync(port, 'utf8').replace('export type Key', '// a comment that moves Key down\n\nexport type Key'));
    expect(serialize(buildRuntimeGraph(fixtureOpts(dir)).graph)).toBe(serialize(g));
  });

  it('CRLF and BOM give identical output', () => {
    const dir = path.join(tmp, 'crlf');
    crlfCopy(FIXTURE, dir);
    const crlf = buildRuntimeGraph(fixtureOpts(dir));
    expect(serialize(crlf.graph)).toBe(serialize(g));
    expect(crlf.tags).toEqual(r.tags);
    expect(crlf.unresolved).toEqual(r.unresolved);
  });

  it('roots may be given', () => {
    const only = buildRuntimeGraph({ ...fixtureOpts(FIXTURE), roots: ['packages/beta/src'] });
    expect(only.graph.nodes.filter((n) => n.kind === 'module').map((n) => n.id)).toEqual(['rt:module:packages/beta/src/index.ts']);
    expect(only.graph.nodes.filter((n) => n.kind === 'package').map((n) => n.id)).toEqual(['rt:package:beta']);
  });

  it('paths are POSIX and output deterministic', () => {
    const a = buildRuntimeGraph({ repo: REPO, statementsFile: STATEMENTS_FILE });
    const b = buildRuntimeGraph({ repo: REPO, statementsFile: STATEMENTS_FILE });
    const text = serialize(a.graph);
    expect(text).toBe(serialize(b.graph));
    expect(text).not.toContain('\\\\');
    expect(a.graph.nodes.some((n) => n.id === 'rt:module:packages/runtime/src/engine.ts')).toBe(true);
    expect(a.graph.nodes.find((n) => n.id === 'rt:symbol:packages/runtime/src/store.ts#RunStore')?.kind).toBe('port');
    expect(a.graph.nodes.some((n) => n.id.includes('/fixtures/'))).toBe(false);
  });

  it('the real repo resolves every carrier', () => {
    const real = buildRuntimeGraph({ repo: REPO, statementsFile: STATEMENTS_FILE });
    expect(real.unresolved).toEqual([]);
    const carriers = new Set(real.graph.edges.filter((e) => e.kind === 'carries').map((e) => e.from));
    for (const id of [
      'rt:package:tree',
      'rt:module:packages/tree/src/resolve.ts',
      'rt:module:packages/runtime/src/carrier/carrier.ts',
      'rt:module:packages/runtime/src/dispatch.ts',
      'rt:module:packages/runtime/src/engine.ts',
      'rt:module:packages/runtime/src/foreman-tools.ts',
      'rt:module:packages/runtime/src/session-spec.ts',
      'rt:module:packages/runtime/src/skills.ts',
      'rt:module:tools/conformance/deviations.ts',
    ]) {
      expect(carriers.has(id), id).toBe(true);
    }
  });
});
