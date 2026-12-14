// The stale notice (Review Focus 7): a fingerprint of HEAD and the watched files, taken at start and checked again at
// most once per interval. When the tree, the graphs or the source change on disk while a gate waits, the app says so,
// and the server refuses an answer instead of resuming the run on a definition it did not load.
// @anchor support: the startup fingerprint of HEAD and the watched files, and the spaced check behind the stale notice
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Git } from './versions.ts';

/**
 * A sha256 over `git rev-parse HEAD` and the bytes of each file in `paths` (relative to `repo`, each once, in order).
 * A missing file hashes as `missing`; any other read error is thrown.
 */
export function fingerprint(git: Git, repo: string, paths: string[]): string {
  const hash = createHash('sha256').update(git('rev-parse', 'HEAD').trim()).update('\0');
  for (const file of new Set(paths)) {
    hash.update(file).update('\0');
    let bytes: Buffer | null;
    try {
      bytes = readFileSync(path.resolve(repo, file));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
      bytes = null;
    }
    // A present file is tagged, so one whose bytes are the word `missing` is not taken for a missing one.
    if (bytes === null) hash.update('missing');
    else hash.update('file\0').update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export const MIN_INTERVAL_MS = 10_000;

/** Watches HEAD and `paths` against the fingerprint taken when it was made. */
export class RevisionWatch {
  readonly signature: string;
  private readonly interval: number;
  private readonly clock: () => number;
  private checked: number;
  private stale = false;

  constructor(
    private readonly git: Git,
    private readonly repo: string,
    private readonly paths: string[],
    opts: { minIntervalMs?: number; clock?: () => number } = {},
  ) {
    this.interval = opts.minIntervalMs ?? MIN_INTERVAL_MS;
    this.clock = opts.clock ?? Date.now;
    this.signature = fingerprint(git, repo, paths);
    this.checked = this.clock();
  }

  /** The start signature, and whether the files differ from it now. Hashes at most once per interval; an error while hashing counts as stale. */
  check(): { signature: string; stale: boolean } {
    const now = this.clock();
    if (now - this.checked >= this.interval) {
      try {
        this.stale = fingerprint(this.git, this.repo, this.paths) !== this.signature;
      } catch {
        this.stale = true;
      }
      this.checked = now;
    }
    return { signature: this.signature, stale: this.stale };
  }
}
