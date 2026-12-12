import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { DynamoRunStore } from '../../src/index.ts';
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
  const api = makeRunsApi({ runs, runsTable: 'runs', eventsTable: 'events', doc: runsTable.client, conformance: parseConformance(JSON.stringify(CONFORMANCE)), log: logs().log });
  return { runsTable, runs, api };
}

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

  it('GET /runs reads the byStart index newest first, at most 100, as summaries', async () => {
    const { api, runsTable, runs } = rig();
    await runs.save({ ...waitingRun('r-old', []), version: 1, startedAt: '2026-12-10T00:00:00.000Z', status: 'completed' });
    await runs.save({ ...waitingRun('r-new', []), version: 1, startedAt: '2026-12-11T00:00:00.000Z' });
    runsTable.mock.on(QueryCommand).callsFake(async () => ({
      Items: [...runsTable.items.values()].filter((x) => x.gsi1pk === 'RUN').sort((a, b) => String(b.gsi1sk).localeCompare(String(a.gsi1sk))),
    }));
    const res = parse(await api(httpEvent('GET /runs')));
    expect(res.status).toBe(200);
    expect(res.body.runs).toEqual([
      { run: 'r-new', tree: 'acme-tree', status: 'waiting', startedAt: '2026-12-11T00:00:00.000Z' },
      { run: 'r-old', tree: 'acme-tree', status: 'completed', startedAt: '2026-12-10T00:00:00.000Z' },
    ]);
    const q = runsTable.mock.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(q).toMatchObject({ TableName: 'runs', IndexName: 'byStart', ScanIndexForward: false, Limit: 100, KeyConditionExpression: 'gsi1pk = :p', ExpressionAttributeValues: { ':p': 'RUN' } });
  });

  it('GET /runs/{run} returns the stored state without its outbox, and 404 until the driver saved it', async () => {
    const { api, runs } = rig();
    await runs.save({ ...waitingRun('r1', []), version: 1, outbox: [] });
    const res = parse(await api(httpEvent('GET /runs/{run}', { path: { run: 'r1' } })));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'r1', status: 'waiting', tree: 'acme-tree' });
    expect(res.body.outbox).toBeUndefined();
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

  it('an unknown route is a 404 with the error shape', async () => {
    const { api } = rig();
    expect(parse(await api(httpEvent('DELETE /runs')))).toEqual({ status: 404, body: { error: 'request.not-found', message: expect.any(String) } });
  });
});
