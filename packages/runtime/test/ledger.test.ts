import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, FileLedgerStore, Ledger, LedgerContention, MemoryLedgerStore, limitsFor } from '../src/index.ts';
import type { LedgerState } from '../src/index.ts';

const at = (iso: string) => () => new Date(iso);
const mk = (limits = DEFAULT_LIMITS, clock = at('2026-12-11T10:00:00Z'), store = new MemoryLedgerStore()) => ({ store, ledger: new Ledger(store, limits, clock) });

function treeWith(extra: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gf-ledger-'));
  const put = (p: string, c: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  };
  put('factory.yaml', `name: acmecorp\n${extra}`);
  put('workers/boss/worker.md', '---\nworkerRole: foreman\n---\nYou are boss.\n');
  return loadTree(dir);
}

describe('Ledger.reserve', () => {
  it('allows spend up to each cap and refuses over it with the rule', async () => {
    const lim = { ...DEFAULT_LIMITS, runUsd: 5, dayUsd: 8, totalUsd: 9 };
    const { ledger } = mk(lim);
    expect(await ledger.reserve('r1', 5)).toEqual({ ok: true });
    const run = await ledger.reserve('r1', 0.01);
    expect(run).toMatchObject({ ok: false, rule: 'ledger.run-cap', spec: 'DEVIATIONS.md D-1' });
    expect(await ledger.reserve('r2', 3)).toEqual({ ok: true });
    expect(await ledger.reserve('r3', 0.5)).toMatchObject({ ok: false, rule: 'ledger.day-cap' });
  });

  it('refuses total-cap across days and checks run, day, total in order', async () => {
    const lim = { ...DEFAULT_LIMITS, runUsd: 100, dayUsd: 6, totalUsd: 8 };
    let now = '2026-12-11T10:00:00Z';
    const store = new MemoryLedgerStore();
    const ledger = new Ledger(store, lim, () => new Date(now));
    expect((await ledger.reserve('a', 6)).ok).toBe(true);
    now = '2026-12-12T00:00:00Z';
    expect((await ledger.reserve('b', 2)).ok).toBe(true);
    expect(await ledger.reserve('c', 1)).toMatchObject({ ok: false, rule: 'ledger.total-cap' });
    const both = new Ledger(new MemoryLedgerStore(), { ...DEFAULT_LIMITS, runUsd: 1, dayUsd: 1, totalUsd: 1 }, at('2026-12-11T00:00:00Z'));
    expect(await both.reserve('x', 2)).toMatchObject({ rule: 'ledger.run-cap' });
  });

  it('accepts an amount equal to the cap within tolerance', async () => {
    const { ledger } = mk({ ...DEFAULT_LIMITS, runUsd: 0.3 });
    expect((await ledger.reserve('r', 0.1)).ok).toBe(true);
    expect((await ledger.reserve('r', 0.2)).ok).toBe(true);
  });

  it('a refused reservation does not change spend', async () => {
    const { ledger } = mk({ ...DEFAULT_LIMITS, runUsd: 1 });
    await ledger.reserve('r', 5);
    expect(await ledger.spent('r')).toEqual({ run: 0, day: 0, total: 0 });
  });
});

