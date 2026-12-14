import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadTree } from '@glass-factory/tree';
import { main } from '../gf.ts';
import '../commands.ts';
import { findForbidden, findForbiddenInCommits } from './forbidden.ts';
import { findTreeNames } from './tree-names.ts';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-names-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (rel: string, content: string | Buffer): void => {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};
const track = (): void => {
  execFileSync('git', ['init', '-q'], { cwd: tmp });
  execFileSync('git', ['add', '-A'], { cwd: tmp });
};

describe('findForbidden', () => {
  it('reports a name in any case with file and line, without printing the name', () => {
    write('src/a.txt', 'one\ntwo AcmeCorp here\nthree\n');
    track();
    const f = findForbidden(tmp, ['acmecorp']);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'names.forbidden', file: 'src/a.txt:2' });
    expect(JSON.stringify(f).toLowerCase()).not.toContain('acmecorp');
  });

  it('matches whole words only, with underscore as a boundary', () => {
    write('a.txt', 'acmecorpx\nxacmecorp\nacmecorp2\nacmecorp_api\n');
    track();
    expect(findForbidden(tmp, ['acmecorp']).map((x) => x.file)).toEqual(['a.txt:4']);
  });

  it('does not fire inside ordinary words for a 2-letter name', () => {
    write('a.txt', 'quick brown fox\nzq is here\n');
    track();
    expect(findForbidden(tmp, ['zq']).map((x) => x.file)).toEqual(['a.txt:2']);
  });

  it('reports a tracked path containing the name', () => {
    write('docs/acmecorp-notes.md', 'clean\n');
    track();
    const f = findForbidden(tmp, ['acmecorp']);
    expect(f).toHaveLength(1);
    expect(f[0]!.file).toBe('tracked-path-1');
    expect(JSON.stringify(f).toLowerCase()).not.toContain('acmecorp');
  });

  it('never prints a path that hits, even for content hits inside that file', () => {
    write('docs/acmecorp-notes.md', 'x\nacmecorp here\n');
    write('vendor/v.md', 'y\n');
    track();
    const f = findForbidden(tmp, ['acmecorp']);
    expect(f.map((x) => x.file)).toEqual(['tracked-path-1', 'tracked-path-1:2']);
    expect(JSON.stringify(f).toLowerCase()).not.toContain('acmecorp');
  });

  it('numbers a path hit by position in the unfiltered git ls-files output', () => {
    write('a.txt', 'x\n');
    write('vendor/v.md', 'y\n');
    write('zz/acmecorp.md', 'z\n');
    track();
    const all = execFileSync('git', ['ls-files'], { cwd: tmp }).toString().trim().split('\n');
    expect(findForbidden(tmp, ['acmecorp']).map((x) => x.file)).toEqual([`tracked-path-${all.indexOf('zz/acmecorp.md') + 1}`]);
  });

  it('treats regex metacharacters in a name literally', () => {
    write('a.txt', 'abc\na.c\n');
    track();
    expect(findForbidden(tmp, ['a.c']).map((x) => x.file)).toEqual(['a.txt:2']);
  });

  it('skips vendor/ and untracked files, and a binary file without a name', () => {
    write('clean.dat', Buffer.concat([Buffer.from('nothing here'), Buffer.from([0, 1, 2])]));
    write('vendor/x.md', 'acmecorp\n');
    track();
    write('untracked.txt', 'acmecorp\n');
    expect(findForbidden(tmp, ['acmecorp'])).toEqual([]);
  });

  it('decodes a file that starts with a UTF-16 BOM (LE or BE) and reports the line', () => {
    write('le.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('one\r\ntwo Acmecorp\r\n', 'utf16le')]));
    const be = Buffer.from('one\nacmecorp two\n', 'utf16le').swap16();
    write('be.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
    track();
    const f = findForbidden(tmp, ['acmecorp']);
    expect(f.map((x) => x.file)).toEqual(['be.txt:2', 'le.txt:2']);
    expect(JSON.stringify(f).toLowerCase()).not.toContain('acmecorp');
  });

  it('searches other binary files for each name as latin1 and as UTF-16LE (any case), without printing it', () => {
    write('a.bin', Buffer.concat([Buffer.from([0, 1]), Buffer.from('xx ACMECORP yy', 'latin1'), Buffer.from([0])]));
    write('b.bin', Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('id=acmecorp;', 'utf16le')])); // odd offset
    write('c.bin', Buffer.concat([Buffer.from([0, 1]), Buffer.from('acmecorpx', 'utf16le')])); // not a whole word
    track();
    const f = findForbidden(tmp, ['acmecorp']);
    expect(f.map((x) => x.file)).toEqual(['a.bin', 'b.bin']);
    expect(f[0]!.message).toMatch(/binary/);
    expect(JSON.stringify(f).toLowerCase()).not.toContain('acmecorp');
  });
});

