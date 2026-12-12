import { InvalidToken, SendTaskFailureCommand, SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { SfnTaskCallback } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

function rig() {
  const client = new SFNClient(OFFLINE);
  return { sfn: mockClient(client), tasks: new SfnTaskCallback(client) };
}

describe('SfnTaskCallback', () => {
  it('sends the driver\'s result as the task output', async () => {
    const { sfn, tasks } = rig();
    sfn.on(SendTaskSuccessCommand).resolves({});
    await tasks.success('token-1', { status: 'stopped', stopReason: 'harness.error' });
    expect(sfn.commandCalls(SendTaskSuccessCommand)[0]!.args[0].input).toEqual({
      taskToken: 'token-1', output: JSON.stringify({ status: 'stopped', stopReason: 'harness.error' }),
    });
  });

  it('sends a failure with its error and cause cut to what Step Functions takes', async () => {
    const { sfn, tasks } = rig();
    sfn.on(SendTaskFailureCommand).resolves({});
    await tasks.failure('token-2', 'run.unknown', 'x'.repeat(40_000));
    const input = sfn.commandCalls(SendTaskFailureCommand)[0]!.args[0].input;
    expect(input).toMatchObject({ taskToken: 'token-2', error: 'run.unknown' });
    expect(input.cause!.length).toBe(32_768);
    await tasks.failure('token-3', 'e'.repeat(300), 'c');
    expect(sfn.commandCalls(SendTaskFailureCommand)[1]!.args[0].input.error!.length).toBe(256);
  });

  it('a callback Step Functions refuses (a token that timed out or was used) fails with tasks.callback', async () => {
    const { sfn, tasks } = rig();
    sfn.on(SendTaskSuccessCommand).rejects(new InvalidToken({ message: 'Invalid token', $metadata: {} }));
    await expect(tasks.success('token-4', { status: 'completed' })).rejects.toThrow(/^tasks\.callback: .*InvalidToken/);
  });
});
