import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GraphLike } from '@glass-factory/surface';
import { afterEach, describe, expect, it } from 'vitest';
import { sourceSnapshot } from './sources.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (file: string): GraphLike => JSON.parse(readFileSync(path.join(ROOT, 'architecture', file), 'utf8')) as GraphLike;
const graphs = { spec: load('spec.graph.json'), runtime: load('runtime.graph.json') };
const SCRIPT = 'examples/scripts/gate-approve.yaml';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('sourceSnapshot', () => {
  it('holds only graph modules, vendored spec files, pin reports, the deviation log and the given scripts', () => {
    const report = 'conformance/spec-changes/2026-01-02-bbbbbbb.md';
    const snapshot = sourceSnapshot(ROOT, graphs, [report, '../x.md', 'package.json'], [SCRIPT, 'package.json', '../outside.yaml', path.join(ROOT, 'examples/scripts/minimal-ask.yaml')]);
    const code = new Set(graphs.runtime.nodes.filter((n) => (n.kind === 'module' || n.kind === 'test') && n.source?.file?.endsWith('.ts')).map((n) => n.source!.file!));
    const vendored = new Set(graphs.spec.nodes.flatMap((n) => (n.source?.file && n.source.file !== 'DEVIATIONS.md' ? [`vendor/open-factory-spec/${n.source.file}`] : [])));
    const allowed = (f: string): boolean =>
      code.has(f) || vendored.has(f) || f === report || f === 'DEVIATIONS.md' || f === SCRIPT || f === 'examples/scripts/minimal-ask.yaml';
    const files = snapshot.files();
    expect(files.filter((f) => !allowed(f))).toEqual([]);
    for (const group of [code, vendored]) expect([...group].every((f) => files.includes(f))).toBe(true);
    expect(files).toContain('DEVIATIONS.md');
    expect(files).toContain('vendor/open-factory-spec/SPEC.md');
    expect(files).toContain(SCRIPT);
    expect(files).toContain('examples/scripts/minimal-ask.yaml');
    expect(files).not.toContain(report); // named, but not on disk
    for (const outside of ['package.json', '.forbidden-names', '../x', '.glass/surface/people.json', '../x.md', '../outside.yaml', '', '/etc/passwd']) {
      expect(snapshot.has(outside)).toBe(false);
      expect(snapshot.text(outside)).toBeNull();
    }
    expect(snapshot.text('DEVIATIONS.md')).toBe(readFileSync(path.join(ROOT, 'DEVIATIONS.md'), 'utf8'));
    expect(snapshot.has('packages/runtime/src/carrier/carrier.ts')).toBe(true);
  });

  it('reads each file once, at start', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'gf-sources-'));
    dirs.push(root);
    writeFileSync(path.join(root, 'DEVIATIONS.md'), 'first\n');
    const snapshot = sourceSnapshot(root, { spec: { nodes: [], edges: [] }, runtime: { nodes: [], edges: [] } }, []);
    writeFileSync(path.join(root, 'DEVIATIONS.md'), 'second\n');
    expect(snapshot.text('DEVIATIONS.md')).toBe('first\n');
    expect(snapshot.files()).toEqual(['DEVIATIONS.md']);
  });

  it('a test title that appears once gives its line; a repeated or computed one gives null', () => {
    const snapshot = sourceSnapshot(ROOT, graphs, []);
    const lineOf = (file: string, needle: string): number => readFileSync(path.join(ROOT, file), 'utf8').split('\n').findIndex((l) => l.includes(needle)) + 1;
    // Committed: a plain literal title, and one with an escaped quote.
    const views = 'packages/surface/test/views-runs.test.ts';
    expect(snapshot.testLine('S-081', views)).toBe(lineOf(views, "it('gate card shows the tree\\'s gate prompt"));
    expect(snapshot.testLine('spec:statement:S-081', views)).toBe(snapshot.testLine('S-081', views));
    // Committed: `it.each(PASS)('%s has no error finding', …)` computes its titles.
    expect(snapshot.testLine('S-058', 'packages/tree/test/conformance.test.ts')).toBeNull();
    // A file the statement does not cite, or that the snapshot does not hold.
    expect(snapshot.testLine('S-081', 'packages/tree/test/conformance.test.ts')).toBeNull();
    expect(snapshot.testLine('S-081', 'package.json')).toBeNull();
    expect(snapshot.testLine('S-999', views)).toBeNull();

    // Invented: a title repeated in two describe blocks.
    const root = mkdtempSync(path.join(tmpdir(), 'gf-sources-'));
    dirs.push(root);
    const file = 'pkg/test/a.test.ts';
    mkdirSync(path.join(root, 'pkg/test'), { recursive: true });
    writeFileSync(
      path.join(root, file),
      ["describe('one', () => {", "  it('repeats', () => {});", "  test(\"once\", () => {});", '});', "describe('two', () => {", "  it('repeats', () => {});", '});', ''].join('\n'),
    );
    const spec: GraphLike = {
      nodes: [
        { id: 'spec:statement:S-001', kind: 'statement', label: 'x', data: { tests: [`${file}::one > repeats`] } },
        { id: 'spec:statement:S-002', kind: 'statement', label: 'y', data: { tests: ['schema:factory', `${file}::one > once`] } },
      ],
      edges: [],
    };
    const runtime: GraphLike = { nodes: [{ id: `rt:test:${file}`, kind: 'test', label: file, source: { file } }], edges: [] };
    const invented = sourceSnapshot(root, { spec, runtime }, []);
    expect(invented.testLine('S-001', file)).toBeNull();
    expect(invented.testLine('S-002', file)).toBe(3);
  });
});
