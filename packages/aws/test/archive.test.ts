import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { S3SessionArchive } from '../src/index.ts';
import { fakeBucket } from './fakes.ts';

describe('S3SessionArchive', () => {
  it('puts a transcript under <prefix>/<session>/ and gets it back by the key it returned', async () => {
    const bucket = fakeBucket();
    const archive = new S3SessionArchive('sessions-bucket', 'transcripts', bucket.client);
    const dir = mkdtempSync(join(tmpdir(), 'gf-archive-'));
    const file = join(dir, 'abc.jsonl');
    writeFileSync(file, '{"turn":1}\n');
    const key = await archive.put('run-1:boss', file);
    expect(key).toMatch(/^transcripts\/run-1%3Aboss\/[0-9a-f]{16}\/abc\.jsonl$/);
    expect(bucket.mock.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Bucket: 'sessions-bucket', Key: key });
    // A later save of different content gets its own key: a stale writer never overwrites another's transcript.
    writeFileSync(file, '{"turn":2}\n');
    const key2 = await archive.put('run-1:boss', file);
    expect(key2).not.toBe(key);
    const back = join(dir, 'back.jsonl');
    await archive.get(key, back);
    expect(readFileSync(back, 'utf8')).toBe('{"turn":1}\n');
  });

  it('refuses a key outside its prefix, and a missing object', async () => {
    const bucket = fakeBucket();
    const archive = new S3SessionArchive('sessions-bucket', 'transcripts', bucket.client);
    const out = join(mkdtempSync(join(tmpdir(), 'gf-archive-')), 'x.jsonl');
    await expect(archive.get('elsewhere/a/b.jsonl', out)).rejects.toThrow(/^session\.archive: /);
    await expect(archive.get('transcripts/../x/b.jsonl', out)).rejects.toThrow(/^session\.archive: /);
    await expect(archive.get('transcripts/s/0000000000000000/none.jsonl', out)).rejects.toThrow(/NoSuchKey|does not exist/);
  });
});
