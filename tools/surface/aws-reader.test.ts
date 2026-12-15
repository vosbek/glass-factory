import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeploymentApi } from './aws-api.ts';
import { AwsReader } from './aws-reader.ts';
import { fakeDeployment, fakeEvent, fakeState, TEST_CREDENTIALS } from './fixtures/fake-deployment.ts';
import type { FakeDeployment } from './fixtures/fake-deployment.ts';

const RUN_A = '0e1c6a52-1111-5aaa-8aaa-000000000001';
const RUN_B = '0e1c6a52-1111-5aaa-8aaa-000000000002';
const RUN_C = '0e1c6a52-1111-5aaa-8aaa-000000000003';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let fake: FakeDeployment | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
  vi.restoreAllMocks();
});

async function setup() {
  fake = await fakeDeployment();
  const api = new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS });
  return { fake, api, reader: new AwsReader(api) };
}

describe('AwsReader', () => {
  it('lists every page of GET /runs, sorted, and reads a run\'s events page by page and its state', async () => {
    const { fake, reader } = await setup();
    fake.page = 2;
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'completed', { seq: 3 }), events: [1, 2, 3].map((s) => fakeEvent(RUN_A, s)), files: {} });
    fake.runs.set(RUN_B, { state: fakeState(RUN_B, 'running', { seq: 1 }), events: [fakeEvent(RUN_B, 1)], files: {} });
    fake.runs.set(RUN_C, { state: null, events: [], files: {} });
    expect(await reader.list()).toEqual([RUN_A, RUN_B, RUN_C]);
    expect((await reader.events(RUN_A)).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await reader.events(RUN_A, 2)).map((e) => e.seq)).toEqual([2, 3]);
    expect((await reader.state(RUN_A))?.status).toBe('completed');
    expect(await reader.state(RUN_C)).toBeNull();
    // the events were asked for after the last seq held, never with a `from` the API does not take
    const eventReads = fake.seen.filter((s) => s.url.startsWith(`/runs/${RUN_A}/events`)).map((s) => s.url);
    expect(eventReads).toEqual([`/runs/${RUN_A}/events?after=0`, `/runs/${RUN_A}/events?after=2`]);
  });

  it('signs every request in its headers and never puts a credential in a URL', async () => {
    const { fake, reader } = await setup();
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'running'), events: [fakeEvent(RUN_A, 1)], files: { 'city.png': { bytes: PNG, contentType: 'image/png' } } });
    await reader.list();
    await reader.events(RUN_A);
    await reader.file(RUN_A, 'city.png');
    expect(fake.seen.length).toBeGreaterThan(2);
    for (const s of fake.seen) {
      expect(String(s.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=TESTKEYIDINVENTED0001\/\d{8}\/eu-west-1\/execute-api\/aws4_request/);
      expect(s.headers['x-amz-security-token']).toBe(TEST_CREDENTIALS.sessionToken);
      expect(s.url).not.toMatch(/X-Amz-|TESTKEYID|invented-secret|invented-session/i);
    }
  });

  it('keeps the last state and events when a read fails, and never makes a run end for it', async () => {
    const { fake, reader } = await setup();
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'waiting', { seq: 2 }), events: [fakeEvent(RUN_A, 1), fakeEvent(RUN_A, 2)], files: {} });
    await reader.refreshRun(RUN_A);
    fake.runs.get(RUN_A)!.state = fakeState(RUN_A, 'completed', { seq: 2 });
    fake.override = () => ({ status: 503, body: { error: 'service.unavailable', message: 'down' } });
    await expect(reader.refreshRun(RUN_A)).rejects.toThrow(/deployment/i);
    expect((await reader.state(RUN_A))?.status).toBe('waiting');
    expect((await reader.events(RUN_A)).map((e) => e.seq)).toEqual([1, 2]);
    fake.override = () => 'drop';
    await expect(reader.refreshRun(RUN_A)).rejects.toThrow(/deployment/i);
    expect((await reader.state(RUN_A))?.status).toBe('waiting');
    expect(reader.open()).toContain(RUN_A);
  });

  it('a run the launcher started is known before the list is read again', async () => {
    const { fake, reader } = await setup();
    expect(await reader.list()).toEqual([]);
    fake.runs.set(RUN_B, { state: null, events: [], files: {} });
    reader.note(RUN_B);
    expect(await reader.list()).toEqual([RUN_B]);
  });

  it('serves a run file\'s bytes with the type its name gives, null for a missing one, and refuses a name that is not a run file', async () => {
    const { fake, reader } = await setup();
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'completed'), events: [], files: { 'city.png': { bytes: PNG, contentType: 'image/png' } } });
    const got = await reader.file(RUN_A, 'city.png');
    expect(got?.contentType).toBe('image/png');
    expect(Buffer.compare(got!.bytes, PNG)).toBe(0);
    expect(await reader.file(RUN_A, 'other.png')).toBeNull();
    const before = fake.seen.length;
    expect(await reader.file(RUN_A, '../x.png')).toBeNull();
    expect(await reader.file('../etc', 'city.png')).toBeNull();
    expect(fake.seen.length).toBe(before);
  });

  it('refuses a file the deployment serves as another type than its name says', async () => {
    const { fake, reader } = await setup();
    fake.runs.set(RUN_A, { state: fakeState(RUN_A, 'completed'), events: [], files: { 'city.png': { bytes: Buffer.from('<script>'), contentType: 'text/html; charset=utf-8' } } });
    await expect(reader.file(RUN_A, 'city.png')).rejects.toThrow();
  });
});