describe('findForbiddenInCommits', () => {
  const commit = (message: string, author = 'Some One <one@example.com>') => {
    write(`f-${Math.random()}.txt`, 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp });
    execFileSync('git', ['-c', 'user.name=Some One', '-c', 'user.email=one@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--author', author, '-m', message], { cwd: tmp });
  };
  const init = () => execFileSync('git', ['init', '-q'], { cwd: tmp });

  it('reports a name in a commit message or an author identity as commit-<n>, never the sha, subject or name', () => {
    init();
    commit('feat: first');
    commit('fix: second\n\nworks for Acmecorp');
    commit('docs: third', 'acmecorp bot <bot@example.com>');
    commit('chore: fourth', 'Some One <one@acmecorp.example>');
    const f = findForbiddenInCommits(tmp, ['acmecorp'], ['HEAD']);
    // n is the position in `git rev-list <range>` output, newest first
    expect(f.map((x) => `${x.file} ${x.message}`)).toEqual([
      'commit-1 forbidden name found in the author or committer name or email',
      'commit-2 forbidden name found in the author or committer name or email',
      'commit-3 forbidden name found in the commit message',
    ]);
    const text = JSON.stringify(f);
    expect(text.toLowerCase()).not.toContain('acmecorp');
    const shas = execFileSync('git', ['rev-list', 'HEAD'], { cwd: tmp }).toString().trim().split('\n');
    for (const sha of shas) expect(text).not.toContain(sha.slice(0, 7));
    expect(text).not.toContain('second');
  });

  it('scans only the given range', () => {
    init();
    commit('feat: about acmecorp');
    commit('feat: clean');
    expect(findForbiddenInCommits(tmp, ['acmecorp'], ['HEAD~1..HEAD'])).toEqual([]);
  });

  it('gf forbidden-names --commits <range> exits 1 on a finding, 0 when clean', async () => {
    init();
    commit('feat: about acmecorp');
    commit('feat: clean');
    vi.stubEnv('GF_FORBIDDEN_NAMES', 'acmecorp');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['forbidden-names', '--root', tmp, '--commits', 'HEAD~1..HEAD'])).toBe(0);
    expect(await main(['forbidden-names', '--root', tmp, '--commits', 'HEAD'])).toBe(1);
    const text = out.mock.calls.map((c) => String(c[0])).join('');
    expect(text).toContain('error names.forbidden commit-2: forbidden name found in the commit message');
    expect(text.toLowerCase()).not.toContain('acmecorp');
  });

  it('gf forbidden-names --commits defaults to commits not on origin/main; without origin/main it exits 2', async () => {
    init();
    commit('feat: about acmecorp');
    vi.stubEnv('GF_FORBIDDEN_NAMES', 'acmecorp');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['forbidden-names', '--root', tmp, '--commits'])).toBe(2);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/could not list the commits/);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmp }).toString().trim();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', head], { cwd: tmp });
    commit('feat: clean');
    expect(await main(['forbidden-names', '--root', tmp, '--commits'])).toBe(0);
  });

  it('refuses a range that starts with "-"', async () => {
    init();
    commit('feat: clean');
    vi.stubEnv('GF_FORBIDDEN_NAMES', 'acmecorp');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['forbidden-names', '--root', tmp, '--commits', '--', '--output=x'])).toBe(2);
  });
});

describe('gf forbidden-names', () => {
  it('exits 2 with `no forbidden names configured` when neither source is set', async () => {
    vi.stubEnv('GF_FORBIDDEN_NAMES', '');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['forbidden-names', '--root', tmp, '--file', path.join(tmp, 'missing')])).toBe(2);
    expect(String(err.mock.calls[0]![0])).toContain('no forbidden names configured');
  });

  it('reads the env var (trimmed, empties dropped), exits 1 on findings and 0 when clean', async () => {
    write('a.txt', 'hello Acmecorp\n');
    track();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubEnv('GF_FORBIDDEN_NAMES', ' , acmecorp ,');
    expect(await main(['forbidden-names', '--root', tmp])).toBe(1);
    vi.stubEnv('GF_FORBIDDEN_NAMES', 'othername');
    expect(await main(['forbidden-names', '--root', tmp])).toBe(0);
  });

  it('ignores # comment lines and blank lines in the file; only comments means exit 2', async () => {
    write('a.txt', 'hello acmecorp\n');
    track();
    write('names', '# a comment\n\n   # another\n');
    delete process.env.GF_FORBIDDEN_NAMES;
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['forbidden-names', '--root', tmp, '--file', path.join(tmp, 'names')])).toBe(2);
    expect(String(err.mock.calls[0]![0])).toContain('no forbidden names configured');
    write('names', '# a comment\nacmecorp\n');
    expect(await main(['forbidden-names', '--root', tmp, '--file', path.join(tmp, 'names')])).toBe(1);
  });

  it('exits 2 with a plain message when --root is not a git repository', async () => {
    vi.stubEnv('GF_FORBIDDEN_NAMES', 'acmecorp');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['forbidden-names', '--root', tmp])).toBe(2);
    expect(String(err.mock.calls[0]![0])).not.toContain('acmecorp');
  });

  it('env wins over the file; the file is used when the env var is unset', async () => {
    write('a.txt', 'hello acmecorp\n');
    track();
    write('names', 'acmecorp\n');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubEnv('GF_FORBIDDEN_NAMES', 'othername');
    expect(await main(['forbidden-names', '--root', tmp, '--file', path.join(tmp, 'names')])).toBe(0);
    delete process.env.GF_FORBIDDEN_NAMES;
    expect(await main(['forbidden-names', '--root', tmp, '--file', path.join(tmp, 'names')])).toBe(1);
  });
});

