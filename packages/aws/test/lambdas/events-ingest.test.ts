import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { eventsIngestDepsFromEnv, eventsObjectKey, makeEventsIngest } from '../../src/lambdas/events-ingest.ts';
import type { SqsBatch } from '../../src/lambdas/events-ingest.ts';
import { TABLES } from '../../src/tables.ts';
import { OFFLINE } from '../fakes.ts';
import { logs } from './support.ts';

type Item = Record<string, unknown>;

const event = (run: string, seq: number, extra: Item = {}): Item => ({
  schemaVersion: 1, run, seq, time: `2026-12-1${seq % 2}T10:00:0${seq % 10}.000Z`, tree: 'acme-tree', treeCommit: 'c1', runtimeCommit: 'r1', specCommit: 's1',
  kind: 'turn', source: 'runtime', component: 'test', payload: { n: seq }, ...extra,
});

let ids = 0;
const record = (body: unknown, group?: string) => ({
  messageId: `m-${++ids}`, body: typeof body === 'string' ? body : JSON.stringify(body),
  attributes: { MessageGroupId: group ?? (body as Item).run as string },
});
const batch = (...records: ReturnType<typeof record>[]): SqsBatch => ({ Records: records });

/** An events table keyed by run and seq that honours `attribute_not_exists` on the partition key, and an events bucket. */
function rig() {
  const table = new Map<string, Item>();
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient(OFFLINE));
  const ddb = mockClient(doc);
  let failPut: ((item: Item) => Error | undefined) | undefined;
  ddb.on(PutCommand).callsFake(async (i) => {
    if (i.TableName !== 'gf-events') throw new Error(`no table ${String(i.TableName)}`);
    const item = i.Item as Item;
    const fail = failPut?.(item);
    if (fail) throw fail;
    const key = `${String(item.run)}#${String(item.seq)}`;
    expect(i.ConditionExpression).toBe('attribute_not_exists(#r)');
    expect(i.ExpressionAttributeNames).toEqual({ '#r': 'run' });
    if (table.has(key)) throw new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
    table.set(key, structuredClone(item));
    return {};
  });
  const s3 = new S3Client(OFFLINE);
  const s3m = mockClient(s3);
  const objects = new Map<string, string>();
  let failS3 = false;
  s3m.on(PutObjectCommand).callsFake(async (i) => {
    if (i.Bucket !== 'gf-events-bucket') throw new Error(`no bucket ${String(i.Bucket)}`);
    if (failS3) throw Object.assign(new Error('Service unavailable'), { name: 'ServiceUnavailable', $metadata: {} });
    objects.set(i.Key!, String(i.Body));
    return {};
  });
  const l = logs();
  const ingest = makeEventsIngest({ doc, s3, eventsTable: 'gf-events', eventsBucket: 'gf-events-bucket', log: l.log });
  return {
    table, objects, ingest, ddb, s3m, records: l.lines,
    failPutWhen: (f: (item: Item) => Error | undefined) => (failPut = f),
    failS3: (v: boolean) => (failS3 = v),
  };
}

const lines = (body: string | undefined): Item[] => (body ?? '').trim().split('\n').map((l) => JSON.parse(l) as Item);

