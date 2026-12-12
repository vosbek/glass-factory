// The events ingest: reads the events queue (SQS FIFO, one message group per run) in batches, writes each run event
// to the events table, and archives each batch's events of a run as one JSON Lines object in the events bucket. The
// model gateway's `model.call` telemetry records (D-25) share the queue; each goes to the bucket alone, under
// `telemetry/`, and never to the table (they belong to no run's event sequence).
// @anchor support: the events ingest from the SQS FIFO events queue into the events table and the events bucket, and the gateway's model.call records into the bucket
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { boot, consoleLog, isObj, isRunId, need, note, ruleOf } from './common.ts';
import type { Env, Log } from './common.ts';
import { isTreeName } from './start-run.ts';

/** The part of an SQS event this function reads. */
export interface SqsRecord {
  messageId: string;
  body: string;
  attributes?: { MessageGroupId?: string };
}
export interface SqsBatch {
  Records: SqsRecord[];
}
/** A partial batch response: the messages to deliver again (the event source mapping reports batch item failures). */
export interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

export interface EventsIngestDeps {
  doc: DynamoDBDocumentClient;
  s3: S3Client;
  /** The events table: partition `run` (S), sort `seq` (N); the item is the event as written. */
  eventsTable: string;
  eventsBucket: string;
  log?: Log;
}

/** A seq in an object key, zero-padded so keys sort in seq order. */
const pad = (n: number): string => String(n).padStart(10, '0');

/**
 * The key of the object that archives a batch's events of one run: `<date>/<tree>/<run>/<firstSeq>-<lastSeq>.jsonl`,
 * the date (UTC) of the run's first event in the batch. It depends only on the events, never on the clock, so a batch
 * delivered again writes over its own object.
 */
export function eventsObjectKey(o: { date: string; tree: string; run: string; first: number; last: number }): string {
  return `${o.date}/${o.tree}/${o.run}/${pad(o.first)}-${pad(o.last)}.jsonl`;
}

type Event = Record<string, unknown> & { run: string; seq: number; tree: string; time: string };
type Telemetry = Record<string, unknown> & { kind: 'model.call'; time: string };

/** The telemetry kinds the queue carries beside run events. */
const TELEMETRY = new Set(['model.call']);

const isTelemetry = (e: Event | Telemetry): e is Telemetry => typeof e.seq !== 'number';

/** The key of a telemetry record's object: `telemetry/<kind>/<date>/<message id>.json`, so a redelivery overwrites it. */
export const telemetryObjectKey = (kind: string, time: string, messageId: string): string => `telemetry/${kind}/${time.slice(0, 10)}/${messageId}.json`;

/** The event or telemetry record a message holds, or why it is neither (the message is then failed, and reaches the DLQ). */
function parse(body: string): Event | Telemetry | string {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return 'the body is not JSON';
  }
  if (!isObj(v)) return 'the body is not a JSON object';
  // A telemetry record has a kind of its own and no seq: no run event looks like one.
  if (typeof v.kind === 'string' && TELEMETRY.has(v.kind) && v.seq === undefined) {
    if (typeof v.time !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(v.time)) return 'time is not an ISO time';
    return v as Telemetry;
  }
  if (typeof v.run !== 'string' || !isRunId(v.run)) return 'run is not a run id';
  if (typeof v.seq !== 'number' || !Number.isSafeInteger(v.seq) || v.seq < 0) return 'seq is not a whole number';
  if (typeof v.tree !== 'string' || !isTreeName(v.tree)) return 'tree is not a tree name';
  if (typeof v.time !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(v.time)) return 'time is not an ISO time';
  return v as Event;
}

/**
 * The function's handler. Messages are grouped by run. Each run's events are written in seq order, each with a
 * conditional put on its key (`attribute_not_exists(run)`): a repeat of a run#seq (the engine re-flushes its outbox
 * after a crash, possibly days later) meets `ConditionalCheckFailed` and is skipped, not failed. Then the run's events
 * of the batch, repeats included, are written to one object (`eventsObjectKey`), so a run's events reach the bucket
 * even when an earlier delivery reached the table only.
 *
 * Any failure in a run (a throttled put, a failed object write) fails every message of that run in the batch, so the
 * whole part is delivered again and the object written again; other runs are not held back. An event the table
 * refuses outright (`ValidationException`: over 400 KB, nested too deep) fails alone and is left out of the object. A message that is not a
 * run event is failed alone (after the queue's receive count it moves to the DLQ).
 */
