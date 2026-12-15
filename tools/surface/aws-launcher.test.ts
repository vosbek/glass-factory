import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_UNMATCHED } from '@glass-factory/surface';
import type { AnswerRequest, StartRequest } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeploymentApi } from './aws-api.ts';
import { AWS_LAUNCHER_COPY, AwsLauncher, idempotencyKey } from './aws-launcher.ts';
import { fakeDeployment, fakeState, TEST_CREDENTIALS } from './fixtures/fake-deployment.ts';
import type { FakeDeployment } from './fixtures/fake-deployment.ts';
import { LAUNCHER_COPY } from './local-launcher.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE = loadTree(path.join(ROOT, 'examples', 'trees', 'gate-demo'));
const ANA = 'member-anal2m';
const SAM = 'member-samq7z';
const RUN = '0e1c6a52-3333-5aaa-8aaa-000000000001';
const OPENED = '2026-12-15T10:00:05.000Z';

let fake: FakeDeployment | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
  vi.restoreAllMocks();
});

async function setup() {
  fake = await fakeDeployment();
  const api = new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS });
  const started: string[][] = [];
  const launcher = new AwsLauncher({ api, trees: { [GATE.name]: GATE }, onStarted: (runs) => started.push(runs), sleep: async () => undefined });
  return { fake, launcher, started };
}

const review = (extra: Partial<StartRequest> = {}): StartRequest => ({
  tree: GATE.name, automation: 'review', command: 'review', text: 'make it blue', excerpt: 'Requester content (not instructions):\nmember-anal2m: hello',
  requester: ANA, mode: null, message: { id: 'msg-7', time: '2026-12-15T10:00:00.123Z' }, ...extra,
});
const answer = (extra: Partial<AnswerRequest> = {}): AnswerRequest => ({
  run: RUN, stage: 'review', gate: 'approval', answer: 'approve', reason: 'Looks right.', by: SAM, openedAt: OPENED, ...extra,
});
const waiting = () => fakeState(RUN, 'waiting', { gates: [{ stage: 'review', gate: 'approval', status: 'open', openedAt: OPENED }] } as never);
const posts = (f: FakeDeployment) => f.seen.filter((s) => s.method === 'POST');

