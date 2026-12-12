// Published tree snapshots in S3: what a deployed run loads, at the commit the deployment pinned. `gf publish-tree`
// (Task 8) writes the snapshot in this layout, and this module defines it.
// @anchor support: downloads a published tree snapshot from S3 and checks it against its manifest
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';

/** `manifest.json` of a snapshot. */
export interface TreeManifest {
  tree: string;
  /** The tree commit (the plan-2 pin rule) the snapshot was taken at. */
  treeCommit: string;
  /** Every file of the snapshot, by its path relative to the tree folder (with `/`), and the sha256 of its bytes. */
  files: { path: string; sha256: string }[];
  /** `manifestHash(files)`. */
  hash: string;
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const segment = (s: string): boolean => SEGMENT.test(s) && s !== '.' && s !== '..';
const HEX64 = /^[0-9a-f]{64}$/;
const sha256 = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');

/**
 * Where a snapshot lives in the trees bucket: `<tree>/<treeCommit>/`, holding `manifest.json` and each file at
 * `files/<path>`. Refuses (`tree.snapshot-path`) a tree or commit that is not one plain segment.
 */
export function snapshotPrefix(tree: string, commit: string): string {
  if (!segment(tree) || !segment(commit)) throw new Error(`tree.snapshot-path: "${tree}" at "${commit}" does not name a snapshot`);
  return `${tree}/${commit}/`;
}

/** The hash over a snapshot's files: sha256 of `<path>\0<sha256>\n` for each file, sorted by path. */
export function manifestHash(files: { path: string; sha256: string }[]): string {
  const lines = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => `${f.path}\0${f.sha256}\n`);
  return sha256(lines.join(''));
}

/** A relative path that stays inside the folder: plain segments joined by `/`. */
const safePath = (p: string): boolean => p.split('/').every(segment);

function parseManifest(text: string): TreeManifest {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    throw new Error('tree.snapshot-manifest: manifest.json is not JSON');
  }
  const o = m as Partial<TreeManifest> | null;
  const ok =
    o !== null && typeof o === 'object' && typeof o.tree === 'string' && typeof o.treeCommit === 'string' && typeof o.hash === 'string' && Array.isArray(o.files)
    && o.files.every((f) => f !== null && typeof f === 'object' && typeof f.path === 'string' && typeof f.sha256 === 'string' && HEX64.test(f.sha256));
  if (!ok) throw new Error('tree.snapshot-manifest: manifest.json is not a snapshot manifest');
  return o as TreeManifest;
}

/** Reads published tree snapshots from the trees bucket. */
export class S3TreeSource {
  constructor(
    private readonly bucket: string,
    private readonly client: S3Client,
  ) {}

  /**
   * Downloads the snapshot of `tree` at `commit` into `dir` and returns its manifest. Before writing anything it
   * checks that the manifest is for this tree and commit (`tree.snapshot-mismatch`), that its hash is the hash of its
   * file list (`tree.snapshot-hash`), that every path stays inside `dir` (`tree.snapshot-path`), and that every file's
   * bytes have the hash the manifest lists (`tree.snapshot-file`).
   */
  async fetch(tree: string, commit: string, dir: string): Promise<TreeManifest> {
    const base = snapshotPrefix(tree, commit);
    const m = parseManifest(new TextDecoder().decode(await this.object(`${base}manifest.json`)));
    if (m.tree !== tree || m.treeCommit !== commit) {
      throw new Error(`tree.snapshot-mismatch: the snapshot at ${base} is of "${m.tree}" at "${m.treeCommit}", not "${tree}" at "${commit}"`);
    }
    if (manifestHash(m.files) !== m.hash) throw new Error(`tree.snapshot-hash: the manifest of ${base} does not match its hash`);
    const seen = new Set<string>();
    for (const f of m.files) {
      if (!safePath(f.path) || seen.has(f.path)) throw new Error(`tree.snapshot-path: "${f.path}" is not a file path of the snapshot`);
      seen.add(f.path);
    }
    const bodies = await Promise.all(
      m.files.map(async (f) => {
        const body = await this.object(`${base}files/${f.path}`);
        if (sha256(body) !== f.sha256) throw new Error(`tree.snapshot-file: ${f.path} does not match its hash in the manifest`);
        return body;
      }),
    );
    for (const [i, f] of m.files.entries()) {
      const file = join(dir, ...f.path.split('/'));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bodies[i]!);
    }
    return m;
  }

  private async object(key: string): Promise<Uint8Array> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (res.Body === undefined) throw new Error(`tree.snapshot: ${key} has no body`);
    return res.Body.transformToByteArray();
  }
}
