import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { RunEvent } from '@glass-factory/runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { SqsFifoSink } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

const event = (seq: number): RunEvent => ({
  schemaVersion: 1, run: 'run-7', seq, time: '2026-12-11T10:00:00.000Z', tree: 'acme-tree', treeCommit: 'tc1', runtimeCommit: 'rc', specCommit: 'sc',
  kind: 'run.started', source: 'runtime', component: 'engine', redactions: 0,
} as unknown as RunEvent);

describe('SqsFifoSink', () => {
  it('SqsFifoSink sets group and dedup ids', async () => {
    const client = new SQSClient(OFFLINE);
    const sqs = mockClient(client);
    sqs.on(SendMessageCommand).resolves({ MessageId: 'm1' });
    const sink = new SqsFifoSink('https://queue.example/events.fifo', client);
    await sink.write(event(3));
    await sink.write(event(3)); // a repeat after a crash: same ids, so FIFO dedup drops it within 5 minutes
    const sent = sqs.commandCalls(SendMessageCommand).map((c) => c.args[0].input);
    expect(sent[0]).toEqual({
      QueueUrl: 'https://queue.example/events.fifo', MessageGroupId: 'run-7', MessageDeduplicationId: 'run-7#3', MessageBody: JSON.stringify(event(3)),
    });
    expect(sent[1]).toEqual(sent[0]);
  });

  it('refuses a run id too long for a FIFO group id before sending', async () => {
    const client = new SQSClient(OFFLINE);
    const sqs = mockClient(client);
    const sink = new SqsFifoSink('https://queue.example/events.fifo', client);
    await expect(sink.write({ ...event(1), run: 'r'.repeat(127) })).rejects.toThrow(/^events\.sink: /);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});
