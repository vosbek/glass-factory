// The driver's ops: the carrier (Step Functions) asks the driver to start, answer, resume or expire a run, with a task
// token. The op acks at once; the engine call runs in the background (the host is HealthyBusy meanwhile) and ends by
// reporting the run's status to the token, or the engine's error.
// @anchor deviation D-1: the driver ops that run the engine for the carrier, including the gate expiry its timer sends
import { answerGate, expireRun, resumeRun, RunConflict, RunRefused, startRun } from '@glass-factory/runtime';
import type { EngineDeps, Entry, Match, RunState, RunStore } from '@glass-factory/runtime';
import { OpRefused } from './server.ts';
import type { OpHandler } from './server.ts';

/** What a driver op reports: the run's status after the engine call, or `superseded` when another engine won the run. */
export interface DriverResult {
  status: RunState['status'] | 'superseded';
  stopReason?: string;
}

/** The carrier's waiting task (Step Functions `SendTaskSuccess` / `SendTaskFailure`). */
export interface TaskCallback {
  success(taskToken: string, output: DriverResult): Promise<void>;
  failure(taskToken: string, error: string, cause: string): Promise<void>;
}

export interface DriverOpsOptions {
  /** The engine's deps for a run pinned to `tree` at `treeCommit` (its snapshot loaded, its harness bound). */
  engine: (tree: string, treeCommit: string) => Promise<EngineDeps>;
  /** Where the driver reads a run, to find the tree it is pinned to. */
  runs: RunStore;
  tasks: TaskCallback;
  /** One structured line per op outcome. It carries ids, statuses and rules, never a body. Default: none. */
  log?: (record: Record<string, unknown>) => void;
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

/**
 * The four driver ops, each `{ op, run, taskToken, … }`:
 * - `driver.start { tree, treeCommit, match, mode?, entry? }` starts the run under the id the entry assigned;
 * - `driver.answer { stage, gate, answer, approver: { id, name }, reason }` answers its open gate;
 * - `driver.resume {}` picks it up after a restart; `driver.expire {}` ends it when the carrier's gate timer ran out.
 *
 * A body the op cannot act on is refused (`OpRefused`, 400) before anything runs. Otherwise the op answers
 * `{ accepted: true }` and the engine call runs in the background. It ends with `success(token, { status, stopReason? })`;
 * a `RunConflict` (another engine instance saved the run first) with `success(token, { status: 'superseded' })` and no
 * event from this one (Review Focus 1); a `RunRefused` with `failure(token, rule, message)`; any other failure with
 * `failure(token, 'engine.error', …)`. A callback the carrier refuses is logged: the carrier no longer waits for it.
 */
export class DriverOps {
  private readonly inflight = new Set<Promise<void>>();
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

  /** True while an engine call runs in the background. */
  get busy(): boolean {
    return this.inflight.size > 0;
  }

  /** Resolves once no engine call runs (tests, and a host that stops). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight]);
  }

  /** The engine deps of a stored run, on the tree and commit it is pinned to. */
  private async depsOf(run: string): Promise<EngineDeps> {
    const st = await this.o.runs.load(run);
    if (st === null) throw new RunRefused('run.unknown', `unknown run "${run}"`);
    return this.o.engine(st.tree, st.treeCommit);
  }

  private async launch(op: string, run: string, token: string, work: () => Promise<RunState>): Promise<{ accepted: true }> {
    const job: Promise<void> = this.settle(op, run, token, work).finally(() => this.inflight.delete(job));
    this.inflight.add(job);
    return { accepted: true };
  }

  private async settle(op: string, run: string, token: string, work: () => Promise<RunState>): Promise<void> {
    // Let the ack go out before the engine call starts its work.
    await Promise.resolve();
    let report: () => Promise<void>;
    let outcome: Record<string, unknown>;
    try {
      const st = await work();
      const out: DriverResult = st.stopReason === undefined ? { status: st.status } : { status: st.status, stopReason: st.stopReason };
      report = () => this.o.tasks.success(token, out);
      outcome = { ...out };
    } catch (err) {
      if (err instanceof RunConflict) {
        report = () => this.o.tasks.success(token, { status: 'superseded' });
        outcome = { status: 'superseded' };
      } else if (err instanceof RunRefused) {
        report = () => this.o.tasks.failure(token, err.rule, err.message);
        outcome = { error: err.rule, message: err.message };
      } else {
        report = () => this.o.tasks.failure(token, 'engine.error', describe(err));
        outcome = { error: 'engine.error', message: describe(err).slice(0, 300) };
      }
    }
    try {
      await report();
      this.o.log?.({ op, run, ...outcome, callback: 'sent' });
    } catch (err) {
      this.o.log?.({ op, run, ...outcome, callback: 'failed', message: describe(err).slice(0, 300) });
    }
  }
}