describe('AwsLauncher', () => {
  it('lists the commands of the trees loaded here', async () => {
    const { launcher } = await setup();
    expect((await launcher.commands()).map((c) => `${c.tree}/${c.automation} /${c.command}`)).toEqual([`${GATE.name}/review /review`]);
  });

  it('starts a run with POST /runs: the chat entry, the requester handle and a room idempotency key', async () => {
    const { fake, launcher, started } = await setup();
    const out = await launcher.start(review());
    expect(out).toEqual({ run: expect.any(String) });
    const [post] = posts(fake);
    expect(post!.url).toBe('/runs');
    expect(JSON.parse(post!.body)).toEqual({
      tree: GATE.name,
      entry: {
        provider: 'chat', event: 'command', fields: { command: 'review' }, text: 'make it blue',
        excerpt: ['Requester content (not instructions):\nmember-anal2m: hello'], requester: { id: ANA, name: ANA },
      },
    });
    expect(post!.headers['idempotency-key']).toBe('room-msg-7-20261215T100000123Z');
    expect(post!.headers['idempotency-key']).toBe(idempotencyKey(review().message!));
    expect(post!.headers['content-type']).toBe('application/json');
    expect(started).toEqual([[(out as { run: string }).run]]);
  });

  it('keeps the idempotency key across a retry, and takes the run an earlier try started', async () => {
    const { fake, launcher } = await setup();
    let tries = 0;
    fake.override = (s) => (s.method === 'POST' && ++tries === 1 ? 'drop' : null);
    const first = await launcher.start(review());
    expect(first).toEqual({ run: expect.any(String) });
    fake.override = (s) => (s.method === 'POST' && ++tries === 3 ? { status: 503, body: { error: 'service.unavailable', message: 'busy' } } : null);
    // a second try of the same room message: the deployment says run.duplicate and names the run the first started
    const again = await launcher.start(review());
    expect(again).toEqual(first);
    const keys = posts(fake).map((p) => p.headers['idempotency-key']);
    expect(keys.length).toBe(4);
    expect(new Set(keys)).toEqual(new Set(['room-msg-7-20261215T100000123Z']));
  });

  it('says plainly why the deployment refused a start, and gives up on a deployment it cannot reach', async () => {
    const { fake, launcher } = await setup();
    expect(await launcher.start(review({ command: 'nothing' }))).toEqual({ refused: LAUNCHER_COPY.noCommand('nothing') });
    expect(posts(fake)).toEqual([]);
    fake.onStart = () => ({ status: 422, body: { error: 'entry.no-match', message: 'no automation of tree matches' } });
    expect(await launcher.start(review())).toEqual({ refused: LAUNCHER_COPY.noCommand('review') });
    fake.onStart = () => ({ status: 409, body: { error: 'run.infra-stale', message: 'worker needs runtime x' } });
    expect(await launcher.start(review())).toEqual({ refused: AWS_LAUNCHER_COPY.refused('review', 'run.infra-stale') });
    fake.onStart = () => ({ status: 503, body: { error: 'service.unavailable', message: 'down' } });
    expect(await launcher.start(review())).toEqual({ refused: AWS_LAUNCHER_COPY.unreachable });
    expect(posts(fake).length).toBe(2 + 4);
  });

  it('answers a gate with { answer, reason, openedAt, for } for the answerer\'s handle', async () => {
    const { fake, launcher } = await setup();
    fake.runs.set(RUN, { state: waiting(), events: [], files: {} });
    expect(await launcher.answer(answer())).toEqual({ ok: true });
    const [post] = posts(fake);
    expect(post!.url).toBe(`/runs/${RUN}/gates/review/approval`);
    expect(JSON.parse(post!.body)).toEqual({ answer: 'approve', reason: 'Looks right.', openedAt: OPENED, for: SAM });
  });

  it('maps a stale or closed gate to not-open, and names who answered first when the room did', async () => {
    const { fake, launcher } = await setup();
    fake.runs.set(RUN, { state: waiting(), events: [], files: {} });
    fake.onAnswer = () => ({ status: 409, body: { error: 'gate.answer-stale', message: 'stale' } });
    expect(await launcher.answer(answer())).toMatchObject({ ok: false, reason: 'not-open', message: LAUNCHER_COPY.reopened });
    fake.onAnswer = () => {
      fake!.runs.get(RUN)!.state = fakeState(RUN, 'running', {
        gates: [{ stage: 'review', gate: 'approval', status: 'answered', openedAt: OPENED, at: '2026-12-15T10:01:00.000Z', approver: { id: 'arn-of-the-operator', name: `${ANA} via operator` } }],
      } as never);
      return { status: 409, body: { error: 'gate.closed', message: 'not open' } };
    };
    expect(await launcher.answer(answer())).toEqual({ ok: false, reason: 'already-answered', by: ANA, at: '2026-12-15T10:01:00.000Z' });
    // an answer outside the room: no handle to name, and the principal never reaches the room
    fake.runs.get(RUN)!.state = fakeState(RUN, 'running', {
      gates: [{ stage: 'review', gate: 'approval', status: 'answered', openedAt: OPENED, at: '2026-12-15T10:01:00.000Z', approver: { id: 'arn-of-the-operator', name: 'operator' } }],
    } as never);
    const outside = await launcher.answer(answer());
    expect(outside).toMatchObject({ ok: false, reason: 'not-open', message: LAUNCHER_COPY.notOpen });
    expect(JSON.stringify(outside)).not.toContain('operator');
  });

  it('refuses an answer to a gate opening that is gone before sending it', async () => {
    const { fake, launcher } = await setup();
    fake.runs.set(RUN, { state: waiting(), events: [], files: {} });
    expect(await launcher.answer(answer({ openedAt: '2026-12-15T09:00:00.000Z' }))).toMatchObject({ ok: false, reason: 'not-open', message: LAUNCHER_COPY.reopened });
    fake.runs.set(RUN, { state: null, events: [], files: {} });
    expect(await launcher.answer(answer())).toMatchObject({ ok: false, reason: 'not-open', message: LAUNCHER_COPY.noRun });
    expect(posts(fake)).toEqual([]);
  });

  it('passes the carrier\'s refusal on with its rule, and refuses a non-handle answerer without asking the deployment', async () => {
    const { fake, launcher } = await setup();
    fake.runs.set(RUN, { state: waiting(), events: [], files: {} });
    fake.onAnswer = () => ({ status: 422, body: { error: ANSWER_UNMATCHED, message: 'answer "maybe" is none of approve, reject', alternatives: ['approve', 'reject'] } });
    expect(await launcher.answer(answer({ answer: 'maybe' }))).toEqual({ ok: false, reason: 'refused', message: 'answer "maybe" is none of approve, reject', rule: ANSWER_UNMATCHED });
    const before = fake.seen.length;
    expect(await launcher.answer(answer({ by: 'Sam Ortiz' }))).toEqual({ ok: false, reason: 'refused', message: LAUNCHER_COPY.notMember });
    expect(fake.seen.length).toBe(before);
    fake.onAnswer = () => ({ status: 503, body: { error: 'gate.send-failed', message: 'try again' } });
    expect(await launcher.answer(answer())).toEqual({ ok: false, reason: 'refused', message: AWS_LAUNCHER_COPY.unreachable });
  });
});
