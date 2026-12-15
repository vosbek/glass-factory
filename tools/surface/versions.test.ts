import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localGit, versions } from './versions.ts';
import type { Git } from './versions.ts';

vi.setConfig({ testTimeout: 60_000 });

const PIN = 'vendor/open-factory-spec/PINNED.yaml';
const GRAPH = 'architecture/runtime.graph.json';
const REPORT = 'conformance/spec-changes/2026-01-02-bbbbbbb.md';
const HEAD = 'c'.repeat(40);
const BASE = 'd'.repeat(40);
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Pin {
  upstream: string;
  schemaVersion: string;
  commit: string;
  date: string;
  files: Record<string, string>;
}
const old: Pin = { upstream: 'https://example.invalid/spec', schemaVersion: '1', commit: 'a'.repeat(40), date: '2026-01-01T00:00:00Z', files: { 'SPEC.md': sha('a'), old: sha('b') } };
const pin: Pin = { upstream: 'https://example.invalid/spec', schemaVersion: '2', commit: 'b'.repeat(40), date: '2026-01-02T00:00:00Z', files: { 'SPEC.md': sha('b'), next: sha('c') } };
const graph = { nodes: [{ id: 'module', kind: 'file', label: 'module' }], edges: [{ from: 'module', to: 'rule', kind: 'carries' }] };

