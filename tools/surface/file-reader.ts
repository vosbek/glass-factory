// The local run reader: a run's events from `<stateDir>/runs/<id>/events.jsonl` and its state from `state.json`, as
// the engine's JSONL sink and file run store write them. Only complete lines count, a repeat of a run#seq is read
// once, and a run id (and a run file's name) is checked before it names a path, so a request can never reach outside
// the runs directory.
// @anchor support: reads local runs' events, state and run files from the state directory for the surface server
import { constants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isRunFileName, RUN_FILE_MAX_BYTES, runFileType } from '@glass-factory/runtime';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import type { RunReader } from '@glass-factory/surface';
import type { RunFileSource } from './server.ts';

/** A run id that may name a directory: one plain segment of letters, digits, `-` and `_`, at most 64 long. */
export const RUN_DIR = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** `value` as an event of `run` (an object with that `run` and a whole-number `seq`), else null. */
export function eventOf(value: unknown, run: string): RunEvent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const e = value as Partial<RunEvent>;
  if (e.run !== run || !Number.isSafeInteger(e.seq) || typeof e.kind !== 'string' || typeof e.payload !== 'object' || e.payload === null) return null;
  return e as RunEvent;
}

/** The events in `text`'s complete lines (each ends in `\n`); a line that is not an event of `run` is skipped. */
export function eventsIn(text: string, run: string): RunEvent[] {
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  const out: RunEvent[] = [];
  for (const line of text.slice(0, end).split('\n')) {
    if (line.trim() === '') continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    const e = eventOf(v, run);
    if (e) out.push(e);
  }
  return out;
}

const missing = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');

export class FileRunReader implements RunReader, RunFileSource {
  private readonly runs: string;

  constructor(stateDir: string) {
    this.runs = path.join(path.resolve(stateDir), 'runs');
  }

  /** Every run directory with a valid id, sorted. */
  async list(): Promise<string[]> {
    try {
      const dirs = await readdir(this.runs, { withFileTypes: true });
      return dirs.filter((d) => d.isDirectory() && RUN_DIR.test(d.name)).map((d) => d.name).sort();
    } catch (e) {
      if (missing(e)) return [];
      throw e;
    }
  }

  /** The run's events from `fromSeq` on, in seq order, each seq once (its first complete line). */
  async events(run: string, fromSeq = 0): Promise<RunEvent[]> {
    const text = await this.read(run, 'events.jsonl');
    if (text === null) return [];
    const bySeq = new Map<number, RunEvent>();
    for (const e of eventsIn(text, run)) if (e.seq >= fromSeq && !bySeq.has(e.seq)) bySeq.set(e.seq, e);
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  /** The run's saved state, or null for a run with none (or a bad id, or a state file that does not parse). */
  async state(run: string): Promise<RunState | null> {
    const text = await this.read(run, 'state.json');
    if (text === null) return null;
    try {
      const s = JSON.parse(text) as RunState | null;
      return s !== null && typeof s === 'object' && s.id === run ? s : null;
    } catch {
      return null;
    }
  }

  /**
   * A run file (D-31) from `<runs>/<run>/files/<name>`, with the type its name gives; null for a run id or name that
   * cannot be one, or a file that is not there, not a regular file (a link is not followed) or over the size limit.
   */
  async file(run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    if (typeof run !== 'string' || !RUN_DIR.test(run) || typeof name !== 'string' || !isRunFileName(name)) return null;
    let fh;
    try {
      fh = await open(path.join(this.runs, run, 'files', name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (e) {
      if (missing(e) || ['ELOOP', 'EISDIR', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) return null;
      throw e;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > RUN_FILE_MAX_BYTES) return null;
      return { bytes: await fh.readFile(), contentType: runFileType(name)! };
    } finally {
      await fh.close();
    }
  }

  private async read(run: string, file: string): Promise<string | null> {
    if (typeof run !== 'string' || !RUN_DIR.test(run)) return null;
    try {
      return await readFile(path.join(this.runs, run, file), 'utf8');
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
}
