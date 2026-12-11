import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, FileLedgerStore, Ledger, MemoryLedgerStore, limitsFor } from '../src/index.ts';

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
  it('allows spend up to each cap and refuses over it with the rule', () => {
    const lim = { ...DEFAULT_LIMITS, runUsd: 5, dayUsd: 8, totalUsd: 9 };
    const { ledger } = mk(lim);
    expect(ledger.reserve('r1', 5)).toEqual({ ok: true });
    const run = ledger.reserve('r1', 0.01);
    expect(run).toMatchObject({ ok: false, rule: 'ledger.run-cap', spec: 'DEVIATIONS.md D-1' });
    expect(ledger.reserve('r2', 3)).toEqual({ ok: true });
    expect(ledger.reserve('r3', 0.5)).toMatchObject({ ok: false, rule: 'ledger.day-cap' });
  });

  it('refuses total-cap across days and checks run, day, total in order', () => {
    const lim = { ...DEFAULT_LIMITS, runUsd: 100, dayUsd: 6, totalUsd: 8 };
    let now = '2026-12-11T10:00:00Z';
    const store = new MemoryLedgerStore();
    const ledger = new Ledger(store, lim, () => new Date(now));
    expect(ledger.reserve('a', 6).ok).toBe(true);
    now = '2026-12-12T00:00:00Z';
    expect(ledger.reserve('b', 2).ok).toBe(true);
    expect(ledger.reserve('c', 1)).toMatchObject({ ok: false, rule: 'ledger.total-cap' });
    const both = new Ledger(new MemoryLedgerStore(), { ...DEFAULT_LIMITS, runUsd: 1, dayUsd: 1, totalUsd: 1 }, at('2026-12-11T00:00:00Z'));
    expect(both.reserve('x', 2)).toMatchObject({ rule: 'ledger.run-cap' });
  });

  it('accepts an amount equal to the cap within tolerance', () => {
    const { ledger } = mk({ ...DEFAULT_LIMITS, runUsd: 0.3 });
    expect(ledger.reserve('r', 0.1).ok).toBe(true);
    expect(ledger.reserve('r', 0.2).ok).toBe(true);
  });

  it('a refused reservation does not change spend', () => {
    const { ledger } = mk({ ...DEFAULT_LIMITS, runUsd: 1 });
    ledger.reserve('r', 5);
    expect(ledger.spent('r')).toEqual({ run: 0, day: 0, total: 0 });
  });
});

describe('Ledger.settle and spent', () => {
  it('reservations count until settled; settle replaces them with the actual', () => {
    const { ledger } = mk();
    ledger.reserve('r', 4);
    expect(ledger.spent('r')).toEqual({ run: 4, day: 4, total: 4 });
    ledger.settle('r', 4, 1.5);
    expect(ledger.spent('r')).toEqual({ run: 1.5, day: 1.5, total: 1.5 });
  });

  it('settle with an unknown reservation records the actual', () => {
    const { ledger } = mk();
    ledger.settle('r', 0, 2);
    expect(ledger.spent('r').run).toBe(2);
  });

  it('day total resets at UTC midnight; run and total persist', () => {
    let now = '2026-12-11T23:59:59Z';
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, () => new Date(now));
    ledger.reserve('r', 3);
    now = '2026-12-12T00:00:00Z';
    expect(ledger.spent('r')).toEqual({ run: 3, day: 0, total: 3 });
  });

  it('state survives a new Ledger over the same store', () => {
    const { store } = mk();
    new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T10:00:00Z')).reserve('r', 2);
    expect(new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T11:00:00Z')).spent('r').total).toBe(2);
  });
});

