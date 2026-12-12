import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { StepFailed } from '@glass-factory/runtime';
import type { StepRequest, StepResponse } from '@glass-factory/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, HOST, OpRefused, PORT, runnerOps } from '../src/index.ts';
import type { HostHandlers } from '../src/index.ts';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function serve(h: HostHandlers): Promise<string> {
  const s = createServer(h);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const post = (url: string, body: unknown) =>
  fetch(`${url}/invocations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('createServer', () => {
  it('listens on 0.0.0.0:8080 by contract', () => {
    expect([HOST, PORT]).toEqual(['0.0.0.0', 8080]);
  });

  it('/ping reports Healthy, or HealthyBusy while the host works, with the time the status last changed', async () => {
    let busy = false;
    let now = 1_000_000;
    const url = await serve({ busy: () => busy, ops: {}, clock: () => new Date(now) });
    expect(await (await fetch(`${url}/ping`)).json()).toEqual({ status: 'Healthy', time_of_last_update: 1000 });
    busy = true;
    now = 5_000_000;
    expect(await (await fetch(`${url}/ping`)).json()).toEqual({ status: 'HealthyBusy', time_of_last_update: 5000 });
    now = 9_000_000;
    expect(await (await fetch(`${url}/ping`)).json()).toEqual({ status: 'HealthyBusy', time_of_last_update: 5000 });
  });

  it('dispatches POST /invocations on body.op and answers with the op\'s JSON', async () => {
    const seen: unknown[] = [];
    const url = await serve({ busy: () => false, ops: { 'driver.start': async (b) => (seen.push(b), { accepted: true }) } });
    const res = await post(url, { op: 'driver.start', run: 'r-1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: true });
    expect(seen).toEqual([{ op: 'driver.start', run: 'r-1' }]);
  });

  it('refuses an unknown op, a body that is not a JSON object, a refused op, and an unknown path; a failed op is a 500', async () => {
    const url = await serve({
      busy: () => false,
      ops: {
        'bad.input': async () => { throw new OpRefused('op.bad-body', 'driver.start needs "taskToken"'); },
        'broken': async () => { throw new Error('the store is down'); },
      },
    });
    const cases: Array<[unknown, number, string]> = [
      [{ op: 'nope' }, 400, 'op.unknown'], [{ op: 'toString' }, 400, 'op.unknown'], ['{not json', 400, 'request.invalid'],
      [[1, 2], 400, 'request.invalid'], [{ op: 'bad.input' }, 400, 'op.bad-body'], [{ op: 'broken' }, 500, 'host.error'],
    ];
    for (const [body, status, error] of cases) {
      const res = await post(url, body);
      expect(res.status, String(error)).toBe(status);
      expect((await res.json()) as { error: string }, String(error)).toMatchObject({ error });
    }
    expect((await fetch(`${url}/elsewhere`)).status).toBe(404);
    expect((await fetch(`${url}/invocations`)).status).toBe(404);
  });

  it('refuses a body over the size limit with 413', async () => {
    const url = await serve({ busy: () => false, ops: { x: async () => ({}) }, maxBodyBytes: 64 });
    const res = await post(url, { op: 'x', pad: 'y'.repeat(200) });
    expect(res.status).toBe(413);
  });
});

describe('runnerOps', () => {
  const req = { op: 'session.step', run: 'r', worker: 'w', session: 's', spec: {}, input: { kind: 'message', text: 'hi', tools: [] } } as unknown as StepRequest;
  const done: StepResponse = { kind: 'turn-end', outcome: { text: 'ok', toolCalls: 0, usage: { usd: 0, inputTokens: 0, outputTokens: 0 }, final: null }, state: { id: 's', worker: 'w', harnessType: 't', data: null }, events: [] };

  it('session.step runs the step synchronously and answers with its response', async () => {
    const url = await serve({ busy: () => false, ops: runnerOps(async () => ({ handle: async () => done })) });
    expect(await (await post(url, req)).json()).toEqual(done);
  });

  it('a failed step is a step-error body with its events, never a bare 500', async () => {
    const events = [{ kind: 'tool.result', source: 'runtime', component: 'hooks.tap', payload: { name: 'bash' } }];
    const failing = runnerOps(async () => ({ handle: async () => { throw new StepFailed('harness.step-timeout: quiet', events as never); } }));
    const url = await serve({ busy: () => false, ops: failing });
    const res = await post(url, req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'step-error', message: 'harness.step-timeout: quiet', events });
    // So is a step whose host cannot be found (its run's tree could not be read).
    const lost = runnerOps(async () => { throw new Error('step.no-run: run "r" is not stored'); });
    const url2 = await serve({ busy: () => false, ops: lost });
    expect(await (await post(url2, req)).json()).toEqual({ kind: 'step-error', message: 'step.no-run: run "r" is not stored', events: [] });
  });
});
