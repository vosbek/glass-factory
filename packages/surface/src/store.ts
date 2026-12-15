// The surface's records (people, invites, sessions, and later the room): a small Collection port with an in-memory
// adapter for tests and a JSON-file adapter for local runs. The file adapter writes one JSON array per collection,
// to a synced temp file renamed over the committed one, behind an in-process lock and a lock file, so concurrent
// updates from one process or several (a CLI command beside a running server) all apply, and a crash or power loss
// mid-write leaves the last committed file whole.
// @anchor support: stores for the surface's people, invites and sessions, in memory or in JSON files
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/**
 * A keyed set of records. `put` with `ifAbsent` writes only when no record has that id and returns false when one
 * does (otherwise it always writes and returns true). `update` gives `fn` the current record and stores what it
 * returns; returning null deletes the record. `update` on a missing id returns null without calling `fn`. Every
 * record handed out is a copy.
 */
export interface Collection<T extends { id: string }> {
  get(id: string): Promise<T | null>;
  put(rec: T, opts?: { ifAbsent?: boolean }): Promise<boolean>;
  update(id: string, fn: (cur: T) => T | null): Promise<T | null>;
  list(): Promise<T[]>;
  delete(id: string): Promise<void>;
}

/** An async mutual-exclusion lock: `run` calls `fn` once every earlier call has settled. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<R>(fn: () => Promise<R> | R): Promise<R> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

const copy = <T>(x: T): T => structuredClone(x);

/** Records in a Map, for tests and the demo. Every call is atomic already (no await between read and write). */
export class MemoryCollection<T extends { id: string }> implements Collection<T> {
  private readonly recs = new Map<string, T>();

  async get(id: string): Promise<T | null> {
    const r = this.recs.get(id);
    return r === undefined ? null : copy(r);
  }

  async put(rec: T, opts: { ifAbsent?: boolean } = {}): Promise<boolean> {
    if (opts.ifAbsent && this.recs.has(rec.id)) return false;
    this.recs.set(rec.id, copy(rec));
    return true;
  }

  async update(id: string, fn: (cur: T) => T | null): Promise<T | null> {
    const cur = this.recs.get(id);
    if (cur === undefined) return null;
    const next = fn(copy(cur));
    if (next === null) {
      this.recs.delete(id);
      return null;
    }
    const stored = { ...next, id };
    this.recs.set(id, copy(stored));
    return copy(stored);
  }

  async list(): Promise<T[]> {
    return [...this.recs.values()].map(copy);
  }

  async delete(id: string): Promise<void> {
    this.recs.delete(id);
  }
}

