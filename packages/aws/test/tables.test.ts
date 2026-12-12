import { randomBytes } from 'node:crypto';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { RunState } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import {
  BY_START_INDEX, BY_START_SUMMARY_INDEX, DynamoRunStore, RUN_SUMMARY_ATTRIBUTES, SPILL_BYTES, SPILL_PREFIX, TABLES, TRANSCRIPTS_PREFIX, TTL_ATTRIBUTE,
} from '../src/index.ts';
import { GateTokens } from '../src/lambdas/gate-tokens.ts';
import { SUMMARY_INDEX } from '../src/lambdas/runs-api.ts';
import { fakeBucket, fakeTable } from './fakes.ts';

const run = (over: Partial<RunState> = {}): RunState => ({
  id: 'r1', tree: 'acme-tree', treeCommit: 'tc1', automation: 'go', mode: null, status: 'stopped', stopReason: 'cap.run', scopes: {}, gates: [], sessions: {},
  outputs: {}, driver: { worker: 'boss', scope: null }, inbox: {}, seq: 0, version: 1, startedAt: '2026-12-11T10:00:00.000Z', ...over,
} as RunState);

describe('table shapes (what infra builds) match what the adapters write', () => {
  it('a run item carries the runs table key, both index keys and every summary attribute byStartSummary projects', async () => {
    const table = fakeTable('runs');
    const bucket = fakeBucket();
    const store = new DynamoRunStore('runs', table.client, { bucket: 'sessions', s3: bucket.client });
    await store.save(run());
    const item = table.mock.commandCalls(PutCommand)[0]!.args[0].input.Item as Record<string, unknown>;
    const runs = TABLES.runs;
    expect(item).toHaveProperty(runs.partitionKey.name);
    for (const ix of runs.indexes) {
      expect(item).toHaveProperty(ix.partitionKey.name);
      expect(item).toHaveProperty(ix.sortKey.name);
    }
    const summary = runs.indexes.find((i) => i.name === BY_START_SUMMARY_INDEX)!;
    expect(summary.projection).toBe('INCLUDE');
    expect(summary.include).toEqual(RUN_SUMMARY_ATTRIBUTES);
    for (const a of RUN_SUMMARY_ATTRIBUTES) expect(item).toHaveProperty(a);
    expect(runs.indexes.find((i) => i.name === BY_START_INDEX)!.projection).toBe('ALL');
    // A run item never expires; only gate waits carry the TTL attribute.
    expect(item).not.toHaveProperty(TTL_ATTRIBUTE);
  });

  it('the store lists through byStart, the runs API through byStartSummary', async () => {
    const table = fakeTable('runs');
    const store = new DynamoRunStore('runs', table.client, { bucket: 'sessions', s3: fakeBucket().client });
    await store.list();
    expect(table.mock.commandCalls(QueryCommand).map((c) => c.args[0].input.IndexName)).toEqual([BY_START_INDEX]);
    expect(SUMMARY_INDEX).toBe(BY_START_SUMMARY_INDEX);
  });

  it('a spilled state lands under the spill prefix the run roles may list', async () => {
    const bucket = fakeBucket();
    const store = new DynamoRunStore('runs', fakeTable('runs').client, { bucket: 'sessions', s3: bucket.client });
    await store.save(run({ outputs: { blob: randomBytes(SPILL_BYTES).toString('base64') } }));
    expect([...bucket.objects.keys()].every((k) => k.startsWith(`sessions/${SPILL_PREFIX}/`))).toBe(true);
    expect(bucket.objects.size).toBe(1);
    expect(TRANSCRIPTS_PREFIX).toBe('transcripts');
  });

  it('a gate wait item is keyed like a run and carries the runs table TTL attribute', async () => {
    const table = fakeTable('runs');
    await new GateTokens('runs', table.client).put({ run: 'r1', stage: 'draft', gate: 'approval', taskToken: 't', openedAt: null, storedAt: '2026-12-11T10:00:00.000Z' });
    const item = table.mock.commandCalls(PutCommand)[0]!.args[0].input.Item as Record<string, unknown>;
    expect(item).toHaveProperty(TABLES.runs.partitionKey.name);
    expect(TABLES.runs.ttl).toBe(TTL_ATTRIBUTE);
    expect(typeof item[TTL_ATTRIBUTE]).toBe('number');
  });

  it('deliveries are keyed by pk and expire on the TTL attribute; events by run and seq with no TTL; ledger by pk', () => {
    expect(TABLES.deliveries).toMatchObject({ partitionKey: { name: 'pk', type: 'S' }, ttl: TTL_ATTRIBUTE });
    expect(TABLES.events).toMatchObject({ partitionKey: { name: 'run', type: 'S' }, sortKey: { name: 'seq', type: 'N' }, ttl: null });
    expect(TABLES.ledger).toMatchObject({ partitionKey: { name: 'pk', type: 'S' }, ttl: null });
  });
});