export function makeEventsIngest(deps: EventsIngestDeps): (batch: SqsBatch) => Promise<SqsBatchResponse> {
  return async (batch) => {
    const failures: string[] = [];
    const runs = new Map<string, { ids: string[]; events: Event[]; bySeq: Map<number, string[]> }>();
    const telemetry: { id: string; record: Telemetry }[] = [];
    for (const r of batch.Records ?? []) {
      const e = parse(r.body);
      if (typeof e === 'string') {
        note(deps.log, { lambda: 'events-ingest', message: r.messageId, error: 'events.bad-message', reason: e });
        failures.push(r.messageId);
        continue;
      }
      if (isTelemetry(e)) {
        telemetry.push({ id: r.messageId, record: e });
        continue;
      }
      const group = runs.get(e.run) ?? { ids: [], events: [], bySeq: new Map<number, string[]>() };
      group.ids.push(r.messageId);
      group.bySeq.set(e.seq, [...(group.bySeq.get(e.seq) ?? []), r.messageId]);
      group.events.push(e);
      runs.set(e.run, group);
    }
    await Promise.all(telemetry.map(async ({ id, record }) => {
      try {
        await deps.s3.send(new PutObjectCommand({
          Bucket: deps.eventsBucket, Key: telemetryObjectKey(record.kind, record.time, id), Body: JSON.stringify(record), ContentType: 'application/json',
        }));
      } catch (err) {
        note(deps.log, { lambda: 'events-ingest', message: id, error: ruleOf(err) });
        failures.push(id);
      }
    }));
    await Promise.all(
      [...runs].map(async ([run, g]) => {
        const events = [...new Map([...g.events].sort((a, b) => a.seq - b.seq).map((e) => [e.seq, e])).values()];
        let duplicates = 0;
        const refused = new Set<number>();
        try {
          for (const e of events) {
            try {
              await deps.doc.send(new PutCommand({
                TableName: deps.eventsTable, Item: e, ConditionExpression: 'attribute_not_exists(#r)', ExpressionAttributeNames: { '#r': 'run' },
              }));
            } catch (err) {
              const name = (err as { name?: string })?.name;
              if (err instanceof ConditionalCheckFailedException || name === 'ConditionalCheckFailedException') {
                duplicates++;
              } else if (name === 'ValidationException') {
                // The table refuses this item on every delivery (over 400 KB, too deeply nested): it fails alone and
                // reaches the DLQ by itself, so the rest of its run is not held back with it.
                refused.add(e.seq);
                note(deps.log, { lambda: 'events-ingest', run, seq: e.seq, error: 'events.refused', reason: err instanceof Error ? err.message : String(err) });
              } else {
                throw err;
              }
            }
          }
          const kept = events.filter((e) => !refused.has(e.seq));
          for (const seq of refused) failures.push(...g.bySeq.get(seq)!);
          if (kept.length > 0) {
            const first = kept[0]!;
            const key = eventsObjectKey({ date: first.time.slice(0, 10), tree: first.tree, run, first: first.seq, last: kept[kept.length - 1]!.seq });
            await deps.s3.send(new PutObjectCommand({
              Bucket: deps.eventsBucket, Key: key, Body: `${kept.map((e) => JSON.stringify(e)).join('\n')}\n`, ContentType: 'application/x-ndjson',
            }));
            note(deps.log, { lambda: 'events-ingest', run, events: kept.length, duplicates, refused: refused.size, object: key });
          }
        } catch (err) {
          note(deps.log, { lambda: 'events-ingest', run, error: ruleOf(err), failed: g.ids.length });
          for (const id of g.ids) if (!failures.includes(id)) failures.push(id);
        }
      }),
    );
    return { batchItemFailures: failures.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}

/** The deps from the environment: `AWS_REGION`, `GF_EVENTS_TABLE` and `GF_EVENTS_BUCKET`. */
export function eventsIngestDepsFromEnv(env: Env): EventsIngestDeps {
  const region = need(env, 'AWS_REGION');
  const eventsTable = need(env, 'GF_EVENTS_TABLE');
  const eventsBucket = need(env, 'GF_EVENTS_BUCKET');
  return {
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } }),
    s3: new S3Client({ region }),
    eventsTable, eventsBucket, log: consoleLog,
  };
}

const live = boot(() => makeEventsIngest(eventsIngestDepsFromEnv(process.env)));
export const handler = (batch: SqsBatch): Promise<SqsBatchResponse> => live()(batch);
