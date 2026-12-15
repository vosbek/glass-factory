import { PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { S3SessionArchive, spillPrefix, transcriptsPrefix } from '../src/index.ts';
import { fakeBucket } from './fakes.ts';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (b: Uint8Array): string => new TextDecoder().decode(b);

describe('S3SessionArchive', () => {
  it('puts a transcript under <prefix>/<session>/ and gets it back by the key it returned', async () => {
    const bucket = fakeBucket();
    const archive = new S3SessionArchive('sessions-bucket', 'transcripts', bucket.client);
    const key = await archive.put('run-1:boss', 'abc.jsonl', bytes('{"turn":1}\n'));
    expect(key).toMatch(/^transcripts\/run-1%3Aboss\/[0-9a-f]{16}\/abc\.jsonl$/);
    expect(bucket.mock.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Bucket: 'sessions-bucket', Key: key });
    // A later save of different content gets its own key: a stale writer never overwrites another's transcript.
    const key2 = await archive.put('run-1:boss', 'abc.jsonl', bytes('{"turn":2}\n'));
    expect(key2).not.toBe(key);
    expect(text(await archive.get(key))).toBe('{"turn":1}\n');
  });

  it('verifies the content hash its key carries: bytes another writer put at the key are refused, and no file is written', async () => {
    const bucket = fakeBucket();
    const archive = new S3SessionArchive('sessions-bucket', transcriptsPrefix('acme-tree'), bucket.client);
    const key = await archive.put('sess-1', 'abc.jsonl', bytes('{"turn":1}\n'));
    expect(key).toMatch(/^transcripts\/acme-tree\/sess-1\/[0-9a-f]{16}\/abc\.jsonl$/);
    // A session's own tools overwrite the object with a planted history.
    await bucket.client.send(new PutObjectCommand({ Bucket: 'sessions-bucket', Key: key, Body: '{"planted":true}\n' }));
    await expect(archive.get(key)).rejects.toThrow(/^session\.archive: .*hash/);
  });

  it('an archive under one tree\'s prefix refuses another tree\'s keys', async () => {
    const bucket = fakeBucket();
    const archive = new S3SessionArchive('sessions-bucket', transcriptsPrefix('acme-tree'), bucket.client);
    await expect(archive.get('transcripts/other-tree/s/0000000000000000/a.jsonl')).rejects.toThrow(/^session\.archive: .*not a transcript key/);
    expect(transcriptsPrefix('acme-tree')).toBe('transcripts/acme-tree');
    expect(spillPrefix('acme-tree')).toBe('runs/acme-tree');
    expect(() => transcriptsPrefix('../x')).toThrow(/bad tree name/);
  });

  it('refuses a key outside its prefix, and a missing object', async () => {
    const bucket = fakeBucket();
    const archive = new S3SessionArchive('sessions-bucket', 'transcripts', bucket.client);
    await expect(archive.get('elsewhere/a/b.jsonl')).rejects.toThrow(/^session\.archive: /);
    await expect(archive.get('transcripts/../x/b.jsonl')).rejects.toThrow(/^session\.archive: /);
    await expect(archive.get('transcripts/s/0000000000000000/none.jsonl')).rejects.toThrow(/NoSuchKey|does not exist/);
  });

  it('refuses a file name that is not a plain transcript name', async () => {
    const archive = new S3SessionArchive('sessions-bucket', 'transcripts', fakeBucket().client);
    for (const name of ['../x.jsonl', 'a/b.jsonl', '..', '']) await expect(archive.put('s', name, bytes('{}'))).rejects.toThrow(/^session\.archive: /);
  });
});
