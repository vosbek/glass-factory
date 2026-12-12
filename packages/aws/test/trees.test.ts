import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { manifestHash, S3TreeSource, snapshotPrefix, type TreeManifest } from '../src/index.ts';
import { fakeBucket } from './fakes.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const FILES: Record<string, string> = { 'factory.yaml': 'name: acme-tree\n', 'workers/boss/worker.md': '---\nworkerRole: foreman\n---\nYou are boss.\n' };

/** Uploads a snapshot as `gf publish-tree` lays it out, then lets the test spoil it. */
function publish(spoil: (m: TreeManifest, objects: Map<string, Uint8Array>) => void = () => {}) {
  const bucket = fakeBucket();
  const files = Object.entries(FILES).map(([path, text]) => ({ path, sha256: sha(text) }));
  const manifest: TreeManifest = { tree: 'acme-tree', treeCommit: 'c0ffee', files, hash: manifestHash(files) };
  const base = `trees-bucket/${snapshotPrefix('acme-tree', 'c0ffee')}`;
  for (const [path, text] of Object.entries(FILES)) bucket.objects.set(`${base}files/${path}`, Buffer.from(text));
  spoil(manifest, bucket.objects);
  bucket.objects.set(`${base}manifest.json`, Buffer.from(JSON.stringify(manifest)));
  return { source: new S3TreeSource('trees-bucket', bucket.client), dir: mkdtempSync(join(tmpdir(), 'gf-tree-')), base, bucket };
}

describe('S3TreeSource', () => {
  it('downloads a snapshot and writes its files', async () => {
    const { source, dir } = publish();
    const m = await source.fetch('acme-tree', 'c0ffee', dir);
    expect(m.hash).toBe(manifestHash(m.files));
    for (const [path, text] of Object.entries(FILES)) expect(readFileSync(join(dir, path), 'utf8')).toBe(text);
  });

  it('S3TreeSource rejects a snapshot whose manifest hash differs', async () => {
    const { source, dir } = publish((m) => {
      m.hash = sha('something else');
    });
    await expect(source.fetch('acme-tree', 'c0ffee', dir)).rejects.toThrow(/^tree\.snapshot-hash: /);
    expect(existsSync(join(dir, 'factory.yaml'))).toBe(false);
  });

  it('rejects a file whose content differs from its manifest entry, and writes nothing', async () => {
    const { source, dir } = publish((_m, objects) => {
      objects.set(`trees-bucket/${snapshotPrefix('acme-tree', 'c0ffee')}files/workers/boss/worker.md`, Buffer.from('tampered'));
    });
    await expect(source.fetch('acme-tree', 'c0ffee', dir)).rejects.toThrow(/^tree\.snapshot-file: .*workers\/boss\/worker\.md/);
    expect(existsSync(join(dir, 'factory.yaml'))).toBe(false);
  });

  it('rejects a manifest for another tree or commit, and a path that leaves the folder', async () => {
    const other = publish((m) => {
      m.treeCommit = 'beef';
    });
    await expect(other.source.fetch('acme-tree', 'c0ffee', other.dir)).rejects.toThrow(/^tree\.snapshot-mismatch: /);
    const escape = publish((m) => {
      m.files.push({ path: '../outside.txt', sha256: sha('x') });
      m.hash = manifestHash(m.files);
    });
    await expect(escape.source.fetch('acme-tree', 'c0ffee', escape.dir)).rejects.toThrow(/^tree\.snapshot-path: /);
    await expect(escape.source.fetch('acme-tree', '../c0ffee', escape.dir)).rejects.toThrow(/^tree\.snapshot-path: /);
  });

  it('the manifest hash depends on every path and file hash, not on their order', () => {
    const files = [{ path: 'a', sha256: sha('1') }, { path: 'b', sha256: sha('2') }];
    expect(manifestHash([...files].reverse())).toBe(manifestHash(files));
    expect(manifestHash([files[0]!, { path: 'b', sha256: sha('3') }])).not.toBe(manifestHash(files));
    expect(manifestHash([files[0]!, { path: 'c', sha256: sha('2') }])).not.toBe(manifestHash(files));
  });
});