// One in-process lock per file. The key is the absolute path, lowercased on Windows, whose paths ignore case.
const locks = new Map<string, Mutex>();
const lockFor = (file: string) => {
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  let m = locks.get(key);
  if (!m) locks.set(key, (m = new Mutex()));
  return m;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** A lock file older than this is left by a process that died holding it, and is removed. */
export const LOCK_STALE_MS = 10_000;
/** How long to wait for a lock file before giving up with an error. */
const LOCK_WAIT_MS = 60_000;

const BUSY = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

/** The owner token in a lock file, or null when there is no lock file (or it cannot be read just now). */
async function lockToken(lock: string): Promise<string | null> {
  try {
    return await readFile(lock, 'utf8');
  } catch (e) {
    if (codeOf(e) === 'ENOENT' || BUSY.has(codeOf(e) ?? '')) return null;
    throw e;
  }
}

/**
 * Takes the cross-process lock `lock` by creating it exclusively with a token of our own in it, retrying with a
 * small growing backoff, and returns the token. Windows reports a file being deleted as EPERM, so that counts as
 * busy. If writing the token fails, the half-made lock file is removed before the error is thrown.
 */
async function takeLockFile(lock: string): Promise<string> {
  const token = `${process.pid}.${randomUUID()}\n`;
  const start = Date.now();
  for (let i = 0; ; i++) {
    let fh: FileHandle | null = null;
    try {
      fh = await open(lock, 'wx');
    } catch (e) {
      if (!BUSY.has(codeOf(e) ?? '')) throw e;
    }
    if (fh) {
      try {
        await fh.writeFile(token);
        await fh.close();
      } catch (e) {
        await fh.close().catch(() => undefined);
        await rm(lock, { force: true }).catch(() => undefined);
        throw e;
      }
      return token;
    }
    if (await stealIfStale(lock)) continue;
    if (Date.now() - start > LOCK_WAIT_MS) throw new Error(`could not take the lock ${lock} within ${LOCK_WAIT_MS / 1000} s`);
    await sleep(Math.min(5 * (i + 1), 50) + Math.random() * 5);
  }
}

const isStale = async (path: string) => Date.now() - (await stat(path)).mtimeMs > LOCK_STALE_MS;

/**
 * Removes `lock` when it is older than LOCK_STALE_MS (left by a process that died holding it). Only the waiter that
 * holds the steal claim `<lock>.steal`, taken by exclusive create, may remove it, and only when it is still the stale
 * lock that waiter saw (the same token, still old). While the claim is held no other waiter moves or removes `lock`,
 * and no one can create a new lock while the stale one is there, so a live lock is never touched: a waiter that saw
 * the stale lock but takes the claim after another waiter stole it finds a different token and backs off. A claim
 * older than LOCK_STALE_MS was left by a process that died mid-steal, and is removed.
 * → true when the caller should try to create the lock again at once (a steal, or the lock is gone).
 */
async function stealIfStale(lock: string): Promise<boolean> {
  try {
    if (!(await isStale(lock))) return false;
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return true; // released between the create and the stat
    if (BUSY.has(codeOf(e) ?? '')) return false;
    throw e;
  }
  const seen = await lockToken(lock);
  if (seen === null) return false;
  const claim = `${lock}.steal`;
  let fh: FileHandle;
  try {
    fh = await open(claim, 'wx');
  } catch (e) {
    if (!BUSY.has(codeOf(e) ?? '')) throw e;
    await removeIfStale(claim); // another waiter is stealing, or one died doing it
    return false;
  }
  try {
    await fh.close();
    if ((await lockToken(lock)) !== seen || !(await isStale(lock))) return false; // stolen already, maybe retaken
    await rm(lock);
    return true;
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return true;
    if (BUSY.has(codeOf(e) ?? '')) return false;
    throw e;
  } finally {
    await rm(claim, { force: true }).catch(() => undefined);
  }
}

/** Removes `path` when it is older than LOCK_STALE_MS; a file that is gone or busy just now is left for later. */
async function removeIfStale(path: string): Promise<void> {
  try {
    if (await isStale(path)) await rm(path, { force: true });
  } catch (e) {
    if (codeOf(e) !== 'ENOENT' && !BUSY.has(codeOf(e) ?? '')) throw e;
  }
}

/**
 * Releases `lock` when it still holds `token` (a lock stolen as stale after LOCK_STALE_MS belongs to someone else
 * now). Never throws: an error is logged, and the stale timeout frees a lock file left behind, so a failed release
 * can never turn a committed write into a reported failure.
 */
async function releaseLockFile(lock: string, token: string): Promise<void> {
  try {
    if ((await lockToken(lock)) === token) await rm(lock, { force: true });
  } catch (e) {
    console.warn(`could not release the lock ${lock}: ${(e as Error).message}`);
  }
}

/**
 * One JSON array in `file`. Nothing is cached: every call reads the committed file.
 *
 * A change (`put`, `update`, `delete`) runs under two locks: the file's in-process mutex, then the lock file
 * `<file>.lock`, taken by exclusive create, so a second process (a `gf surface` command beside a running server)
 * waits its turn too. The lock file holds a token of its owner's, and is released only by that owner. A lock file
 * older than LOCK_STALE_MS is taken to be left by a crashed process, and one waiter, holding the steal claim
 * `<file>.lock.steal`, removes it (stealIfStale). Under both locks a change reads the file, changes the array, and writes it to a temp file of its
 * own, `<file>.<pid>.<uuid>.tmp`, synced to disk, then renamed over `file` (the temp file is removed if that fails).
 *
 * Reads take only the in-process mutex: the rename is atomic, so a reader sees the old file or the new one whole.
 * On Windows, though, a reader in another process that has the file open at the moment of the rename makes it fail
 * with EPERM. The rename is retried 10 times (about half a second in all); if it still fails, the change is reported
 * as an error and nothing is half-written: `file` keeps its last committed content and the temp file is removed.
 *
 * Residual gap: if a live holder takes longer than LOCK_STALE_MS, or a process dies holding the steal claim and two
 * waiters then remove that stale claim at once, two processes can hold the lock at once. Changes and steals take
 * milliseconds, so either needs a process stalled for 10 s, or a crash mid-steal and then a race.
 *
 * A stale temp file left by a crash is never read and never renamed: the committed file is the truth. A missing
 * file is an empty collection; a file that is not a JSON array throws.
 */
export class FileCollection<T extends { id: string }> implements Collection<T> {
  private readonly file: string;
  private readonly lock: Mutex;

  constructor(file: string) {
    this.file = resolve(file);
    this.lock = lockFor(this.file);
  }

  private async read(): Promise<T[]> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return [];
      throw e;
    }
    const recs: unknown = JSON.parse(text);
    if (!Array.isArray(recs)) throw new Error(`${this.file} is not a JSON array`);
    return recs as T[];
  }

  private async write(recs: T[]): Promise<void> {
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const fh = await open(tmp, 'w');
      try {
        await fh.writeFile(`${JSON.stringify(recs, null, 2)}\n`);
        await fh.datasync();
      } finally {
        await fh.close();
      }
      // Windows may refuse a rename for a moment while another reader (an indexer, a virus scan) holds the target.
      for (let i = 0; ; i++) {
        try {
          await rename(tmp, this.file);
          return;
        } catch (e) {
          const code = codeOf(e);
          if (i >= 9 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
          await sleep(10 * (i + 1));
        }
      }
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /** Reads the file, lets `fn` change the array, and writes it back when `fn` says it changed. Under both locks. */
  private change<R>(fn: (recs: T[]) => { changed: boolean; result: R }): Promise<R> {
    return this.lock.run(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const lockFile = `${this.file}.lock`;
      const token = await takeLockFile(lockFile);
      try {
        const recs = await this.read();
        const { changed, result } = fn(recs);
        if (changed) await this.write(recs);
        return result;
      } finally {
        await releaseLockFile(lockFile, token);
      }
    });
  }

  get(id: string): Promise<T | null> {
    return this.lock.run(async () => (await this.read()).find((r) => r.id === id) ?? null);
  }

  put(rec: T, opts: { ifAbsent?: boolean } = {}): Promise<boolean> {
    return this.change((recs) => {
      const i = recs.findIndex((r) => r.id === rec.id);
      if (i >= 0 && opts.ifAbsent) return { changed: false, result: false };
      if (i >= 0) recs[i] = copy(rec);
      else recs.push(copy(rec));
      return { changed: true, result: true };
    });
  }

  update(id: string, fn: (cur: T) => T | null): Promise<T | null> {
    return this.change((recs) => {
      const i = recs.findIndex((r) => r.id === id);
      if (i < 0) return { changed: false, result: null };
      const next = fn(copy(recs[i]!));
      if (next === null) {
        recs.splice(i, 1);
        return { changed: true, result: null };
      }
      recs[i] = copy({ ...next, id });
      return { changed: true, result: copy(recs[i]!) };
    });
  }

  list(): Promise<T[]> {
    return this.lock.run(() => this.read());
  }

  delete(id: string): Promise<void> {
    return this.change((recs) => {
      const i = recs.findIndex((r) => r.id === id);
      if (i >= 0) recs.splice(i, 1);
      return { changed: i >= 0, result: undefined };
    });
  }
}
