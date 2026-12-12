import { createHash } from 'node:crypto';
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

  it('a message SQS refuses as too long is replaced by a stub of the same run#seq, never thrown for ever (I-5 backstop)', async () => {
    const client = new SQSClient(OFFLINE);
    const sqs = mockClient(client);
    // SQS's own refusal of a body over its message size.
    sqs.on(SendMessageCommand).callsFake(async (i: { MessageBody: string }) => {
      if (Buffer.byteLength(i.MessageBody) > 262_144) throw Object.assign(new Error('One or more parameters are invalid. Reason: Message must be shorter than 262144 bytes.'), { name: 'InvalidParameterValue' });
      return { MessageId: 'm' };
    });
    const sink = new SqsFifoSink('https://queue.example/events.fifo', client);
    const big = { ...event(4), kind: 'tool.call', payload: { name: 'Write', args: { content: 'x'.repeat(300_000) } } } as unknown as RunEvent;
    await sink.write(big);
    const sent = sqs.commandCalls(SendMessageCommand).map((c) => c.args[0].input);
    const last = sent.at(-1)!;
    expect(last.MessageDeduplicationId).toBe('run-7#4');
    expect(last.MessageGroupId).toBe('run-7');
    const stub = JSON.parse(last.MessageBody!) as RunEvent;
    const body = JSON.stringify(big);
    expect(stub).toMatchObject({ run: 'run-7', seq: 4, kind: 'tool.call', payload: { truncated: true, rule: 'events.too-large', bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') } });
    // Any other failure is still thrown: the outbox keeps the event.
    sqs.on(SendMessageCommand).rejects(Object.assign(new Error('throttled'), { name: 'ThrottlingException' }));
    await expect(sink.write(event(5))).rejects.toThrow(/throttled/);
  });

  it('refuses a run id too long for a FIFO group id before sending', async () => {
    const client = new SQSClient(OFFLINE);
    const sqs = mockClient(client);
    const sink = new SqsFifoSink('https://queue.example/events.fifo', client);
    await expect(sink.write({ ...event(1), run: 'r'.repeat(127) })).rejects.toThrow(/^events\.sink: /);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});