function write(root: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

/** A repository directory holding the files `versions` reads; git itself is faked. */
function fixture(current: Pin = pin, specPin = pin.commit): string {
  const root = mkdtempSync(path.join(tmpdir(), 'gf-versions-'));
  dirs.push(root);
  write(root, PIN, JSON.stringify(current));
  write(root, 'vendor/open-factory-spec/SPEC.md', 'b');
  write(root, 'vendor/open-factory-spec/next', 'c');
  write(root, '.github/workflows/spec-watch.yml', 'on: { schedule: [{cron: "0 6 * * *"}], workflow_dispatch: {} }\n');
  write(root, 'architecture/spec.graph.json', JSON.stringify({ pin: specPin, nodes: [], edges: [] }));
  write(root, GRAPH, JSON.stringify(graph));
  write(root, REPORT, '# Fixture');
  return root;
}

/** One `git log` record as `versions` asks for it: hash, date, subject, body, then the name-status lines. */
const record = (commit: string, date: string, subject: string, body: string, files: string[]): string =>
  `\x1e${commit}\x1f${date}\x1f${subject}\x1f${body}\x1f\n\n${files.join('\n')}\n`;
const history = record(HEAD, '2026-01-02', 'Update (#7)', 'Why it changed.\nPaired-by: Kim Moss\n\nCo-authored-by: Sam\n  Ortiz\nSigned-off-by: Ana Lima <ana@example.test>\nReviewed-by : Lee Park\nAcked-by:Jo Dee', ['M\tfile']) + record(BASE, '2026-01-01', 'Initial', '', ['A\tfile']);

/** The reference's fake: every log is the same two commits; show answers by commit and path. */
function fakeGit(calls: string[][] = []): Git {
  return (...args: string[]) => {
    calls.push(args);
    const [command, target = ''] = args;
    if (command === 'log') return history;
    if (command === 'status') return '';
    if (command === 'show' && target.endsWith('.json')) return JSON.stringify({ nodes: [{ id: 'module', kind: 'old', label: 'module' }], edges: [] });
    if (command === 'show') return JSON.stringify(target.startsWith(HEAD) ? pin : old);
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
}

describe('versions', () => {
  it('compares two pins, links the impact report and tells graph changes from application commits', () => {
    const root = fixture();
    const result = versions(root, fakeGit(), {});
    expect(result.matched).toBe(true);
    expect(result.schedule).toEqual(['0 6 * * *']);
    expect(result.upstream[0]!.version).toBe('2');
    expect(result.upstream[0]!.report).toBe(REPORT);
    expect(result.upstream[0]!.changes).toEqual([
      { name: 'SPEC.md', kind: 'Changed' },
      { name: 'old', kind: 'Removed' },
      { name: 'next', kind: 'Added' },
    ]);
    expect(result.upstream[1]!.changes).toBeNull();
    expect(result.graph.delta).toEqual({ nodes: [{ name: 'module', kind: 'Changed' }], added: 1, removed: 0 });
    expect(result.application[0]!.files).toEqual(['M\tfile']);
    expect(versions(root, fakeGit(), {}).matched).toBe(true);
    expect(versions(fixture(pin, old.commit), fakeGit(), {}).matched).toBe(false);
    // Beyond the reference: the rows say where they come from, and the graph's base is the commit before its latest.
    expect(result.upstream[0]).toMatchObject({ commit: HEAD, date: '2026-01-02', subject: 'Update (#7)', revision: pin.commit, upstreamDate: pin.date });
    expect(result.upstream[1]!.report).toBeNull();
    expect(result.graph.latest?.commit).toBe(HEAD);
    expect(result.graph.base?.commit).toBe(BASE);
    expect(result.graph.edited).toBe(false);
    expect(result.application[0]).toMatchObject({ commit: HEAD, subject: 'Update (#7)', body: 'Why it changed.', pr: 7 });
    expect(result.application[1]).toMatchObject({ commit: BASE, body: '', pr: null, files: ['A\tfile'] });
    // The body's trailers carry names and emails: none of them is sent (Q5); the ordinary text stays.
    for (const gone of ['Sam', 'Ortiz', 'Ana Lima', 'ana@example.test', 'Lee Park', 'Jo Dee', 'Kim Moss', 'Co-authored-by', 'Signed-off-by']) expect(JSON.stringify(result)).not.toContain(gone);
    expect(result.dirty).toEqual([]);
    expect(result.integrity).toEqual([]);
  });

  it('pin and commit history are bounded to 12', () => {
    const root = fixture();
    const many = Array.from({ length: 20 }, (_, i) => record(i.toString(16).padStart(40, '0'), '2026-01-01', `Commit ${i}`, '', ['M\tfile'])).join('');
    const calls: string[][] = [];
    const git: Git = (...args) => {
      calls.push(args);
      if (args[0] === 'log') return many;
      if (args[0] === 'status') return '';
      if (args[1]!.endsWith('.json')) return JSON.stringify(graph);
      const i = parseInt(args[1]!.split(':')[0]!, 16);
      return JSON.stringify(i === 0 ? pin : { ...old, files: { [`f${i}`]: sha(String(i)) } });
    };
    const result = versions(root, git, {});
    expect(result.upstream).toHaveLength(12);
    expect(result.application).toHaveLength(12);
    // The twelfth pin is compared with the one before it, which is read but not listed.
    expect(result.upstream[11]!.changes).not.toBeNull();
    for (const call of calls.filter((c) => c[0] === 'log')) expect(Number(call[1]!.replace(/^-n/, '').replace(/^-/, ''))).toBeLessThanOrEqual(13);
    expect(calls.filter((c) => c[0] === 'show').length).toBeLessThanOrEqual(14);
  });

  it('an edited pin file shows a Working copy row', () => {
    const edited: Pin = { ...pin, commit: 'e'.repeat(40), date: '2026-01-03T00:00:00Z', files: { ...pin.files, extra: sha('x') } };
    const result = versions(fixture(edited, edited.commit), fakeGit(), {});
    expect(result.upstream[0]).toMatchObject({ subject: 'Working copy', revision: edited.commit, version: '2', upstreamDate: edited.date, report: null });
    expect(result.upstream[0]!.commit).toBeUndefined();
    expect(result.upstream[0]!.date).toBeUndefined();
    expect(result.upstream[0]!.changes).toEqual([{ name: 'extra', kind: 'Added' }]);
    expect(result.upstream[1]).toMatchObject({ commit: HEAD, revision: pin.commit });
    expect(result.upstream.length).toBeLessThanOrEqual(12);
    expect(result.matched).toBe(true);
  });

  it('a vendored file that differs from the pin is listed in integrity', () => {
    const root = fixture();
    write(root, 'vendor/open-factory-spec/SPEC.md', 'changed by hand');
    expect(versions(root, fakeGit(), {}).integrity).toEqual(['SPEC.md']);
  });

  it('git is given fixed arguments', () => {
    const root = fixture();
    write(root, 'trees/demo/factory.yaml', 'schemaVersion: "0.1"\n');
    const calls: string[][] = [];
    const base = fakeGit();
    const git: Git = (...args) => (args[0] === 'log' && args[1] === '-n1' ? `${HEAD}\n` : base(...args));
    const result = versions(root, (...args) => (calls.push(args), git(...args)), { demo: path.join(root, 'trees/demo') });
    expect(result.trees).toEqual([{ name: 'demo', commit: HEAD }]);
    const paths = new Set(['package.json', 'packages', 'tools', 'architecture', 'conformance', 'trees/demo', PIN, GRAPH]);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(['log', 'show', 'status', 'rev-parse']).toContain(call[0]);
      if (call[0] === 'show') {
        expect(call).toHaveLength(2);
        expect(call[1]).toMatch(new RegExp(`^[0-9a-f]{40}:(${PIN}|${GRAPH})$`));
        continue;
      }
      const sep = call.indexOf('--');
      expect(sep).toBeGreaterThan(0);
      for (const arg of call.slice(1, sep)) expect(arg).toMatch(/^(-n\d+|--format=[%\w]+|--name-status|--porcelain|--untracked-files=all|--no-renames)$/);
      for (const arg of call.slice(sep + 1)) expect(paths).toContain(arg);
    }
  });

  it('reads a real repository: pins, graph, application commits, local changes and tree commits', () => {
    const root = fixture(old, old.commit);
    const run = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' });
    write(root, 'trees/demo/factory.yaml', 'schemaVersion: "0.1"\n');
    write(root, 'package.json', '{}\n');
    run('init', '-q');
    run('add', '-A');
    run('commit', '-q', '-m', 'Initial');
    write(root, PIN, JSON.stringify(pin));
    write(root, 'architecture/spec.graph.json', JSON.stringify({ pin: pin.commit, nodes: [], edges: [] }));
    write(root, GRAPH, JSON.stringify({ ...graph, nodes: [...graph.nodes, { id: 'other', kind: 'file', label: 'other' }] }));
    run('add', '-A');
    run('commit', '-q', '-m', 'Move the pin (#12)', '-m', 'Second paragraph.');
    write(root, 'trees/demo/factory.yaml', 'schemaVersion: "0.1"\n# edited\n');
    const head = run('rev-parse', 'HEAD').trim();
    const result = versions(root, localGit(root), { demo: 'trees/demo' });
    expect(result.upstream.map((r) => r.revision)).toEqual([pin.commit, old.commit]);
    expect(result.upstream[0]).toMatchObject({ commit: head, subject: 'Move the pin (#12)' });
    expect(result.upstream[0]!.changes).toEqual([
      { name: 'SPEC.md', kind: 'Changed' },
      { name: 'old', kind: 'Removed' },
      { name: 'next', kind: 'Added' },
    ]);
    expect(result.matched).toBe(true);
    expect(result.graph.latest?.commit).toBe(head);
    expect(result.graph.delta).toEqual({ nodes: [{ name: 'other', kind: 'Added' }], added: 0, removed: 0 });
    expect(result.application[0]).toMatchObject({ commit: head, body: 'Second paragraph.', pr: 12 });
    expect(result.application[0]!.files).toEqual(['M\tarchitecture/runtime.graph.json', 'M\tarchitecture/spec.graph.json']);
    expect(result.application.map((c) => c.subject)).toEqual(['Move the pin (#12)', 'Initial']);
    expect(result.dirty).toEqual(['trees/demo/factory.yaml']);
    expect(result.trees).toEqual([{ name: 'demo', commit: run('log', '-1', '--format=%H', '--', 'trees/demo').trim() }]);
  });
});
