// The only text the surface's source viewer and code index can show, read once when the server starts: the TypeScript
// modules and tests the runtime graph lists, the vendored spec files the spec graph's nodes come from, the pin reports,
// DEVIATIONS.md, and the local script files given to `gf surface serve` (so a run's transcript can open the script that
// stands in for a worker). A request names a file; it is looked up here and never resolved against the disk.
// @anchor support: the startup snapshot of graph modules, vendored spec files, pin reports, the deviation log and scripts
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GraphLike } from '@glass-factory/surface';

export interface SourceSnapshot {
  has(file: string): boolean;
  /** The file's text as read at start, or null when the snapshot does not hold it. */
  text(file: string): string | null;
  /** Every file held, sorted. */
  files(): string[];
  /**
   * The line of the test that statement `statement` (`S-001` or `spec:statement:S-001`) cites in `file`: only when its
   * title appears exactly once in the file as the literal title of an `it(` or `test(` call. Else null.
   */
  testLine(statement: string, file: string): number | null;
}

const VENDOR = 'vendor/open-factory-spec';
const DEVIATIONS = 'DEVIATIONS.md';
const REPORT = /^conformance\/spec-changes\/\d{4}-\d{2}-\d{2}-[a-f0-9]+\.md$/;
const SCRIPT = /\.ya?ml$/;
/** `it('title',` or `test("title",` at the start of a line, with backslash escapes inside the quotes. */
const TITLE = /^\s*(?:it|test)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/;

/** A forward-slash path inside `repo`, relative to it; null for anything that leaves it or names nothing. */
function inside(repo: string, file: string): string | null {
  if (typeof file !== 'string' || file === '' || file.includes('\0')) return null;
  const rel = path.relative(repo, path.resolve(repo, file));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** Read the snapshot of `repo`. Files listed but missing on disk are left out. */
export function sourceSnapshot(repo: string, graphs: { spec: GraphLike; runtime: GraphLike }, reports: string[], scripts: string[] = []): SourceSnapshot {
  const wanted = new Set<string>([DEVIATIONS, `${VENDOR}/SPEC.md`]);
  for (const n of graphs.runtime.nodes) {
    const file = n.source?.file;
    if ((n.kind === 'module' || n.kind === 'test') && file?.endsWith('.ts')) wanted.add(file);
  }
  for (const n of graphs.spec.nodes) {
    const file = n.source?.file;
    if (file && file !== DEVIATIONS) wanted.add(`${VENDOR}/${file}`);
  }
  for (const r of reports) if (REPORT.test(r)) wanted.add(r);
  for (const s of scripts) if (SCRIPT.test(s)) wanted.add(s);

  const text = new Map<string, string>();
  for (const candidate of wanted) {
    const file = inside(repo, candidate);
    if (file === null || text.has(file)) continue;
    // A graph or report path is relative to the repository; only a script may be given as an absolute path.
    if (candidate !== file && !scripts.includes(candidate)) continue;
    try {
      text.set(file, readFileSync(path.join(repo, file), 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'EISDIR') throw e;
    }
  }

  // Test lines, worked out once: statement id -> file -> line.
  const lines = new Map<string, Map<string, number>>();
  for (const n of graphs.spec.nodes) {
    if (n.kind !== 'statement') continue;
    const tests = n.data?.tests;
    if (!Array.isArray(tests)) continue;
    const key = n.id.split(':').pop()!;
    for (const entry of tests) {
      if (typeof entry !== 'string') continue;
      const at = entry.indexOf('::');
      if (at < 0) continue;
      const file = entry.slice(0, at);
      const source = text.get(file);
      if (source === undefined || lines.get(key)?.has(file)) continue;
      const title = entry.slice(at + 2).split(' > ').at(-1)!;
      const found: number[] = [];
      source.split('\n').forEach((line, i) => {
        const m = TITLE.exec(line);
        if (m && m[2]!.replace(/\\(.)/g, '$1') === title) found.push(i + 1);
      });
      if (found.length === 1) {
        if (!lines.has(key)) lines.set(key, new Map());
        lines.get(key)!.set(file, found[0]!);
      }
    }
  }

  const sorted = [...text.keys()].sort();
  return {
    has: (file) => typeof file === 'string' && text.has(file),
    text: (file) => (typeof file === 'string' ? (text.get(file) ?? null) : null),
    files: () => [...sorted],
    testLine: (statement, file) => lines.get(String(statement).split(':').pop()!)?.get(file) ?? null,
  };
}
