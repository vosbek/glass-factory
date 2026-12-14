import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileRunStore, MemoryRunStore, RunConflict } from '../src/index.ts';
import { replaceFile, writeReplacing } from '../src/store.ts';
import type { RunState, RunStore } from '../src/index.ts';

const state = (version: number, status: RunState['status'] = 'running', id = 'r1'): RunState => ({
  id, tree: 'case', treeCommit: 'tc', automation: 'on-demand', mode: null, status, scopes: {}, gates: [], sessions: {},
  outputs: {}, driver: { worker: 'foreman', scope: null }, inbox: {}, seq: 0, startedAt: '2026-12-11T10:00:00.000Z', version,
});

const stores: Array<[string, () => RunStore]> = [
  ['MemoryRunStore', () => new MemoryRunStore()],
  ['FileRunStore', () => new FileRunStore(join(mkdtempSync(join(tmpdir(), 'gf-store-')), 'runs'))],
];

describe.each(stores)('%s compare-and-set on version', (_name, make) => {
  it('MemoryRunStore and FileRunStore reject a stale version with run.conflict and keep the stored state', async () => {
    const store = make();
    await store.save(state(1, 'waiting'));
    const stale = store.save(state(1, 'completed'));
    await expect(stale).rejects.toBeInstanceOf(RunConflict);
    await expect(stale).rejects.toMatchObject({ rule: 'run.conflict' });
    expect(await store.load('r1')).toMatchObject({ version: 1, status: 'waiting' });
  });

  it('takes the next version only, and refuses a first save that is not version 1', async () => {
    const store = make();
    await expect(store.save(state(2))).rejects.toBeInstanceOf(RunConflict);
    expect(await store.load('r1')).toBeNull();
    await store.save(state(1));
    await expect(store.save(state(3))).rejects.toBeInstanceOf(RunConflict);
    await store.save(state(2, 'completed'));
    expect(await store.load('r1')).toMatchObject({ version: 2, status: 'completed' });
    expect((await store.list()).map((s) => [s.id, s.version])).toEqual([['r1', 2]]);
  });

  it('refuses a version that is not a positive whole number', async () => {
    const store = make();
    for (const v of [0, -1, 1.5, Number.NaN]) await expect(store.save(state(v))).rejects.toThrow(/version/);
    expect(await store.load('r1')).toBeNull();
  });

  it('load gives a copy the caller may change without touching the store', async () => {
    const store = make();
    await store.save(state(1));
    const loaded = (await store.load('r1'))!;
    loaded.status = 'stopped';
    expect((await store.load('r1'))!.status).toBe('running');
  });
});

describe('FileRunStore and plan 2 records', () => {
  it('a state stored without a version counts as version 0', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'gf-store-')), 'runs');
    const { version: _v, ...old } = state(1);
    mkdirSync(join(dir, 'r1'), { recursive: true });
    writeFileSync(join(dir, 'r1', 'state.json'), JSON.stringify(old));
    const store = new FileRunStore(dir);
    await expect(store.save(state(2))).rejects.toBeInstanceOf(RunConflict);
    await store.save(state(1, 'completed'));
    expect(await store.load('r1')).toMatchObject({ version: 1, status: 'completed' });
  });
});

describe('replaceFile', () => {
  const failing = (codes: string[]) => {
    const calls: string[] = [];
    const rename = async (from: string, to: string) => {
      calls.push(`${from}->${to}`);
      const code = codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
    };
    return { calls, rename };
  };

  it('tries again while Windows holds the target for a moment (EPERM, EBUSY, EACCES)', async () => {
    const { calls, rename } = failing(['EPERM', 'EBUSY', 'EACCES']);
    await replaceFile('a.tmp', 'a', rename);
    expect(calls).toHaveLength(4);
  });

  it('gives up after 10 tries, and at once on any other error', async () => {
    const busy = failing(Array(10).fill('EPERM'));
    await expect(replaceFile('a.tmp', 'a', busy.rename)).rejects.toMatchObject({ code: 'EPERM' });
    expect(busy.calls).toHaveLength(10);
    const gone = failing(['ENOENT']);
    await expect(replaceFile('a.tmp', 'a', gone.rename)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(gone.calls).toHaveLength(1);
  });

  it('writeReplacing leaves no temporary file when the replace fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-replace-'));
    // A directory with a file in it cannot be replaced by a file, on any platform.
    mkdirSync(join(dir, 'state.json'));
    writeFileSync(join(dir, 'state.json', 'keep'), '');
    await expect(writeReplacing(join(dir, 'state.json'), '{}')).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(['state.json']);
  });
});
