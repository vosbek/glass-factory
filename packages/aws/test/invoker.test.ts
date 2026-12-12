import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand, RuntimeClientError } from '@aws-sdk/client-bedrock-agentcore';
import { StepFailed } from '@glass-factory/runtime';
import type { EventInput, StepRequest, StepResponse } from '@glass-factory/runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { AgentCoreInvoker, agentcoreSessionId } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

const SECRET_TEXT = 'payload-marker-do-not-leak';
const body: StepRequest = {
  op: 'session.step', run: 'run-1', worker: 'boss', session: 'sess-1', epoch: 0,
  spec: { worker: 'boss' } as StepRequest['spec'],
  input: { kind: 'message', text: SECRET_TEXT, tools: [] },
};
const done: StepResponse = { kind: 'turn-end', outcome: { text: 'ok', usage: { usd: 0.01 } } as never, state: { id: 'sess-1' } as never, events: [] };
const target = { runtime: 'runtime-ref', session: 'sess-1' };
const stream = (text: string) => ({ transformToString: async () => text }) as never;

function rig() {
  const client = new BedrockAgentCoreClient(OFFLINE);
  return { client, ac: mockClient(client), invoker: new AgentCoreInvoker(client) };
}

describe('agentcoreSessionId', () => {
  it('is deterministic, 33 to 256 characters and fits the runtimeSessionId pattern', () => {
    for (const id of ['s', 'sess-1', 'run:boss/1 é', 'x'.repeat(1000), 'a'.repeat(40)]) {
      const out = agentcoreSessionId(id);
      expect(out).toBe(agentcoreSessionId(id));
      expect(out.length).toBeGreaterThanOrEqual(33);
      expect(out.length).toBeLessThanOrEqual(256);
      expect(out).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9-_]*$/);
    }
    expect(agentcoreSessionId('sess-1')).not.toBe(agentcoreSessionId('sess_1'));
    expect(() => agentcoreSessionId('')).toThrow();
  });
});

describe('AgentCoreInvoker', () => {
  it('sends the step as JSON on the session and parses the response', async () => {
    const { ac, invoker } = rig();
    ac.on(InvokeAgentRuntimeCommand).resolves({ contentType: 'application/json', statusCode: 200, response: stream(JSON.stringify(done)) });
    const signal = new AbortController().signal;
    expect(await invoker.invoke(target, body, signal)).toEqual(done);
    const call = ac.commandCalls(InvokeAgentRuntimeCommand)[0]!;
    const input = call.args[0].input;
    expect(input).toMatchObject({ agentRuntimeArn: 'runtime-ref', runtimeSessionId: agentcoreSessionId('sess-1'), contentType: 'application/json', accept: 'application/json' });
    expect(JSON.parse(Buffer.from(input.payload as Uint8Array).toString('utf8'))).toEqual(body);
    expect((call.args as unknown[])[1]).toMatchObject({ abortSignal: signal });
  });

  it('AgentCoreInvoker turns a RuntimeClientError into harness.remote', async () => {
    const { ac, invoker } = rig();
    ac.on(InvokeAgentRuntimeCommand).rejects(new RuntimeClientError({ message: 'session timed out', $metadata: { httpStatusCode: 424 } }));
    const e = (await invoker.invoke(target, body).catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/^harness\.remote: .*RuntimeClientError.*424/);
    expect(e.message).not.toContain(SECRET_TEXT);
  });

  it('turns a 424 status, a stream error, an abort and a bad body into harness.remote, never echoing the payload', async () => {
    const cases: [string, () => unknown][] = [
      ['424', () => ({ statusCode: 424, contentType: 'application/json', response: stream('{}') })],
      ['stream', () => ({ statusCode: 200, contentType: 'application/json', response: { transformToString: async () => { throw new Error('socket hang up'); } } })],
      ['not json', () => ({ statusCode: 200, contentType: 'application/json', response: stream('<html>') })],
      ['wrong kind', () => ({ statusCode: 200, contentType: 'application/json', response: stream(JSON.stringify({ kind: 'other' })) })],
      ['no body', () => ({ statusCode: 200, contentType: 'application/json' })],
    ];
    for (const [name, res] of cases) {
      const { ac, invoker } = rig();
      ac.on(InvokeAgentRuntimeCommand).callsFake(async () => res());
      const e = (await invoker.invoke(target, body).catch((x: unknown) => x)) as Error;
      expect(e, name).toBeInstanceOf(Error);
      expect(e.message, name).toMatch(/^harness\.remote: /);
      expect(e.message, name).not.toContain(SECRET_TEXT);
    }
    const { ac, invoker } = rig();
    const abort = Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    ac.on(InvokeAgentRuntimeCommand).rejects(abort);
    await expect(invoker.invoke(target, body, AbortSignal.abort())).rejects.toThrow(/^harness\.remote: .*AbortError/);
  });

  it('a failed step on the worker comes back as StepFailed with its events', async () => {
    const { ac, invoker } = rig();
    const events: EventInput[] = [{ kind: 'tool.result', source: 'runtime', component: 'hooks.tap', payload: { name: 'bash' } }];
    const failed = { kind: 'step-error', message: 'harness.step-timeout: session "sess-1" went quiet', events };
    ac.on(InvokeAgentRuntimeCommand).resolves({ contentType: 'application/json', statusCode: 200, response: stream(JSON.stringify(failed)) });
    const e = await invoker.invoke(target, body).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StepFailed);
    expect((e as StepFailed).message).toBe('harness.remote: step of session "sess-1" failed on its worker: harness.step-timeout: session "sess-1" went quiet');
    expect((e as StepFailed).events).toEqual(events);
    // A step-error body that is not well formed is a bad response, not a failure with events.
    ac.reset();
    ac.on(InvokeAgentRuntimeCommand).resolves({ contentType: 'application/json', statusCode: 200, response: stream(JSON.stringify({ kind: 'step-error', message: 7 })) });
    const bad = await invoker.invoke(target, body).catch((x: unknown) => x);
    expect(bad).not.toBeInstanceOf(StepFailed);
    expect((bad as Error).message).toMatch(/^harness\.remote: .*not a step response/);
  });
});
