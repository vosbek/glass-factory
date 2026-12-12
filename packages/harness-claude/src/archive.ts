// Session transcripts outlive the worker host: `save()` puts Claude Code's transcript in an archive, and `resume`
// restores it to the same path under the config directory before the SDK resumes the session from it.
// @anchor support: archives Claude Code session transcripts so a session resumes on another worker host
import { mkdir, readdir } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

/** Where transcripts are kept between hosts (S3 in AWS). `put` returns the key `get` takes. */
export interface SessionArchive {
  put(session: string, file: string): Promise<string>;
  get(key: string, file: string): Promise<void>;
}

/** A transcript path relative to the config directory: `projects/<dir>/<sdkSessionId>.jsonl`, nothing else. */
const REL = /^projects\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.jsonl$/;

/** The transcript of `sdkSessionId` under `<configDir>/projects/*\/`, relative to `configDir` with `/`, or null. */
export async function findTranscript(configDir: string, sdkSessionId: string): Promise<string | null> {
  const projects = join(configDir, 'projects');
  let dirs: string[];
  try {
    dirs = (await readdir(projects, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return null;
  }
  for (const d of dirs) {
    const names = await readdir(join(projects, d));
    if (names.includes(`${sdkSessionId}.jsonl`)) return relative(configDir, join(projects, d, `${sdkSessionId}.jsonl`)).split(sep).join('/');
  }
  return null;
}

/** Restores an archived transcript to `<configDir>/<rel>`. A `rel` of any other shape is refused (`session.state`). */
export async function restoreTranscript(archive: SessionArchive, key: string, configDir: string, rel: string): Promise<void> {
  if (!REL.test(rel)) throw new Error(`session.state: "${rel}" is not a transcript path`);
  const file = join(configDir, ...rel.split('/'));
  await mkdir(dirname(file), { recursive: true });
  await archive.get(key, file);
}
