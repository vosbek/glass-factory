// The driver's ops: the carrier (Step Functions) asks the driver to start, answer, resume, expire or stop a run, with a task
// token. The op acks at once; the engine call runs in the background (the host is HealthyBusy meanwhile), heartbeats the
// token, and ends by reporting the run's status to the token, or the engine's error. A dying process fails its tokens.
// @anchor deviation D-1 D-22 D-30 L-16 L-19: the driver ops that run the engine for the carrier, one engine call per run at a time, including the gate expiry its timer sends and the stop it sends for a run it gives up on (saving a minimal stopped record for a run never saved), dropping a stale gate answer, and refusing a start whose tree names a model the deployment does not map
import { answerGate, expireRun, limitsFor, resumeRun, RunConflict, RunRefused, sessionSpecFor, startRun, stopRun } from '@glass-factory/runtime';
import type { DriverResult, EngineDeps, Entry, Match, RunState, RunStore, TaskCallback } from '@glass-factory/runtime';
import { OpRefused } from './server.ts';
import type { OpHandler } from './server.ts';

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
  /**
   * The deployment's model resolver. With one, `driver.start` maps every model of the run's tree through it before the
   * run starts, and a model it cannot map refuses the run (L-16). Default: none (no check).
   */
  models?: { route(logical: string): Promise<unknown> };
}

/** Every logical model a run of `tree` may use: each worker's own, and each worker's under the run's automation. */
function treeModels(tree: EngineDeps['tree'], automation: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const w of Object.keys(tree.workers).sort()) {
    for (const a of automation !== undefined && Object.hasOwn(tree.automations, automation) ? [undefined, automation] : [undefined]) {
      const m = sessionSpecFor(tree, w, a).harness.model;
      if (m !== '' && !out.has(m)) out.set(m, w);
    }
  }
  return out;
}

