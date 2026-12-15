import { BatchGetCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { DynamoRunStore, S3RunFileStore } from '../../src/index.ts';
import { makeRunsApi, parseConformance, runsApiDepsFromEnv } from '../../src/lambdas/runs-api.ts';
import { fakeBucket, fakeTable } from '../fakes.ts';
import { httpEvent, logs, waitingRun } from './support.ts';

const CONFORMANCE = {
  specCommit: 'aaaa111', runtimeCommit: 'bbbb222', vocabulary: { harnessTypes: ['claude-code'] }, limits: { runUsd: 20, gateWaitDays: 7 },
  deviations: [{ id: 'D-1', status: 'approved' }, { id: 'D-2', status: 'proposed' }, { id: 'L-3', status: 'approved' }],
};

function rig() {
  const runsTable = fakeTable('runs');
  const bucket = fakeBucket();
  const runs = new DynamoRunStore('runs', runsTable.client, { bucket: 'sessions', s3: bucket.client });
  const files = new S3RunFileStore('sessions', bucket.client);
  const api = makeRunsApi({ runs, files, runsTable: 'runs', eventsTable: 'events', doc: runsTable.client, conformance: parseConformance(JSON.stringify(CONFORMANCE)), log: logs().log });
  return { runsTable, runs, api, files, bucket };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const HTML = Buffer.from('<!doctype html><script>alert(document.cookie)</script>');

const parse = (res: { statusCode: number; body: string }) => ({ status: res.statusCode, body: JSON.parse(res.body) });

describe('runs-api', () => {
  it('conformance lists only approved deviation ids', async () => {
    const { api } = rig();
    const res = parse(await api(httpEvent('GET /conformance')));
    expect(res).toEqual({
      status: 200,
      body: { specCommit: 'aaaa111', runtimeCommit: 'bbbb222', vocabulary: { harnessTypes: ['claude-code'] }, limits: { runUsd: 20, gateWaitDays: 7 }, deviations: ['D-1', 'L-3'] },
    });
  });

  it('refuses a malformed GF_CONFORMANCE at cold start', () => {
    const env = { AWS_REGION: 'test-region-1', GF_RUNS_TABLE: 'runs', GF_EVENTS_TABLE: 'events', GF_SESSIONS_BUCKET: 'sessions' };
    expect(() => runsApiDepsFromEnv(env)).toThrow(/^config\.missing: GF_CONFORMANCE/);
    for (const bad of ['{', '[]', JSON.stringify({ ...CONFORMANCE, specCommit: '' }), JSON.stringify({ ...CONFORMANCE, deviations: [{ id: 'X-1', status: 'approved' }] }),
      JSON.stringify({ ...CONFORMANCE, deviations: [{ id: 'D-1' }] }), JSON.stringify({ ...CONFORMANCE, limits: null })]) {
      expect(() => runsApiDepsFromEnv({ ...env, GF_CONFORMANCE: bad })).toThrow(/^config\.bad-conformance: /);
    }
    expect(runsApiDepsFromEnv({ ...env, GF_CONFORMANCE: JSON.stringify(CONFORMANCE) }).conformance.deviations).toEqual(['D-1', 'L-3']);
  });

  it('GET /runs reads the summary index newest first, following DynamoDB pages, as summaries', async () => {
    const { api, runsTable, runs } = rig();
    await runs.save({ ...waitingRun('r-old', []), version: 1, startedAt: '2026-12-10T00:00:00.000Z', status: 'stopped', stopReason: 'gate.expired' });
    await runs.save({ ...waitingRun('r-mid', []), version: 1, startedAt: '2026-12-10T12:00:00.000Z' });
    await runs.save({ ...waitingRun('r-new', []), version: 1, startedAt: '2026-12-11T00:00:00.000Z' });
    const res = parse(await api(httpEvent('GET /runs')));
    expect(res).toEqual({
      status: 200,
      body: {
        runs: [
          { run: 'r-new', tree: 'acme-tree', automation: 'ship', status: 'waiting', stopReason: null, startedAt: '2026-12-11T00:00:00.000Z' },
          { run: 'r-mid', tree: 'acme-tree', automation: 'ship', status: 'waiting', stopReason: null, startedAt: '2026-12-10T12:00:00.000Z' },
          { run: 'r-old', tree: 'acme-tree', automation: 'ship', status: 'stopped', stopReason: 'gate.expired', startedAt: '2026-12-10T00:00:00.000Z' },
        ],
        next: null,
      },
    });
    // The fake answers 2 items a page, as DynamoDB answers at most 1 MB: the listing followed LastEvaluatedKey.
    const qs = runsTable.mock.commandCalls(QueryCommand).map((c) => c.args[0].input);
    expect(qs.length).toBe(2);
    for (const q of qs) expect(q).toMatchObject({ TableName: 'runs', IndexName: 'byStartSummary', ScanIndexForward: false, KeyConditionExpression: 'gsi1pk = :p' });
    expect(qs[1]!.ExclusiveStartKey).toEqual({ pk: 'RUN#r-mid', gsi1pk: 'RUN', gsi1sk: '2026-12-10T12:00:00.000Z#r-mid' });
  });

  it('GET /runs answers at most 100 and an opaque cursor that lists the rest', async () => {
    const { api, runs } = rig();
    for (let i = 0; i < 105; i++) {
      await runs.save({ ...waitingRun(`r${String(i).padStart(3, '0')}`, []), version: 1, startedAt: `2026-12-11T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z` });
    }
    const first = parse(await api(httpEvent('GET /runs'))).body;
    expect(first.runs).toHaveLength(100);
    expect(first.runs[0].run).toBe('r059');
    expect(typeof first.next).toBe('string');
    const second = parse(await api(httpEvent('GET /runs', { query: { cursor: first.next } }))).body;
    expect(second.runs).toHaveLength(5);
    expect(second.next).toBeNull();
    const all = [...first.runs, ...second.runs].map((r: { run: string }) => r.run);
    expect(new Set(all).size).toBe(105);
  });

  it('GET /runs refuses a cursor it did not make with 400 runs.bad-cursor', async () => {
    const { api } = rig();
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const cursor of ['%%%', enc([]), enc({ pk: 'RUN#a', gsi1pk: 'RUN' }), enc({ pk: 'GATE#a', gsi1pk: 'RUN', gsi1sk: 'x' }), enc({ pk: 'RUN#a', gsi1pk: 'RUN', gsi1sk: 'x', extra: 1 }),
      // The two probes of the re-review: an empty and an oversized index sort key.
      enc({ pk: 'RUN#a', gsi1pk: 'RUN', gsi1sk: '' }), enc({ pk: 'RUN#a', gsi1pk: 'RUN', gsi1sk: 'x'.repeat(1025) }),
      enc({ pk: 'RUN#', gsi1pk: 'RUN', gsi1sk: 'x' }), enc({ pk: 'RUN#../x', gsi1pk: 'RUN', gsi1sk: 'x' }), enc({ pk: 'RUN#a', gsi1pk: 'RUNS', gsi1sk: 'x' }),
      enc({ pk: 'RUN#a', gsi1pk: 'RUN', gsi1sk: 7 })]) {
      expect(parse(await api(httpEvent('GET /runs', { query: { cursor } }))), cursor).toEqual({ status: 400, body: { error: 'runs.bad-cursor', message: expect.any(String) } });
    }
  });

  it('GET /runs/{run} returns a view of the stored state without its internals, and 404 until the driver saved it', async () => {
    const { api, runs } = rig();
    const session = { id: 's1', worker: 'boss', harnessType: 'claude-code', data: { archiveKey: 'transcripts/x', sdkSessionId: 'sdk-1' } };
    await runs.save({ ...waitingRun('r1', []), version: 1, outbox: [], inbox: { boss: ['note'] }, sessions: { boss: session } });
    const res = parse(await api(httpEvent('GET /runs/{run}', { path: { run: 'r1' } })));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'r1', status: 'waiting', tree: 'acme-tree', sessions: { boss: { id: 's1', worker: 'boss', harnessType: 'claude-code' } } });
    expect(res.body.outbox).toBeUndefined();
    expect(res.body.inbox).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('archiveKey');
    for (const run of ['..', 'a/b', 'x'.repeat(200)]) {
      expect(parse(await api(httpEvent('GET /runs/{run}', { path: { run } }))), run).toMatchObject({ status: 400, body: { error: 'request.bad-path' } });
    }
    expect(parse(await api(httpEvent('GET /runs/{run}', { path: { run: 'r2' } })))).toEqual({ status: 404, body: { error: 'run.unknown', message: expect.stringContaining('r2') } });
  });

  it('GET /runs/{run}/events pages the events table by seq after the given one', async () => {
    const { api, runsTable } = rig();
    runsTable.mock.on(QueryCommand, { TableName: 'events' }).resolves({ Items: [{ run: 'r1', seq: 4, kind: 'x' }, { run: 'r1', seq: 5, kind: 'y' }], LastEvaluatedKey: { run: 'r1', seq: 5 } });
    const res = parse(await api(httpEvent('GET /runs/{run}/events', { path: { run: 'r1' }, query: { after: '3' } })));
    expect(res).toEqual({ status: 200, body: { events: [{ run: 'r1', seq: 4, kind: 'x' }, { run: 'r1', seq: 5, kind: 'y' }], next: 5 } });
    const q = runsTable.mock.commandCalls(QueryCommand).at(-1)!.args[0].input;
    expect(q).toMatchObject({
      TableName: 'events', KeyConditionExpression: '#r = :r AND #s > :after', ExpressionAttributeNames: { '#r': 'run', '#s': 'seq' },
      ExpressionAttributeValues: { ':r': 'r1', ':after': 3 }, ScanIndexForward: true, Limit: 100,
    });
    runsTable.mock.on(QueryCommand, { TableName: 'events' }).resolves({ Items: [{ run: 'r1', seq: 1 }] });
    expect(parse(await api(httpEvent('GET /runs/{run}/events', { path: { run: 'r1' } }))).body).toEqual({ events: [{ run: 'r1', seq: 1 }], next: null });
    expect(runsTable.mock.commandCalls(QueryCommand).at(-1)!.args[0].input.ExpressionAttributeValues).toEqual({ ':r': 'r1', ':after': 0 });
    expect(parse(await api(httpEvent('GET /runs/{run}/events', { path: { run: 'r1' }, query: { after: '-1' } })))).toMatchObject({ status: 400, body: { error: 'request.bad-query' } });
  });

  it('GET /runs/{run}/events of a run that is not stored is 404, not an empty list', async () => {
    const { api, runsTable, runs } = rig();
    runsTable.mock.on(QueryCommand, { TableName: 'events' }).resolves({ Items: [] });
    expect(parse(await api(httpEvent('GET /runs/{run}/events', { path: { run: 'typo' } })))).toMatchObject({ status: 404, body: { error: 'run.unknown' } });
    await runs.save({ ...waitingRun('r1', []), version: 1 });
    expect(parse(await api(httpEvent('GET /runs/{run}/events', { path: { run: 'r1' } })))).toEqual({ status: 200, body: { events: [], next: null } });
  });

  it('an unknown route is a 404 with the error shape', async () => {
    const { api } = rig();
    expect(parse(await api(httpEvent('DELETE /runs')))).toEqual({ status: 404, body: { error: 'request.not-found', message: expect.any(String) } });
  });
  it('GET /runs/{run}/files lists the run\'s files with their content type and size, from its own tree\'s prefix', async () => {
    const { api, runs, files } = rig();
    await runs.save({ ...waitingRun('r1', []), version: 1 });
    await files.put('acme-tree', 'r1', 'city.png', PNG, 'image/png');
    await files.put('acme-tree', 'r1', 'city.html', HTML, 'text/html; charset=utf-8');
    await files.put('acme-tree', 'r2', 'other.png', PNG, 'image/png');
    await files.put('other-tree', 'r1', 'leak.png', PNG, 'image/png');
    expect(parse(await api(httpEvent('GET /runs/{run}/files', { path: { run: 'r1' } })))).toEqual({
      status: 200,
      body: { files: [{ name: 'city.html', contentType: 'text/html; charset=utf-8', bytes: HTML.length }, { name: 'city.png', contentType: 'image/png', bytes: PNG.length }] },
    });
    await runs.save({ ...waitingRun('r3', []), version: 1 });
    expect(parse(await api(httpEvent('GET /runs/{run}/files', { path: { run: 'r3' } })))).toEqual({ status: 200, body: { files: [] } });
    expect(parse(await api(httpEvent('GET /runs/{run}/files', { path: { run: 'nope' } })))).toMatchObject({ status: 404, body: { error: 'run.unknown' } });
  });

  it('GET /runs/{run}/files/{name} serves a PNG as base64 bytes with nosniff and a short private cache', async () => {
    const { api, runs, files } = rig();
    await runs.save({ ...waitingRun('r1', []), version: 1 });
    await files.put('acme-tree', 'r1', 'city.png', PNG, 'image/png');
    const res = await api(httpEvent('GET /runs/{run}/files/{name}', { path: { run: 'r1', name: 'city.png' } }));
    expect(res).toEqual({
      statusCode: 200, isBase64Encoded: true, body: PNG.toString('base64'),
      headers: { 'content-type': 'image/png', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=300' },
    });
  });

  it('GET /runs/{run}/files/{name} serves HTML only as a sandboxed download (Review Focus 2)', async () => {
    const { api, runs, files } = rig();
    await runs.save({ ...waitingRun('r1', []), version: 1 });
    await files.put('acme-tree', 'r1', 'city.html', HTML, 'text/html; charset=utf-8');
    const res = await api(httpEvent('GET /runs/{run}/files/{name}', { path: { run: 'r1', name: 'city.html' } }));
    expect(res).toEqual({
      statusCode: 200, isBase64Encoded: true, body: HTML.toString('base64'),
      headers: {
        'content-type': 'text/html; charset=utf-8', 'content-disposition': 'attachment; filename="city.html"',
        'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff',
      },
    });
  });

  it('the file routes read only the run\'s tree, by a projected GetItem, never the whole state (M-6)', async () => {
    const { api, runs, files, runsTable } = rig();
    await runs.save({ ...waitingRun('r1', []), version: 1 });
    await files.put('acme-tree', 'r1', 'city.png', PNG, 'image/png');
    runsTable.mock.resetHistory();
    expect((await api(httpEvent('GET /runs/{run}/files', { path: { run: 'r1' } }))).statusCode).toBe(200);
    expect((await api(httpEvent('GET /runs/{run}/files/{name}', { path: { run: 'r1', name: 'city.png' } }))).statusCode).toBe(200);
    expect(runsTable.mock.commandCalls(BatchGetCommand)).toEqual([]);
    const gets = runsTable.mock.commandCalls(GetCommand).map((c) => c.args[0].input);
    expect(gets).toHaveLength(2);
    for (const g of gets) expect(g).toEqual({ TableName: 'runs', Key: { pk: 'RUN#r1' }, ProjectionExpression: '#t', ExpressionAttributeNames: { '#t': 'tree' } });
  });

  it('GET /runs/{run}/files/{name}: 404 files.not-found for a missing file or run, 400 files.bad-name for a name the regex refuses', async () => {
    const { api, runs } = rig();
    await runs.save({ ...waitingRun('r1', []), version: 1 });
    expect(parse(await api(httpEvent('GET /runs/{run}/files/{name}', { path: { run: 'r1', name: 'city.png' } })))).toEqual({
      status: 404, body: { error: 'files.not-found', message: expect.stringContaining('city.png') },
    });
    expect(parse(await api(httpEvent('GET /runs/{run}/files/{name}', { path: { run: 'nope', name: 'city.png' } })))).toMatchObject({ status: 404, body: { error: 'files.not-found' } });
    for (const name of ['../x.png', 'X.PNG', '.png', 'city.svg', 'a%2Fb.png', 'x'.repeat(60) + '.png']) {
      expect(parse(await api(httpEvent('GET /runs/{run}/files/{name}', { path: { run: 'r1', name } }))), name).toMatchObject({ status: 400, body: { error: 'files.bad-name' } });
    }
  });
});