describe('Ledger.settle and spent', () => {
  it('reservations count until settled; settle replaces them with the actual', async () => {
    const { ledger } = mk();
    await ledger.reserve('r', 4);
    expect(await ledger.spent('r')).toEqual({ run: 4, day: 4, total: 4 });
    await ledger.settle('r', 4, 1.5);
    expect(await ledger.spent('r')).toEqual({ run: 1.5, day: 1.5, total: 1.5 });
  });

  it('settle with an unknown reservation records the actual', async () => {
    const { ledger } = mk();
    await ledger.settle('r', 0, 2);
    expect((await ledger.spent('r')).run).toBe(2);
  });

  it('day total resets at UTC midnight; run and total persist', async () => {
    let now = '2026-12-11T23:59:59Z';
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, () => new Date(now));
    await ledger.reserve('r', 3);
    now = '2026-12-12T00:00:00Z';
    expect(await ledger.spent('r')).toEqual({ run: 3, day: 0, total: 3 });
  });

  it('state survives a new Ledger over the same store', async () => {
    const { store } = mk();
    await new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T10:00:00Z')).reserve('r', 2);
    expect((await new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T11:00:00Z')).spent('r')).total).toBe(2);
  });
});

describe('Ledger amount and settle guards', () => {
  it('refuses a bad reserve amount and changes nothing', async () => {
    const { ledger, store } = mk();
    const before = await store.load();
    for (const bad of [NaN, -1, Infinity]) expect(await ledger.reserve('r', bad)).toMatchObject({ ok: false, rule: 'ledger.bad-amount', spec: 'DEVIATIONS.md D-1' });
    expect(await store.load()).toEqual(before);
  });
  it('throws on a bad settle amount and changes nothing', async () => {
    const { ledger, store } = mk();
    await ledger.reserve('r', 2);
    const before = await store.load();
    await expect(ledger.settle('r', 2, -1)).rejects.toThrow('ledger: bad amount');
    await expect(ledger.settle('r', NaN, 1)).rejects.toThrow('ledger: bad amount');
    await expect(ledger.settle('r', 2, NaN)).rejects.toThrow('ledger: bad amount');
    expect(await store.load()).toEqual(before);
  });
  it('double settle never lowers spend below the actual', async () => {
    const { ledger } = mk();
    await ledger.reserve('r', 4);
    await ledger.settle('r', 4, 1);
    await ledger.settle('r', 4, 1);
    const s = await ledger.spent('r');
    expect(s.run).toBeGreaterThanOrEqual(1);
    expect(s.total).toBeGreaterThanOrEqual(1);
  });
  it('settle across UTC midnight books to the reservation day', async () => {
    let now = '2026-12-11T23:59:00Z';
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, () => new Date(now));
    await ledger.reserve('r', 5);
    now = '2026-12-12T00:01:00Z';
    await ledger.settle('r', 5, 2);
    expect(await ledger.spent('r')).toEqual({ run: 2, day: 0, total: 2 });
    now = '2026-12-11T12:00:00Z';
    expect((await ledger.spent('r')).day).toBe(2);
  });
  it('open reservations survive a FileLedgerStore round-trip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-ledger-open-'));
    const path = join(dir, 'l.json');
    await new Ledger(new FileLedgerStore(path), DEFAULT_LIMITS, at('2026-12-11T10:00:00Z')).reserve('r', 3);
    const l2 = new Ledger(new FileLedgerStore(path), DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'));
    await l2.settle('r', 3, 1);
    expect(await l2.spent('r')).toEqual({ run: 1, day: 1, total: 1 });
  });
});

describe('Ledger.turn', () => {
  it('allows maxTurns turns per session and refuses the next', async () => {
    const { ledger } = mk();
    for (let i = 0; i < 50; i++) expect(await ledger.turn('s1')).toEqual({ ok: true });
    expect(await ledger.turn('s1')).toMatchObject({ ok: false, rule: 'ledger.max-turns', spec: 'DEVIATIONS.md D-1' });
    expect(await ledger.turn('s2')).toEqual({ ok: true });
  });

  it('keeps the count across restarts', async () => {
    const { store } = mk({ ...DEFAULT_LIMITS, maxTurns: 2 });
    const lim = { ...DEFAULT_LIMITS, maxTurns: 2 };
    await new Ledger(store, lim, at('2026-12-11T10:00:00Z')).turn('s');
    const l2 = new Ledger(store, lim, at('2026-12-11T10:00:00Z'));
    expect((await l2.turn('s')).ok).toBe(true);
    expect((await l2.turn('s')).ok).toBe(false);
  });
});

describe('limitsFor', () => {
  it('returns defaults when the tree sets none', async () => {
    expect(limitsFor(treeWith(''))).toEqual({ limits: DEFAULT_LIMITS, warnings: [] });
  });
  it('applies lower values', async () => {
    const r = limitsFor(treeWith('x-glass-factory:\n  limits: {maxTurns: 40, runUsd: 5}\n'));
    expect(r.limits).toEqual({ ...DEFAULT_LIMITS, maxTurns: 40, runUsd: 5 });
    expect(r.warnings).toEqual([]);
  });
  it('ignores higher values with a warning', async () => {
    const r = limitsFor(treeWith('x-glass-factory:\n  limits: {dayUsd: 1000}\n'));
    expect(r.limits.dayUsd).toBe(100);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('dayUsd');
  });
  it('warns on unknown keys and non-numbers', async () => {
    const r = limitsFor(treeWith('x-glass-factory:\n  limits: {turbo: 1, maxTurns: lots}\n'));
    expect(r.limits).toEqual(DEFAULT_LIMITS);
    expect(r.warnings).toHaveLength(2);
  });
});

describe('FileLedgerStore', () => {
  it('returns an empty state for a missing file and round-trips', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-ledger-file-'));
    const path = join(dir, 'sub', 'ledger.json');
    const store = new FileLedgerStore(path);
    expect(await store.load()).toEqual(await new MemoryLedgerStore().load());
    const l = new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'));
    await l.reserve('r', 2);
    await l.turn('s');
    const again = new Ledger(new FileLedgerStore(path), DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'));
    expect((await again.spent('r')).total).toBe(2);
    expect(readdirSync(join(dir, 'sub'))).toEqual(['ledger.json']);
  });
});