/** What an op's engine call ended with: the report to send its token, and the log line's fields. */
interface Ended {
  report: () => Promise<void>;
  outcome: Record<string, unknown>;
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

/** An optional string field: absent, null or a string; anything else is refused. */
function optText(body: Record<string, unknown>, op: string, field: string): string {
  const v = body[field];
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new OpRefused('op.bad-body', `${op} takes "${field}" only as a string`);
  return v;
}

/**
 * The record of a run the carrier stops before any engine saved it (a start refused before its first save: a model the
 * deployment does not provision, a tree it cannot load): the run's ids and the stop, no session, no event. Version 1, so
 * it loses to any run saved meanwhile.
 */
function stoppedRecord(run: string, tree: string, treeCommit: string, automation: string, rule: string, at: string): RunState {
  return {
    id: run, tree, treeCommit, automation, mode: null, status: 'stopped', scopes: {}, gates: [], sessions: {}, outputs: {},
    driver: { worker: '', scope: null }, inbox: {}, seq: 0, version: 1, stopReason: rule, startedAt: at, endedAt: at,
  };
}

/** Step Functions' largest `TimeoutSeconds`. */
export const SFN_TIMEOUT_MAX = 99_999_999;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The seconds left of a waiting run's gate wait: from its earliest open gate's `openedAt` plus the tree's `gateWaitDays`
 * (the deps' limits), at least 1 and at most Step Functions' maximum; null when no open gate says when it opened.
 */
export function gateSecondsLeft(st: RunState, deps: EngineDeps): number | null {
  const opened = st.gates.filter((g) => g.status === 'open').map((g) => Date.parse(g.openedAt ?? g.at ?? '')).filter(Number.isFinite);
  if (opened.length === 0) return null;
  const wait = (deps.limits ?? limitsFor(deps.tree).limits).gateWaitDays * DAY_MS;
  const left = Math.ceil((Math.min(...opened) + wait - deps.clock().getTime()) / 1000);
  return Math.min(SFN_TIMEOUT_MAX, Math.max(1, left));
}

/** What an op reports of a run: its status and stop reason, and for a waiting run its gate's time left (when its deps were made). */
function resultOf(st: RunState, deps: EngineDeps | undefined): DriverResult {
  const out: DriverResult = { status: st.status };
  if (st.stopReason !== undefined) out.stopReason = st.stopReason;
  const left = st.status === 'waiting' && deps !== undefined ? gateSecondsLeft(st, deps) : null;
  if (left !== null) out.gateTimeoutSeconds = left;
  return out;
}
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
 * The five driver ops, each `{ op, run, taskToken, … }`:
 * - `driver.start { tree, treeCommit, match, mode?, entry? }` starts the run under the id the entry assigned;
 * - `driver.answer { stage, gate, answer, approver: { id, name }, reason, openedAt }` answers that opening of its gate;
 * - `driver.resume {}` picks it up after a restart; `driver.expire {}` ends it when the carrier's gate timer ran out;
 * - `driver.stop { tree, treeCommit?, automation?, rule, message }` saves it `stopped` with the carrier's rule when the
 *   carrier gives up on it (`stopRun`); a run never saved gets a minimal stopped record (`stoppedRecord`).
 *
 * A body the op cannot act on is refused (`OpRefused`, 400) before anything runs. Otherwise the op answers
 * `{ accepted: true }` and the engine call runs in the background. It ends with
 * `success(token, { status, stopReason?, gateTimeoutSeconds? })` (the last for a waiting run: its gate's wait left);
 * a `RunConflict` (another engine instance saved the run first) writes no event from this one (Review Focus 1) and
 * reports the status the winner leaves the run in, read from the store until it is no longer `running` (or
 * `superseded` past `supersededWaitMs`); a `RunRefused` ends with `failure(token, rule, message)`; any other failure with
 * `failure(token, 'engine.error', …)`. A callback the carrier refuses is logged: the carrier no longer waits for it.
 *
 * One engine call per run at a time: an op whose run has an engine call running in this driver waits for it (`serial`).
 * A token already in flight, or lately finished, is acked and starts nothing. While an op runs its token is heartbeaten
 * every `heartbeatMs`; a heartbeat that finds the task gone ends the op's reporting. `terminate` fails every token in
 * flight with `driver.terminated`: the carrier re-sends the op that was in flight. A re-sent start meets the saved run as a
 * `RunConflict`; an answer whose gate opening is no longer open
 * (re-sent, or the gate reopened) is dropped (`gate.answer-stale`) and goes on as `driver.resume`.
 */
export class DriverOps {
  private readonly jobs = new Map<string, Job>();
  private readonly done = new Set<string>();
  /** The engine calls of each run in this driver, chained: one at a time per run (`settle`). */
  private readonly engines = new Map<string, Promise<void>>();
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
        // A start re-sent after the driver died (the carrier replays its last op) meets the saved run as a RunConflict.
        return this.launch(op, run, token, () => this.o.engine(tree, commit), async (d) => {
          await this.checkModels(d, match.automation);
          return startRun(d, match, mode, entry, { id: run });
        });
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
        const openedAt = b.openedAt;
        if (openedAt !== null && typeof openedAt !== 'string') throw new OpRefused('op.bad-body', 'driver.answer needs "openedAt" (the gate opening it answers) as a string or null');
        return this.launch(op, run, token, () => this.depsOf(run), async (d) => {
          try {
            return await answerGate(d, run, stage, gate, { text: answer, approver, reason, openedAt });
          } catch (err) {
            // An answer for a gate opening that is no longer open is never applied: the carrier re-sent it after its
            // driver died (the answer was taken, or the stage looped back and opened the gate again), or the gate was
            // reopened between the click and this op. The run goes on as a resume; the approver answers the new gate.
            if (!(err instanceof RunRefused) || (err.rule !== 'gate.not-open' && err.rule !== 'gate.answer-stale')) throw err;
            this.note({ op, run, stage, gate, answer: 'dropped', reason: 'gate.answer-stale', rule: err.rule });
            return resumeRun(d, run);
          }
        });
      },
      'driver.resume': async (b) => {
        const run = str(b, 'driver.resume', 'run');
        const token = str(b, 'driver.resume', 'taskToken');
        return this.launch('driver.resume', run, token, () => this.depsOf(run), (d) => resumeRun(d, run));
      },
      'driver.expire': async (b) => {
        const run = str(b, 'driver.expire', 'run');
        const token = str(b, 'driver.expire', 'taskToken');
        return this.launch('driver.expire', run, token, () => this.depsOf(run), (d) => expireRun(d, run));
      },
      'driver.stop': async (b) => {
        const op = 'driver.stop';
        const run = str(b, op, 'run');
        const token = str(b, op, 'taskToken');
        const tree = str(b, op, 'tree');
        const rule = str(b, op, 'rule');
        const message = text(b, op, 'message');
        const commit = optText(b, op, 'treeCommit');
        const automation = optText(b, op, 'automation');
        const stored = async (): Promise<EngineDeps | null> => {
          const st = await this.o.runs.load(run);
          return st === null ? null : this.o.engine(st.tree, st.treeCommit);
        };
        return this.launch(op, run, token, stored, async (d) => {
          if (d !== null) return stopRun(d, run, rule, message);
          const record = stoppedRecord(run, tree, commit, automation, rule, new Date().toISOString());
          try {
            await this.o.runs.save(record);
            this.note({ op, run, record: 'minimal', rule });
            return record;
          } catch (err) {
            // A run saved meanwhile (a start that went on after all) is stopped as a stored run.
            if (!(err instanceof RunConflict)) throw err;
            const again = await stored();
            if (again === null) throw err;
            return stopRun(again, run, rule, message);
          }
        });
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

  /**
   * Refuses a start whose tree names a model the deployment cannot map, before anything is saved: a worker reached late
   * in the run (after a gate, say) would otherwise fail only when its session opens. A resolver error with a `model.*`
   * rule is the refusal (`model.unknown`, naming L-16 for Fable); any other (SSM unreachable) is thrown as it is.
   */
  private async checkModels(d: EngineDeps, automation: unknown): Promise<void> {
    if (this.o.models === undefined) return;
    for (const [model, worker] of treeModels(d.tree, typeof automation === 'string' ? automation : undefined)) {
      try {
        await this.o.models.route(model);
      } catch (err) {
        const m = /^(model\.[\w-]+): ([\s\S]*)$/.exec(err instanceof Error ? err.message : '');
        if (m === null) throw err;
        throw new RunRefused(m[1]!, `worker "${worker}" uses model ${model}: ${m[2]}`);
      }
    }
  }

  /** The engine deps of a stored run, on the tree and commit it is pinned to. */
  private async depsOf(run: string): Promise<EngineDeps> {
    const st = await this.o.runs.load(run);
    if (st === null) throw new RunRefused('run.unknown', `unknown run "${run}"`);
    return this.o.engine(st.tree, st.treeCommit);
  }

  private async launch<D extends EngineDeps | null>(
    op: string, run: string, token: string, deps: () => Promise<D>, work: (deps: D) => Promise<RunState>,
  ): Promise<{ accepted: true }> {
    // A redelivered token (a retried invoke) is the same op: it is already running, or already reported.
    if (this.jobs.has(token) || this.done.has(token)) {
      this.note({ op, run, duplicate: true });
      return { accepted: true };
    }
    const job: Job = { op, run, token, state: 'running' };
    this.jobs.set(token, job);
    job.done = this.settle(job, deps, work).finally(() => {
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
  private async afterConflict(job: Job, deps: EngineDeps | undefined): Promise<DriverResult> {
    const until = Date.now() + (this.o.supersededWaitMs ?? SUPERSEDED_WAIT_MS);
    let wait = this.o.pollMs ?? POLL_FIRST_MS;
    for (;;) {
      if (gone(job)) return { status: 'superseded' };
      try {
        const st = await within(this.o.runs.load(job.run), Math.max(0, until - Date.now()));
        if (st !== LATE && st !== null && st.status !== 'running') return resultOf(st, deps);
      } catch {
        // A failed read is read again: the bound still holds.
      }
      const left = until - Date.now();
      if (left <= 0 || gone(job)) return { status: 'superseded' };
      await sleep(Math.min(wait, left));
      wait = Math.min(wait * 2, POLL_MAX_MS);
    }
  }

  /**
   * Runs `fn` once every earlier engine call of `run` in this driver has ended: one engine call per run at a time. Every
   * op of a run reaches the run's one AgentCore session (`agentcoreSessionId(run)`), so an op that arrives while an
   * engine of its run is still running here (a Drive retry under a new token after a slow invoke, or an op re-sent after
   * a heartbeat timeout) waits for that engine, which is alive, rather than racing it: the waiting op then meets the run
   * as that engine left it. Its token is heartbeaten meanwhile. An engine of the run in another process (a session of the
   * driver that ended) is not seen here: the run's version check and the step epochs (`StepRequest.epoch`) cover it.
   */
  private async serial<T>(job: Job, fn: () => Promise<T>): Promise<T> {
    const before = this.engines.get(job.run);
    let free!: () => void;
    const mine = new Promise<void>((r) => (free = r));
    const tail = (before ?? Promise.resolve()).then(() => mine);
    this.engines.set(job.run, tail);
    try {
      if (before !== undefined) {
        this.note({ op: job.op, run: job.run, waits: 'engine' });
        await before;
      }
      return await fn();
    } finally {
      free();
      if (this.engines.get(job.run) === tail) this.engines.delete(job.run);
    }
  }

  private async settle<D extends EngineDeps | null>(job: Job, deps: () => Promise<D>, work: (deps: D) => Promise<RunState>): Promise<void> {
    const { op, run } = job;
    // Let the ack go out before the engine call starts its work.
    await Promise.resolve();
    const stop = this.beat(job);
    let ended: Ended;
    try {
      // A task that went while its op waited for the run's earlier engine has nobody to report to: it runs nothing.
      ended = await this.serial(job, () => (gone(job) ? Promise.resolve({ report: async () => undefined, outcome: { skipped: 'task gone' } }) : this.engineCall(job, deps, work)));
    } finally {
      stop();
    }
    const { report, outcome } = ended;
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

  /** One op's engine call, and what it reports: the run's status, the winner's (or `superseded`) after a conflict, or the error's rule. */
  private async engineCall<D extends EngineDeps | null>(job: Job, deps: () => Promise<D>, work: (deps: D) => Promise<RunState>): Promise<Ended> {
    const { token } = job;
    let d: EngineDeps | undefined;
    try {
      const got = await deps();
      d = got ?? undefined;
      const out = resultOf(await work(got), d);
      return { report: () => this.o.tasks.success(token, out), outcome: { ...out } };
    } catch (err) {
      if (err instanceof RunConflict) {
        const out = await this.afterConflict(job, d);
        return { report: () => this.o.tasks.success(token, out), outcome: { ...out, conflict: true } };
      }
      if (err instanceof RunRefused) return { report: () => this.o.tasks.failure(token, err.rule, err.message), outcome: { error: err.rule, message: err.message } };
      return { report: () => this.o.tasks.failure(token, 'engine.error', describe(err)), outcome: { error: 'engine.error', message: describe(err).slice(0, 300) } };
    }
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