describe('findTreeNames', () => {
  const makeTree = () => {
    write('tree/factory.yaml', ['schemaVersion: "0.1"', 'name: t', 'repositories:', '  - owner: example', '    name: t', 'workerDefaults:', '  model: claude-haiku-5-5', 'blueprint:', '  worker: foreman', '  start:', '    to: polish', '  stages:', '    polish:', '      worker: foreman', '      prompt: Do it.', '      to: alpha-stage', '    alpha-stage:', '      worker: foreman', '      prompt: Do it.', '      to: end', ''].join('\n'));
    write('tree/workers/foreman/worker.md', '---\ndescription: x\n---\nbody\n');
    return loadTree(path.join(tmp, 'tree'));
  };

  it('reports a stage name in a string literal under the code root', () => {
    const tree = makeTree();
    write('code/a.ts', "export const x = 1;\nexport const label = 'polish';\n");
    const f = findTreeNames([path.join(tmp, 'code')], [tree]);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'names.tree-in-runtime' });
    expect(f[0]!.file.endsWith('a.ts:2')).toBe(true);
  });

  it('ignores comments, partial words and plain single-word identifiers, and exempts foreman, start and end', () => {
    const tree = makeTree();
    write('code/b.ts', "// polish in a comment\nconst polish = 1;\nconst polisher = 2;\nconst s = ['foreman', 'start', 'end'];\n");
    expect(findTreeNames([path.join(tmp, 'code')], [tree])).toEqual([]);
  });

  it('reports a compound name used as an identifier in its camelCase or snake_case form', () => {
    const tree = makeTree();
    write('code/b.ts', 'const alphaStage = 1;\nconst alpha_stage = 2;\nconst AlphaStage = 3;\nconst ALPHA_STAGE = 4;\nconst alphaStager = 5;\nconst alpha = 6;\n');
    const f = findTreeNames([path.join(tmp, 'code')], [tree]);
    expect(f.map((x) => x.file.replace(/^.*\//, ''))).toEqual(['b.ts:1', 'b.ts:2', 'b.ts:3', 'b.ts:4']);
  });

  it('ignores a plain word inside longer prose, matches a whole literal, matches a compound name inside prose', () => {
    const tree = makeTree();
    write('code/c.ts', "const a = 'polish exactly one';\nconst b = ' polish ';\nconst c = 'run alpha-stage now';\nconst d = 'alpha stage';\n");
    const f = findTreeNames([path.join(tmp, 'code')], [tree]);
    expect(f.map((x) => x.file.replace(/^.*\//, ''))).toEqual(['c.ts:2', 'c.ts:3']);
  });

  it('skips test directories and *.test.ts files', () => {
    const tree = makeTree();
    write('code/test/a.ts', "const polish = 1;\n");
    write('code/b.test.ts', "const polish = 1;\n");
    expect(findTreeNames([path.join(tmp, 'code')], [tree])).toEqual([]);
  });

  it('skips end-to-end tests: e2e directories and *.spec.ts files', () => {
    const tree = makeTree();
    write('code/e2e/helper.ts', "export const stage = 'polish';\n");
    write('code/flow.spec.ts', "export const stage = 'polish';\n");
    expect(findTreeNames([path.join(tmp, 'code')], [tree])).toEqual([]);
    write('code/flow.ts', "export const stage = 'polish';\n");
    expect(findTreeNames([path.join(tmp, 'code')], [tree]).map((f) => f.file.replace(/^.*\//, ''))).toEqual(['flow.ts:1']);
  });

  it('gf tree-names exits 1 on a finding and 0 when clean', async () => {
    makeTree();
    write('code/a.ts', "const s = 'polish';\n");
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const dir = path.join(tmp, 'tree');
    expect(await main(['tree-names', '--code', path.join(tmp, 'code'), '--trees', dir])).toBe(1);
    write('code/a.ts', "const s = 'ok';\n");
    expect(await main(['tree-names', '--code', path.join(tmp, 'code'), '--trees', dir])).toBe(0);
  });
});
