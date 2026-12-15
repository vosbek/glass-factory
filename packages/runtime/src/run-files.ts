// Run files (D-31): the files a session publishes for its run (a picture, a page), what may be one, and where a run's
// files are kept. The agent host collects them from a session's `gf-out/` and places earlier ones in `gf-in/`; the
// scripted harness publishes them from a script's `file` step; the runs API serves them.
// @anchor deviation D-31: run files: the names, sizes, count and content types a run file may have, the store port, the local store under the state dir, and the file.published and file.refused events
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventInput } from './events/envelope.ts';

/** What a run file may be named: a lower-case word, then `.png` or `.html`. No path, no upper case, no hidden file. */
export const RUN_FILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$/;
/**
 * The most bytes one run file may hold: 4 MiB (ruling T2-2). The runs API answers a file in one synchronous Lambda
 * response, capped at 6 MB, as base64, which is 4/3 the size.
 */
export const RUN_FILE_MAX_BYTES = 4_194_304;
/** The most files one run may hold. */
export const RUN_FILE_MAX_COUNT = 8;
/** The content type of each extension a run file may have. */
export const RUN_FILE_TYPES = { png: 'image/png', html: 'text/html; charset=utf-8' } as const;
/** Why a file was not published; `store`: the run's files could not be read or written just then (tried again later). */
export type RunFileRefusal = 'name' | 'type' | 'size' | 'count' | 'not-regular' | 'store';
/** What every run file event cites. */
export const RUN_FILE_SPEC = ['DEVIATIONS.md D-31'];

export const isRunFileName = (name: string): boolean => RUN_FILE_NAME.test(name);

/** The content type of a run file name, or null for a name that is not one. */
export function runFileType(name: string): string | null {
  const m = RUN_FILE_NAME.exec(name);
  return m === null ? null : RUN_FILE_TYPES[m[1] as keyof typeof RUN_FILE_TYPES];
}

/**
 * The headers a run file is served with, by the runs API and the surface alike (D-31). HTML runs script (the kit's page
 * does), so it is only ever a download: an attachment, in a CSP sandbox (no script, no origin, should a browser render
 * it anyway), never sniffed. A PNG is never sniffed either, and a browser may keep it for five minutes, privately.
 */
