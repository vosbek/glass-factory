// Run files on a worker host (D-31): after each step, what the session wrote to `gf-out/` in its working dir is checked
// and published to the run's files with a `file.published` event (or refused with `file.refused`); before each turn,
// the run's files are placed read-only in `gf-in/`. The working dir is the agent's (L-20): the host reads in it only
// by O_NOFOLLOW and `fstat` (`readAgentFile`), and writes in it only through the agent fs, as the agent's user.
// @anchor deviation D-31 L-20: a session's gf-out/ files published as run files and the run's files placed read-only in gf-in/, read and written in the agent's dir never through a link
import { lstat, readdir } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { countRefuses, fileRefused, isRunFileName, publishRunFile, RUN_FILE_MAX_BYTES, sha256Hex } from '@glass-factory/runtime';
import type { EventInput, RunFileAuthor, RunFileRefusal, RunFiles } from '@glass-factory/runtime';
import { localAgentFs, readAgentFile, TOO_LARGE } from './agent-fs.ts';
import type { AgentFs } from './agent-fs.ts';

/** Where a session writes the files it publishes, in its working dir. */
export const GF_OUT = 'gf-out';
/** Where a session finds the run's files, in its working dir: read-only, replaced before each turn. */
export const GF_IN = 'gf-in';

/** Whose files: the worker, for the events, and the agent's uid (null: the host's own user), the owner a file must have. */
export interface CollectAs {
  worker: string;
  uid: number | null;
}

/** How a host reaches a session's working dir (its `LiveSession.files()`): the dir, the agent's uid, the agent fs. */
export interface SessionFiles {
  workdir: string;
  uid: number | null;
  fs: AgentFs;
}

const author = (as: CollectAs): RunFileAuthor => ({ worker: as.worker, component: 'agent-host', source: 'runtime' });

/**
 * What was already said about a file, so a step after it says nothing new: `<name>@<sha256>` once published (new bytes
 * under the same name, a redraw, are published again), `!<name>:<reason>` once refused for its name, its kind, its size
 * or the run's count, and `!<name>:<reason>@<sha256>` once refused for its type or for a count lost in a race. A
 * `store` refusal is not kept: the file is tried again on the next step.
 */
const once = (seen: Set<string>, key: string, emit: (e: EventInput) => void, e: EventInput): void => {
  if (seen.has(key)) return;
  seen.add(key);
  emit(e);
};

/** The most `gf-out/` entries one collection handles, in name order: the rest wait, with one `count` refusal of `gf-out`. */
export const GF_OUT_MAX_ENTRIES = 32;

/** The name of a store error, for a warning: never its message, which may name the bucket. */
const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'Error');

/**
 * Collects one entry of `gf-out/`, by its name as `readdir` gave it. The name is checked before any path is made from
 * it, so a name with a path in it is refused and never joined. A new name in a run already holding its count is refused
 * before its bytes are read. The file is read only as the agent's own regular file (no link, no directory, no FIFO),
 * and only up to the size bound. `held` is the run's files as `collectRunFiles` listed them, once for the whole pass
 * (listed here when not given); a file put joins it. A file the run holds already with the same sha256 is not put or
 * said again, whatever `seen` holds. A store error refuses the file with `store` and is not thrown.
 */
