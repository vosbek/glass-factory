import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { RunConflict, type RunState } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { DynamoRunStore, SPILL_BYTES } from '../src/index.ts';
import { fakeBucket, fakeTable } from './fakes.ts';

const run = (id: string, version: number, over: Partial<RunState> = {}): RunState => ({
  id, tree: 'acme-tree', treeCommit: 'tc1', automation: 'go', mode: null, status: 'running', scopes: {}, gates: [], sessions: {}, outputs: {},
  driver: { worker: 'boss', scope: null }, inbox: {}, seq: 0, version, startedAt: '2026-12-11T10:00:00.000Z', ...over,
} as RunState);

/** Random text gzip cannot shrink: the state's compressed size is well over the spill threshold. */
const big = () => ({ outputs: { blob: randomBytes(SPILL_BYTES).toString('base64') } });

function rig() {
  const table = fakeTable('runs');
  const bucket = fakeBucket();
  const store = new DynamoRunStore('runs', table.client, { bucket: 'sessions-bucket', s3: bucket.client });
  return { table, bucket, store, other: new DynamoRunStore('runs', table.client, { bucket: 'sessions-bucket', s3: bucket.client }) };
}

describe('DynamoRunStore', () => {
  it('DynamoRunStore maps a conditional failure to RunConflict', async () => {
    const { table, store, other } = rig();
    await store.save(run('r1', 1));
    const before = structuredClone(table.items.get('RUN#r1'));
    // A second engine instance acting on a stale copy: version 1 again, then a version that skips one.
    const lost = await other.save(run('r1', 1, { status: 'stopped' })).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(RunConflict);
    expect((lost as RunConflict).rule).toBe('run.conflict');
    await expect(other.save(run('r1', 3))).rejects.toBeInstanceOf(RunConflict);
    // Nothing stored yet: only version 1 may be written.
    await expect(other.save(run('r2', 2))).rejects.toBeInstanceOf(RunConflict);
    expect(table.items.get('RUN#r1')).toEqual(before);
    expect(table.items.has('RUN#r2')).toBe(false);
    expect((await store.load('r1'))?.status).toBe('running');
  });

  it('writes a conditional put of the gzipped state with the item fields and the byStart keys', async () => {
    const { table, store } = rig();
    await store.save(run('r1', 1));
    await store.save(run('r1', 2, { status: 'waiting' }));
    const puts = table.mock.commandCalls(PutCommand).map((c) => c.args[0].input);
    expect(puts[0]).toMatchObject({ TableName: 'runs', ConditionExpression: 'attribute_not_exists(pk)' });
    expect(puts[1]).toMatchObject({ ConditionExpression: '#v = :prev', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':prev': 1 } });
    const item = table.items.get('RUN#r1')!;
    expect(item).toMatchObject({ pk: 'RUN#r1', version: 2, status: 'waiting', tree: 'acme-tree', startedAt: '2026-12-11T10:00:00.000Z', gsi1pk: 'RUN', gsi1sk: '2026-12-11T10:00:00.000Z#r1' });
    expect(item.state).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(gunzipSync(item.state as Uint8Array).toString('utf8'))).toEqual(run('r1', 2, { status: 'waiting' }));
    expect(await store.load('r1')).toEqual(run('r1', 2, { status: 'waiting' }));
    expect(await store.load('nope')).toBeNull();
  });

  it('spills a state over the threshold to S3, guarded by the same conditional put', async () => {
    const { table, bucket, store, other } = rig();
    const s1 = run('r1', 1, big());
    await store.save(s1);
    const item = table.items.get('RUN#r1')!;
    expect(item.state).toBeUndefined();
    // Under the run's tree (runs/<tree>/…): a runner role reads only its own tree's spilled states (I-2).
    expect(item.stateRef).toMatch(/^runs\/acme-tree\/r1\/v1-[0-9a-f]{64}\.json\.gz$/);
    expect(bucket.objects.has(`sessions-bucket/${String(item.stateRef)}`)).toBe(true);
    expect(await other.load('r1')).toEqual(s1);

    // A stale writer spills its own object but its put fails: the item and the winner's object are untouched.
    const before = structuredClone(item);
    await expect(other.save(run('r1', 1, { ...big(), status: 'stopped' }))).rejects.toBeInstanceOf(RunConflict);
    expect(table.items.get('RUN#r1')).toEqual(before);
    expect(bucket.mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
    expect(await store.load('r1')).toEqual(s1);

    // The next save goes back inline and drops the object the run no longer points at.
    await store.save(run('r1', 2));
    expect(table.items.get('RUN#r1')!.stateRef).toBeUndefined();
    expect(bucket.mock.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key)).toEqual([before.stateRef]);
    expect(await store.load('r1')).toEqual(run('r1', 2));
    expect(bucket.mock.commandCalls(PutObjectCommand)).toHaveLength(2);
  });

  it('refuses a spilled state whose object does not match its hash', async () => {
    const { table, bucket, store } = rig();
    await store.save(run('r1', 1, big()));
    const key = `sessions-bucket/${String(table.items.get('RUN#r1')!.stateRef)}`;
    bucket.objects.set(key, new Uint8Array([1, 2, 3]));
    await expect(store.load('r1')).rejects.toThrow(/^run store: .*hash/);
  });

  it('lists runs by start time through the byStart index, across pages', async () => {
    const { store } = rig();
    await store.save(run('b', 1, { startedAt: '2026-12-11T11:00:00.000Z' }));
    await store.save(run('a', 1, { startedAt: '2026-12-11T11:00:00.000Z' }));
    await store.save(run('c', 1, { startedAt: '2026-12-10T09:00:00.000Z' }));
    await store.save(run('d', 1, big()));
    expect((await store.list()).map((s) => s.id)).toEqual(['c', 'd', 'a', 'b']);
  });

  it('a save whose response was lost is still won, inline and spilled; a different state at that version still conflicts', async () => {
    const { table, bucket, store, other } = rig();
    await store.save(run('r1', 1, big()));
    const v1 = String(table.items.get('RUN#r1')!.stateRef);
    // DynamoDB applies the put, the response is lost, and the retry meets the item it just wrote.
    table.loseResponses(1);
    await store.save(run('r1', 2, big()));
    expect(table.items.get('RUN#r1')).toMatchObject({ version: 2 });
    // The item it replaced is unknown then, so version 1's object is left (storage, never correctness).
    expect(bucket.objects.has(`sessions-bucket/${v1}`)).toBe(true);
    expect(bucket.mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
    table.loseResponses(1);
    await store.save(run('r1', 3, { status: 'waiting' }));
    expect(await store.load('r1')).toEqual(run('r1', 3, { status: 'waiting' }));
    expect(table.mock.commandCalls(PutCommand).every((c) => c.args[0].input.ReturnValuesOnConditionCheckFailure === 'ALL_OLD')).toBe(true);
    // Another writer's version 3, inline and spilled: same version, different state.
    await expect(other.save(run('r1', 3, { status: 'stopped' }))).rejects.toBeInstanceOf(RunConflict);
    await expect(other.save(run('r1', 3, big()))).rejects.toBeInstanceOf(RunConflict);
    await store.save(run('r1', 4, big()));
    await expect(other.save(run('r1', 4, big()))).rejects.toBeInstanceOf(RunConflict);
  });

  it('two engines saving byte-identical states at one version: the second is a RunConflict, inline and spilled', async () => {
    const { table, store, other } = rig();
    for (let v = 1; v <= 7; v++) await store.save(run('r1', v));
    // The other engine computed the very same version 7: the item it meets is equal in content but not its own write.
    await expect(other.save(run('r1', 7))).rejects.toBeInstanceOf(RunConflict);
    const same = run('r1', 1, big());
    await store.save({ ...same, id: 'r2' });
    await expect(other.save({ ...same, id: 'r2' })).rejects.toBeInstanceOf(RunConflict);
    // Each save writes its own token: one per call.
    const writers = table.mock.commandCalls(PutCommand).map((c) => c.args[0].input.Item!.writer);
    expect(writers.every((w) => typeof w === 'string' && /^[0-9a-f-]{36}$/.test(w))).toBe(true);
    expect(new Set(writers).size).toBe(writers.length);
  });

  it('reads the run again when its spilled object is replaced between the two reads, and names the run when it is gone', async () => {
    const { table, bucket, store } = rig();
    await store.save(run('r1', 1, big()));
    const stale = structuredClone(table.items.get('RUN#r1')!);
    const s2 = run('r1', 2, big());
    await store.save(s2);
    const fresh = structuredClone(table.items.get('RUN#r1')!);
    // The item read sees version 1; by the object read, version 2 has replaced it and deleted its object.
    table.items.set('RUN#r1', stale);
    bucket.onGet(() => {
      table.items.set('RUN#r1', fresh);
      bucket.onGet(() => {});
    });
    expect(await store.load('r1')).toEqual(s2);
    expect(table.mock.commandCalls(GetCommand).map((c) => c.args[0].input)).toEqual([
      { TableName: 'runs', Key: { pk: 'RUN#r1' }, ConsistentRead: true }, { TableName: 'runs', Key: { pk: 'RUN#r1' }, ConsistentRead: true },
    ]);
    bucket.objects.clear();
    await expect(store.load('r1')).rejects.toThrow(/^run store: the state object of RUN#r1 \(runs\/acme-tree\/r1\/v2-[0-9a-f]+\.json\.gz\) is missing/);
  });

  it('caps the summary attributes of the item; the full values stay in the state', async () => {
    const { table, store } = rig();
    const stopReason = 'x'.repeat(400 * 1024);
    const automation = 'a'.repeat(300);
    await store.save(run('r1', 1, { status: 'stopped', stopReason, automation }));
    const item = table.items.get('RUN#r1')!;
    expect(item.stopReason).toBe(`${'x'.repeat(1023)}…`);
    expect(item.automation).toBe(`${'a'.repeat(255)}…`);
    expect(await store.load('r1')).toMatchObject({ stopReason, automation });
    await store.save(run('r2', 1, { status: 'stopped', stopReason: 'gate.expired' }));
    expect(table.items.get('RUN#r2')).toMatchObject({ stopReason: 'gate.expired', automation: 'go' });
  });

  it('refuses a bad run id or version before any write', async () => {
    const { table, store } = rig();
    await expect(store.save(run('a/b', 1))).rejects.toThrow(/bad run id/);
    await expect(store.save(run('r', 0))).rejects.toThrow(/bad version/);
    expect(table.mock.commandCalls(PutCommand)).toHaveLength(0);
  });
});
