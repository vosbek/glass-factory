// The driver's ops: the carrier (Step Functions) asks the driver to start, answer, resume or expire a run, with a task
// token. The op acks at once; the engine call runs in the background (the host is HealthyBusy meanwhile), heartbeats the
// token, and ends by reporting the run's status to the token, or the engine's error. A dying process fails its tokens.
// @anchor deviation D-1: the driver ops that run the engine for the carrier, including the gate expiry its timer sends
import { answerGate, expireRun, resumeRun, RunConflict, RunRefused, startRun } from '@glass-factory/runtime';
import type { EngineDeps, Entry, Match, RunState, RunStore } from '@glass-factory/runtime';
import { OpRefused } from './server.ts';
import type { OpHandler } from './server.ts';

/**
 * What a driver op reports: the run's status after the engine call, or `superseded` when another engine won the run and
 * did not leave it within `SUPERSEDED_WAIT_MS` (the carrier resumes the run then; it never fails or ends it for this).
 */
export interface DriverResult {
  status: RunState['status'] | 'superseded';
  stopReason?: string;
}

/** The carrier's waiting task (Step Functions `SendTaskSuccess` / `SendTaskFailure` / `SendTaskHeartbeat`). */
export interface TaskCallback {
  success(taskToken: string, output: DriverResult): Promise<void>;
  failure(taskToken: string, error: string, cause: string): Promise<void>;
  /** True while the task still waits; false once it is gone (it timed out, or the token is unknown). May throw on a passing failure. */
  heartbeat(taskToken: string): Promise<boolean>;
}

/** How often an in-flight op heartbeats its task. The carrier's Drive state times out after a few of these. */
export const HEARTBEAT_MS = 5 * 60 * 1000;
/** How long the loser of a `RunConflict` waits for the winner to leave `running` before it reports `superseded`. */
export const SUPERSEDED_WAIT_MS = 10 * 60 * 1000;
/** The first wait between reads of a conflicted run; each next one doubles, up to `POLL_MAX_MS`. */
export const POLL_FIRST_MS = 1000;
export const POLL_MAX_MS = 30_000;
/** How long `terminate` waits for reports already being sent before it lets the process go. */
export const SEND_GRACE_MS = 10_000;
/** How many finished tokens the driver remembers, so a late duplicate delivery starts nothing. */
const DONE_TOKENS = 1024;

export interface DriverOpsOptions {
  /** The engine's deps for a run pinned to `tree` at `treeCommit` (its snapshot loaded, its harness bound). */
  engine: (tree: string, treeCommit: string) => Promise<EngineDeps>;
  /** Where the driver reads a run, to find the tree it is pinned to. */
  runs: RunStore;
  tasks: TaskCallback;
  /** One structured line per op outcome. It carries ids, statuses and rules, never a body. Default: none. */
  log?: (record: Record<string, unknown>) => void;
  /** Default `HEARTBEAT_MS`. */
  heartbeatMs?: number;
  /** Default `SUPERSEDED_WAIT_MS`. */
  supersededWaitMs?: number;
  /** Default `POLL_FIRST_MS`. */
  pollMs?: number;
  /** Default `SEND_GRACE_MS`. */
  sendGraceMs?: number;
}

