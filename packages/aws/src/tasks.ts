// The end of a driver op: the driver reports its engine call's result to the carrier's waiting task (Step Functions
// `.waitForTaskToken`), as success with the run's status or as failure with the engine's error.
// @anchor support: reports a driver op's result to the carrier's waiting Step Functions task
import { SendTaskFailureCommand, SendTaskSuccessCommand, type SFNClient } from '@aws-sdk/client-sfn';
import type { DriverResult, TaskCallback } from '@glass-factory/agent-host';

/** Step Functions takes at most 256 characters of error and 32768 of cause. */
const ERROR_MAX = 256;
const CAUSE_MAX = 32_768;

function describe(e: unknown): string {
  const err = e as { name?: unknown; message?: unknown } | null;
  return `${typeof err?.name === 'string' ? err.name : 'Error'}${typeof err?.message === 'string' ? `: ${err.message.slice(0, 300)}` : ''}`;
}

/**
 * Sends a driver op's result to the carrier's task token. A callback Step Functions refuses (the token timed out, was
 * already used, or names no task) fails with `tasks.callback`; the caller logs it, since the carrier no longer waits.
 */
export class SfnTaskCallback implements TaskCallback {
  constructor(private readonly client: SFNClient) {}

  async success(taskToken: string, output: DriverResult): Promise<void> {
    await this.send(new SendTaskSuccessCommand({ taskToken, output: JSON.stringify(output) }));
  }

  async failure(taskToken: string, error: string, cause: string): Promise<void> {
    await this.send(new SendTaskFailureCommand({ taskToken, error: error.slice(0, ERROR_MAX), cause: cause.slice(0, CAUSE_MAX) }));
  }

  private async send(cmd: SendTaskSuccessCommand | SendTaskFailureCommand): Promise<void> {
    try {
      await this.client.send(cmd as SendTaskSuccessCommand);
    } catch (e) {
      throw new Error(`tasks.callback: Step Functions refused the task callback: ${describe(e)}`);
    }
  }
}