describe('LedgerPort: settleStale, snapshot and one operation at a time', () => {
  it('settleStale settles every open reservation of the run at $0 and says how many', async () => {
    const { ledger } = mk();
    await ledger.reserve('r', 1);
    await ledger.reserve('r', 2);
    await ledger.reserve('other', 3);
    expect(await ledger.settleStale('r')).toBe(2);
    expect(await ledger.spent('r')).toEqual({ run: 0, day: 3, total: 3 });
    expect(await ledger.openReservations('r')).toEqual([]);
    expect(await ledger.openReservations('other')).toEqual([3]);
    expect(await ledger.settleStale('r')).toBe(0);
  });

  it('snapshot is a copy of the whole ledger state', async () => {
    const { ledger } = mk();
    await ledger.reserve('r', 2);
    await ledger.turn('s', 50);
    const snap = await ledger.snapshot();
    expect(snap).toMatchObject({ runs: { r: 2 }, total: 2, turns: { s: 1 }, open: { r: [{ usd: 2, day: '2026-12-11' }] } });
    snap.total = 99;
    expect((await ledger.snapshot()).total).toBe(2);
  });

  it('turn takes the lower of the given maxTurns and its own limit', async () => {
    const { ledger } = mk({ ...DEFAULT_LIMITS, maxTurns: 3 });
    expect(await ledger.turn('a', 1)).toEqual({ ok: true });
    expect(await ledger.turn('a', 1)).toMatchObject({ ok: false, rule: 'ledger.max-turns', message: 'Session "a" has used its 1 turns.' });
    for (let i = 0; i < 3; i++) expect(await ledger.turn('b', 10)).toEqual({ ok: true });
    expect(await ledger.turn('b', 10)).toMatchObject({ ok: false, rule: 'ledger.max-turns' });
  });

  it('concurrent operations never lose an update over a store that yields between load and save', async () => {
    class Slow extends MemoryLedgerStore {
      override async load() {
        await new Promise((r) => setTimeout(r, 1));
        return super.load();
      }
    }
    const store = new Slow();
    const ledger = new Ledger(store, { ...DEFAULT_LIMITS, runUsd: 5 }, at('2026-12-11T10:00:00Z'));
    const results = await Promise.all(Array.from({ length: 10 }, () => ledger.reserve('r', 1)));
    expect(results.filter((d) => d.ok)).toHaveLength(5);
    expect(await ledger.spent('r')).toEqual({ run: 5, day: 5, total: 5 });
  });
});

describe('Ledger compare-and-set over its store', () => {
  /** A memory store another writer gets to first, `n` times: each save after a load sees a newer version. */
  class Contended extends MemoryLedgerStore {
    saves = 0;
    constructor(private n: number) {
      super();
    }
    override async save(s: LedgerState, version: unknown): Promise<void> {
      this.saves++;
      if (this.n > 0) {
        this.n--;
        // Another writer's save lands between our load and our save.
        const other = await super.load();
        await super.save(other.state, other.version);
      }
      return super.save(s, version);
    }
  }
  const noWait = { backoff: async () => {} };

  it('a memory store refuses a save over a version it no longer holds, and keeps its state', async () => {
    const store = new MemoryLedgerStore();
    const a = await store.load();
    const b = await store.load();
    a.state.total = 1;
    await store.save(a.state, a.version);
    b.state.total = 2;
    await expect(store.save(b.state, b.version)).rejects.toBeInstanceOf(LedgerContention);
    expect((await store.load()).state.total).toBe(1);
  });

  it('a file store refuses a save over a version it no longer holds', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'gf-ledger-cas-')), 'l.json');
    const a = await new FileLedgerStore(path).load();
    const b = await new FileLedgerStore(path).load();
    await new FileLedgerStore(path).save({ ...a.state, total: 1 }, a.version);
    await expect(new FileLedgerStore(path).save({ ...b.state, total: 2 }, b.version)).rejects.toBeInstanceOf(LedgerContention);
    const back = await new FileLedgerStore(path).load();
    expect(back.state).toEqual({ runs: {}, days: {}, total: 1, turns: {}, open: {} });
  });

  it('retries a contended operation from load and lands it', async () => {
    const store = new Contended(2);
    const ledger = new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'), noWait);
    expect(await ledger.reserve('r', 1)).toEqual({ ok: true });
    expect(store.saves).toBe(3);
    expect(await ledger.spent('r')).toEqual({ run: 1, day: 1, total: 1 });
  });

  it('refuses with ledger.busy after 5 retries, and settle throws it', async () => {
    const store = new Contended(Infinity);
    const ledger = new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'), noWait);
    expect(await ledger.reserve('r', 1)).toMatchObject({ ok: false, rule: 'ledger.busy', spec: 'DEVIATIONS.md D-1' });
    expect(store.saves).toBe(6);
    expect(await ledger.turn('s')).toMatchObject({ ok: false, rule: 'ledger.busy' });
    await expect(ledger.settle('r', 1, 1)).rejects.toThrow(/^ledger\.busy/);
    expect(await ledger.spent('r')).toEqual({ run: 0, day: 0, total: 0 });
  });
});
