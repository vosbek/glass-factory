import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { manifestHash, S3TreeSource, snapshotPrefix } from '@glass-factory/aws';
import type { TreeManifest } from '@glass-factory/aws';
import { loadTree } from '@glass-factory/tree';
import { main } from '../gf.ts';
import '../commands.ts';
import { treeCommitOf } from '../run/tree-pin.ts';
import { planInfra, redeployNeeds } from './plan.ts';
import { publishTree } from './publish.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MINIMAL = path.join(HERE, 'fixtures', 'minimal');

const dirs: string[] = [];
const temp = (tag: string): string => {
  const d = mkdtempSync(path.join(tmpdir(), `gf-publish-${tag}-`));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

function write(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
}

/** A blueprint tree with a stage prompt file, outside git. */
function stagedTree(): string {
  const dir = temp('tree');
  write(dir, {
    'factory.yaml': 'schemaVersion: "0.1"\nname: staged\nrepositories:\n  - owner: example\n    name: x\nworkerDefaults:\n  model: claude-haiku-5-5\nblueprint:\n  worker: boss\n  start:\n    to: draft\n  stages:\n    draft:\n      worker: boss\n      prompt:\n        file: stages/draft.md\n      to: end\n',
    'stages/draft.md': 'Draft the change.\r\nKeep it short.\r\n',
    'workers/boss/worker.md': '---\nworkerRole: foreman\n---\nBoss.\n',
    'workers/boss/skills/notes/SKILL.md': '---\nname: notes\ndescription: Notes.\n---\nTake notes.\n',
  });
  return dir;
}

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The staged tree as the only content of a fresh git repository, committed; `config` is set before the commit. */
function committedTree(config: Record<string, string> = {}, extra: Record<string, string> = {}): string {
  const dir = stagedTree();
  write(dir, extra);
  git(dir, 'init', '-q');
  for (const [k, v] of Object.entries({ 'core.autocrlf': 'false', ...config })) git(dir, 'config', k, v);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'tree');
  return dir;
}

const manifestOf = (out: string, tree: string, commit: string): TreeManifest =>
  JSON.parse(readFileSync(path.join(out, ...snapshotPrefix(tree, commit).split('/'), 'manifest.json'), 'utf8')) as TreeManifest;

/** An S3 client that serves the files of `root` as the objects of bucket `bucket`: key `a/b` is `<root>/a/b`. */
function dirBucket(bucket: string, root: string): S3Client {
  return {
    send: async (cmd: { input: { Bucket?: string; Key?: string } }) => {
      if (cmd.input.Bucket !== bucket) throw new Error(`no bucket ${String(cmd.input.Bucket)}`);
      const file = path.join(root, ...String(cmd.input.Key).split('/'));
      if (!existsSync(file)) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
      const body = new Uint8Array(readFileSync(file));
      return { Body: { transformToByteArray: async () => body } };
    },
  } as unknown as S3Client;
}

async function gf(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await main(argv);
  const text = (s: typeof out) => s.mock.calls.map((c) => String(c[0])).join('');
  const r = { code, out: text(out), err: text(err) };
  out.mockRestore();
  err.mockRestore();
  return r;
}

