import { mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { placeTree, TREES_ROOT, treeDir } from '../src/index.ts';

const fetchInto = (files: Record<string, string>) => async (dir: string) => {
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
};

describe('the tree snapshot cache', () => {
  it('a runner keeps its snapshots under the root-owned /var/lib/gf/trees, at <root>/<tree>/<commit>', () => {
    expect(TREES_ROOT).toBe('/var/lib/gf/trees');
    expect(treeDir(TREES_ROOT, 'minimal', 'abc123')).toBe(join('/var/lib/gf/trees', 'minimal', 'abc123'));
    for (const [name, commit] of [['..', 'c'], ['a/b', 'c'], ['t', '../x'], ['t', '']]) expect(() => treeDir(TREES_ROOT, name!, commit!)).toThrow(/^tree\.snapshot-path/);
  });

  it('fetches into a fresh dir and renames it into place whole; a failed fetch leaves nothing', async () => {
    const root = join(await mkdtemp(join(tmpdir(), 'gf-trees-')), 'trees');
    const seen: string[] = [];
    const dir = await placeTree(root, 'minimal', 'c1', async (into) => {
      seen.push(into);
      await fetchInto({ 'factory.yaml': 'name: minimal\n' })(into);
    });
    expect(dir).toBe(join(root, 'minimal', 'c1'));
    expect(seen[0]).not.toBe(dir);
    expect(seen[0]!.startsWith(join(root, 'minimal', '.fetch-'))).toBe(true);
    expect(await readFile(join(dir, 'factory.yaml'), 'utf8')).toBe('name: minimal\n');
    if (process.platform !== 'win32') expect((await stat(dir)).mode & 0o777).toBe(0o755);
    await expect(placeTree(root, 'minimal', 'c2', async () => { throw new Error('tree.snapshot-hash: bad'); })).rejects.toThrow(/snapshot-hash/);
    expect((await readdir(join(root, 'minimal'))).sort()).toEqual(['c1']);
    // An earlier process's snapshot at the path is replaced, never written into.
    await writeFile(join(dir, 'stale.txt'), 'old');
    await placeTree(root, 'minimal', 'c1', fetchInto({ 'factory.yaml': 'name: minimal\n' }));
    expect(await readdir(dir)).toEqual(['factory.yaml']);
  });

  // Links on win32 need a privilege the test runner lacks: these run on Linux CI.
  it.skipIf(process.platform === 'win32')('a planted link at the snapshot\'s path, or at its tree\'s dir, is never written through (real filesystem; skipped on win32, where symlinks need privileges)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gf-trees-'));
    const outside = await mkdtemp(join(tmpdir(), 'gf-outside-'));
    await writeFile(join(outside, 'host.conf'), 'host');
    await mkdir(join(root, 'minimal'));
    await symlink(outside, join(root, 'minimal', 'c1'));
    const dir = await placeTree(root, 'minimal', 'c1', fetchInto({ 'factory.yaml': 'x' }));
    expect(await readdir(outside)).toEqual(['host.conf']);
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect(await readdir(dir)).toEqual(['factory.yaml']);
    // The tree's own dir a link: refused before anything is fetched.
    await symlink(outside, join(root, 'other'));
    let fetched = false;
    await expect(placeTree(root, 'other', 'c1', async () => void (fetched = true))).rejects.toThrow(/^tree\.snapshot-path/);
    expect(fetched).toBe(false);
    expect(await readdir(outside)).toEqual(['host.conf']);
  });
});
