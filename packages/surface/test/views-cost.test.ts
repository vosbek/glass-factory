import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import type { LedgerState } from '@glass-factory/runtime';
import { costMeter } from '../src/index.ts';

const ledger: LedgerState = {
  runs: { 'r-1': 1.25, 'r-2': 0.5 },
  days: { '2026-12-13': 4, '2026-12-14': 1.75 },
  total: 5.75,
  turns: {},
  open: {},
};

describe('costMeter', () => {
  it('meter reads run, day and total against caps', () => {
    const m = costMeter(ledger, DEFAULT_LIMITS, 'r-1', new Date('2026-12-14T15:00:00.000Z'));
    expect(m).toEqual({
      run: { spent: 1.25, cap: DEFAULT_LIMITS.runUsd },
      day: { spent: 1.75, cap: DEFAULT_LIMITS.dayUsd },
      total: { spent: 5.75, cap: DEFAULT_LIMITS.totalUsd },
    });
    // A run the ledger has not seen yet has spent nothing.
    expect(costMeter(ledger, { ...DEFAULT_LIMITS, runUsd: 2 }, 'r-9', new Date('2026-12-14T15:00:00.000Z')).run).toEqual({ spent: 0, cap: 2 });
  });

  it('day rolls over at UTC midnight', () => {
    expect(costMeter(ledger, DEFAULT_LIMITS, undefined, new Date('2026-12-13T23:59:59.999Z')).day.spent).toBe(4);
    expect(costMeter(ledger, DEFAULT_LIMITS, undefined, new Date('2026-12-14T00:00:00.000Z')).day.spent).toBe(1.75);
    // 23:30 in a zone behind UTC is already the next UTC day.
    expect(costMeter(ledger, DEFAULT_LIMITS, undefined, new Date('2026-12-14T23:30:00.000-05:00')).day.spent).toBe(0);
  });

  it('no run gives run null', () => {
    expect(costMeter(ledger, DEFAULT_LIMITS).run).toBeNull();
    expect(costMeter(ledger, DEFAULT_LIMITS, undefined, new Date('2026-12-14T01:00:00.000Z')).total).toEqual({ spent: 5.75, cap: DEFAULT_LIMITS.totalUsd });
  });
});