export function runFileHeaders(name: string, contentType: string): Record<string, string> {
  if (contentType.startsWith('text/html')) {
    return {
      'content-type': contentType, 'content-disposition': `attachment; filename="${name}"`, 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff',
    };
  }
  return { 'content-type': contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=300' };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** True when the bytes are what the name says: a PNG starts with the PNG signature, an HTML page is UTF-8 text. */
function typeHolds(name: string, bytes: Uint8Array): boolean {
  if (name.endsWith('.png')) return bytes.length >= PNG_SIGNATURE.length && Buffer.from(bytes.subarray(0, PNG_SIGNATURE.length)).equals(PNG_SIGNATURE);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Why a file of these bytes cannot be a run file by itself (its name, size, type), or null. The run's count is apart. */
export function runFileProblem(name: string, bytes: Uint8Array): RunFileRefusal | null {
  if (!isRunFileName(name)) return 'name';
  if (bytes.length > RUN_FILE_MAX_BYTES) return 'size';
  if (!typeHolds(name, bytes)) return 'type';
  return null;
}

/** True when a run that holds `held` may not take `name` as well: it is new, and the run is full. */
export const countRefuses = (name: string, held: readonly string[]): boolean => !held.includes(name) && held.length >= RUN_FILE_MAX_COUNT;

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Where a deployment, or a local run, keeps run files: by tree and run. */
export interface RunFileStore {
  put(tree: string, run: string, name: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(tree: string, run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null>;
  /** The names of the run's files, sorted. */
  list(tree: string, run: string): Promise<string[]>;
  /** Takes a file away: one put past the run's count in a race with another session (`publishRunFile`). */
  delete(tree: string, run: string, name: string): Promise<void>;
}

/** One run's files: a `RunFileStore` bound to a tree and a run. */
export interface RunFiles {
  put(name: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(name: string): Promise<{ bytes: Buffer; contentType: string } | null>;
  list(): Promise<string[]>;
  delete(name: string): Promise<void>;
}

export const runFilesOf = (store: RunFileStore, tree: string, run: string): RunFiles => ({
  put: (name, bytes, contentType) => store.put(tree, run, name, bytes, contentType),
  get: (name) => store.get(tree, run, name),
  list: () => store.list(tree, run),
  delete: (name) => store.delete(tree, run, name),
});

/** Who publishes: the worker, and the component and source its events carry. */
export interface RunFileAuthor {
  worker: string;
  component: string;
  source: 'runtime' | 'scripted';
  /** The session, when the author's events name it themselves (a remote session's are named by the driver). */
  session?: string;
}

/** A name in an event: an agent's file name may be anything, so a long one is cut. */
const shown = (name: string): string => (name.length > 120 ? `${name.slice(0, 117)}...` : name);

const envelope = (who: RunFileAuthor): Pick<EventInput, 'source' | 'component' | 'spec' | 'worker' | 'session'> => ({
  source: who.source, component: who.component, spec: [...RUN_FILE_SPEC], worker: who.worker, ...(who.session === undefined ? {} : { session: who.session }),
});

/** `file.refused`: the file was not published, and why. */
export const fileRefused = (name: string, reason: RunFileRefusal, who: RunFileAuthor): EventInput => ({
  kind: 'file.refused', ...envelope(who), payload: { name: shown(name), reason, worker: who.worker },
});

/**
 * Publishes one file a session made: checks its name, size and type, and the run's count of files, then puts it in the
 * run's files. Returns the event that says what happened: `file.published` (its stage is the engine's to fill in), or
 * `file.refused` with nothing kept. `held`, when given, is the run's files as the caller listed them (once for many
 * files); a file put here joins it. A new name is recounted after its put: when another session's put raced it past
 * the run's count, it is deleted again and refused for `count` (both may lose; neither run goes over). A store error
 * is thrown.
 */
export async function publishRunFile(files: RunFiles, name: string, bytes: Uint8Array, who: RunFileAuthor, held?: string[]): Promise<EventInput> {
  const before = held ?? (await files.list());
  const problem = runFileProblem(name, bytes) ?? (countRefuses(name, before) ? 'count' : null);
  if (problem !== null) return fileRefused(name, problem, who);
  const contentType = runFileType(name)!;
  await files.put(name, bytes, contentType);
  if (!before.includes(name)) {
    if ((await files.list()).length > RUN_FILE_MAX_COUNT) {
      await files.delete(name);
      return fileRefused(name, 'count', who);
    }
    held?.push(name);
  }
  return {
    kind: 'file.published', ...envelope(who),
    payload: { name, contentType, bytes: bytes.length, sha256: sha256Hex(bytes), stage: null, worker: who.worker },
  };
}

/** A run id or tree name as one path segment of the local store. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * A local run's files, at `<stateDir>/runs/<run>/files/<name>` beside its state and events (one state dir holds one
 * tree's runs at a time, so the tree is not in the path). The content type comes from the name.
 */
export class LocalRunFileStore implements RunFileStore {
  constructor(private readonly stateDir: string) {}

  private dir(run: string): string {
    if (!SEGMENT.test(run) || run.includes('..')) throw new Error(`files.bad-key: "${run}" is not a run id`);
    return join(this.stateDir, 'runs', run, 'files');
  }

  private file(run: string, name: string): string {
    if (!isRunFileName(name)) throw new Error(`files.bad-key: "${name}" is not a run file name`);
    return join(this.dir(run), name);
  }

  async put(_tree: string, run: string, name: string, bytes: Uint8Array, _contentType?: string): Promise<void> {
    const file = this.file(run, name);
    await mkdir(this.dir(run), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, file).catch(async (err: unknown) => {
      await rm(tmp, { force: true });
      throw err;
    });
  }

  async get(_tree: string, run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    try {
      return { bytes: await readFile(this.file(run, name)), contentType: runFileType(name)! };
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(_tree: string, run: string, name: string): Promise<void> {
    await rm(this.file(run, name), { force: true });
  }

  async list(_tree: string, run: string): Promise<string[]> {
    const names = await readdir(this.dir(run)).catch((err: { code?: string }) => {
      if (err.code === 'ENOENT') return [] as string[];
      throw err;
    });
    return names.filter(isRunFileName).sort();
  }
}
