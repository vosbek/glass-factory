import { InvalidToken, SendTaskSuccessCommand, SFNClient, TaskDoesNotExist, TaskTimedOut } from '@aws-sdk/client-sfn';
import type { RunState } from '@glass-factory/runtime';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { DynamoRunStore } from '../../src/index.ts';
import { answerGateDepsFromEnv, approverOf, makeAnswerGate, ROOM_HANDLE } from '../../src/lambdas/answer-gate.ts';
import { makeAwaitGate } from '../../src/lambdas/await-gate.ts';
import { gateTokenKey } from '../../src/lambdas/gate-tokens.ts';
import { fakeBucket, fakeTable, OFFLINE } from '../fakes.ts';
import { acmeTree, CALLER, httpEvent, logs, waitingRun } from './support.ts';

const tree = acmeTree();

function rig() {
  const table = fakeTable('runs');
  const bucket = fakeBucket();
  const runs = new DynamoRunStore('runs', table.client, { bucket: 'sessions', s3: bucket.client });
  const sfn = new SFNClient(OFFLINE);
  const sfnMock = mockClient(sfn);
  sfnMock.on(SendTaskSuccessCommand).resolves({});
  const l = logs();
  const loaded: string[] = [];
  const common = { runs, table: 'runs', doc: table.client, log: l.log, clock: () => new Date('2026-12-11T10:00:05.000Z') };
  const awaitGate = makeAwaitGate(common);
  const answer = makeAnswerGate({
    ...common, sfn, trees: async (name, commit) => {
      loaded.push(`${name}@${commit}`);
      return tree;
    },
  });
  /** Saves `st` as the next version of its run. */
  let version = 0;
  const save = async (st: RunState) => runs.save({ ...st, version: ++version });
  const post = (run: string, stage: string, gate: string, body: unknown, caller?: string | null) =>
    answer(httpEvent('POST /runs/{run}/gates/{stage}/{gate}', { path: { run, stage, gate }, body, caller }));
  return { table, runs, sfnMock, awaitGate, post, save, l, loaded };
}

const sent = (sfnMock: ReturnType<typeof rig>['sfnMock']) => sfnMock.commandCalls(SendTaskSuccessCommand).map((c) => c.args[0].input);
const parse = (res: { statusCode: number; body: string }) => ({ status: res.statusCode, ...JSON.parse(res.body) });

describe('await-gate', () => {
  it('stores the task token in an item of its own per open gate, which a later run-store save leaves alone', async () => {
    const { table, awaitGate, save } = rig();
    const st = waitingRun('run-1', [{ stage: 'draft', gate: 'approval' }]);
    await save(st);
    await awaitGate({ run: 'run-1', taskToken: 'tok-approval' });
    const key = gateTokenKey('run-1', 'draft', 'approval');
    expect(table.items.get(key)).toMatchObject({ pk: key, run: 'run-1', stage: 'draft', gate: 'approval', taskToken: 'tok-approval', openedAt: st.gates[0]!.openedAt });
    // Expires (DynamoDB TTL) a day after the longest gate wait, counted from when it was stored.
    expect(table.items.get(key)!.ttl).toBe(Date.parse('2026-12-11T10:00:05.000Z') / 1000 + 8 * 86_400);
    // The run store replaces its own item on every save; the token item is another item.
    await save({ ...st, seq: 8 });
    expect(table.items.get(key)?.taskToken).toBe('tok-approval');
    expect(table.items.get('RUN#run-1')?.gateToken).toBeUndefined();
  });

  it('throws gate.none-open for a run that is not waiting on a gate, storing nothing', async () => {
    const { table, awaitGate, save } = rig();
    await save({ ...waitingRun('run-2', []), status: 'running' });
    // Step Functions routes on the error's name (the Lambda errorType), so the name is the rule.
    await expect(awaitGate({ run: 'run-2', taskToken: 'tok' })).rejects.toMatchObject({ name: 'gate.none-open' });
    await expect(awaitGate({ run: 'nope', taskToken: 'tok' })).rejects.toMatchObject({ name: 'gate.none-open' });
    await expect(awaitGate({ run: 'run-2' })).rejects.toMatchObject({ name: 'gate.bad-input' });
    expect([...table.items.keys()].filter((k) => k.startsWith('GATE#'))).toEqual([]);
  });
});

