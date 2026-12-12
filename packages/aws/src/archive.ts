// Session transcripts in S3, so a session resumes on another worker host (harness-claude's SessionArchive).
// @anchor support: keeps Claude session transcripts in S3 between worker hosts
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { SessionArchive } from '@glass-factory/harness-claude';

/**
 * Transcripts at `<prefix>/<session>/<content hash>/<file name>` (the session id URI-encoded). Each content gets its
 * own key, so an engine instance that lost its run's lease can never overwrite a transcript the winner's state points
 * at. `get` reads only keys under the prefix.
 */
export class S3SessionArchive implements SessionArchive {
  constructor(
    private readonly bucket: string,
    private readonly prefix: string,
    private readonly client: S3Client,
  ) {
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(prefix) || prefix.split('/').some((p) => p === '.' || p === '..')) {
      throw new Error(`session.archive: bad prefix "${prefix}"`);
    }
  }

  async put(session: string, file: string): Promise<string> {
    if (session === '') throw new Error('session.archive: empty session id');
    const body = await readFile(file);
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 16);
    const key = `${this.prefix}/${encodeURIComponent(session)}/${hash}/${encodeURIComponent(basename(file))}`;
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: 'application/x-ndjson' }));
    return key;
  }

  async get(key: string, file: string): Promise<void> {
    const rest = key.startsWith(`${this.prefix}/`) ? key.slice(this.prefix.length + 1).split('/') : [];
    if (rest.length !== 3 || rest.some((p) => p === '' || p === '.' || p === '..')) throw new Error(`session.archive: "${key}" is not a transcript key of this archive`);
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (res.Body === undefined) throw new Error(`session.archive: "${key}" has no body`);
    const bytes = await res.Body.transformToByteArray();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}
