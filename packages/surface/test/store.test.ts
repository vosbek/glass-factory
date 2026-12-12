import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FileCollection, LOCK_STALE_MS, MemoryCollection } from '../src/index.ts';
import type { Collection } from '../src/index.ts';

interface Rec { id: string; n: number }
const tmp = () => mkdtempSync(join(tmpdir(), 'gf-surface-store-'));
// Every file write is synced to disk and takes a lock file; on a loaded machine (the full suite, a virus scan on each
// new file) 50 of them can pass vitest's 5 s default.
const SLOW = 30_000;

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
  }, SLOW);

  it('put ifAbsent races: exactly one of 10 succeeds', async () => {
    const c = make();
    const won = await Promise.all(Array.from({ length: 10 }, (_, i) => c.put({ id: 'a', n: i }, { ifAbsent: true })));
    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await c.get('a'))!.n).toBe(won.indexOf(true));
  }, SLOW);
});

describe('FileCollection', () => {
  it('writes one JSON array per collection, leaving no temp or lock file behind', async () => {
    const file = join(tmp(), 'nested', 'recs.json');
    const c = new FileCollection<Rec>(file);
    await c.put({ id: 'a', n: 1 });
    await Promise.all([c.put({ id: 'b', n: 2 }), c.update('a', (r) => ({ ...r, n: 5 })), c.delete('zz')]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ id: 'a', n: 5 }, { id: 'b', n: 2 }]);
    expect(readdirSync(dirname(file))).toEqual(['recs.json']);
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
    // writes use temp files of their own, so the stale one is left alone and never read
    expect(readFileSync(`${file}.tmp`, 'utf8')).toBe('[{"id":"a","n":2},{"id":"ghost","n":0}');
    expect(readdirSync(dirname(file)).sort()).toEqual(['recs.json', 'recs.json.tmp']);
  });

  it('waits for a lock file another process holds', async () => {
    const file = join(tmp(), 'recs.json');
    const c = new FileCollection<Rec>(file);
    await c.put({ id: 'a', n: 1 });
    writeFileSync(`${file}.lock`, '99999\n');
    let done = false;
    const p = c.update('a', (r) => ({ ...r, n: 2 })).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 150));
    expect(done).toBe(false);
    rmSync(`${file}.lock`);
    await p;
    expect((await c.get('a'))!.n).toBe(2);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it('removes a lock file older than LOCK_STALE_MS', async () => {
    const file = join(tmp(), 'recs.json');
    writeFileSync(`${file}.lock`, '99999\n');
    const old = (Date.now() - LOCK_STALE_MS - 1000) / 1000;
    utimesSync(`${file}.lock`, old, old);
    await new FileCollection<Rec>(file).put({ id: 'a', n: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ id: 'a', n: 1 }]);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it('two processes: 20 updates each all apply, and an ifAbsent race has one winner', async () => {
    const file = join(tmp(), 'recs.json');
    await new FileCollection<Rec>(file).put({ id: 'x', n: 0 });
    const here = dirname(fileURLToPath(import.meta.url));
    const worker = join(here, 'helpers', 'store-worker.ts');
    const run = () => promisify(execFile)(process.execPath, ['--import', 'tsx', worker, file, '20'], { cwd: resolve(here, '../../..') });
    const outs = await Promise.all([run(), run()]);
    const won = outs.map((o) => (JSON.parse(o.stdout) as { won: boolean }).won);
    expect(won.filter(Boolean)).toHaveLength(1);
    const c = new FileCollection<Rec>(file);
    expect((await c.get('x'))!.n).toBe(40);
    expect((await c.list()).map((r) => r.id).sort()).toEqual(['race', 'x']);
    expect(readdirSync(dirname(file)).sort()).toEqual(['recs.json']);
  }, 60_000);

  it('two instances on one file share the lock', async () => {
    const file = join(tmp(), 'recs.json');
    const a = new FileCollection<Rec>(file);
    const b = new FileCollection<Rec>(file);
    await a.put({ id: 'x', n: 0 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).update('x', (r) => ({ ...r, n: r.n + 1 }))));
    expect((await a.get('x'))!.n).toBe(20);
  }, SLOW);

  it('refuses a committed file that is not a JSON array', async () => {
    const file = join(tmp(), 'recs.json');
    writeFileSync(file, '{"id":"a"}');
    await expect(new FileCollection<Rec>(file).list()).rejects.toThrow(/not a JSON array/);
  });
});
