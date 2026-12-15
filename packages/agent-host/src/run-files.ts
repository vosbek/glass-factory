// Run files on a worker host (D-31): after each step, what the session wrote to `gf-out/` in its working dir is checked
// and published to the run's files with a `file.published` event (or refused with `file.refused`); before each turn,
// the run's files are placed read-only in `gf-in/`. The working dir is the agent's (L-20): the host reads in it only
// by O_NOFOLLOW and `fstat` (`readAgentFile`), and writes in it only through the agent fs, as the agent's user.
// @anchor deviation D-31 L-20: a session's gf-out/ files published as run files and the run's files placed read-only in gf-in/, read and written in the agent's dir never through a link
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileRefused, isRunFileName, publishRunFile, RUN_FILE_MAX_BYTES, sha256Hex } from '@glass-factory/runtime';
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
 * under the same name, a redraw, are published again), `!<name>:<reason>` once refused for its name, its kind or its
 * size, and `!<name>:<reason>@<sha256>` once refused for its type or the run's count.
 */
const once = (seen: Set<string>, key: string, emit: (e: EventInput) => void, e: EventInput): void => {
  if (seen.has(key)) return;
  seen.add(key);
  emit(e);
};

/**
 * Collects one entry of `gf-out/`, by its name as `readdir` gave it. The name is checked before any path is made from
 * it, so a name with a path in it is refused and never joined. The file is read only as the agent's own regular file
 * (no link, no directory, no FIFO), and only up to the size bound.
 */
export async function collectRunFile(workdir: string, name: string, seen: Set<string>, files: RunFiles, emit: (e: EventInput) => void, as: CollectAs): Promise<void> {
  const refuse = (reason: RunFileRefusal, sha?: string) => once(seen, `!${name}:${reason}${sha === undefined ? '' : `@${sha}`}`, emit, fileRefused(name, reason, author(as)));
  if (!isRunFileName(name)) return refuse('name');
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
  const e = await publishRunFile(files, name, bytes, author(as));
  if (e.kind === 'file.published') once(seen, `${name}@${sha}`, emit, e);
  else refuse(e.payload!.reason as RunFileRefusal, sha);
}

/**
 * After a step: checks each entry of the session's `gf-out/` (in name order) and publishes the ones that pass to the
 * run's `files`, emitting `file.published` for each, and `file.refused` (once) for each that does not. `seen` is the
 * session's own record across steps: a file published already, unchanged, is not uploaded again. A `gf-out` that is a
 * link or not a directory is refused whole, and nothing in it is listed.
 */
export async function collectRunFiles(workdir: string, seen: Set<string>, files: RunFiles, emit: (e: EventInput) => void, as: CollectAs): Promise<void> {
  const out = join(workdir, GF_OUT);
  const st = await lstat(out).catch((err: { code?: string }) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (st === null) return;
  if (!st.isDirectory()) return once(seen, `!${GF_OUT}:not-regular`, emit, fileRefused(GF_OUT, 'not-regular', author(as)));
  for (const name of (await readdir(out)).sort()) await collectRunFile(workdir, name, seen, files, emit, as);
}

/**
 * Before a turn: replaces the session's `gf-in/` with the run's files `names` (each read from `files`), mode 0444,
 * through `fs` (as the agent's user in a runner). What was there is removed first, a planted link itself and never what
 * it points at. A name that is not a run file name, or that the store no longer holds, is skipped.
 */
export async function placeRunFiles(workdir: string, names: string[], files: RunFiles, fs: AgentFs = localAgentFs): Promise<void> {
  await fs.remove(workdir, GF_IN);
  for (const name of names) {
    if (!isRunFileName(name)) continue;
    const f = await files.get(name);
    if (f === null) continue;
    await fs.write(workdir, `${GF_IN}/${name}`, f.bytes, 0o444);
  }
}
