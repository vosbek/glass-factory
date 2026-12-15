// @anchor deviation D-1: cost caps, the reservation per model turn and maxTurns
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Tree } from '@glass-factory/tree';
import type { Decision } from './carrier/carrier.ts';
import { writeReplacing } from './store.ts';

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

/**
 * The part of the ledger an operation reads and may write: the spend and open reservations of some runs, some days,
 * the total, and the turns of some sessions. A store loads at least this (the memory and file stores load everything),
 * and with each run the days of that run's open reservations, so a settle can book to the reservation's day.
 */
export interface LedgerScope {
  runs?: string[];
  days?: string[];
  total?: boolean;
  sessions?: string[];
}

/** What a store loaded, and the version it loaded it at: `save` takes that version back. Opaque to the `Ledger`. */
export interface LedgerRead {
  state: LedgerState;
  version: unknown;
}

/**
 * Where the ledger state lives. The `Ledger` does one load-modify-save per operation, and `save` is compare-and-set:
 * it writes only if nothing the load read has changed since, and otherwise throws `LedgerContention` and writes
 * nothing. The `Ledger` then retries the operation from a fresh load.
 */
export interface LedgerStore {
  /** The ledger, or at least the part of it `scope` names; no scope: all of it. */
  load(scope?: LedgerScope): Promise<LedgerRead>;
  /** Writes `next` over what was loaded at `version`, or throws `LedgerContention` when another writer got there first. */
  save(next: LedgerState, version: unknown): Promise<void>;
}

/** Another writer changed the ledger between this operation's load and its save: nothing was written. */
export class LedgerContention extends Error {
  readonly rule = 'ledger.contention';
  constructor(message: string) {
    super(message);
    this.name = 'LedgerContention';
  }
}

const contention = (): LedgerContention => new LedgerContention('ledger: another writer changed the ledger since it was loaded');

/** In memory; the version counts saves. Every load and save copies, so callers never share an object with the store. */
export class MemoryLedgerStore implements LedgerStore {
  private state: LedgerState = emptyState();
  private version = 0;
  async load(): Promise<LedgerRead> {
    return { state: structuredClone(this.state), version: this.version };
  }
  async save(s: LedgerState, version: unknown): Promise<void> {
    if (version !== this.version) throw contention();
    this.state = structuredClone(s);
    this.version++;
  }
}

/**
 * JSON file store, with the version kept in the file. Writes a temp file then replaces the target with it; a missing
 * file loads as empty, at version 0. The version check and the write are not atomic, so one process must not run two
 * operations on a file at once: tools/run/local.ts queues every operation on a ledger file in its process, across
 * runs. Across processes there is no lock (local runs have one writer process; the AWS store does the compare-and-set
 * in DynamoDB).
 */
export class FileLedgerStore implements LedgerStore {
  constructor(private readonly path: string) {}
  async load(): Promise<LedgerRead> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: emptyState(), version: 0 };
      throw e;
    }
    const { version, ...state } = JSON.parse(text) as Partial<LedgerState> & { version?: number };
    return { state: { ...emptyState(), ...state }, version: version ?? 0 };
  }
  async save(s: LedgerState, version: unknown): Promise<void> {
    if ((await this.load()).version !== version) throw contention();
    await mkdir(dirname(this.path), { recursive: true });
    await writeReplacing(this.path, JSON.stringify({ ...s, version: (version as number) + 1 }));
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
  /** The ledger, or at least the part `scope` names (a full read can be costly in a deployed store). */
  snapshot(scope?: LedgerScope): Promise<LedgerState>;
}

/** How a `Ledger` retries an operation whose save met a concurrent change. */
export interface LedgerOptions {
  /** Retries after the first try; then the operation is refused with `ledger.busy`. Default 5. */
  retries?: number;
  /** Waits before retry `attempt` (from 1). Default: a random wait that doubles with each attempt, up to 25 ms times 2^attempt. */
  backoff?: (attempt: number) => Promise<void>;
}

export const LEDGER_RETRIES = 5;

const jitter = (attempt: number): Promise<void> => new Promise((done) => setTimeout(done, Math.random() * 25 * 2 ** attempt));

const SPEC = 'DEVIATIONS.md D-1';
const EPS = 1e-9;
const refuse = (rule: string, message: string): Decision => ({ ok: false, rule, message, spec: SPEC });
const busyError = (message: string): never => {
  throw new Error(`ledger.busy: ${message}`);
};

