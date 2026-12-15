import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { FILES_PREFIX, runFilesKey, S3RunFileStore } from '../src/index.ts';
import { fakeBucket } from './fakes.ts';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('S3RunFileStore (D-31)', () => {
  it('puts, gets and lists one run\'s files at files/<tree>/<run>/<name> in the sessions bucket', async () => {
    const bucket = fakeBucket();
    const store = new S3RunFileStore('sessions', bucket.client);
    await store.put('pocket-city', 'run-1', 'city.png', png, 'image/png');
    await store.put('pocket-city', 'run-1', 'city.html', Buffer.from('<p>x</p>'), 'text/html; charset=utf-8');
    await store.put('pocket-city', 'run-2', 'other.png', png, 'image/png');
    expect(FILES_PREFIX).toBe('files');
    expect(runFilesKey('pocket-city', 'run-1', 'city.png')).toBe('files/pocket-city/run-1/city.png');
    expect([...bucket.objects.keys()].sort()).toEqual([
      'sessions/files/pocket-city/run-1/city.html', 'sessions/files/pocket-city/run-1/city.png', 'sessions/files/pocket-city/run-2/other.png',
    ]);
    const put = bucket.mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put).toMatchObject({ Bucket: 'sessions', Key: 'files/pocket-city/run-1/city.png', ContentType: 'image/png' });
    expect(await store.get('pocket-city', 'run-1', 'city.png')).toEqual({ bytes: png, contentType: 'image/png' });
    expect(await store.get('pocket-city', 'run-1', 'missing.png')).toBeNull();
    expect(await store.list('pocket-city', 'run-1')).toEqual(['city.html', 'city.png']);
    expect(await store.entries('pocket-city', 'run-1')).toEqual([
      { name: 'city.html', contentType: 'text/html; charset=utf-8', bytes: 8 },
      { name: 'city.png', contentType: 'image/png', bytes: png.length },
    ]);
    expect(await store.list('pocket-city', 'run-9')).toEqual([]);
    // A file put past the run's count in a race is taken back (M-5).
    await store.delete('pocket-city', 'run-1', 'city.html');
    expect(await store.list('pocket-city', 'run-1')).toEqual(['city.png']);
    expect(bucket.mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input).toEqual({ Bucket: 'sessions', Key: 'files/pocket-city/run-1/city.html' });
    await expect(store.delete('pocket-city', 'run-1', '../x.png')).rejects.toThrow(/^files\.bad-key: /);
    const list = bucket.mock.commandCalls(ListObjectsV2Command)[0]!.args[0].input;
    expect(list).toMatchObject({ Bucket: 'sessions', Prefix: 'files/pocket-city/run-1/' });
  });

  it('the content type comes from the name, never from what the object says', async () => {
    const bucket = fakeBucket();
    const store = new S3RunFileStore('sessions', bucket.client);
    await store.put('pocket-city', 'run-1', 'city.png', png, 'image/png');
    bucket.types.set('sessions/files/pocket-city/run-1/city.png', 'text/html');
    expect((await store.get('pocket-city', 'run-1', 'city.png'))!.contentType).toBe('image/png');
  });

  it('refuses a key that is not one run file of one run: a bad tree, run or name, or a mismatched content type', async () => {
    const store = new S3RunFileStore('sessions', fakeBucket().client);
    await expect(store.put('pocket-city', 'run-1', '../x.png', png, 'image/png')).rejects.toThrow(/^files\.bad-key: /);
    await expect(store.put('pocket-city', 'run-1', 'X.PNG', png, 'image/png')).rejects.toThrow(/^files\.bad-key: /);
    await expect(store.put('pocket-city', 'run-1', 'x.png', png, 'text/html; charset=utf-8')).rejects.toThrow(/^files\.bad-key: /);
    await expect(store.get('pocket-city', '../run', 'x.png')).rejects.toThrow(/^files\.bad-key: /);
    await expect(store.list('..', 'run-1')).rejects.toThrow(/^files\.bad-key: /);
  });

  it('a listing skips keys that are not run files (one some other writer left under the prefix)', async () => {
    const bucket = fakeBucket();
    const store = new S3RunFileStore('sessions', bucket.client);
    await store.put('pocket-city', 'run-1', 'city.png', png, 'image/png');
    bucket.objects.set('sessions/files/pocket-city/run-1/notes.txt', new Uint8Array([1]));
    bucket.objects.set('sessions/files/pocket-city/run-1/deep/x.png', new Uint8Array([1]));
    expect(await store.list('pocket-city', 'run-1')).toEqual(['city.png']);
  });
});
