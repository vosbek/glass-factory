// Run files in S3 (D-31): what sessions published for their runs, in the sessions bucket at files/<tree>/<run>/<name>.
// A runner reads and writes only its own tree's (its role grants files/<tree>/*); the runs API reads every tree's.
// @anchor deviation D-31: run files in the sessions bucket at files/<tree>/<run>/<name>, put, read and listed by tree and run
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { isRunFileName, runFileType } from '@glass-factory/runtime';
import type { RunFileStore } from '@glass-factory/runtime';
import { FILES_PREFIX } from './tables.ts';

/** A tree name or run id as one key segment. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const badKey = (why: string): Error => new Error(`files.bad-key: ${why}`);

function segment(kind: 'tree' | 'run', v: string): string {
  if (!SEGMENT.test(v) || v.includes('..')) throw badKey(`"${v}" is not a ${kind} for a run file key`);
  return v;
}

/** The prefix of one run's files: `files/<tree>/<run>/`. */
export const runFilesPrefix = (tree: string, run: string): string => `${FILES_PREFIX}/${segment('tree', tree)}/${segment('run', run)}/`;

/** The key of one run file: `files/<tree>/<run>/<name>`. */
export function runFilesKey(tree: string, run: string, name: string): string {
  if (!isRunFileName(name)) throw badKey(`"${name}" is not a run file name`);
  return `${runFilesPrefix(tree, run)}${name}`;
}

/** One run file as a listing gives it. */
export interface RunFileEntry {
  name: string;
  contentType: string;
  bytes: number;
}

/**
 * Run files in the sessions bucket. The content type always comes from the name (an object some other writer stored
 * with another one is still served as its name says), and a key under the prefix that is not a run file is skipped.
 */
export class S3RunFileStore implements RunFileStore {
  constructor(
    private readonly bucket: string,
    private readonly client: S3Client,
  ) {}

  async put(tree: string, run: string, name: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const key = runFilesKey(tree, run, name);
    if (contentType !== runFileType(name)) throw badKey(`"${name}" is not of type ${contentType}`);
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType }));
  }

  async get(tree: string, run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    const key = runFilesKey(tree, run, name);
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (res.Body === undefined) return null;
      return { bytes: Buffer.from(await res.Body.transformToByteArray()), contentType: runFileType(name)! };
    } catch (err) {
      if (err instanceof NoSuchKey || (err as { name?: string }).name === 'NoSuchKey') return null;
      throw err;
    }
  }

  /** Takes a file away: one put past the run's count in a race with another session (D-31). */
  async delete(tree: string, run: string, name: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: runFilesKey(tree, run, name) }));
  }

  async list(tree: string, run: string): Promise<string[]> {
    return (await this.entries(tree, run)).map((e) => e.name);
  }

  /** The run's files with their content type and size, by name. */
  async entries(tree: string, run: string): Promise<RunFileEntry[]> {
    const prefix = runFilesPrefix(tree, run);
    const out: RunFileEntry[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of res.Contents ?? []) {
        const name = o.Key?.slice(prefix.length) ?? '';
        if (isRunFileName(name)) out.push({ name, contentType: runFileType(name)!, bytes: o.Size ?? 0 });
      }
      token = res.IsTruncated === true ? res.NextContinuationToken : undefined;
    } while (token !== undefined);
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}
