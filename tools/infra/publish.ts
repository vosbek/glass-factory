// Tree snapshots for a deployment: `gf publish-tree` writes a tree's SPEC.md §2 layout files and their manifest in
// the layout S3TreeSource reads (packages/aws trees.ts), under the tree's pin (the plan-2 rule, `treeCommitOf`). The
// owner's deploy step uploads the folder with `aws s3 sync` and sets `/<prefix>/trees/<tree>/commit`; this tool makes
// no AWS call. Files are copied byte for byte, so the hashes are over the bytes on disk (line endings untouched).
// @anchor support: writes a tree snapshot (layout files and manifest) that S3TreeSource loads, pinned by the tree pin rule
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { manifestHash, snapshotPrefix } from '@glass-factory/aws';
import type { TreeManifest } from '@glass-factory/aws';
import { loadTree } from '@glass-factory/tree';
import { layoutFiles, treeCommitOf } from '../run/tree-pin.ts';

/** A snapshot path segment S3TreeSource accepts (packages/aws trees.ts). */
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const loadable = (p: string): boolean => p.split('/').every((s) => SEGMENT.test(s) && s !== '.' && s !== '..');

/**
 * Writes the snapshot of the tree in `dir` to `<out>/<tree>/<treeCommit>/`: `manifest.json` and each layout file at
 * `files/<path>`, replacing an earlier snapshot of the same commit. Refuses (`tree.snapshot-path`, nothing written) a
 * file path S3TreeSource would refuse, and a tree name or commit that is not one plain segment. Returns the manifest.
 */
export function publishTree(dir: string, out: string): TreeManifest {
  const tree = loadTree(dir); // throws when dir holds no factory.yaml
  const treeCommit = treeCommitOf(dir);
  const prefix = snapshotPrefix(tree.name, treeCommit);
  const paths = layoutFiles(dir);
  const bad = paths.find((p) => !loadable(p));
  if (bad !== undefined) throw new Error(`tree.snapshot-path: "${bad}" cannot be published: each part of a tree file's path must be letters, digits, ".", "_" or "-"`);
  const bodies = paths.map((p) => readFileSync(path.join(dir, ...p.split('/'))));
  const files = paths.map((p, i) => ({ path: p, sha256: createHash('sha256').update(bodies[i]!).digest('hex') }));
  const manifest: TreeManifest = { tree: tree.name, treeCommit, files, hash: manifestHash(files) };

  const base = path.join(out, ...prefix.split('/').filter((s) => s !== ''));
  rmSync(base, { recursive: true, force: true });
  for (const [i, p] of paths.entries()) {
    const file = path.join(base, 'files', ...p.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bodies[i]!);
  }
  writeFileSync(path.join(base, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