describe('publishTree', () => {
  it("publish-tree's manifest hash changes when a stage prompt changes and not when a file outside the layout changes", () => {
    const tree = stagedTree();
    const first = publishTree(tree, temp('out'));
    expect(first.treeCommit).toBe(treeCommitOf(tree));

    write(tree, { 'README.md': 'not in the layout\n', '.glass/runs/r-1/state.json': '{}' });
    const outside = publishTree(tree, temp('out'));
    expect(outside.hash).toBe(first.hash);
    expect(outside.treeCommit).toBe(first.treeCommit);
    expect(outside.files.map((f) => f.path)).not.toContain('README.md');

    write(tree, { 'stages/draft.md': 'Draft the change.\r\nKeep it shorter.\r\n' });
    const changed = publishTree(tree, temp('out'));
    expect(changed.hash).not.toBe(first.hash);
    expect(changed.treeCommit).not.toBe(first.treeCommit);
  });

  it('writes the S3TreeSource layout: <tree>/<commit>/manifest.json and files/<path>, hashed over the raw bytes', () => {
    const tree = stagedTree();
    const out = temp('out');
    const m = publishTree(tree, out);
    expect(manifestOf(out, 'staged', m.treeCommit)).toEqual(m);
    expect(m.tree).toBe('staged');
    expect(m.files.map((f) => f.path)).toEqual(['factory.yaml', 'stages/draft.md', 'workers/boss/skills/notes/SKILL.md', 'workers/boss/worker.md']);
    // CRLF is not normalised: the hash is the hash of the bytes on disk.
    expect(m.files.find((f) => f.path === 'stages/draft.md')!.sha256).toBe(sha('Draft the change.\r\nKeep it short.\r\n'));
    expect(m.hash).toBe(manifestHash(m.files));
    const base = path.join(out, 'staged', m.treeCommit);
    expect(readdirSync(out)).toEqual(['staged']);
    expect(readFileSync(path.join(base, 'files', 'stages', 'draft.md'), 'utf8')).toBe('Draft the change.\r\nKeep it short.\r\n');
  });

  it('a published snapshot loads through S3TreeSource', async () => {
    const out = temp('out');
    const m = publishTree(MINIMAL, out);
    const dest = temp('dest');
    const got = await new S3TreeSource('trees-bucket', dirBucket('trees-bucket', out)).fetch('minimal', m.treeCommit, dest);
    expect(got).toEqual(m);
    const loaded = loadTree(dest);
    const original = loadTree(MINIMAL);
    expect(loaded.name).toBe('minimal');
    expect(loaded.files).toEqual(original.files);
    for (const f of original.files) expect(readFileSync(path.join(dest, f))).toEqual(readFileSync(path.join(MINIMAL, f)));
  });

  it('refuses a symlink or junction anywhere in the layout, and leaves no snapshot', (ctx) => {
    const tree = stagedTree();
    const outside = temp('outside');
    write(outside, { 'secret.txt': 'not part of the tree\n' });
    try {
      symlinkSync(outside, path.join(tree, 'workers', 'boss', 'linked'), 'junction');
    } catch (e) {
      // Creating a link needs a privilege some platforms withhold; the refusal is then untestable here.
      console.warn(`skipped: cannot create a symlink or junction here (${e instanceof Error ? e.message : String(e)})`);
      ctx.skip();
    }
    const out = temp('out');
    expect(() => publishTree(tree, out)).toThrow(/^tree\.snapshot-symlink: "workers\/boss\/linked"/);
    expect(readdirSync(out)).toEqual([]);
  });

  it('a clean commit is published from git: an ignored .env is not published', () => {
    const tree = committedTree({}, { '.gitignore': '.env\n' });
    write(tree, { 'workers/boss/.env': 'TOKEN=do-not-publish\n' });
    const m = publishTree(tree, temp('out'));
    expect(m.treeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(m.files.map((f) => f.path)).toEqual(['factory.yaml', 'stages/draft.md', 'workers/boss/skills/notes/SKILL.md', 'workers/boss/worker.md']);
  });

  it('a clean commit is published with its committed bytes, even when a CRLF checkout differs from them', () => {
    const tree = committedTree({ 'core.autocrlf': 'true' }, { 'workers/boss/worker.md': '---\nworkerRole: foreman\n---\nBoss.\nSecond line.\n' });
    const committed = git(tree, 'cat-file', 'blob', 'HEAD:workers/boss/worker.md');
    // A fresh checkout with autocrlf writes CRLF, and git still sees the file as unchanged.
    rmSync(path.join(tree, 'workers', 'boss', 'worker.md'));
    git(tree, 'checkout', '--', 'workers/boss/worker.md');
    expect(readFileSync(path.join(tree, 'workers', 'boss', 'worker.md'), 'utf8')).toBe(committed.replace(/\n/g, '\r\n'));
    expect(git(tree, 'status', '--porcelain')).toBe('');
    const out = temp('out');
    const m = publishTree(tree, out);
    expect(m.treeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(m.files.find((f) => f.path === 'workers/boss/worker.md')!.sha256).toBe(sha(committed));
    expect(readFileSync(path.join(out, 'staged', m.treeCommit, 'files', 'workers', 'boss', 'worker.md'), 'utf8')).toBe(committed);
  });

  it('refuses a committed symlink, and leaves no snapshot', () => {
    // With core.symlinks off, git checks a link out as a small file naming its target, and the tree stays clean.
    const tree = committedTree({ 'core.symlinks': 'false' });
    const blob = execFileSync('git', ['-C', tree, 'hash-object', '-w', '--stdin'], { input: '../../outside', encoding: 'utf8' }).trim();
    git(tree, 'update-index', '--add', '--cacheinfo', `120000,${blob},skills/shared`);
    git(tree, 'commit', '-q', '-m', 'link');
    git(tree, 'checkout', '--', 'skills/shared');
    expect(git(tree, 'status', '--porcelain')).toBe('');
    const out = temp('out');
    expect(() => publishTree(tree, out)).toThrow(/^tree\.snapshot-symlink: "skills\/shared"/);
    expect(readdirSync(out)).toEqual([]);
  });

  it('validates the snapshot it publishes: a stage prompt that is ignored and untracked is tree.invalid, and nothing is written', () => {
    const tree = stagedTree();
    write(tree, { '.gitignore': 'stages/\n' });
    git(tree, 'init', '-q');
    git(tree, 'config', 'core.autocrlf', 'false');
    git(tree, 'add', '-A');
    git(tree, 'commit', '-q', '-m', 'tree without its stage prompt');
    expect(git(tree, 'status', '--porcelain')).toBe('');
    const out = temp('out');
    expect(() => publishTree(tree, out)).toThrow(/^tree\.invalid: .*blueprint\.prompt-file-missing/);
    expect(readdirSync(out)).toEqual([]);
  });

  it('refuses a tree that fails validation, and leaves no snapshot', () => {
    const tree = stagedTree();
    write(tree, { 'workers/boss/worker.md': '---\nworkerRole: foreman\nmodel: 42\n---\nBoss.\n' });
    const out = temp('out');
    expect(() => publishTree(tree, out)).toThrow(/^tree\.invalid: /);
    expect(readdirSync(out)).toEqual([]);
  });

  it('refuses a layout path that S3TreeSource could not load, and leaves no snapshot', () => {
    const tree = stagedTree();
    write(tree, { 'skills/my notes/SKILL.md': '---\nname: my-notes\ndescription: Notes.\n---\nNotes.\n' });
    const out = temp('out');
    expect(() => publishTree(tree, out)).toThrow(/^tree\.snapshot-path: "skills\/my notes\/SKILL\.md"/);
    expect(readdirSync(out)).toEqual([]);
  });

  it('replaces an earlier snapshot of the same commit', () => {
    const tree = stagedTree();
    const out = temp('out');
    const m = publishTree(tree, out);
    const stray = path.join(out, 'staged', m.treeCommit, 'files', 'stray.txt');
    writeFileSync(stray, 'left over');
    publishTree(tree, out);
    expect(existsSync(stray)).toBe(false);
  });
});

describe('gf publish-tree', () => {
  it('writes the snapshot and says where, with its commit and hash', async () => {
    const out = temp('out');
    const r = await gf('publish-tree', '--tree', MINIMAL, '--out', out);
    expect(r.code).toBe(0);
    const commit = treeCommitOf(MINIMAL);
    const m = manifestOf(out, 'minimal', commit);
    expect(r.out).toContain(`minimal ${commit}`);
    expect(r.out).toContain(m.hash);
    expect(r.out).toContain(`${m.files.length} files`);
  });

  it('--deployed <file> (the /<prefix>/deployed parameter\'s value) warns when the tree needs a redeploy, and still publishes (M-2)', async () => {
    const plan = planInfra([loadTree(MINIMAL)]);
    const full = { runtimes: plan.runtimes.map((r) => r.key), models: plan.models, webhooks: [], schedules: [] };
    const file = path.join(temp('deployed'), 'deployed.json');
    writeFileSync(file, JSON.stringify(full));
    const ok = await gf('publish-tree', '--tree', MINIMAL, '--out', temp('out'), '--deployed', file);
    expect(ok.code).toBe(0);
    expect(ok.err).not.toContain('redeploy');
    writeFileSync(file, JSON.stringify({ ...full, runtimes: [], models: [] }));
    const stale = await gf('publish-tree', '--tree', MINIMAL, '--out', temp('out'), '--deployed', file);
    expect(stale.code).toBe(0);
    expect(stale.err).toContain('warning: tree minimal needs a redeploy before its runs can start (run.infra-stale):');
    expect(stale.err).toContain(`runtime ${plan.runtimes[0]!.key}`);
    expect(stale.err).toContain(`model ${plan.models[0]}`);
    writeFileSync(file, 'nope');
    const bad = await gf('publish-tree', '--tree', MINIMAL, '--out', temp('out'), '--deployed', file);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('config.bad-deployed');
  });

  it('redeployNeeds names every runtime, model, webhook and schedule the deployment lacks', () => {
    const plan = { ...planInfra([loadTree(MINIMAL)]),
      webhooks: [{ tree: 'minimal', name: 'alerts', authMode: 'token', secretName: 'T', enabled: true }],
      schedules: [{ tree: 'minimal', automation: 'nightly', schedule: null, cron: '0 3 * * *', timezone: 'UTC' }] };
    const none = { runtimes: [], models: [], webhooks: [], schedules: [] };
    expect(redeployNeeds(plan, none)).toEqual([
      ...plan.runtimes.map((r) => `runtime ${r.key} (workers ${r.workers.join(', ')})`),
      ...plan.models.map((m) => `model ${m}`),
      'webhook minimal/alerts', 'schedule minimal/nightly (0 3 * * * UTC; it never fires)',
    ]);
    expect(redeployNeeds(plan, { runtimes: plan.runtimes.map((r) => r.key), models: plan.models, webhooks: ['minimal/alerts'], schedules: ['minimal/nightly'] })).toEqual([]);
  });

  it('exits 2 on a usage error or a folder that is no tree', async () => {
    expect((await gf('publish-tree', '--tree', MINIMAL)).code).toBe(2);
    const bad = await gf('publish-tree', '--tree', temp('empty'), '--out', temp('out'));
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('no factory.yaml');
  });
});
