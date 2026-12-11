// @anchor deviation D-1: cost caps, the reservation per model turn and maxTurns
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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

/** Where the ledger state lives. The `Ledger` does one load-modify-save per operation; an AWS store replaces it whole. */
export interface LedgerStore {
  load(): Promise<LedgerState>;
  save(s: LedgerState): Promise<void>;
}

export class MemoryLedgerStore implements LedgerStore {
  private state: LedgerState = emptyState();
  async load(): Promise<LedgerState> {
    return structuredClone(this.state);
  }
  async save(s: LedgerState): Promise<void> {
    this.state = structuredClone(s);
  }
}

/** JSON file store. Writes a temp file then renames it over the target; a missing file loads as empty. */
export class FileLedgerStore implements LedgerStore {
  constructor(private readonly path: string) {}
  async load(): Promise<LedgerState> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw e;
    }
    return { ...emptyState(), ...(JSON.parse(text) as Partial<LedgerState>) };
  }
  async save(s: LedgerState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(s));
    await rename(tmp, this.path);
  }
}

/** The ledger the engine and the worker hosts talk to (DEVIATIONS.md D-1). */
export interface LedgerPort {
  /** Reserve `usd` before a model turn; a cap that would be passed refuses and nothing is held. */
  reserve(run: string, usd: number): Promise<Decision>;
  /** Replace a reservation with what the turn really cost. */
  settle(run: string, reservedUsd: number, actualUsd: number): Promise<void>;
  /** Count one turn (a tool call) of a session; refuses once `maxTurns` is used up. */
  turn(session: string, maxTurns: number): Promise<Decision>;
  /** Settles every open reservation of the run at $0 and returns how many there were. */
  settleStale(run: string): Promise<number>;
  snapshot(): Promise<LedgerState>;
}

const SPEC = 'DEVIATIONS.md D-1';
const EPS = 1e-9;
const refuse = (rule: string, message: string): Decision => ({ ok: false, rule, message, spec: SPEC });

/**
 * The cap rules over a `LedgerStore`. Each operation is one load-modify-save, and the operations of one `Ledger` run
 * one at a time (an in-process mutex), so concurrent calls never lose an update.
 */
export class Ledger implements LedgerPort {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: LedgerStore,
    private readonly limits: Limits,
    private readonly clock: () => Date,
  ) {}

  private day(): string {
    return this.clock().toISOString().slice(0, 10);
  }

  /** Runs `fn` after every operation started before it has finished. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Reserve `usd` before a model turn. Checks run, then day, then total; the first cap hit refuses and nothing is held. */
  reserve(run: string, usd: number): Promise<Decision> {
    return this.exclusive(async () => {
      if (!Number.isFinite(usd) || usd < 0) return refuse('ledger.bad-amount', `Reservation amount ${usd} is not a finite, non-negative number.`);
      const s = await this.store.load();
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
      await this.store.save(s);
      return { ok: true };
    });
  }

  /**
   * Replace a reservation with what the turn really cost, on the day the reservation was made. A reservation that is
   * not open (unknown, or already settled) counts as 0 and the actual lands on today's day. Bad amounts throw.
   */
  settle(run: string, reservedUsd: number, actualUsd: number): Promise<void> {
    return this.exclusive(async () => {
      for (const [name, v] of [['reservedUsd', reservedUsd], ['actualUsd', actualUsd]] as const) {
        if (!Number.isFinite(v) || v < 0) throw new Error(`ledger: bad amount ${name}=${v}`);
      }
      const s = await this.store.load();
      this.settleIn(s, run, reservedUsd, actualUsd);
      await this.store.save(s);
    });
  }

  private settleIn(s: LedgerState, run: string, reservedUsd: number, actualUsd: number): void {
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
  }

  /**
   * Count one model turn for a session; refuses once the turns are used up. The limit is the lower of `maxTurns` and
   * this ledger's own `limits.maxTurns` (default: the ledger's own).
   */
  turn(session: string, maxTurns: number = this.limits.maxTurns): Promise<Decision> {
    return this.exclusive(async () => {
      const cap = Number.isNaN(maxTurns) ? this.limits.maxTurns : Math.min(maxTurns, this.limits.maxTurns);
      const s = await this.store.load();
      const n = s.turns[session] ?? 0;
      if (n >= cap) return refuse('ledger.max-turns', `Session "${session}" has used its ${cap} turns.`);
      s.turns[session] = n + 1;
      await this.store.save(s);
      return { ok: true };
    });
  }

  settleStale(run: string): Promise<number> {
    return this.exclusive(async () => {
      const s = await this.store.load();
      const open = (s.open[run] ?? []).map((r) => r.usd);
      if (open.length === 0) return 0;
      for (const usd of open) this.settleIn(s, run, usd, 0);
      await this.store.save(s);
      return open.length;
    });
  }

  snapshot(): Promise<LedgerState> {
    return this.exclusive(() => this.store.load());
  }

  /** The amounts of the run's reservations not yet settled, oldest first. */
  async openReservations(run: string): Promise<number[]> {
    return ((await this.snapshot()).open[run] ?? []).map((r) => r.usd);
  }

  async spent(run: string): Promise<{ run: number; day: number; total: number }> {
    const s = await this.snapshot();
    return { run: s.runs[run] ?? 0, day: s.days[this.day()] ?? 0, total: s.total };
  }
}