export async function collectRunFile(workdir: string, name: string, seen: Set<string>, files: RunFiles, emit: (e: EventInput) => void, as: CollectAs, held?: string[]): Promise<void> {
  const refuse = (reason: RunFileRefusal, sha?: string) => once(seen, `!${name}:${reason}${sha === undefined ? '' : `@${sha}`}`, emit, fileRefused(name, reason, author(as)));
  const storeDown = () => emit(fileRefused(name, 'store', author(as)));
  if (!isRunFileName(name)) return refuse('name');
  let run = held;
  if (run === undefined) {
    try {
      run = await files.list();
    } catch {
      return storeDown();
    }
  }
  if (countRefuses(name, run)) return refuse('count');
  let bytes: Buffer;
  try {
    bytes = await readAgentFile(join(workdir, GF_OUT, name), as.uid, RUN_FILE_MAX_BYTES);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.startsWith(`${TOO_LARGE}:`)) return refuse('size');
    // A link, a directory, a FIFO, another user's file: never read (ELOOP and a directory's EISDIR included).
    if (message.startsWith('session.unsafe-file:') || ['ELOOP', 'EISDIR', 'EPERM', 'EACCES'].includes((err as { code?: string }).code ?? '')) return refuse('not-regular');
    // Gone between the listing and the read: nothing to say.
    if ((err as { code?: string }).code === 'ENOENT') return;
    throw err;
  }
  const sha = sha256Hex(bytes);
  if (seen.has(`${name}@${sha}`)) return;
  // A name the run holds already, with these very bytes, is not a new version (M-4): a session reopened after its idle
  // end (a new `seen`) finds its gf-out/ unchanged, and must not publish it twice (a second picture card in the room).
  if (run.includes(name)) {
    let stored: { bytes: Buffer } | null;
    try {
      stored = await files.get(name);
    } catch {
      return storeDown();
    }
    if (stored !== null && sha256Hex(stored.bytes) === sha) {
      seen.add(`${name}@${sha}`);
      return;
    }
  }
  let e: EventInput;
  try {
    e = await publishRunFile(files, name, bytes, author(as), run);
  } catch {
    return storeDown();
  }
  if (e.kind === 'file.published') once(seen, `${name}@${sha}`, emit, e);
  else refuse(e.payload!.reason as RunFileRefusal, sha);
}

/** Whether two `lstat`s are of one directory entry. */
const same = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * After a step: checks the session's `gf-out/` entries, the first `GF_OUT_MAX_ENTRIES` in name order, and publishes
 * the ones that pass to the run's `files`, emitting `file.published` for each, and `file.refused` (once) for each that
 * does not; more entries than that give one `count` refusal of `gf-out` and wait. `seen` is the session's own record
 * across steps: a file published already, unchanged, is not uploaded again. The run's files are listed once per pass. A
 * `gf-out` that is a link, not a directory, or another directory by the end of its listing (swapped while it was
 * listed), is refused whole, and nothing in it is read. A store error is a `store` refusal, never thrown: the step goes
 * on, and the files are tried again after the next one.
 */
export async function collectRunFiles(workdir: string, seen: Set<string>, files: RunFiles, emit: (e: EventInput) => void, as: CollectAs): Promise<void> {
  const out = join(workdir, GF_OUT);
  const notDir = () => once(seen, `!${GF_OUT}:not-regular`, emit, fileRefused(GF_OUT, 'not-regular', author(as)));
  const before = await lstat(out, { bigint: true }).catch((err: { code?: string }) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (before === null) return;
  if (!before.isDirectory()) return notDir();
  const entries = (await readdir(out)).sort();
  const after = await lstat(out, { bigint: true }).catch(() => null);
  if (after === null || !after.isDirectory() || !same(before, after)) return notDir();
  let held: string[];
  try {
    held = await files.list();
  } catch {
    return emit(fileRefused(GF_OUT, 'store', author(as)));
  }
  for (const name of entries.slice(0, GF_OUT_MAX_ENTRIES)) await collectRunFile(workdir, name, seen, files, emit, as, held);
  if (entries.length > GF_OUT_MAX_ENTRIES) once(seen, `!${GF_OUT}:count`, emit, fileRefused(GF_OUT, 'count', author(as)));
}

/** A warning a host logs: a file it could not place. */
export type PlaceWarning = { event: 'files.place-skipped'; name: string | null; error: string };

/**
 * Before a turn: replaces the session's `gf-in/` with the run's files `names` (each read from `files`), mode 0444,
 * through `fs` (as the agent's user in a runner). What was there is removed first, a planted link itself and never what
 * it points at. A name that is not a run file name, or that the store no longer holds, is skipped; one the store fails
 * to give is skipped with a `warn`, and the rest are placed.
 */
export async function placeRunFiles(workdir: string, names: string[], files: RunFiles, fs: AgentFs = localAgentFs, warn: (w: PlaceWarning) => void = () => {}): Promise<void> {
  await fs.remove(workdir, GF_IN);
  for (const name of names) {
    if (!isRunFileName(name)) continue;
    let f;
    try {
      f = await files.get(name);
    } catch (err) {
      warn({ event: 'files.place-skipped', name, error: errorName(err) });
      continue;
    }
    if (f === null) continue;
    await fs.write(workdir, `${GF_IN}/${name}`, f.bytes, 0o444);
  }
}
