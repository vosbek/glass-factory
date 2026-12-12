import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileCollection, MemoryCollection } from '../src/index.ts';
import type { Collection } from '../src/index.ts';

interface Rec { id: string; n: number }
const tmp = () => mkdtempSync(join(tmpdir(), 'gf-surface-store-'));

const kinds: [string, () => Collection<Rec>][] = [
  ['MemoryCollection', () => new MemoryCollection<Rec>()],
  ['FileCollection', () => new FileCollection<Rec>(join(tmp(), 'recs.json'))],
];

describe.each(kinds)('%s', (_name, make) => {
  it('gets, puts, lists, updates and deletes', async () => {
    const c = make();
    expect(await c.get('a')).toBeNull();
    expect(await c.list()).toEqual([]);
    expect(await c.put({ id: 'a', n: 1 })).toBe(true);
    expect(await c.put({ id: 'b', n: 2 })).toBe(true);
    expect(await c.get('a')).toEqual({ id: 'a', n: 1 });
    expect(await c.put({ id: 'a', n: 3 })).toBe(true);
    expect(await c.put({ id: 'a', n: 4 }, { ifAbsent: true })).toBe(false);
    expect(await c.get('a')).toEqual({ id: 'a', n: 3 });
    expect(await c.update('a', (r) => ({ ...r, n: r.n + 1 }))).toEqual({ id: 'a', n: 4 });
    expect(await c.update('missing', (r) => r)).toBeNull();
    expect(await c.update('b', () => null)).toBeNull();
    expect(await c.get('b')).toBeNull();
    await c.delete('a');
    await c.delete('a');
    expect(await c.list()).toEqual([]);
  });

  it('hands out copies, so a caller cannot change a stored record in place', async () => {
    const c = make();
    await c.put({ id: 'a', n: 1 });
    const r = (await c.get('a'))!;
    r.n = 99;
    expect(await c.get('a')).toEqual({ id: 'a', n: 1 });
  });

  it('applies 50 concurrent updates on one id', async () => {
    const c = make();
    await c.put({ id: 'a', n: 0 });
    await Promise.all(Array.from({ length: 50 }, () => c.update('a', (r) => ({ ...r, n: r.n + 1 }))));
    expect((await c.get('a'))!.n).toBe(50);
  });

  it('put ifAbsent races: exactly one of 10 succeeds', async () => {
    const c = make();
    const won = await Promise.all(Array.from({ length: 10 }, (_, i) => c.put({ id: 'a', n: i }, { ifAbsent: true })));
    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await c.get('a'))!.n).toBe(won.indexOf(true));
  });
});

describe('FileCollection', () => {
  it('writes one JSON array per collection', async () => {
    const file = join(tmp(), 'nested', 'recs.json');
    const c = new FileCollection<Rec>(file);
    await c.put({ id: 'a', n: 1 });
    await c.put({ id: 'b', n: 2 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ id: 'a', n: 1 }, { id: 'b', n: 2 }]);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it('survives a crash between the temp write and the rename', async () => {
    const file = join(tmp(), 'recs.json');
    await new FileCollection<Rec>(file).put({ id: 'a', n: 1 });
    // the crash: a temp file written, never renamed over the committed one
    writeFileSync(`${file}.tmp`, '[{"id":"a","n":2},{"id":"ghost","n":0}');
    const reloaded = new FileCollection<Rec>(file);
    expect(await reloaded.list()).toEqual([{ id: 'a', n: 1 }]);
    await reloaded.put({ id: 'b', n: 2 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ id: 'a', n: 1 }, { id: 'b', n: 2 }]);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it('two instances on one file share the lock', async () => {
    const file = join(tmp(), 'recs.json');
    const a = new FileCollection<Rec>(file);
    const b = new FileCollection<Rec>(file);
    await a.put({ id: 'x', n: 0 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).update('x', (r) => ({ ...r, n: r.n + 1 }))));
    expect((await a.get('x'))!.n).toBe(20);
  });

  it('refuses a committed file that is not a JSON array', async () => {
    const file = join(tmp(), 'recs.json');
    writeFileSync(file, '{"id":"a"}');
    await expect(new FileCollection<Rec>(file).list()).rejects.toThrow(/not a JSON array/);
  });
});
