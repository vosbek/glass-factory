// The port between the driver and the carrier's waiting task: what a driver op reports, and the callback it reports
// through. The driver (packages/agent-host) uses it; the Step Functions adapter (packages/aws) implements it.
// @anchor support: the carrier task callback port: a driver op's result and how it reaches the waiting task
import type { RunState } from './run-state.ts';

/**
 * What a driver op reports: the run's status after the engine call, or `superseded` when another engine won the run and
 * did not leave it within the driver's bound (agent-host `SUPERSEDED_WAIT_MS`), with no engine of the run running in
 * the driver (an op waits for one that is). The carrier resumes the run then; it never fails or ends it for this. The
 * resume is safe while an engine of the run still lives elsewhere: it claims the run first, and its steps take the
 * run's sessions over by their epoch (`StepRequest.epoch`).
 */
export interface DriverResult {
  status: RunState['status'] | 'superseded';
  stopReason?: string;
  /**
   * For a `waiting` run: the seconds left until its open gate's wait (D-1 `gateWaitDays`, the tree's) runs out, counted
   * from the gate's `openedAt`. The carrier's gate timer uses it, so the tree's wait is its only source.
   */
  gateTimeoutSeconds?: number;
}

/** The carrier's waiting task (Step Functions `SendTaskSuccess` / `SendTaskFailure` / `SendTaskHeartbeat`). */
export interface TaskCallback {
  success(taskToken: string, output: DriverResult): Promise<void>;
  failure(taskToken: string, error: string, cause: string): Promise<void>;
  /** True while the task still waits; false once it is gone (it timed out, or the token is unknown). May throw on a passing failure. */
  heartbeat(taskToken: string): Promise<boolean>;
}
