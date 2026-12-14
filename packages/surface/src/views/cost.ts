// The cost meter (DEVIATIONS.md D-1): what a run, today (UTC) and everything so far have spent, each against its cap.
// @anchor deviation D-1: the cost meter reads the ledger's run, UTC day and total spend against the caps
import type { LedgerState, Limits } from '@glass-factory/runtime';

export interface CostMeter {
  run: { spent: number; cap: number } | null;
  day: { spent: number; cap: number };
  total: { spent: number; cap: number };
}

/** `run` null without a run id; the day is `now`'s UTC date, as the ledger books it. */
export function costMeter(ledger: LedgerState, limits: Limits, run?: string, now: Date = new Date()): CostMeter {
  const day = now.toISOString().slice(0, 10);
  return {
    run: run === undefined ? null : { spent: ledger.runs[run] ?? 0, cap: limits.runUsd },
    day: { spent: ledger.days[day] ?? 0, cap: limits.dayUsd },
    total: { spent: ledger.total, cap: limits.totalUsd },
  };
}
