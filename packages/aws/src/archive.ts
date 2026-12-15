// Session transcripts in S3, so a session resumes on another worker host (harness-claude's SessionArchive).
// @anchor deviation L-20: keeps Claude session transcripts in S3 between worker hosts, under the tree's prefix, restored only when their bytes match the key's hash
import { createHash } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { SessionArchive } from '@glass-factory/harness-claude';

const hash16 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex').slice(0, 16);

/**
 * Transcripts at `<prefix>/<session>/<content hash>/<file name>`, as bytes: the archive never touches a session's files
 * (the harness reads and writes those, never through a link, L-20) (the session id URI-encoded); a runner's prefix is its
 * tree's (`transcriptsPrefix(tree)`, `transcripts/<tree>`). Each content gets its own key, so an engine instance that
 * lost its run's lease can never overwrite a transcript the winner's state points at. `get` reads only keys under the
 * prefix, and only bytes whose hash is the one the key carries: an object someone else wrote at the key (a session's
 * own tools hold the runner role, L-20) is refused, never restored into a session.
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

  async put(session: string, name: string, body: Uint8Array): Promise<string> {
    if (session === '') throw new Error('session.archive: empty session id');
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error(`session.archive: "${name}" is not a transcript file name`);
    const hash = hash16(body);
    const key = `${this.prefix}/${encodeURIComponent(session)}/${hash}/${encodeURIComponent(name)}`;
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: 'application/x-ndjson' }));
    return key;
  }

  /** The transcript under `key`, only when its bytes match the hash its key names. */
  async get(key: string): Promise<Uint8Array> {
    const rest = key.startsWith(`${this.prefix}/`) ? key.slice(this.prefix.length + 1).split('/') : [];
    if (rest.length !== 3 || rest.some((p) => p === '' || p === '.' || p === '..') || !/^[0-9a-f]{16}$/.test(rest[1]!)) throw new Error(`session.archive: "${key}" is not a transcript key of this archive`);
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (res.Body === undefined) throw new Error(`session.archive: "${key}" has no body`);
    const bytes = await res.Body.transformToByteArray();
    if (hash16(bytes) !== rest[1]) throw new Error(`session.archive: "${key}" does not hold the content its hash names; it is not restored`);
    return bytes;
  }
}
