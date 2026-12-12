// Run events to the events queue (SQS FIFO), one message per event, in the run's seq order.
// @anchor support: the event sink that sends each run event to the SQS FIFO events queue
import { createHash } from 'node:crypto';
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventSink, RunEvent } from '@glass-factory/runtime';

/** SQS caps a FIFO message group id and deduplication id at 128 characters. */
const MAX_ID = 128;
/** SQS's default largest message, in bytes (the events queue keeps the default). */
export const SQS_MESSAGE_MAX = 256 * 1024;

/** SQS refused the message for its size. */
const tooLong = (err: unknown): boolean => {
  const e = err as { name?: unknown; message?: unknown } | null;
  return typeof e?.message === 'string' && /shorter than \d+ bytes|too long/i.test(e.message)
    && (e.name === 'InvalidParameterValue' || e.name === 'InvalidParameterValueException' || e.name === 'MessageTooLong' || e.name === 'BatchRequestTooLong');
};

/**
 * Sends each event to a FIFO queue: the run is the message group (one ordered stream per run), and `<run>#<seq>` is
 * the deduplication id, so a repeat of an event (the engine re-flushes its outbox after a crash) within SQS's 5-minute
 * deduplication window is dropped by SQS.
 *
 * A repeat after that window is delivered again: the events ingest (Task 9) writes each event with a conditional put
 * on `run#seq`, so later repeats are dropped there.
 *
 * The bus bounds every event (I-5); as a backstop, an event SQS would refuse for its size (over `SQS_MESSAGE_MAX`, or
 * refused as too long) is sent as a stub of the same `run#seq` whose payload says what was dropped (`events.too-large`,
 * its size and sha256), so the run's outbox is never wedged on it. Any other failure is thrown.
 */
export class SqsFifoSink implements EventSink {
  constructor(
    private readonly queueUrl: string,
    private readonly client: SQSClient,
  ) {}

  async write(e: RunEvent): Promise<void> {
    const dedup = `${e.run}#${e.seq}`;
    if (e.run === '' || dedup.length > MAX_ID) throw new Error(`events.sink: run id "${e.run}" does not fit a FIFO group and deduplication id (${MAX_ID} characters)`);
    const body = JSON.stringify(e);
    const send = (b: string) => this.client.send(new SendMessageCommand({ QueueUrl: this.queueUrl, MessageGroupId: e.run, MessageDeduplicationId: dedup, MessageBody: b }));
    if (Buffer.byteLength(body, 'utf8') <= SQS_MESSAGE_MAX) {
      try {
        await send(body);
        return;
      } catch (err) {
        if (!tooLong(err)) throw err;
      }
    }
    await send(JSON.stringify(stub(e, body)));
  }
}

/** The event with its payload replaced by what was dropped: its JSON's size and sha256. */
function stub(e: RunEvent, body: string): RunEvent {
  return { ...e, payload: { truncated: true, rule: 'events.too-large', bytes: Buffer.byteLength(body, 'utf8'), sha256: createHash('sha256').update(body, 'utf8').digest('hex') } };
}