/** One op in flight: its token is reported once, by whichever of the op's end or `terminate` claims it first. */
interface Job {
  op: string;
  run: string;
  token: string;
  /** `running` until claimed; `gone` once the heartbeat found the task gone (nobody waits for a report). */
  state: 'running' | 'reported' | 'gone';
  done?: Promise<void>;
  /** The op's own report while it is being sent (its retries included). */
  sending?: Promise<void>;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function str(body: Record<string, unknown>, op: string, field: string): string {
  const v = body[field];
  if (typeof v !== 'string' || v.trim() === '') throw new OpRefused('op.bad-body', `${op} needs "${field}" as a non-empty string`);
  return v;
}

function text(body: Record<string, unknown>, op: string, field: string): string {
  const v = body[field];
  if (typeof v !== 'string') throw new OpRefused('op.bad-body', `${op} needs "${field}" as a string`);
  return v;
}

function matchOf(v: unknown): Match {
  const ok = isObj(v) && typeof v.automation === 'string' && isObj(v.target) && typeof v.target.kind === 'string' && typeof v.prompt === 'string' && 'payload' in v && isObj(v.treeRef);
  if (!ok) throw new OpRefused('op.bad-body', 'driver.start needs "match" as the match the entry made (automation, target, prompt, payload, treeRef)');
  return v as unknown as Match;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

const resultOf = (st: RunState): DriverResult => (st.stopReason === undefined ? { status: st.status } : { status: st.status, stopReason: st.stopReason });
/** A wait that does not keep the process alive. */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

const LATE = Symbol('late');
/** Read through a call: the heartbeat can mark a job gone while its op awaits. */
const gone = (job: Job): boolean => job.state === 'gone';
/** `p`, or `LATE` once `ms` passed (on an unref'd timer, cleared when `p` settles first). */
async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((r) => {
    timer = setTimeout(() => r(LATE), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The four driver ops, each `{ op, run, taskToken, … }`:
 * - `driver.start { tree, treeCommit, match, mode?, entry? }` starts the run under the id the entry assigned;
 * - `driver.answer { stage, gate, answer, approver: { id, name }, reason }` answers its open gate;
 * - `driver.resume {}` picks it up after a restart; `driver.expire {}` ends it when the carrier's gate timer ran out.
 *
 * A body the op cannot act on is refused (`OpRefused`, 400) before anything runs. Otherwise the op answers
 * `{ accepted: true }` and the engine call runs in the background. It ends with `success(token, { status, stopReason? })`;
 * a `RunConflict` (another engine instance saved the run first) writes no event from this one (Review Focus 1) and
 * reports the status the winner leaves the run in, read from the store until it is no longer `running` (or
 * `superseded` past `supersededWaitMs`); a `RunRefused` ends with `failure(token, rule, message)`; any other failure with
 * `failure(token, 'engine.error', …)`. A callback the carrier refuses is logged: the carrier no longer waits for it.
 *
 * A token already in flight, or lately finished, is acked and starts nothing. While an op runs its token is heartbeaten
 * every `heartbeatMs`; a heartbeat that finds the task gone ends the op's reporting. `terminate` fails every token in
 * flight with `driver.terminated` (the carrier resumes the run).
 */
export class DriverOps {
  private readonly jobs = new Map<string, Job>();
  private readonly done = new Set<string>();
  readonly ops: Record<string, OpHandler>;

  constructor(private readonly o: DriverOpsOptions) {
    this.ops = {
      'driver.start': async (b) => {
        const op = 'driver.start';
        const run = str(b, op, 'run');
        const token = str(b, op, 'taskToken');
        const tree = str(b, op, 'tree');
        const commit = str(b, op, 'treeCommit');
        const match = matchOf(b.match);
        const mode = b.mode === undefined || b.mode === null ? null : str(b, op, 'mode');
        if (b.entry !== undefined && !isObj(b.entry)) throw new OpRefused('op.bad-body', 'driver.start takes "entry" only as an object');
        const entry = b.entry as Entry | undefined;
        return this.launch(op, run, token, async () => startRun(await this.o.engine(tree, commit), match, mode, entry, { id: run }));
      },
      'driver.answer': async (b) => {
        const op = 'driver.answer';
        const run = str(b, op, 'run');
        const token = str(b, op, 'taskToken');
        const stage = str(b, op, 'stage');
        const gate = str(b, op, 'gate');
        const answer = text(b, op, 'answer');
        const reason = text(b, op, 'reason');
        const a = b.approver;
        if (!isObj(a) || typeof a.id !== 'string' || typeof a.name !== 'string') throw new OpRefused('op.bad-body', 'driver.answer needs "approver" as { id, name }');
        const approver = { id: a.id, name: a.name };
        return this.launch(op, run, token, async () => answerGate(await this.depsOf(run), run, stage, gate, { text: answer, approver, reason }));
      },
      'driver.resume': async (b) => {
        const run = str(b, 'driver.resume', 'run');
        const token = str(b, 'driver.resume', 'taskToken');
        return this.launch('driver.resume', run, token, async () => resumeRun(await this.depsOf(run), run));
      },
      'driver.expire': async (b) => {
        const run = str(b, 'driver.expire', 'run');
        const token = str(b, 'driver.expire', 'taskToken');
        return this.launch('driver.expire', run, token, async () => expireRun(await this.depsOf(run), run));
      },
    };
  }

  /** True while an engine call runs in the background, or its report is still being sent. */
  get busy(): boolean {
    return this.jobs.size > 0;
  }

  /** Resolves once no engine call runs (tests, and a host that stops). */
  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.all([...this.jobs.values()].map((j) => j.done));
  }

  /**
   * Fails every token in flight that no report has claimed with `driver.terminated` (the process is going away:
   * SIGTERM, or a crash). The engine calls keep running, but their results are not sent: each token is reported once.
   * A report already being sent is waited for, up to `sendGraceMs`, so a finished op's result is not lost.
   */
  async terminate(cause: string): Promise<void> {
    const jobs = [...this.jobs.values()];
    const sending = jobs.flatMap((j) => (j.sending ? [j.sending] : []));
    const claimed = jobs.filter((j) => this.claim(j));
    const pending = sending.length === 0 ? Promise.resolve() : within(Promise.all(sending), this.o.sendGraceMs ?? SEND_GRACE_MS);
    await Promise.all([pending, ...claimed.map(async (j) => {
      try {
        await this.o.tasks.failure(j.token, 'driver.terminated', cause);
        this.note({ op: j.op, run: j.run, error: 'driver.terminated', callback: 'sent' });
      } catch (err) {
        this.note({ op: j.op, run: j.run, error: 'driver.terminated', callback: 'failed', message: describe(err).slice(0, 300) });
      }
    })]);
  }

  /** A log line that cannot take a job down: a throwing log is dropped. */
  private note(record: Record<string, unknown>): void {
    try {
      this.o.log?.(record);
    } catch {
      // Nothing to report to: the log itself failed.
    }
  }

  private claim(job: Job): boolean {
    if (job.state !== 'running') return false;
    job.state = 'reported';
    return true;
  }

  /** The engine deps of a stored run, on the tree and commit it is pinned to. */
  private async depsOf(run: string): Promise<EngineDeps> {
    const st = await this.o.runs.load(run);
    if (st === null) throw new RunRefused('run.unknown', `unknown run "${run}"`);
    return this.o.engine(st.tree, st.treeCommit);
  }

  private async launch(op: string, run: string, token: string, work: () => Promise<RunState>): Promise<{ accepted: true }> {
    // A redelivered token (a retried invoke) is the same op: it is already running, or already reported.
    if (this.jobs.has(token) || this.done.has(token)) {
      this.note({ op, run, duplicate: true });
      return { accepted: true };
    }
    const job: Job = { op, run, token, state: 'running' };
    this.jobs.set(token, job);
    job.done = this.settle(job, work).finally(() => {
      this.jobs.delete(token);
      this.done.add(token);
      if (this.done.size > DONE_TOKENS) this.done.delete(this.done.values().next().value!);
    });
    return { accepted: true };
  }

  /** Heartbeats the job's token until it stops; a task found gone ends the job's reporting. */
  private beat(job: Job): () => void {
    const timer = setInterval(() => {
      if (job.state !== 'running') return;
      this.o.tasks.heartbeat(job.token).then(
        (waits) => {
          if (!waits && job.state === 'running') {
            job.state = 'gone';
            this.note({ op: job.op, run: job.run, heartbeat: 'gone' });
          }
        },
        (err) => this.note({ op: job.op, run: job.run, heartbeat: 'failed', message: describe(err).slice(0, 300) }),
      );
    }, this.o.heartbeatMs ?? HEARTBEAT_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * The status the winner of a conflict leaves the run in, once it is no longer `running`; `superseded` past the bound
   * (a read that hangs is cut there too). Reading stops once the heartbeat found the task gone: nobody waits.
   */
  private async afterConflict(job: Job): Promise<DriverResult> {
    const until = Date.now() + (this.o.supersededWaitMs ?? SUPERSEDED_WAIT_MS);
    let wait = this.o.pollMs ?? POLL_FIRST_MS;
    for (;;) {
      if (gone(job)) return { status: 'superseded' };
      try {
        const st = await within(this.o.runs.load(job.run), Math.max(0, until - Date.now()));
        if (st !== LATE && st !== null && st.status !== 'running') return resultOf(st);
      } catch {
        // A failed read is read again: the bound still holds.
      }
      const left = until - Date.now();
      if (left <= 0 || gone(job)) return { status: 'superseded' };
      await sleep(Math.min(wait, left));
      wait = Math.min(wait * 2, POLL_MAX_MS);
    }
  }

  private async settle(job: Job, work: () => Promise<RunState>): Promise<void> {
    const { op, run, token } = job;
    // Let the ack go out before the engine call starts its work.
    await Promise.resolve();
    const stop = this.beat(job);
    let report: () => Promise<void>;
    let outcome: Record<string, unknown>;
    try {
      try {
        const out = resultOf(await work());
        report = () => this.o.tasks.success(token, out);
        outcome = { ...out };
      } catch (err) {
        if (err instanceof RunConflict) {
          const out = await this.afterConflict(job);
          report = () => this.o.tasks.success(token, out);
          outcome = { ...out, conflict: true };
        } else if (err instanceof RunRefused) {
          report = () => this.o.tasks.failure(token, err.rule, err.message);
          outcome = { error: err.rule, message: err.message };
        } else {
          report = () => this.o.tasks.failure(token, 'engine.error', describe(err));
          outcome = { error: 'engine.error', message: describe(err).slice(0, 300) };
        }
      }
    } finally {
      stop();
    }
    // The token was failed by `terminate`, or its task is gone: nobody waits for this report.
    if (!this.claim(job)) {
      this.note({ op, run, ...outcome, callback: job.state === 'gone' ? 'abandoned' : 'terminated' });
      return;
    }
    // A callback that throws at once is a failed send too, logged as one.
    job.sending = new Promise<void>((ok) => ok(report())).then(
      () => this.note({ op, run, ...outcome, callback: 'sent' }),
      (err: unknown) => this.note({ op, run, ...outcome, callback: 'failed', message: describe(err).slice(0, 300) }),
    );
    await job.sending;
  }
}

/** The part of `process` the guard needs. */
export interface ProcessLike {
  on(event: 'SIGTERM' | 'uncaughtException' | 'unhandledRejection', listener: (arg?: unknown) => void): unknown;
  exit(code: number): void;
}

/** How long a dying driver waits for its callbacks (reports being sent, then `driver.terminated`) before it exits anyway. */
export const TERMINATE_GRACE_MS = 20_000;

/**
 * Makes a dying driver fail its in-flight tokens before it goes: on SIGTERM it reports `driver.terminated` for each and
 * exits 0; on an uncaught exception or unhandled rejection it logs, reports the same, and exits 1. Exits after
 * `TERMINATE_GRACE_MS` even if a callback hangs.
 */
export function guardProcess(ops: DriverOps, proc: ProcessLike, log: (record: Record<string, unknown>) => void): void {
  let ending = false;
  const end = (code: number, cause: string) => {
    if (ending) return;
    ending = true;
    const grace = setTimeout(() => proc.exit(code), TERMINATE_GRACE_MS);
    grace.unref?.();
    void ops.terminate(cause).finally(() => {
      clearTimeout(grace);
      proc.exit(code);
    });
  };
  proc.on('SIGTERM', () => end(0, 'the driver got SIGTERM'));
  const crash = (kind: string) => (err?: unknown) => {
    try {
      log({ level: 'error', event: kind, message: describe(err).slice(0, 300) });
    } catch {
      // The log failed too: exit regardless.
    }
    end(1, `the driver crashed (${kind}): ${describe(err).slice(0, 300)}`);
  };
  proc.on('uncaughtException', crash('uncaughtException'));
  proc.on('unhandledRejection', crash('unhandledRejection'));
}
