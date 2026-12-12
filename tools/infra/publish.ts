// Tree snapshots for a deployment: `gf publish-tree` writes a tree's SPEC.md §2 layout files and their manifest in
// the layout S3TreeSource reads (packages/aws trees.ts), under the tree's pin (the plan-2 rule, `treeCommitOf`). The
// owner's deploy step uploads the folder with `aws s3 sync` and sets `/<prefix>/trees/<tree>/commit`; this tool makes
// no AWS call. A snapshot that fails validation is refused (the deploy check, run on the files published), and so is
// a link anywhere in its layout (SPEC.md §2: links are not followed). A clean commit is read from git, so the snapshot is exactly that commit:
// no ignored file, and the committed bytes whatever the checkout's line endings. A dirty or local tree is read from
// disk, byte for byte. The hashes are over the bytes published.
// @anchor support: writes a tree snapshot (layout files and manifest) that S3TreeSource loads, pinned by the tree pin rule
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { manifestHash, snapshotPrefix } from '@glass-factory/aws';
import type { TreeManifest } from '@glass-factory/aws';
import type { Tree } from '@glass-factory/tree';
import { checkTree, loadVocabulary } from '@glass-factory/tree';
import { LAYOUT, treeCommitOf, walkLayout } from '../run/tree-pin.ts';

/** A snapshot path segment S3TreeSource accepts (packages/aws trees.ts). */
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const loadable = (p: string): boolean => p.split('/').every((s) => SEGMENT.test(s) && s !== '.' && s !== '..');
const inLayout = (p: string): boolean => LAYOUT.includes(p.split('/')[0]!);
const symlinkRefused = (p: string) =>
  new Error(`tree.snapshot-symlink: "${p}" is a symlink; a tree is read without following links (SPEC.md §2), so it cannot be published with one`);

const GIT_MAX = 1024 * 1024 * 1024;

/**
 * The layout files of git tree object `object` (a clean pin) and their committed bytes: `git ls-tree -r -z` then
 * `git cat-file --batch`. Refuses a link (mode 120000) and a submodule (160000) in the layout.
 */
function fromGit(dir: string, object: string): { path: string; body: Buffer }[] {
  const listing = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '-z', '--full-tree', object], { maxBuffer: GIT_MAX, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
  const blobs: { path: string; oid: string }[] = [];
  for (const line of listing.split('\0')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    const p = line.slice(tab + 1);
    if (!inLayout(p)) continue;
    if (mode === '120000') throw symlinkRefused(p);
    if (mode === '160000') throw new Error(`tree.snapshot-submodule: "${p}" is a git submodule; a tree snapshot holds only the tree's own files`);
    blobs.push({ path: p, oid: oid! });
  }
  if (blobs.length === 0) return [];
  const out = execFileSync('git', ['-C', dir, 'cat-file', '--batch'], { input: `${blobs.map((b) => b.oid).join('\n')}\n`, maxBuffer: GIT_MAX, stdio: ['pipe', 'pipe', 'pipe'] });
  let at = 0;
  return blobs.map((b) => {
    const nl = out.indexOf(0x0a, at);
    const [oid, type, size] = out.subarray(at, nl).toString('utf8').split(' ');
    if (oid !== b.oid || type !== 'blob' || size === undefined) throw new Error(`tree.snapshot-git: cannot read ${b.path} (${b.oid}) from git`);
    const body = out.subarray(nl + 1, nl + 1 + Number(size));
    at = nl + 1 + Number(size) + 1;
    return { path: b.path, body: Buffer.from(body) };
  });
}

/** The layout files of the tree on disk and their bytes; refuses a link anywhere in the layout. */
function fromDisk(dir: string): { path: string; body: Buffer }[] {
  const { files, links } = walkLayout(dir);
  if (links.length > 0) throw symlinkRefused(links[0]!);
  return files.map((p) => ({ path: p, body: readFileSync(path.join(dir, ...p.split('/'))) }));
}

/** Writes `entries` under `base` (each at `<base>/<path>`). */
function writeEntries(base: string, entries: { path: string; body: Buffer }[]): void {
  for (const e of entries) {
    const file = path.join(base, ...e.path.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, e.body);
  }
}

/**
 * The deploy check on exactly what will be published: `entries` are written to a temp folder and checked there, so a
 * file the snapshot lacks (an ignored, untracked stage prompt of a clean commit) fails as it would after deploy.
 * Refuses (`tree.invalid`) a snapshot that fails validation; returns the tree it holds.
 */
function validated(entries: { path: string; body: Buffer }[]): Tree {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gf-publish-check-'));
  try {
    writeEntries(tmp, entries);
    const { tree, findings, ok } = checkTree(tmp, loadVocabulary());
    if (!ok) {
      const errors = findings.filter((f) => f.level === 'error');
      throw new Error(`tree.invalid: the tree fails validation with ${errors.length} error${errors.length === 1 ? '' : 's'}, first ${errors[0]!.rule} in ${errors[0]!.file}: ${errors[0]!.message} (see gf check-tree)`);
    }
    return tree;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Writes the snapshot of the tree in `dir` to `<out>/<tree>/<treeCommit>/`: `manifest.json` and each layout file at
 * `files/<path>`, replacing an earlier snapshot of the same commit. Refuses, writing nothing: a snapshot that fails
 * validation (`tree.invalid`; the files published are the files checked), a link in its layout
 * (`tree.snapshot-symlink`), a submodule (`tree.snapshot-submodule`), a file path S3TreeSource would refuse and a tree
 * name or commit that is not one plain segment (`tree.snapshot-path`). Returns the manifest.
 */
export function publishTree(dir: string, out: string): TreeManifest {
  if (!existsSync(path.join(dir, 'factory.yaml'))) throw new Error(`no factory.yaml in ${path.resolve(dir)}`);
  const treeCommit = treeCommitOf(dir);
  const entries = (/^[0-9a-f]{40}$/.test(treeCommit) ? fromGit(dir, treeCommit) : fromDisk(dir)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bad = entries.find((e) => !loadable(e.path));
  if (bad !== undefined) throw new Error(`tree.snapshot-path: "${bad.path}" cannot be published: each part of a tree file's path must be letters, digits, ".", "_" or "-"`);
  const tree = validated(entries);
  const prefix = snapshotPrefix(tree.name, treeCommit);
  const files = entries.map((e) => ({ path: e.path, sha256: createHash('sha256').update(e.body).digest('hex') }));
  const manifest: TreeManifest = { tree: tree.name, treeCommit, files, hash: manifestHash(files) };

  const base = path.join(out, ...prefix.split('/').filter((s) => s !== ''));
  rmSync(base, { recursive: true, force: true });
  writeEntries(path.join(base, 'files'), entries);
  writeFileSync(path.join(base, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
