// The carrier's Drive and StopRun tasks (Step Functions `.waitForTaskToken`): hand one driver op, with its task token, to the
// driver runtime. The driver acks at once and reports the run's status to the token later; this Lambda returns only
// the ack. A failed invoke throws, so Step Functions retries the task.
// @anchor support: the carrier's Drive task: sends a driver op with its task token to the driver runtime
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { agentcoreSessionId } from '../invoker.ts';
import { boot, consoleLog, isObj, need, note } from './common.ts';
import type { Env, Log } from './common.ts';

/** The ops the driver serves. */
export const DRIVER_OPS = ['driver.start', 'driver.answer', 'driver.resume', 'driver.expire', 'driver.stop'] as const;

export interface InvokeDriverDeps {
  client: BedrockAgentCoreClient;
  /** The driver's AgentCore runtime (`GF_DRIVER_RUNTIME_ARN`). */
  driverRuntimeArn: string;
  log?: Log;
}

/** How much of an error's own message is kept. */
const MESSAGE_MAX = 300;

/** The driver could not be reached, or did not ack: worth a retry. */
export class DriverInvokeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriverInvokeError';
  }
}

/** The op was refused (a malformed task input, or the driver's 4xx): a retry would be refused again. */
export class DriverRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriverRefused';
  }
}

function describe(e: unknown): string {
  const err = e as { name?: unknown; message?: unknown } | null;
  return `${typeof err?.name === 'string' ? err.name : 'Error'}${typeof err?.message === 'string' ? `: ${err.message.slice(0, MESSAGE_MAX)}` : ''}`;
}

/**
 * The Drive task's Lambda. Its input is the task's payload `{ op, run, taskToken, …op fields }`, sent to the driver
 * runtime as it is, on the run's AgentCore session (`agentcoreSessionId(run)`: every op of a run lands on one session).
 * Resolves to the driver's `{ accepted: true }`. Throws `DriverRefused` for an input without a known op, a run or a
 * token, and for a 4xx from the driver; `DriverInvokeError` for a failed call, another status, or a body that is not the
 * ack. Neither the payload nor the token is ever logged.
 */
export function makeInvokeDriver(deps: InvokeDriverDeps): (event: unknown) => Promise<{ accepted: true }> {
  return async (event) => {
    if (!isObj(event)) throw new DriverRefused('invoke-driver: the task input is not an object');
    const { op, run, taskToken } = event;
    if (typeof op !== 'string' || !(DRIVER_OPS as readonly string[]).includes(op)) throw new DriverRefused(`invoke-driver: ${JSON.stringify(op)} is not a driver op`);
    if (typeof run !== 'string' || run === '') throw new DriverRefused(`invoke-driver: ${op} has no run`);
    if (typeof taskToken !== 'string' || taskToken === '') throw new DriverRefused(`invoke-driver: ${op} of run "${run}" has no task token`);
    const what = `${op} of run "${run}"`;
    let res;
    try {
      res = await deps.client.send(
        new InvokeAgentRuntimeCommand({
          agentRuntimeArn: deps.driverRuntimeArn,
          runtimeSessionId: agentcoreSessionId(run),
          contentType: 'application/json',
          accept: 'application/json',
          payload: new TextEncoder().encode(JSON.stringify(event)),
        }),
      );
    } catch (e) {
      note(deps.log, { lambda: 'invoke-driver', op, run, invoke: 'failed', error: describe(e) });
      throw new DriverInvokeError(`invoke-driver: ${what} failed: ${describe(e)}`);
    }
    const status = res.statusCode ?? 200;
    let text = '';
    try {
      text = res.response === undefined ? '' : await res.response.transformToString();
    } catch (e) {
      throw new DriverInvokeError(`invoke-driver: ${what}: the response stream failed: ${describe(e)}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (status >= 400 && status < 500) {
      const rule = isObj(body) && typeof body.error === 'string' ? body.error : 'unknown';
      note(deps.log, { lambda: 'invoke-driver', op, run, invoke: 'refused', status, rule });
      throw new DriverRefused(`invoke-driver: the driver refused ${what} with HTTP ${status} (${rule})`);
    }
    if (status < 200 || status > 299 || !isObj(body) || body.accepted !== true) {
      note(deps.log, { lambda: 'invoke-driver', op, run, invoke: 'no-ack', status });
      throw new DriverInvokeError(`invoke-driver: ${what} got HTTP ${status} without the driver's ack`);
    }
    note(deps.log, { lambda: 'invoke-driver', op, run, invoke: 'accepted' });
    return { accepted: true };
  };
}

/** The deps from the environment: `AWS_REGION` and `GF_DRIVER_RUNTIME_ARN`. */
export function invokeDriverDepsFromEnv(env: Env): InvokeDriverDeps {
  const region = need(env, 'AWS_REGION');
  const driverRuntimeArn = need(env, 'GF_DRIVER_RUNTIME_ARN');
  return { client: new BedrockAgentCoreClient({ region }), driverRuntimeArn, log: consoleLog };
}

const live = boot(() => makeInvokeDriver(invokeDriverDepsFromEnv(process.env)));
export const handler = (event: unknown): Promise<{ accepted: true }> => live()(event);
