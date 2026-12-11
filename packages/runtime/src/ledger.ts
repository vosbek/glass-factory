// @anchor deviation D-1: cost caps, the flat reservation per model turn and maxTurns
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Tree } from '@glass-factory/tree';
import type { Decision } from './carrier/carrier.ts';

/** Cost caps and run limits (DEVIATIONS.md D-1). */
export interface Limits {
  runUsd: number;
  dayUsd: number;
  totalUsd: number;
  maxTurns: number;
  gateWaitDays: number;
}

export const DEFAULT_LIMITS: Limits = { runUsd: 20, dayUsd: 100, totalUsd: 500, maxTurns: 50, gateWaitDays: 7 };

const KEYS = Object.keys(DEFAULT_LIMITS) as (keyof Limits)[];

/** `x-glass-factory.limits` may lower any default, never raise it; anything else is ignored with a warning. */
export function limitsFor(tree: Tree): { limits: Limits; warnings: string[] } {
  const limits: Limits = { ...DEFAULT_LIMITS };
  const warnings: string[] = [];
  const ext = tree.factory['x-glass-factory'];
  const raw = ext && typeof ext === 'object' ? (ext as Record<string, unknown>)['limits'] : undefined;
  if (raw === undefined || raw === null) return { limits, warnings };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { limits, warnings: ['x-glass-factory.limits must be a mapping; ignored.'] };
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(KEYS as string[]).includes(key)) {
      warnings.push(`x-glass-factory.limits.${key} is not a known limit; ignored.`);
      continue;
    }
    const k = key as keyof Limits;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      warnings.push(`x-glass-factory.limits.${key} must be a non-negative number; ignored.`);
    } else if (value > DEFAULT_LIMITS[k]) {
      warnings.push(`x-glass-factory.limits.${key} is ${value}, above the cap of ${DEFAULT_LIMITS[k]}; a tree may only lower it, so the cap stays.`);
    } else {
      limits[k] = value;
    }
  }
  return { limits, warnings };
}

export interface LedgerState {
  /** Settled spend plus open reservations, in USD, per run id. */
  runs: Record<string, number>;
  /** The same per UTC day (`YYYY-MM-DD`). */
  days: Record<string, number>;
  total: number;
  /** Model turns taken per session id. */
  turns: Record<string, number>;
  /** Open reservations per run id, oldest first; `day` is the UTC day the turn started. */
  open: Record<string, { usd: number; day: string }[]>;
}

const emptyState = (): LedgerState => ({ runs: {}, days: {}, total: 0, turns: {}, open: {} });

export interface LedgerStore {
  load(): LedgerState;
  save(s: LedgerState): void;
}

export class MemoryLedgerStore implements LedgerStore {
  private state: LedgerState = emptyState();
  load(): LedgerState {
    return structuredClone(this.state);
  }
  save(s: LedgerState): void {
    this.state = structuredClone(s);
  }
}

/** JSON file store. Writes a temp file then renames it over the target; a missing file loads as empty. */
export class FileLedgerStore implements LedgerStore {
  constructor(private readonly path: string) {}
  load(): LedgerState {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw e;
    }
    return { ...emptyState(), ...(JSON.parse(text) as Partial<LedgerState>) };
  }
  save(s: LedgerState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, this.path);
  }
}

const SPEC = 'DEVIATIONS.md D-1';
const EPS = 1e-9;
const refuse = (rule: string, message: string): Decision => ({ ok: false, rule, message, spec: SPEC });

export class Ledger {
  constructor(
    private readonly store: LedgerStore,
    private readonly limits: Limits,
    private readonly clock: () => Date,
  ) {}

  private day(): string {
    return this.clock().toISOString().slice(0, 10);
  }

  /** Reserve `usd` before a model turn. Checks run, then day, then total; the first cap hit refuses and nothing is held. */
  reserve(run: string, usd: number): Decision {
    if (!Number.isFinite(usd) || usd < 0) return refuse('ledger.bad-amount', `Reservation amount ${usd} is not a finite, non-negative number.`);
    const s = this.store.load();
    const day = this.day();
    const runSpent = s.runs[run] ?? 0;
    const daySpent = s.days[day] ?? 0;
    if (runSpent + usd > this.limits.runUsd + EPS) {
      return refuse('ledger.run-cap', `Run "${run}" would reach $${(runSpent + usd).toFixed(2)}, over its cap of $${this.limits.runUsd}.`);
    }
    if (daySpent + usd > this.limits.dayUsd + EPS) {
      return refuse('ledger.day-cap', `Spend today (UTC) would reach $${(daySpent + usd).toFixed(2)}, over the daily cap of $${this.limits.dayUsd}.`);
    }
    if (s.total + usd > this.limits.totalUsd + EPS) {
      return refuse('ledger.total-cap', `Total spend would reach $${(s.total + usd).toFixed(2)}, over the total cap of $${this.limits.totalUsd}.`);
    }
    s.runs[run] = runSpent + usd;
    s.days[day] = daySpent + usd;
    s.total += usd;
    (s.open[run] ??= []).push({ usd, day });
    this.store.save(s);
    return { ok: true };
  }

  /**
   * Replace a reservation with what the turn really cost, on the day the reservation was made. A reservation that is
   * not open (unknown, or already settled) counts as 0 and the actual lands on today's day. Bad amounts throw.
   */
  settle(run: string, reservedUsd: number, actualUsd: number): void {
    for (const [name, v] of [['reservedUsd', reservedUsd], ['actualUsd', actualUsd]] as const) {
      if (!Number.isFinite(v) || v < 0) throw new Error(`ledger: bad amount ${name}=${v}`);
    }
    const s = this.store.load();
    const list = s.open[run] ?? [];
    const i = list.findIndex((r) => Math.abs(r.usd - reservedUsd) <= EPS);
    let day = this.day();
    let reserved = 0;
    if (i >= 0) {
      ({ day } = list[i]!);
      reserved = list[i]!.usd;
      list.splice(i, 1);
      if (list.length === 0) delete s.open[run];
    }
    const delta = actualUsd - reserved;
    s.runs[run] = Math.max(0, (s.runs[run] ?? 0) + delta);
    s.days[day] = Math.max(0, (s.days[day] ?? 0) + delta);
    s.total = Math.max(0, s.total + delta);
    this.store.save(s);
  }

  /** Count one model turn for a session; refuses once `maxTurns` is used up. */
  turn(session: string): Decision {
    const s = this.store.load();
    const n = s.turns[session] ?? 0;
    if (n >= this.limits.maxTurns) {
      return refuse('ledger.max-turns', `Session "${session}" has used its ${this.limits.maxTurns} turns.`);
    }
    s.turns[session] = n + 1;
    this.store.save(s);
    return { ok: true };
  }

  /** The amounts of the run's reservations not yet settled, oldest first. */
  openReservations(run: string): number[] {
    return (this.store.load().open[run] ?? []).map((r) => r.usd);
  }

  spent(run: string): { run: number; day: number; total: number } {
    const s = this.store.load();
    return { run: s.runs[run] ?? 0, day: s.days[this.day()] ?? 0, total: s.total };
  }
}