describe('answer-gate', () => {
  async function waiting(r: ReturnType<typeof rig>, open = [{ stage: 'draft', gate: 'approval' }]) {
    await r.save(waitingRun('run-1', open));
    await r.awaitGate({ run: 'run-1', taskToken: 'tok-1' });
  }

  it('answer-gate records the IAM caller as approver', async () => {
    const r = rig();
    await waiting(r);
    const res = parse(await r.post('run-1', 'draft', 'approval', { answer: 'Approve.', reason: 'reads well' }));
    expect(res).toMatchObject({ status: 202, run: 'run-1', stage: 'draft', gate: 'approval', approver: { id: CALLER, name: 'dana.lee' } });
    const [input] = sent(r.sfnMock);
    expect(input!.taskToken).toBe('tok-1');
    expect(JSON.parse(input!.output!)).toEqual({
      op: 'driver.answer', run: 'run-1', stage: 'draft', gate: 'approval', answer: 'Approve.', approver: { id: CALLER, name: 'dana.lee' }, reason: 'reads well',
      // The gate instance answered: its openedAt, from the wait (the driver applies the answer to that opening only).
      openedAt: (await r.runs.load('run-1'))!.gates[0]!.openedAt,
    });
    expect(typeof JSON.parse(input!.output!).openedAt).toBe('string');
    expect(r.loaded).toEqual(['acme-tree@c0ffee']);
    // A used token is gone: the same answer again is a closed gate, not a second send.
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'again' }))).toMatchObject({ status: 409, error: 'gate.closed' });
    expect(sent(r.sfnMock)).toHaveLength(1);
  });

  it('an answer for a room member names them as approver via the principal, and the id stays the ARN (P5-5)', async () => {
    const r = rig();
    await waiting(r);
    const res = parse(await r.post('run-1', 'draft', 'approval', { answer: 'Approve.', reason: 'reads well', for: 'member-anaaaa' }));
    expect(res).toMatchObject({ status: 202, approver: { id: CALLER, name: 'member-anaaaa via dana.lee' } });
    expect(JSON.parse(sent(r.sfnMock)[0]!.output!).approver).toEqual({ id: CALLER, name: 'member-anaaaa via dana.lee' });
  });

  it('refuses a for that is not a room handle with 400 gate.bad-for, before reading anything', async () => {
    const r = rig();
    await waiting(r);
    // `ana-lima` is the plan's example; a room handle is `member-` and 6 base32 letters, so it is refused.
    for (const bad of ['ana-lima', 'Ana Lima', 'member-ANAAAA', 'member-anaaa1', ' member-anaaaa', 'member-anaaaa\n', '', 7, null, ['member-anaaaa']]) {
      expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok', for: bad }))).toMatchObject({ status: 400, error: 'gate.bad-for' });
    }
    expect(sent(r.sfnMock)).toHaveLength(0);
    expect(r.loaded).toEqual([]);
  });

  it('mirrors the surface\'s handle pattern exactly', () => {
    const privacy = readFileSync(fileURLToPath(new URL('../../../surface/src/privacy.ts', import.meta.url)), 'utf8');
    const m = /^export const HANDLE = \/(.+)\/([a-z]*);$/m.exec(privacy);
    expect(m).not.toBeNull();
    expect([ROOM_HANDLE.source, ROOM_HANDLE.flags]).toEqual([m![1], m![2]]);
  });

  it('names the approver by session, user or role from the principal ARN', () => {
    expect(approverOf('arn:aws:sts::000000000000:assumed-role/gf-approvers/dana.lee')).toEqual({ id: 'arn:aws:sts::000000000000:assumed-role/gf-approvers/dana.lee', name: 'dana.lee' });
    expect(approverOf('arn:aws:iam::000000000000:user/team/sam')).toMatchObject({ name: 'sam' });
    expect(approverOf('arn:aws:iam::000000000000:role/gf-ops')).toMatchObject({ name: 'gf-ops' });
    expect(approverOf('arn:aws:iam::000000000000:root')).toMatchObject({ name: 'root' });
    expect(approverOf('')).toBeNull();
    expect(approverOf(undefined)).toBeNull();
  });

  it('answer-gate maps TaskTimedOut to 409 gate.closed', async () => {
    for (const err of [
      new TaskTimedOut({ message: 'Task Timed Out', $metadata: {} }), new InvalidToken({ message: 'Invalid Token', $metadata: {} }), new TaskDoesNotExist({ message: 'gone', $metadata: {} }),
    ]) {
      const r = rig();
      await waiting(r);
      r.sfnMock.on(SendTaskSuccessCommand).rejects(err);
      const res = parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok' }));
      expect(res).toEqual({ status: 409, error: 'gate.closed', message: expect.stringContaining('the wait ended') });
      expect(res.message).not.toMatch(/timed out or it was answered/);
      // The stale token is deleted: the next try does not send it again.
      expect(r.table.items.has(gateTokenKey('run-1', 'draft', 'approval'))).toBe(false);
    }
  });

  it('answer-gate refuses an answer outside the gate\'s alternatives with 422', async () => {
    const r = rig();
    await waiting(r);
    const res = parse(await r.post('run-1', 'draft', 'approval', { answer: 'maybe later', reason: 'unsure' }));
    expect(res).toMatchObject({ status: 422, error: 'gate.answer-outside-outputs', alternatives: ['approve', 'reject'] });
    expect(sent(r.sfnMock)).toHaveLength(0);
    expect(r.table.items.has(gateTokenKey('run-1', 'draft', 'approval'))).toBe(true);
  });

  it('a gate token for gate A cannot answer gate B', async () => {
    const r = rig();
    await waiting(r); // token for draft/approval only
    // Gate B (review/signoff) is open in the run's state too, but no wait was stored for it.
    await r.save(waitingRun('run-1', [{ stage: 'draft', gate: 'approval' }, { stage: 'review', gate: 'signoff' }]));
    expect(parse(await r.post('run-1', 'review', 'signoff', { answer: 'yes', reason: 'done' }))).toMatchObject({ status: 409, error: 'gate.closed' });
    expect(parse(await r.post('run-1', 'draft', 'signoff', { answer: 'yes', reason: 'done' }))).toMatchObject({ status: 409, error: 'gate.closed' });
    expect(sent(r.sfnMock)).toHaveLength(0);
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'done' })).status).toBe(202);
    expect(sent(r.sfnMock).map((i) => [i.taskToken, JSON.parse(i.output!).gate])).toEqual([['tok-1', 'approval']]);
  });

  it('refuses a token stored for an earlier opening of the gate', async () => {
    const r = rig();
    await waiting(r);
    // The gate was answered and opened again (a loop); its new wait is not stored yet.
    await r.save(waitingRun('run-1', [{ stage: 'draft', gate: 'approval', openedAt: '2026-12-11T11:00:00.000Z' }]));
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok' }))).toMatchObject({ status: 409, error: 'gate.closed' });
    expect(sent(r.sfnMock)).toHaveLength(0);
  });

  it('refuses with 409 gate.answer-stale an openedAt that is not the open gate\'s, and takes the one that is (T6-4)', async () => {
    const r = rig();
    await waiting(r);
    const opened = (await r.runs.load('run-1'))!.gates[0]!.openedAt!;
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok', openedAt: '2026-12-11T09:00:00.000Z' }))).toMatchObject({ status: 409, error: 'gate.answer-stale' });
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok', openedAt: 7 }))).toMatchObject({ status: 400, error: 'request.bad-body' });
    expect(sent(r.sfnMock)).toHaveLength(0);
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok', openedAt: opened })).status).toBe(202);
    expect(sent(r.sfnMock)).toHaveLength(1);
  });

  it('validates against the stored run before sending: unknown run 404, gate not open 409, no reason 422, no caller 403, bad body 400', async () => {
    const r = rig();
    await waiting(r);
    expect(parse(await r.post('nope', 'draft', 'approval', { answer: 'approve', reason: 'ok' }))).toMatchObject({ status: 404, error: 'run.unknown' });
    expect(parse(await r.post('run-1', 'review', 'signoff', { answer: 'yes', reason: 'ok' }))).toMatchObject({ status: 409, error: 'gate.closed' });
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: '  ' }))).toMatchObject({ status: 422, error: 'gate.reason-missing' });
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok' }, null))).toMatchObject({ status: 403, error: 'gate.approver-missing' });
    expect(parse(await r.post('run-1', 'draft', 'approval', 'not json'))).toMatchObject({ status: 400, error: 'request.bad-body' });
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 3, reason: 'ok' }))).toMatchObject({ status: 400, error: 'request.bad-body' });
    await r.save({ ...waitingRun('run-1', []), status: 'stopped', stopReason: 'gate.expired' });
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok' }))).toMatchObject({ status: 409, error: 'gate.closed' });
    expect(sent(r.sfnMock)).toHaveLength(0);
  });

  it('two answers at once: Step Functions takes the token once, the other answer is 409 and nothing is sent twice', async () => {
    const r = rig();
    await waiting(r);
    let taken = false;
    r.sfnMock.on(SendTaskSuccessCommand).callsFake(async () => {
      await new Promise((ok) => setTimeout(ok, 5));
      if (taken) throw new InvalidToken({ message: 'Invalid Token', $metadata: {} });
      taken = true;
      return {};
    });
    const res = await Promise.all([
      r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'first' }),
      r.post('run-1', 'draft', 'approval', { answer: 'reject', reason: 'second' }),
    ]);
    expect(res.map((x) => x.statusCode).sort()).toEqual([202, 409]);
    expect(r.table.items.has(gateTokenKey('run-1', 'draft', 'approval'))).toBe(false);
  });

  it('refuses a run id that is not one, and an answer too large to send, before reading anything', async () => {
    const r = rig();
    await waiting(r);
    for (const run of ['..', 'a/b', 'x'.repeat(200)]) {
      expect(parse(await r.post(run, 'draft', 'approval', { answer: 'approve', reason: 'ok' })), run).toMatchObject({ status: 400, error: 'request.bad-path' });
    }
    expect(parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'x'.repeat(40 * 1024) }))).toMatchObject({ status: 413, error: 'request.too-large' });
    expect(sent(r.sfnMock)).toHaveLength(0);
  });

  it('a send that fails for another reason is a 503 with the error shape, and the token is kept', async () => {
    const r = rig();
    await waiting(r);
    r.sfnMock.on(SendTaskSuccessCommand).rejects(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: {} }));
    const res = parse(await r.post('run-1', 'draft', 'approval', { answer: 'approve', reason: 'ok' }));
    expect(res).toEqual({ status: 503, error: 'gate.send-failed', message: expect.any(String) });
    expect(r.table.items.has(gateTokenKey('run-1', 'draft', 'approval'))).toBe(true);
  });

  it('never logs the token, the answer or the reason', async () => {
    const r = rig();
    await waiting(r);
    await r.post('run-1', 'draft', 'approval', { answer: 'approve, secret plan', reason: 'private reason' });
    expect(r.l.lines.length).toBeGreaterThan(0);
    expect(r.l.text()).not.toContain('tok-1');
    expect(r.l.text()).not.toContain('secret plan');
    expect(r.l.text()).not.toContain('private reason');
  });

  it('reads its tables and buckets from the environment', () => {
    expect(() => answerGateDepsFromEnv({ AWS_REGION: 'test-region-1' })).toThrow(/^config\.missing: /);
  });
});