/**
 * The cap rules over a `LedgerStore`. Each operation is one load-modify-save, and the operations of one `Ledger` run
 * one at a time (an in-process mutex), so concurrent calls never lose an update. Across processes the store's save is
 * compare-and-set: an operation whose save meets another writer's change is retried from load, up to 5 times, and
 * then refused with `ledger.busy` (`reserve`, `turn`) or thrown as `ledger.busy` (`settle`, `settleStale`).
 */
export class Ledger implements LedgerPort {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: LedgerStore,
    private readonly limits: Limits,
    private readonly clock: () => Date,
    private readonly options: LedgerOptions = {},
  ) {}

  /**
   * One operation as load-modify-save under compare-and-set. `op` changes the state it is given and says whether
   * there is anything to write; on contention it runs again on a fresh load.
   */
  private async cas<T>(scope: LedgerScope, op: (s: LedgerState) => { value: T; write: boolean }, busy: (message: string) => T): Promise<T> {
    const retries = this.options.retries ?? LEDGER_RETRIES;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await (this.options.backoff ?? jitter)(attempt);
      const { state, version } = await this.store.load(scope);
      const { value, write } = op(state);
      if (!write) return value;
      try {
        await this.store.save(state, version);
        return value;
      } catch (e) {
        if (!(e instanceof LedgerContention)) throw e;
        if (attempt >= retries) {
          return busy(`The ledger is busy: ${attempt + 1} tries in a row met another writer's change, so nothing was written; try again.`);
        }
      }
    }
  }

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
      const day = this.day();
      const no = (d: Decision) => ({ value: d, write: false });
      return this.cas<Decision>({ runs: [run], days: [day], total: true }, (s) => {
        const runSpent = s.runs[run] ?? 0;
        const daySpent = s.days[day] ?? 0;
        if (runSpent + usd > this.limits.runUsd + EPS) {
          return no(refuse('ledger.run-cap', `Run "${run}" would reach $${(runSpent + usd).toFixed(2)}, over its cap of $${this.limits.runUsd}.`));
        }
        if (daySpent + usd > this.limits.dayUsd + EPS) {
          return no(refuse('ledger.day-cap', `Spend today (UTC) would reach $${(daySpent + usd).toFixed(2)}, over the daily cap of $${this.limits.dayUsd}.`));
        }
        if (s.total + usd > this.limits.totalUsd + EPS) {
          return no(refuse('ledger.total-cap', `Total spend would reach $${(s.total + usd).toFixed(2)}, over the total cap of $${this.limits.totalUsd}.`));
        }
        s.runs[run] = runSpent + usd;
        s.days[day] = daySpent + usd;
        s.total += usd;
        (s.open[run] ??= []).push({ usd, day });
        return { value: { ok: true }, write: true };
      }, (m) => refuse('ledger.busy', m));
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
      const day = this.day();
      await this.cas({ runs: [run], days: [day], total: true }, (s) => {
        this.settleIn(s, run, reservedUsd, actualUsd, day);
        return { value: undefined, write: true };
      }, busyError);
    });
  }

  /** `today`: the day the operation loaded, where an actual with no open reservation books (one clock read per operation). */
  private settleIn(s: LedgerState, run: string, reservedUsd: number, actualUsd: number, today: string): void {
    const list = s.open[run] ?? [];
    const i = list.findIndex((r) => Math.abs(r.usd - reservedUsd) <= EPS);
    let day = today;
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
      return this.cas<Decision>({ sessions: [session] }, (s) => {
        const n = s.turns[session] ?? 0;
        if (n >= cap) return { value: refuse('ledger.max-turns', `Session "${session}" has used its ${cap} turns.`), write: false };
        s.turns[session] = n + 1;
        return { value: { ok: true }, write: true };
      }, (m) => refuse('ledger.busy', m));
    });
  }

  settleStale(run: string): Promise<number> {
    return this.exclusive(() => {
      const day = this.day();
      return this.cas({ runs: [run], days: [day], total: true }, (s) => {
        const open = (s.open[run] ?? []).map((r) => r.usd);
        for (const usd of open) this.settleIn(s, run, usd, 0, day);
        return { value: open.length, write: open.length > 0 };
      }, busyError);
    });
  }

  snapshot(scope?: LedgerScope): Promise<LedgerState> {
    return this.exclusive(async () => (await this.store.load(scope)).state);
  }

  /** The amounts of the run's reservations not yet settled, oldest first. */
  async openReservations(run: string): Promise<number[]> {
    return ((await this.snapshot({ runs: [run] })).open[run] ?? []).map((r) => r.usd);
  }

  async spent(run: string): Promise<{ run: number; day: number; total: number }> {
    const day = this.day();
    const s = await this.snapshot({ runs: [run], days: [day], total: true });
    return { run: s.runs[run] ?? 0, day: s.days[day] ?? 0, total: s.total };
  }
}
