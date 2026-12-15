// Where run states live between engine calls: a paused or restarted run is read back from here.
// @anchor support: run states kept between engine calls so a paused or restarted run resumes
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunState } from './run-state.ts';

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Renames `tmp` over `target`. Windows refuses the rename for a moment while another handle (a reader in this process,
 * an indexer, a virus scan) holds the target, so a busy refusal is tried again, up to 10 tries in about half a second.
 */
export async function replaceFile(tmp: string, target: string, move: (from: string, to: string) => Promise<void> = rename): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await move(tmp, target);
    } catch (e) {
      if (i >= 10 || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 10 * i));
    }
  }
}

/** Writes `body` to a temporary file beside `target`, then replaces `target` with it; the temporary file never stays. */
export async function writeReplacing(target: string, body: string): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, body);
    await replaceFile(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/**
 * `save` is compare-and-set on `s.version`: the stored version must be `s.version - 1`, or nothing may be stored when
 * `s.version` is 1. Otherwise it throws `RunConflict` and the stored state is unchanged. A state stored without a
 * version (plan 2) counts as version 0.
 */
export interface RunStore {
  save(s: RunState): Promise<void>;
  load(id: string): Promise<RunState | null>;
  list(): Promise<RunState[]>;
}

/** Another engine instance saved the run first: this one acted on a stale copy and must stop without writing more. */
export class RunConflict extends Error {
  readonly rule = 'run.conflict';
  constructor(message: string) {
    super(message);
    this.name = 'RunConflict';
  }
}

const byStart = (a: RunState, b: RunState): number => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id);

/** Run ids name directories, so they must be one plain path segment. */
function checkId(id: string): string {
  if (id === '' || id === '.' || id === '..' || /[\\/]/.test(id)) throw new Error(`run store: bad run id "${id}"`);
  return id;
}

/** Throws unless `next` may replace `stored` (null: nothing stored). */
function checkVersion(next: RunState, stored: RunState | null): void {
  const v = next.version;
  if (!Number.isInteger(v) || v < 1) throw new Error(`run store: run "${next.id}" has bad version ${String(v)}; a version is a whole number from 1`);
  const have = stored === null ? null : (stored.version ?? 0);
  if (have === null ? v !== 1 : have !== v - 1) {
    throw new RunConflict(
      `Run "${next.id}" is stored at version ${have ?? 'none'}, so version ${v} cannot be saved: another engine instance saved it first (run.conflict).`,
    );
  }
}

/** A loaded state always has a version: one stored without (plan 2) is version 0. */
const withVersion = (s: RunState): RunState => (typeof s.version === 'number' ? s : { ...s, version: 0 });

/** In memory; every save and load copies, so callers never share an object with the store. */
export class MemoryRunStore implements RunStore {
  private readonly runs = new Map<string, RunState>();
  async save(s: RunState): Promise<void> {
    checkVersion(s, this.runs.get(s.id) ?? null);
    this.runs.set(s.id, structuredClone(s));
  }
  async load(id: string): Promise<RunState | null> {
    const s = this.runs.get(id);
    return s ? withVersion(structuredClone(s)) : null;
  }
  async list(): Promise<RunState[]> {
    return [...this.runs.values()].map((s) => withVersion(structuredClone(s))).sort(byStart);
  }
}

/**
 * One JSON file per run at `<dir>/<id>/state.json`, written to a temp file then renamed over the target. The version
 * check and the write are serialized within this process; two processes writing one run at once are not guarded
 * (local runs have one writer; the AWS store does the compare-and-set in DynamoDB).
 */
export class FileRunStore implements RunStore {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  save(s: RunState): Promise<void> {
    const next = this.tail.then(() => this.write(s));
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async write(s: RunState): Promise<void> {
    const runDir = join(this.dir, checkId(s.id));
    checkVersion(s, await this.load(s.id));
    await mkdir(runDir, { recursive: true });
    await writeReplacing(join(runDir, 'state.json'), `${JSON.stringify(s, null, 2)}\n`);
  }

  async load(id: string): Promise<RunState | null> {
    let text: string;
    try {
      text = await readFile(join(this.dir, checkId(id), 'state.json'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    return withVersion(JSON.parse(text) as RunState);
  }

  async list(): Promise<RunState[]> {
    let names: string[];
    try {
      names = (await readdir(this.dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const states = await Promise.all(names.map((n) => this.load(n)));
    return states.filter((s): s is RunState => s !== null).sort(byStart);
  }
}