describe('events-ingest', () => {
  it('writes each event under run and seq with a conditional put, and one S3 object per run of the batch', async () => {
    const r = rig();
    const res = await r.ingest(batch(record(event('run-a', 1)), record(event('run-b', 1)), record(event('run-a', 2)), record(event('run-a', 3))));
    expect(res).toEqual({ batchItemFailures: [] });
    expect([...r.table.keys()].sort()).toEqual(['run-a#1', 'run-a#2', 'run-a#3', 'run-b#1']);
    // The item is the event itself, keyed as the table is (run, seq).
    expect(r.table.get('run-a#2')).toEqual(event('run-a', 2));
    expect(Object.keys(TABLES.events)).toContain('sortKey');
    expect([TABLES.events.partitionKey.name, TABLES.events.sortKey.name]).toEqual(['run', 'seq']);
    // One object per run: <date of its first event>/<tree>/<run>/<firstSeq>-<lastSeq>.jsonl, lines in seq order.
    expect([...r.objects.keys()].sort()).toEqual([
      '2026-12-11/acme-tree/run-a/0000000001-0000000003.jsonl',
      '2026-12-11/acme-tree/run-b/0000000001-0000000001.jsonl',
    ]);
    expect(lines(r.objects.get('2026-12-11/acme-tree/run-a/0000000001-0000000003.jsonl')).map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('a model.call telemetry record from the gateway goes to the events bucket under telemetry/, never to the events table', async () => {
    const r = rig();
    const call = { kind: 'model.call', time: '2026-12-12T10:00:00.000Z', operation: 'invoke-with-response-stream', model: 'm', status: 200, inputTokens: 1, outputTokens: 2, latencyMs: 3, request: 'q' };
    const t = record(call, 'model.call');
    const res = await r.ingest(batch(t, record(event('run-a', 1))));
    expect(res).toEqual({ batchItemFailures: [] });
    expect([...r.table.keys()]).toEqual(['run-a#1']);
    // Keyed by its message id, so a redelivery writes over its own object.
    expect(JSON.parse(r.objects.get(`telemetry/model.call/2026-12-12/${t.messageId}.json`)!)).toEqual(call);
    // A telemetry record without a time is not one: it fails alone.
    const bad = record({ kind: 'model.call' }, 'model.call');
    expect((await r.ingest(batch(bad))).batchItemFailures).toEqual([{ itemIdentifier: bad.messageId }]);
  });

  it("a harness's model.call is a run event (it has a seq): it goes to the events table with the run's others", async () => {
    const r = rig();
    const res = await r.ingest(batch(record(event('run-a', 1, { kind: 'model.call', session: 's-1', worker: 'w', payload: { inputTokens: 1 } }))));
    expect(res).toEqual({ batchItemFailures: [] });
    expect(r.table.get('run-a#1')).toMatchObject({ kind: 'model.call', session: 's-1' });
    expect([...r.objects.keys()].some((k) => k.startsWith('telemetry/'))).toBe(false);
  });

  it('skips a duplicate run#seq (ConditionalCheckFailed) without failing it, and still archives it', async () => {
    const r = rig();
    await r.ingest(batch(record(event('run-a', 1))));
    const res = await r.ingest(batch(record(event('run-a', 1)), record(event('run-a', 2))));
    expect(res.batchItemFailures).toEqual([]);
    expect(r.table.size).toBe(2);
    expect(lines(r.objects.get('2026-12-11/acme-tree/run-a/0000000001-0000000002.jsonl')).map((e) => e.seq)).toEqual([1, 2]);
    expect(r.records.some((x) => x.duplicates === 1)).toBe(true);
  });

  it('a retried batch writes the same object key, so it overwrites its own object', async () => {
    const r = rig();
    const b = batch(record(event('run-a', 4)), record(event('run-a', 5)));
    await r.ingest(b);
    const first = [...r.objects.entries()];
    await r.ingest(b);
    expect([...r.objects.entries()]).toEqual(first);
    expect(eventsObjectKey({ date: '2026-12-11', tree: 'acme-tree', run: 'run-a', first: 4, last: 5 })).toBe('2026-12-11/acme-tree/run-a/0000000004-0000000005.jsonl');
  });

  it('a failed put fails every message of that run (partial batch response); other runs go through', async () => {
    const r = rig();
    r.failPutWhen((i) => (i.run === 'run-a' && i.seq === 2 ? Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: {} }) : undefined));
    const a1 = record(event('run-a', 1));
    const b1 = record(event('run-b', 1));
    const a2 = record(event('run-a', 2));
    const a3 = record(event('run-a', 3));
    const res = await r.ingest(batch(a1, b1, a2, a3));
    expect(res.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual([a1.messageId, a2.messageId, a3.messageId].sort());
    expect([...r.objects.keys()]).toEqual(['2026-12-11/acme-tree/run-b/0000000001-0000000001.jsonl']);
    // The retry finds run-a#1 already there and skips it; the object then holds the whole run's part.
    r.failPutWhen(() => undefined);
    const again = await r.ingest(batch(a1, a2, a3));
    expect(again.batchItemFailures).toEqual([]);
    expect(r.objects.has('2026-12-11/acme-tree/run-a/0000000001-0000000003.jsonl')).toBe(true);
  });

  it('an event the table refuses outright (ValidationException, e.g. over 400 KB) fails alone; the rest of its run is written and archived', async () => {
    const r = rig();
    r.failPutWhen((i) => (i.run === 'run-a' && i.seq === 2 ? Object.assign(new Error('Item size has exceeded the maximum allowed size'), { name: 'ValidationException', $metadata: {} }) : undefined));
    const a1 = record(event('run-a', 1));
    const a2 = record(event('run-a', 2));
    const a3 = record(event('run-a', 3));
    const res = await r.ingest(batch(a1, a2, a3));
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: a2.messageId }]);
    expect([...r.table.keys()].sort()).toEqual(['run-a#1', 'run-a#3']);
    const [key] = [...r.objects.keys()];
    expect(lines(r.objects.get(key!)).map((e) => e.seq)).toEqual([1, 3]);
    expect(r.records.some((l) => l.error === 'events.refused' && l.seq === 2)).toBe(true);
  });

  it('a failed S3 write fails the messages of that run', async () => {
    const r = rig();
    r.failS3(true);
    const a1 = record(event('run-a', 1));
    const res = await r.ingest(batch(a1));
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: a1.messageId }]);
    expect(r.table.size).toBe(1);
  });

  it('a body that is not a run event is failed (it reaches the DLQ after its receives) and does not hold back other runs', async () => {
    const r = rig();
    const bad = record('not json', 'run-x');
    const noSeq = record({ ...event('run-y', 1), seq: 'one' }, 'run-y');
    const badTree = record(event('run-z', 1, { tree: '../up' }));
    const good = record(event('run-b', 1));
    const res = await r.ingest(batch(bad, noSeq, badTree, good));
    expect(res.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual([bad.messageId, noSeq.messageId, badTree.messageId].sort());
    expect([...r.table.keys()]).toEqual(['run-b#1']);
    expect(r.records.some((x) => x.error === 'events.bad-message')).toBe(true);
  });

  it('reads its table and bucket from GF_EVENTS_TABLE and GF_EVENTS_BUCKET', () => {
    expect(() => eventsIngestDepsFromEnv({ AWS_REGION: 'test-region-1', GF_EVENTS_BUCKET: 'b' })).toThrow(/config\.missing: GF_EVENTS_TABLE/);
    expect(() => eventsIngestDepsFromEnv({ AWS_REGION: 'test-region-1', GF_EVENTS_TABLE: 't' })).toThrow(/config\.missing: GF_EVENTS_BUCKET/);
    const deps = eventsIngestDepsFromEnv({ AWS_REGION: 'test-region-1', GF_EVENTS_TABLE: 't', GF_EVENTS_BUCKET: 'b' });
    expect([deps.eventsTable, deps.eventsBucket]).toEqual(['t', 'b']);
  });
});
