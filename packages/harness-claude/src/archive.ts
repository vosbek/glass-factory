// Session transcripts outlive the worker host: `save()` puts Claude Code's transcript in an archive, and `resume`
// restores it to the same path under the config directory before the SDK resumes the session from it. The config dir
// is the agent's to write (L-20): a transcript is read only as the agent's own regular file, never through a link, and
// restored by `AgentFs`, as the agent's user in a deployment.
// @anchor support: archives Claude Code session transcripts so a session resumes on another worker host
import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { noLinks, readAgentFile } from '@glass-factory/agent-host';
import type { AgentFs } from '@glass-factory/agent-host';

/**
 * Where transcripts are kept between hosts (S3 in AWS). `put` stores a transcript's bytes under the session, by its file
 * name, and returns the key `get` takes; the archive never reads or writes a session's files itself.
 */
export interface SessionArchive {
  put(session: string, name: string, body: Uint8Array): Promise<string>;
  get(key: string): Promise<Uint8Array>;
}

/** A transcript path relative to the config directory: `projects/<dir>/<sdkSessionId>.jsonl`, nothing else. */
const REL = /^projects\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.jsonl$/;

/** A directory or file name a transcript path may hold (`REL`). */
const NAME = /^[A-Za-z0-9._-]+$/;

/**
 * The transcript of `sdkSessionId` under `<configDir>/projects/*\/`, relative to `configDir` with `/`, or null. The
 * config dir is the agent's (L-20): `projects/` and each directory in it are checked by `lstat` before they are listed,
 * and a link is refused (`session.unsafe-file`), never followed.
 */
export async function findTranscript(configDir: string, sdkSessionId: string): Promise<string | null> {
  const projects = join(configDir, 'projects');
  if ((await lstat(projects).catch(() => null)) === null) return null;
  await noLinks(configDir, 'projects');
  const dirs = (await readdir(projects, { withFileTypes: true })).filter((d) => d.isDirectory() && NAME.test(d.name)).map((d) => d.name).sort();
  for (const d of dirs) {
    await noLinks(configDir, `projects/${d}`);
    const names = await readdir(join(projects, d));
    if (names.includes(`${sdkSessionId}.jsonl`)) return relative(configDir, join(projects, d, `${sdkSessionId}.jsonl`)).split(sep).join('/');
  }
  return null;
}

/**
 * Reads the transcript at `<configDir>/<rel>` for the archive: only a regular file the agent (`uid`, when given) owns,
 * with no link among the parts of its path (`lstat`, before it opens), opened without following one
 * (`session.unsafe-file` otherwise). A `rel` of any other shape is refused.
 */
export async function readTranscript(configDir: string, rel: string, uid: number | null): Promise<Buffer> {
  if (!REL.test(rel)) throw new Error(`session.state: "${rel}" is not a transcript path`);
  await noLinks(configDir, rel);
  return readAgentFile(join(configDir, ...rel.split('/')), uid);
}

/**
 * Restores an archived transcript to `<configDir>/<rel>`, through `fs` (as the agent's user in a deployment). A `rel` of
 * any other shape is refused (`session.state`).
 */
export async function restoreTranscript(archive: SessionArchive, key: string, configDir: string, rel: string, fs: AgentFs): Promise<void> {
  if (!REL.test(rel)) throw new Error(`session.state: "${rel}" is not a transcript path`);
  const bytes = await archive.get(key);
  await fs.write(configDir, rel, bytes);
}
