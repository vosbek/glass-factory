import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeploymentApi } from './aws-api.ts';
import { AwsReader } from './aws-reader.ts';
import { AwsTailer, DEPLOYMENT_NOTICES } from './aws-tailer.ts';
import type { DeploymentNotice } from './aws-tailer.ts';
import { fakeDeployment, fakeEvent, fakeState, TEST_CREDENTIALS } from './fixtures/fake-deployment.ts';
import type { FakeDeployment } from './fixtures/fake-deployment.ts';

const RUN_A = '0e1c6a52-2222-5aaa-8aaa-000000000001';
const RUN_B = '0e1c6a52-2222-5aaa-8aaa-000000000002';

let fake: FakeDeployment | null = null;
let tailer: AwsTailer | null = null;
afterEach(async () => {
  await tailer?.stop();
  tailer = null;
  await fake?.close();
  fake = null;
  vi.restoreAllMocks();
});

async function setup() {
  fake = await fakeDeployment();
  const api = new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS });
  const reader = new AwsReader(api);
  let clock = 0;
  const t = new AwsTailer(reader, { runMs: 60_000, listMs: 30_000, now: () => clock });
  tailer = t;
  const seen: string[] = [];
  const notices: DeploymentNotice[] = [];
  t.on((e) => seen.push(`${e.run}#${e.seq}`));
  t.onNotice((n) => notices.push(n));
  return { fake, reader, t, seen, notices, advance: (ms: number) => void (clock += ms) };
}

describe('AwsTailer', () => {
  it('pushes only events new since it started, in seq order, once each', async () => {
    const { fake, t, seen } = await setup();
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'running', { seq: 1 }), events: [fakeEvent(RUN_A, 1)], files: {} });
    await t.tick(); // primes: what is there is not news
    expect(seen).toEqual([]);
    fake.runs.get(RUN_A)!.events.push(fakeEvent(RUN_A, 2), fakeEvent(RUN_A, 3));
    await t.tick();
    await t.tick();
    expect(seen).toEqual([`${RUN_A}#2`, `${RUN_A}#3`]);
  });

  it('reads the list again only every list interval, and pushes every event of a run that appears later', async () => {
    const { fake, t, seen, advance } = await setup();
    await t.tick();
    fake.runs.set(RUN_B, { state: fakeState(RUN_B, 'completed', { seq: 2 }), events: [fakeEvent(RUN_B, 1), fakeEvent(RUN_B, 2, 'run.completed')], files: {} });
    await t.tick();
    expect(seen).toEqual([]);
    const lists = () => fake.seen.filter((s) => s.url.startsWith('/runs?') || s.url === '/runs').length;
    expect(lists()).toBe(1);
    advance(30_000);
    await t.tick();
    expect(lists()).toBe(2);
    expect(seen).toEqual([`${RUN_B}#1`, `${RUN_B}#2`]);
  });

  it('stops reading a run once it has ended and every event of it is in', async () => {
    const { fake, t } = await setup();
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'running', { seq: 1 }), events: [fakeEvent(RUN_A, 1)], files: {} });
    await t.tick();
    const run = fake.runs.get(RUN_A)!;
    run.state = fakeState(RUN_A, 'completed', { seq: 2 });
    await t.tick(); // the state says ended, the last event is not in yet: read again
    run.events.push(fakeEvent(RUN_A, 2, 'run.completed'));
    await t.tick();
    const reads = () => fake.seen.filter((s) => s.url.startsWith(`/runs/${RUN_A}`)).length;
    const before = reads();
    await t.tick();
    expect(reads()).toBe(before);
  });

  it('on a 5xx or a dropped connection keeps the last state, says it cannot reach the deployment once, and says so again on recovery', async () => {
    const { fake, reader, t, seen, notices } = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'waiting', { seq: 1 }), events: [fakeEvent(RUN_A, 1)], files: {} });
    await t.tick();
    fake.runs.get(RUN_A)!.state = fakeState(RUN_A, 'stopped', { seq: 1 });
    fake.override = () => ({ status: 502, body: { message: 'Bad Gateway' } });
    await t.tick();
    fake.override = () => 'drop';
    await t.tick();
    expect(notices).toEqual([{ kind: 'deployment.unreachable', reachable: false, message: DEPLOYMENT_NOTICES.unreachable }]);
    expect(DEPLOYMENT_NOTICES.unreachable).toBe("Can't reach the deployment. Retrying.");
    // the room keeps the run as it last saw it: never ended because a read failed
    expect((await reader.state(RUN_A))?.status).toBe('waiting');
    expect(seen).toEqual([]);
    fake.override = null;
    fake.runs.get(RUN_A)!.events.push(fakeEvent(RUN_A, 2, 'run.stopped'));
    fake.runs.get(RUN_A)!.state = fakeState(RUN_A, 'stopped', { seq: 2 });
    await t.tick();
    await t.tick();
    expect(notices.map((n) => n.kind)).toEqual(['deployment.unreachable', 'deployment.reachable']);
    expect(seen).toEqual([`${RUN_A}#2`]);
    expect((await reader.state(RUN_A))?.status).toBe('stopped');
    // what was logged names no header and no credential
    const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls, ...error.mock.calls]);
    expect(logged).not.toMatch(/authorization|x-amz|TESTKEYID|invented-secret|invented-session|signature/i);
  });

  it('reads nothing once stopped, so a server closing never waits on the deployment', async () => {
    const { fake, t } = await setup();
    await t.tick();
    const before = fake.seen.length;
    await t.stop();
    await t.tick();
    expect(fake.seen.length).toBe(before);
  });

  it('a deployment unreachable at start is primed once it answers, so what was there is still not news', async () => {
    const { fake, t, seen, notices } = await setup();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'running', { seq: 2 }), events: [fakeEvent(RUN_A, 1), fakeEvent(RUN_A, 2)], files: {} });
    fake.override = () => 'drop';
    await t.tick();
    fake.override = null;
    await t.tick();
    expect(seen).toEqual([]);
    expect(notices.map((n) => n.kind)).toEqual(['deployment.unreachable', 'deployment.reachable']);
  });
});
