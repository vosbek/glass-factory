// The surface's records (people, invites, sessions, and later the room): a small Collection port with an in-memory
// adapter for tests and a JSON-file adapter for local runs. The file adapter writes one JSON array per collection,
// to a temp file renamed over the committed one, behind an in-process lock, so concurrent updates in one process
// all apply and a crash mid-write leaves the last committed file whole.
// @anchor support: stores for the surface's people, invites and sessions, in memory or in JSON files
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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

// One lock per absolute file path, so two FileCollections on one file in one process never interleave a write.
const locks = new Map<string, Mutex>();
const lockFor = (file: string) => {
  let m = locks.get(file);
  if (!m) locks.set(file, (m = new Mutex()));
  return m;
};

/**
 * One JSON array in `file`. Each change reads the committed file, changes it and writes `<file>.tmp` then renames it
 * over `file`, all under the file's lock (reads take it too, so a read never meets a half-done rename). Nothing is cached, so a second process (a CLI command beside a running
 * server) sees and keeps what the first wrote between its changes; two processes writing at the same instant are
 * not guarded against. A stale `<file>.tmp` left by a crash is never read and is overwritten by the next write: the
 * committed file is the truth. A missing file is an empty collection; a file that is not a JSON array throws.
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
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const recs: unknown = JSON.parse(text);
    if (!Array.isArray(recs)) throw new Error(`${this.file} is not a JSON array`);
    return recs as T[];
  }

  private async write(recs: T[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(recs, null, 2)}\n`);
    // Windows may refuse a rename for a moment while another reader (an indexer, a virus scan) holds the target.
    for (let i = 0; ; i++) {
      try {
        await rename(tmp, this.file);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (i >= 9 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
        await new Promise((r) => setTimeout(r, 10 * (i + 1)));
      }
    }
  }

  /** Reads the file, lets `fn` change the array, and writes it back when `fn` says it changed. Under the lock. */
  private change<R>(fn: (recs: T[]) => { changed: boolean; result: R }): Promise<R> {
    return this.lock.run(async () => {
      const recs = await this.read();
      const { changed, result } = fn(recs);
      if (changed) await this.write(recs);
      return result;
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