describe('Ledger amount and settle guards', () => {
  it('refuses a bad reserve amount and changes nothing', () => {
    const { ledger, store } = mk();
    const before = store.load();
    for (const bad of [NaN, -1, Infinity]) expect(ledger.reserve('r', bad)).toMatchObject({ ok: false, rule: 'ledger.bad-amount', spec: 'DEVIATIONS.md D-1' });
    expect(store.load()).toEqual(before);
  });
  it('throws on a bad settle amount and changes nothing', () => {
    const { ledger, store } = mk();
    ledger.reserve('r', 2);
    const before = store.load();
    expect(() => ledger.settle('r', 2, -1)).toThrow('ledger: bad amount');
    expect(() => ledger.settle('r', NaN, 1)).toThrow('ledger: bad amount');
    expect(() => ledger.settle('r', 2, NaN)).toThrow('ledger: bad amount');
    expect(store.load()).toEqual(before);
  });
  it('double settle never lowers spend below the actual', () => {
    const { ledger } = mk();
    ledger.reserve('r', 4);
    ledger.settle('r', 4, 1);
    ledger.settle('r', 4, 1);
    const s = ledger.spent('r');
    expect(s.run).toBeGreaterThanOrEqual(1);
    expect(s.total).toBeGreaterThanOrEqual(1);
  });
  it('settle across UTC midnight books to the reservation day', () => {
    let now = '2026-12-11T23:59:00Z';
    const ledger = new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, () => new Date(now));
    ledger.reserve('r', 5);
    now = '2026-12-12T00:01:00Z';
    ledger.settle('r', 5, 2);
    expect(ledger.spent('r')).toEqual({ run: 2, day: 0, total: 2 });
    now = '2026-12-11T12:00:00Z';
    expect(ledger.spent('r').day).toBe(2);
  });
  it('open reservations survive a FileLedgerStore round-trip', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-ledger-open-'));
    const path = join(dir, 'l.json');
    new Ledger(new FileLedgerStore(path), DEFAULT_LIMITS, at('2026-12-11T10:00:00Z')).reserve('r', 3);
    const l2 = new Ledger(new FileLedgerStore(path), DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'));
    l2.settle('r', 3, 1);
    expect(l2.spent('r')).toEqual({ run: 1, day: 1, total: 1 });
  });
});

describe('Ledger.turn', () => {
  it('allows maxTurns turns per session and refuses the next', () => {
    const { ledger } = mk();
    for (let i = 0; i < 50; i++) expect(ledger.turn('s1')).toEqual({ ok: true });
    expect(ledger.turn('s1')).toMatchObject({ ok: false, rule: 'ledger.max-turns', spec: 'DEVIATIONS.md D-1' });
    expect(ledger.turn('s2')).toEqual({ ok: true });
  });

  it('keeps the count across restarts', () => {
    const { store } = mk({ ...DEFAULT_LIMITS, maxTurns: 2 });
    const lim = { ...DEFAULT_LIMITS, maxTurns: 2 };
    new Ledger(store, lim, at('2026-12-11T10:00:00Z')).turn('s');
    const l2 = new Ledger(store, lim, at('2026-12-11T10:00:00Z'));
    expect(l2.turn('s').ok).toBe(true);
    expect(l2.turn('s').ok).toBe(false);
  });
});

describe('limitsFor', () => {
  it('returns defaults when the tree sets none', () => {
    expect(limitsFor(treeWith(''))).toEqual({ limits: DEFAULT_LIMITS, warnings: [] });
  });
  it('applies lower values', () => {
    const r = limitsFor(treeWith('x-glass-factory:\n  limits: {maxTurns: 40, runUsd: 5}\n'));
    expect(r.limits).toEqual({ ...DEFAULT_LIMITS, maxTurns: 40, runUsd: 5 });
    expect(r.warnings).toEqual([]);
  });
  it('ignores higher values with a warning', () => {
    const r = limitsFor(treeWith('x-glass-factory:\n  limits: {dayUsd: 1000}\n'));
    expect(r.limits.dayUsd).toBe(100);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('dayUsd');
  });
  it('warns on unknown keys and non-numbers', () => {
    const r = limitsFor(treeWith('x-glass-factory:\n  limits: {turbo: 1, maxTurns: lots}\n'));
    expect(r.limits).toEqual(DEFAULT_LIMITS);
    expect(r.warnings).toHaveLength(2);
  });
});

describe('FileLedgerStore', () => {
  it('returns an empty state for a missing file and round-trips', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-ledger-file-'));
    const path = join(dir, 'sub', 'ledger.json');
    const store = new FileLedgerStore(path);
    expect(store.load()).toEqual(new MemoryLedgerStore().load());
    const l = new Ledger(store, DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'));
    l.reserve('r', 2);
    l.turn('s');
    const again = new Ledger(new FileLedgerStore(path), DEFAULT_LIMITS, at('2026-12-11T10:00:00Z'));
    expect(again.spent('r').total).toBe(2);
    expect(readdirSync(join(dir, 'sub'))).toEqual(['ledger.json']);
  });
});
