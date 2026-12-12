// The step protocol over AgentCore Runtime: the driver's engine reaches a worker session on its runner runtime with
// InvokeAgentRuntime, one step at a time (Review Focus 2: a lost or failed step is a harness error, never a hang).
// @anchor deviation D-22: invokes a worker session's step on its AgentCore runtime, and the session id it runs under
import { createHash } from 'node:crypto';
import { InvokeAgentRuntimeCommand, type BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { StepFailed } from '@glass-factory/runtime';
import type { AgentInvoker, EventInput, StepRequest, StepResponse } from '@glass-factory/runtime';

/**
 * The AgentCore `runtimeSessionId` of an engine session id: 33 to 256 characters of `[a-zA-Z0-9][a-zA-Z0-9-_]*`.
 * Deterministic, so every step of a session (and the driver's own invocations, Task 6) lands on the same runtime
 * session: `s-`, up to 64 characters of the id with anything else replaced by `-`, then `-` and the id's sha256.
 */
export function agentcoreSessionId(id: string): string {
  if (id === '') throw new Error('harness.remote: an empty session id has no AgentCore session');
  const readable = id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
  return `s-${readable}-${createHash('sha256').update(id).digest('hex')}`;
}

/** How much of an error's own message is kept: enough to diagnose, never a whole body. */
const MESSAGE_MAX = 300;

function describe(e: unknown): string {
  const err = e as { name?: unknown; message?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  const name = typeof err?.name === 'string' ? err.name : 'Error';
  const status = typeof err?.$metadata?.httpStatusCode === 'number' ? ` (HTTP ${err.$metadata.httpStatusCode})` : '';
  const message = typeof err?.message === 'string' ? `: ${err.message.slice(0, MESSAGE_MAX)}` : '';
  return `${name}${status}${message}`;
}

const remote = (what: string): Error => new Error(`harness.remote: ${what}`);

/**
 * Sends each step to the worker's runtime (`target.runtime`, its ARN) on the session's AgentCore session, with the
 * step as the JSON payload, and parses the JSON response. A step that failed on its worker (a `step-error` body) is a
 * `StepFailed` carrying the events of the step. Every failure is an `Error('harness.remote: …')`, which the
 * remote harness turns into a harness error: a call error (a `RuntimeClientError`, a 424 when the session's runtime
 * failed or timed out, an abort through `signal`), a non-2xx status, a stream that breaks, or a body that is not a
 * step response. Neither the payload nor the response body is ever logged or put in an error.
 */
export class AgentCoreInvoker implements AgentInvoker {
  constructor(private readonly client: BedrockAgentCoreClient) {}

  async invoke(target: { runtime: string; session: string }, body: StepRequest, signal?: AbortSignal): Promise<StepResponse> {
    const what = `step of session "${target.session}"`;
    let res;
    try {
      res = await this.client.send(
        new InvokeAgentRuntimeCommand({
          agentRuntimeArn: target.runtime,
          runtimeSessionId: agentcoreSessionId(target.session),
          contentType: 'application/json',
          accept: 'application/json',
          payload: new TextEncoder().encode(JSON.stringify(body)),
        }),
        { abortSignal: signal },
      );
    } catch (e) {
      throw remote(`${what} failed: ${describe(e)}`);
    }
    const status = res.statusCode ?? 200;
    if (status < 200 || status > 299) throw remote(`${what} returned HTTP ${status}`);
    if (res.response === undefined) throw remote(`${what} returned no body`);
    let text: string;
    try {
      text = await res.response.transformToString();
    } catch (e) {
      throw remote(`${what}: the response stream failed: ${describe(e)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw remote(`${what} returned a body that is not JSON`);
    }
    const kind = (parsed as { kind?: unknown } | null)?.kind;
    const events = (parsed as { events?: unknown } | null)?.events;
    const message = (parsed as { message?: unknown } | null)?.message;
    // A step that failed on the worker (StepErrorBody): its events go into the run before its error ends the turn.
    if (kind === 'step-error' && typeof message === 'string' && Array.isArray(events)) {
      throw new StepFailed(`harness.remote: ${what} failed on its worker: ${message.slice(0, MESSAGE_MAX)}`, events as EventInput[]);
    }
    if ((kind !== 'tool-call' && kind !== 'turn-end') || !Array.isArray(events)) {
      throw remote(`${what} returned a body that is not a step response`);
    }
    return parsed as StepResponse;
  }
}
