import {
  InvalidToken, SendTaskFailureCommand, SendTaskHeartbeatCommand, SendTaskSuccessCommand, SFNClient, TaskDoesNotExist, TaskTimedOut,
} from '@aws-sdk/client-sfn';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it, vi } from 'vitest';
import { CALLBACK_RETRY_MS, SfnTaskCallback } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

function rig() {
  const client = new SFNClient(OFFLINE);
  const waits: number[] = [];
  let now = 0;
  // A fake clock: each wait moves it on, so the retry bound is checked without real time passing.
  const tasks = new SfnTaskCallback(client, { sleep: async (ms) => { waits.push(ms); now += ms; }, now: () => now });
  return { sfn: mockClient(client), tasks, waits };
}

const throttled = () => Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: {} });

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

  it('retries a callback Step Functions throttles, with backoff, until it goes through', async () => {
    const { sfn, tasks, waits } = rig();
    sfn.on(SendTaskSuccessCommand).rejectsOnce(throttled()).rejectsOnce(throttled()).resolves({});
    await tasks.success('token-5', { status: 'waiting' });
    expect(sfn.commandCalls(SendTaskSuccessCommand)).toHaveLength(3);
    expect(waits).toHaveLength(2);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
  });

  it('does not retry a token Step Functions no longer knows: InvalidToken, TaskDoesNotExist and TaskTimedOut are final', async () => {
    for (const err of [
      new InvalidToken({ message: 'x', $metadata: {} }), new TaskDoesNotExist({ message: 'x', $metadata: {} }), new TaskTimedOut({ message: 'x', $metadata: {} }),
    ]) {
      const { sfn, tasks, waits } = rig();
      sfn.on(SendTaskFailureCommand).rejects(err);
      await expect(tasks.failure('t', 'engine.error', 'c')).rejects.toThrow(/^tasks\.callback: /);
      expect(sfn.commandCalls(SendTaskFailureCommand)).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  });

  it('gives up on a callback that keeps failing once CALLBACK_RETRY_MS has passed', async () => {
    const { sfn, tasks, waits } = rig();
    sfn.on(SendTaskSuccessCommand).rejects(throttled());
    await expect(tasks.success('token-6', { status: 'waiting' })).rejects.toThrow(/^tasks\.callback: .*ThrottlingException/);
    // Each wait is cut to what is left of the bound: together they never pass it.
    expect(waits.reduce((a, b) => a + b, 0)).toBe(CALLBACK_RETRY_MS);
    // No send after the last wait reached the bound: one send before each wait, none after.
    expect(sfn.commandCalls(SendTaskSuccessCommand)).toHaveLength(waits.length);
  });

  it('a callback send that never answers is given up at CALLBACK_RETRY_MS, and its request aborted', async () => {
    vi.useFakeTimers();
    try {
      const client = new SFNClient(OFFLINE);
      const sfn = mockClient(client);
      const signals: AbortSignal[] = [];
      sfn.on(SendTaskSuccessCommand).callsFake(() => new Promise(() => undefined));
      const tasks = new SfnTaskCallback(client);
      const spy = vi.spyOn(client, 'send');
      const sent = tasks.success('token-8', { status: 'waiting' });
      const failed = expect(sent).rejects.toThrow(/^tasks\.callback: .*no answer/);
      await vi.advanceTimersByTimeAsync(CALLBACK_RETRY_MS + 1000);
      await failed;
      for (const c of spy.mock.calls) signals.push((c[1] as { abortSignal: AbortSignal }).abortSignal);
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every((x) => x.aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('heartbeats the task: true while it waits, false once Step Functions says it is gone, a throw on a transient error', async () => {
    const { sfn, tasks } = rig();
    sfn.on(SendTaskHeartbeatCommand)
      .resolvesOnce({})
      .rejectsOnce(throttled())
      .rejectsOnce(new TaskTimedOut({ message: 'Task Timed Out', $metadata: {} }));
    expect(await tasks.heartbeat('token-7')).toBe(true);
    await expect(tasks.heartbeat('token-7')).rejects.toThrow(/^tasks\.heartbeat: .*ThrottlingException/);
    expect(await tasks.heartbeat('token-7')).toBe(false);
    expect(sfn.commandCalls(SendTaskHeartbeatCommand)[0]!.args[0].input).toEqual({ taskToken: 'token-7' });
  });
});
