// Run events to the events queue (SQS FIFO), one message per event, in the run's seq order.
// @anchor support: the event sink that sends each run event to the SQS FIFO events queue
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventSink, RunEvent } from '@glass-factory/runtime';

/** SQS caps a FIFO message group id and deduplication id at 128 characters. */
const MAX_ID = 128;

/**
 * Sends each event to a FIFO queue: the run is the message group (one ordered stream per run), and `<run>#<seq>` is
 * the deduplication id, so a repeat of an event (the engine re-flushes its outbox after a crash) within SQS's 5-minute
 * deduplication window is dropped by SQS.
 *
 * A repeat after that window is delivered again: the events ingest (Task 9) writes each event with a conditional put
 * on `run#seq`, so later repeats are dropped there.
 */
export class SqsFifoSink implements EventSink {
  constructor(
    private readonly queueUrl: string,
    private readonly client: SQSClient,
  ) {}

  async write(e: RunEvent): Promise<void> {
    const dedup = `${e.run}#${e.seq}`;
    if (e.run === '' || dedup.length > MAX_ID) throw new Error(`events.sink: run id "${e.run}" does not fit a FIFO group and deduplication id (${MAX_ID} characters)`);
    await this.client.send(
      new SendMessageCommand({ QueueUrl: this.queueUrl, MessageGroupId: e.run, MessageDeduplicationId: dedup, MessageBody: JSON.stringify(e) }),
    );
  }
}
