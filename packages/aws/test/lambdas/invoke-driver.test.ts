import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { agentcoreSessionId } from '../../src/index.ts';
import { invokeDriverDepsFromEnv, makeInvokeDriver } from '../../src/lambdas/invoke-driver.ts';
import { OFFLINE } from '../fakes.ts';
import { logs } from './support.ts';

const body = (text: string) => ({ transformToString: async () => text }) as never;

function rig() {
  const client = new BedrockAgentCoreClient(OFFLINE);
  const mock = mockClient(client);
  const l = logs();
  const invoke = makeInvokeDriver({ client, driverRuntimeArn: 'arn:example:runtime/driver', log: l.log });
  return { mock, invoke, l };
}

describe('invoke-driver', () => {
  it('invoke-driver pads the session id to at least 33 characters, deterministically', async () => {
    const { mock, invoke } = rig();
    mock.on(InvokeAgentRuntimeCommand).resolves({ statusCode: 200, response: body('{"accepted":true}') } as never);
    await invoke({ op: 'driver.resume', run: 'r1', taskToken: 'tok-1' });
    await invoke({ op: 'driver.expire', run: 'r1', taskToken: 'tok-2' });
    // The carrier's driver.stop (I-4) lands on the same session.
    await invoke({ op: 'driver.stop', run: 'r1', taskToken: 'tok-3', tree: 't', rule: 'engine.error', message: 'm' });
    const [a, b, c] = mock.commandCalls(InvokeAgentRuntimeCommand).map((c) => c.args[0].input.runtimeSessionId!);
    expect(c).toBe(a);
    expect(a!.length).toBeGreaterThanOrEqual(33);
    expect(a).toBe(b);
    expect(a).toBe(agentcoreSessionId('r1'));
  });

  it('sends the op, run, token and op fields to the driver runtime and returns only its ack', async () => {
    const { mock, invoke } = rig();
    mock.on(InvokeAgentRuntimeCommand).resolves({ statusCode: 200, response: body('{"accepted":true}') } as never);
    const ev = { op: 'driver.answer', run: 'r2', taskToken: 'tok-3', stage: 'draft', gate: 'approval', answer: 'approve', approver: { id: 'a', name: 'b' }, reason: 'fine' };
    await expect(invoke(ev)).resolves.toEqual({ accepted: true });
    const input = mock.commandCalls(InvokeAgentRuntimeCommand)[0]!.args[0].input;
    expect(input.agentRuntimeArn).toBe('arn:example:runtime/driver');
    expect(input.contentType).toBe('application/json');
    expect(input.accept).toBe('application/json');
    expect(JSON.parse(new TextDecoder().decode(input.payload as Uint8Array))).toEqual(ev);
  });

  it('throws on a failed invoke, a refusal or a body that is not the ack, so Step Functions retries or fails the task', async () => {
    const ev = { op: 'driver.resume', run: 'r3', taskToken: 'tok-4' };
    const failed = rig();
    failed.mock.on(InvokeAgentRuntimeCommand).rejects(Object.assign(new Error('throttled'), { name: 'ThrottlingException', $metadata: {} }));
    await expect(failed.invoke(ev)).rejects.toMatchObject({ name: 'DriverInvokeError' });
    const refused = rig();
    refused.mock.on(InvokeAgentRuntimeCommand).resolves({ statusCode: 400, response: body('{"error":"op.bad-body","message":"x"}') } as never);
    await expect(refused.invoke(ev)).rejects.toMatchObject({ name: 'DriverRefused', message: expect.stringContaining('op.bad-body') });
    const noAck = rig();
    noAck.mock.on(InvokeAgentRuntimeCommand).resolves({ statusCode: 200, response: body('{"status":"completed"}') } as never);
    await expect(noAck.invoke(ev)).rejects.toMatchObject({ name: 'DriverInvokeError' });
    const broken = rig();
    broken.mock.on(InvokeAgentRuntimeCommand).resolves({ statusCode: 502, response: body('') } as never);
    await expect(broken.invoke(ev)).rejects.toMatchObject({ name: 'DriverInvokeError' });
  });

  it('refuses an event without an op it knows, a run or a token, before invoking', async () => {
    const { mock, invoke } = rig();
    for (const ev of [{ op: 'driver.dance', run: 'r', taskToken: 't' }, { op: 'driver.resume', taskToken: 't' }, { op: 'driver.resume', run: 'r' }]) {
      await expect(invoke(ev)).rejects.toMatchObject({ name: 'DriverRefused' });
    }
    expect(mock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(0);
  });

  it('never logs the task token', async () => {
    const { mock, invoke, l } = rig();
    mock.on(InvokeAgentRuntimeCommand).resolves({ statusCode: 200, response: body('{"accepted":true}') } as never);
    await invoke({ op: 'driver.resume', run: 'r4', taskToken: 'secret-token-value' });
    expect(l.lines.length).toBeGreaterThan(0);
    expect(l.text()).not.toContain('secret-token-value');
  });

  it('reads the driver runtime ARN from the environment', () => {
    expect(() => invokeDriverDepsFromEnv({ AWS_REGION: 'test-region-1' })).toThrow(/^config\.missing: GF_DRIVER_RUNTIME_ARN/);
    expect(invokeDriverDepsFromEnv({ AWS_REGION: 'test-region-1', GF_DRIVER_RUNTIME_ARN: 'arn:example:runtime/driver' }).driverRuntimeArn).toBe('arn:example:runtime/driver');
  });
});
