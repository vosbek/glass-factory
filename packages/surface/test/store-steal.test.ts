// The stale-lock steal of FileCollection, with the file calls observed: a waiter that saw a stale lock must never move
// or remove the live lock another waiter put in its place (the cause of the lost updates the 3-waiter stress test in
// store.test.ts caught now and then under load).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileCollection, LOCK_STALE_MS } from '../src/index.ts';

/** Called after each of the store's file calls that succeeds, with the call's name and first path. */
const observe = vi.hoisted(() => ({ after: null as ((op: string, path: string) => void) | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const wrap = <A extends unknown[], R>(op: string, fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    const r = await fn(...args);
    observe.after?.(op, String(args[0]));
    return r;
  };
  return { ...real, open: wrap('open', real.open), readFile: wrap('readFile', real.readFile), rename: wrap('rename', real.rename), rm: wrap('rm', real.rm), link: wrap('link', real.link), stat: wrap('stat', real.stat) };
});

interface Rec { id: string; n: number }
const tmp = () => mkdtempSync(join(tmpdir(), 'gf-surface-steal-'));
/** Writes `path` as a crashed process would have left it: old, with a token nobody holds. */
const stale = (path: string, token = '99999\n') => {
  writeFileSync(path, token);
  const old = (Date.now() - LOCK_STALE_MS - 10_000) / 1000;
  utimesSync(path, old, old);
};

afterEach(() => {
  observe.after = null;
});

describe('FileCollection stale-lock steal', () => {
  it('a waiter that saw a stale lock never moves or removes the live lock that took its place', async () => {
    const file = join(tmp(), 'recs.json');
    const lock = `${file}.lock`;
    const c = new FileCollection<Rec>(file);
    await c.put({ id: 'a', n: 1 });
    stale(lock);
    const LIVE = 'another-waiter\n';
    let swapped = false;
    const lost: string[] = [];
    observe.after = (op, path) => {
      if (swapped) {
        if (!existsSync(lock) || readFileSync(lock, 'utf8') !== LIVE) lost.push(`${op} ${path}`);
      } else if (op === 'readFile' && path === lock) {
        // the waiter has read the stale lock's token; now another waiter steals it and takes the lock
        rmSync(lock);
        writeFileSync(lock, LIVE);
        swapped = true;
      }
    };
    let done = false;
    const p = c.update('a', (r) => ({ ...r, n: 2 })).then((r) => ((done = true), r));
    await vi.waitFor(() => expect(swapped).toBe(true), { timeout: 10_000 });
    // the waiter keeps trying against the live lock for a while, and must leave it alone every time
    await new Promise((r) => setTimeout(r, 200));
    observe.after = null;
    expect(lost).toEqual([]);
    expect(done).toBe(false);
    rmSync(lock); // the other waiter releases
    expect((await p)!.n).toBe(2);
    expect(readdirSync(dirname(file)).sort()).toEqual(['recs.json']);
  });

  it('a steal claim left by a process that died mid-steal is removed, and the stale lock is then stolen', async () => {
    const file = join(tmp(), 'recs.json');
    stale(`${file}.lock`);
    stale(`${file}.lock.steal`, '');
    await new FileCollection<Rec>(file).put({ id: 'a', n: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ id: 'a', n: 1 }]);
    expect(readdirSync(dirname(file)).sort()).toEqual(['recs.json']);
  });
});
