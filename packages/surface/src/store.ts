// The surface's records (people, invites, sessions, and later the room): a small Collection port with an in-memory
// adapter for tests and a JSON-file adapter for local runs. The file adapter writes one JSON array per collection,
// to a synced temp file renamed over the committed one, behind an in-process lock and a lock file, so concurrent
// updates from one process or several (a CLI command beside a running server) all apply, and a crash or power loss
// mid-write leaves the last committed file whole.
// @anchor support: stores for the surface's people, invites and sessions, in memory or in JSON files
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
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

/**
 * Takes the cross-process lock `lock` by creating it exclusively, retrying with a small growing backoff. A lock file
 * older than LOCK_STALE_MS is removed as stale. Windows reports a file being deleted as EPERM, so that counts as busy.
 */
async function takeLockFile(lock: string): Promise<void> {
  const start = Date.now();
  for (let i = 0; ; i++) {
    try {
      const fh = await open(lock, 'wx');
      try {
        await fh.writeFile(`${process.pid}\n`);
      } finally {
        await fh.close();
      }
      return;
    } catch (e) {
      const code = codeOf(e);
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw e;
    }
    try {
      if (Date.now() - (await stat(lock)).mtimeMs > LOCK_STALE_MS) {
        await rm(lock, { force: true });
        continue;
      }
    } catch (e) {
      if (codeOf(e) === 'ENOENT') continue; // released between the create and the stat
      throw e;
    }
    if (Date.now() - start > LOCK_WAIT_MS) throw new Error(`could not take the lock ${lock} within ${LOCK_WAIT_MS / 1000} s`);
    await sleep(Math.min(5 * (i + 1), 50) + Math.random() * 5);
  }
}

/**
 * One JSON array in `file`. Nothing is cached: every call reads the committed file.
 *
 * A change (`put`, `update`, `delete`) runs under two locks: the file's in-process mutex, then the lock file
 * `<file>.lock`, taken by exclusive create, so a second process (a `gf surface` command beside a running server)
 * waits its turn too. A lock file older than LOCK_STALE_MS is taken to be left by a crashed process and removed.
 * Under both locks it reads the file, changes the array, and writes it to a temp file of its own,
 * `<file>.<pid>.<uuid>.tmp`, synced to disk, then renamed over `file` (the temp file is removed if that fails).
 * Reads take only the in-process mutex: the rename is atomic, so a reader sees the old file or the new one whole.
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
      await takeLockFile(lockFile);
      try {
        const recs = await this.read();
        const { changed, result } = fn(recs);
        if (changed) await this.write(recs);
        return result;
      } finally {
        await rm(lockFile, { force: true });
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
