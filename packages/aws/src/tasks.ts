// The end of a driver op: the driver reports its engine call's result to the carrier's waiting task (Step Functions
// `.waitForTaskToken`), as success with the run's status or as failure with the engine's error, and heartbeats the
// task while the engine call runs.
// @anchor support: reports a driver op's result to the carrier's waiting Step Functions task
import { SendTaskFailureCommand, SendTaskHeartbeatCommand, SendTaskSuccessCommand, type SFNClient } from '@aws-sdk/client-sfn';
import type { DriverResult, TaskCallback } from '@glass-factory/agent-host';

/** Step Functions takes at most 256 characters of error and 32768 of cause. */
const ERROR_MAX = 256;
const CAUSE_MAX = 32_768;

/** How long a callback that keeps failing (throttling, a reset socket) is retried before it is given up. */
export const CALLBACK_RETRY_MS = 5 * 60 * 1000;
const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 30_000;

/** The errors that say the task no longer waits for this token: retrying cannot help. */
const GONE = new Set(['InvalidToken', 'TaskDoesNotExist', 'TaskTimedOut']);

function describe(e: unknown): string {
  const err = e as { name?: unknown; message?: unknown } | null;
  return `${typeof err?.name === 'string' ? err.name : 'Error'}${typeof err?.message === 'string' ? `: ${err.message.slice(0, 300)}` : ''}`;
}

const LATE = Symbol('late');

const gone = (e: unknown): boolean => GONE.has(String((e as { name?: unknown } | null)?.name));

export interface SfnTaskCallbackOptions {
  /** Waits between retries. Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock the retry bound is measured on, in ms. Default: `Date.now`. */
  now?: () => number;
}

/**
 * Sends a driver op's result to the carrier's task token. A callback that fails for a passing reason is retried with
 * backoff for up to `CALLBACK_RETRY_MS`, waits and sends included (the caller keeps the job in flight meanwhile). A
 * token Step Functions no longer knows (`InvalidToken`, `TaskDoesNotExist`, `TaskTimedOut`), or a callback still
 * failing or unanswered at the bound, fails with `tasks.callback`; the caller logs it, since the carrier no longer waits.
 */
export class SfnTaskCallback implements TaskCallback {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly client: SFNClient, opts: SfnTaskCallbackOptions = {}) {
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  async success(taskToken: string, output: DriverResult): Promise<void> {
    await this.send(new SendTaskSuccessCommand({ taskToken, output: JSON.stringify(output) }));
  }

  async failure(taskToken: string, error: string, cause: string): Promise<void> {
    await this.send(new SendTaskFailureCommand({ taskToken, error: error.slice(0, ERROR_MAX), cause: cause.slice(0, CAUSE_MAX) }));
  }

  /**
   * One heartbeat: true while the task waits, false once Step Functions says it is gone (it timed out, or the token is
   * unknown). A passing failure throws `tasks.heartbeat`: the next heartbeat tries again.
   */
  async heartbeat(taskToken: string): Promise<boolean> {
    try {
      await this.client.send(new SendTaskHeartbeatCommand({ taskToken }));
      return true;
    } catch (e) {
      if (gone(e)) return false;
      throw new Error(`tasks.heartbeat: Step Functions refused the heartbeat: ${describe(e)}`);
    }
  }

  private async send(cmd: SendTaskSuccessCommand | SendTaskFailureCommand): Promise<void> {
    const until = this.now() + CALLBACK_RETRY_MS;
    let wait = FIRST_WAIT_MS;
    let last: unknown;
    for (;;) {
      // No send once the bound has passed: the last failure stands.
      if (last !== undefined && this.now() >= until) throw new Error(`tasks.callback: Step Functions refused the task callback: ${describe(last)}`);
      // Each send is raced against what is left of the bound, and aborted there: a send that never answers ends too.
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<typeof LATE>((r) => {
        timer = setTimeout(() => {
          abort.abort();
          r(LATE);
        }, Math.max(0, until - this.now()));
        timer.unref?.();
      });
      try {
        const call = this.client.send(cmd as SendTaskSuccessCommand, { abortSignal: abort.signal });
        call.catch(() => undefined);
        if ((await Promise.race([call, late])) === LATE) {
          throw new Error(`tasks.callback: Step Functions gave no answer within ${CALLBACK_RETRY_MS} ms`);
        }
        return;
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('tasks.callback: ')) throw e;
        if (gone(e) || this.now() >= until) throw new Error(`tasks.callback: Step Functions refused the task callback: ${describe(e)}`);
        last = e;
      } finally {
        clearTimeout(timer);
      }
      // Each wait is cut to what is left of the bound.
      await this.sleep(Math.min(wait, until - this.now()));
      wait = Math.min(wait * 2, MAX_WAIT_MS);
    }
  }
}
