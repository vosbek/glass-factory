import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../gf.ts';
import '../commands.ts';
import { POLL_MS, runSmoke, TIMEOUT_MS } from './smoke.ts';
import type { SmokeDeps } from './smoke.ts';

const API = 'https://abc123.execute-api.us-east-1.amazonaws.com/';
const CREDS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'invented-secret-key', sessionToken: 'invented-session-token' };

interface Call { method: string; url: string; headers: Record<string, string>; body?: string }
type Answer = { status: number; body: unknown };
type Route = (call: Call) => Answer;

/** A fake transport: each call is recorded, then answered by `route`. The clock moves only when the smoke sleeps. */
function harness(route: Route, opts: { local?: SmokeDeps['local'] } = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const profiles: (string | undefined)[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const deps: SmokeDeps = {
    fetch: async (url, init) => {
      const call: Call = { method: init.method, url, headers: { ...init.headers }, ...(init.body !== undefined ? { body: init.body } : {}) };
      calls.push(call);
      const a = route(call);
      return { status: a.status, text: async () => JSON.stringify(a.body) };
    },
    credentials: (profile) => {
      profiles.push(profile);
      return async () => CREDS;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    out: (line) => out.push(line),
    env: {},
    ...(opts.local !== undefined ? { local: opts.local } : {}),
  };
  return { deps, calls, out, profiles, sleeps, text: () => out.join('\n') };
}

const ev = (seq: number, kind: string) => ({ schemaVersion: 1, run: 'r-1', seq, kind, payload: {} });

/** A run that reports `statuses` in turn on GET /runs/r-1 (404 for `unknown`), and the events in `events` by seq. */
function runRoute(statuses: Array<string | { status: string; [k: string]: unknown }>, events: Array<{ seq: number; kind: string }>, extra: Route = () => ({ status: 404, body: { error: 'request.not-found', message: 'no route' } })): Route {
  let i = 0;
  return (c) => {
    const u = new URL(c.url);
    if (c.method === 'POST' && u.pathname === '/runs') return { status: 202, body: { run: 'r-1', status: 'running', runs: ['r-1'] } };
    if (c.method === 'GET' && u.pathname === '/runs/r-1/events') {
      const after = Number(u.searchParams.get('after') ?? '0');
      return { status: 200, body: { events: events.filter((e) => e.seq > after).map((e) => ev(e.seq, e.kind)), next: null } };
    }
    if (c.method === 'GET' && u.pathname === '/runs/r-1') {
      const s = statuses[Math.min(i++, statuses.length - 1)]!;
      if (s === 'unknown') return { status: 404, body: { error: 'run.unknown', message: 'there is no run "r-1"' } };
      const st = typeof s === 'string' ? { status: s } : s;
      return { status: 200, body: { id: 'r-1', tree: 'minimal', gates: [], ...st } };
    }
    return extra(c);
  };
}

const ARGS = ['--api', API, '--tree', 'minimal'];

afterEach(() => vi.restoreAllMocks());

describe('gf smoke', () => {
  it('is a gf command: with no arguments it prints its usage and exits 2', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['smoke'])).toBe(2);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('usage: gf smoke --api <url> --tree <name>');
  });

  it('exits 0 on completed', async () => {
    const h = harness(runRoute(['unknown', 'running', 'completed'], [{ seq: 1, kind: 'run.started' }, { seq: 2, kind: 'turn' }, { seq: 3, kind: 'run.completed' }]));
    expect(await runSmoke(ARGS, h.deps)).toBe(0);
    const post = h.calls.find((c) => c.method === 'POST')!;
    expect(new URL(post.url).pathname).toBe('/runs');
    expect(JSON.parse(post.body!)).toMatchObject({ tree: 'minimal', entry: { provider: 'chat', event: 'command', fields: { command: 'ask' } } });
    expect(post.headers['idempotency-key']).toMatch(/^smoke-[0-9a-f-]{36}$/);
    // Each kind once, in seq order, then the end.
    const kinds = h.out.filter((l) => l.startsWith('event ')).map((l) => l.split(' ')[2]);
    expect(kinds).toEqual(['run.started', 'turn', 'run.completed']);
    expect(h.text()).toContain('run r-1: completed');
    expect(h.sleeps.every((ms) => ms === POLL_MS)).toBe(true);
  });

  it('exits 1 on stopped, with the stop reason', async () => {
    const h = harness(runRoute(['running', { status: 'stopped', stopReason: 'cap.run' }], [{ seq: 1, kind: 'run.started' }, { seq: 2, kind: 'run.stopped' }]));
    expect(await runSmoke(ARGS, h.deps)).toBe(1);
    expect(h.text()).toContain('run r-1: stopped (cap.run)');
  });

  it('exits 3 on timeout with the last event kind printed', async () => {
    const h = harness(runRoute(['running'], [{ seq: 1, kind: 'run.started' }, { seq: 2, kind: 'session.started' }, { seq: 3, kind: 'turn' }]));
    expect(await runSmoke(ARGS, h.deps)).toBe(3);
    const last = h.out.at(-1)!;
    expect(last).toContain('r-1');
    expect(last).toContain('15 minutes');
    expect(last).toContain('last event: turn');
    // It polled every 5 seconds until 15 minutes had passed, and no longer.
    expect(h.sleeps.every((ms) => ms === POLL_MS)).toBe(true);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(TIMEOUT_MS);
  });

  it('signs every request', async () => {
    const h = harness(runRoute(['running', 'completed'], [{ seq: 1, kind: 'run.started' }]));
    expect(await runSmoke(ARGS, h.deps)).toBe(0);
    expect(h.calls.length).toBeGreaterThanOrEqual(4);
    for (const c of h.calls) {
      expect(c.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/execute-api\/aws4_request, SignedHeaders=[a-z0-9;-]*host[a-z0-9;-]*, Signature=[0-9a-f]{64}$/);
      expect(c.headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
      expect(c.headers['x-amz-security-token']).toBe(CREDS.sessionToken);
    }
    // The query string is signed with the path: the events read carries `after`.
    expect(h.calls.some((c) => new URL(c.url).search === '?after=0')).toBe(true);
  });

  it('takes --profile and --region, and otherwise the region of the API host', async () => {
    const a = harness(runRoute(['completed'], []));
    expect(await runSmoke([...ARGS, '--profile', 'sandbox'], a.deps)).toBe(0);
    expect(a.profiles).toEqual(['sandbox']);
    expect(a.calls[0]!.headers.authorization).toContain('/us-east-1/execute-api/');

    const b = harness(runRoute(['completed'], []));
    expect(await runSmoke([...ARGS, '--region', 'eu-west-1'], b.deps)).toBe(0);
    expect(b.profiles).toEqual([undefined]);
    expect(b.calls[0]!.headers.authorization).toContain('/eu-west-1/execute-api/');
  });

  it('prints nothing secret', async () => {
    const h = harness(runRoute(['running', 'completed'], [{ seq: 1, kind: 'run.started' }]));
    await runSmoke(ARGS, h.deps);
    const all = h.text();
    for (const secret of [CREDS.secretAccessKey, CREDS.sessionToken, 'AWS4-HMAC-SHA256', 'Signature=']) expect(all).not.toContain(secret);
  });

  it('with --answer, answers each open gate once, signed, and goes on', async () => {
    const waiting = { status: 'waiting', gates: [{ stage: 'draft', gate: 'approval', status: 'open', openedAt: '2026-12-12T00:00:00Z' }] };
    const answers: Call[] = [];
    const h = harness(runRoute(['running', waiting, waiting, 'completed'], [{ seq: 1, kind: 'gate.opened' }], (c) => {
      if (c.method === 'POST' && new URL(c.url).pathname === '/runs/r-1/gates/draft/approval') {
        answers.push(c);
        return { status: 202, body: { run: 'r-1' } };
      }
      return { status: 404, body: { error: 'request.not-found', message: 'no route' } };
    }));
    expect(await runSmoke([...ARGS, '--answer', 'approve'], h.deps)).toBe(0);
    expect(answers).toHaveLength(1);
    expect(JSON.parse(answers[0]!.body!)).toEqual({ answer: 'approve', reason: 'gf smoke' });
    expect(answers[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(h.text()).toContain('answered draft/approval: approve');
  });

  it('exits 1 when the API refuses the run, naming the rule', async () => {
    const h = harness(() => ({ status: 403, body: { message: 'Forbidden' } }));
    expect(await runSmoke(ARGS, h.deps)).toBe(1);
    expect(h.text()).toContain('POST /runs answered 403');
    const g = harness((c) => (c.method === 'POST' ? { status: 409, body: { error: 'run.infra-stale', message: 'worker "foreman" needs runtime "x"' } } : { status: 500, body: {} }));
    expect(await runSmoke(ARGS, g.deps)).toBe(1);
    expect(g.text()).toContain('run.infra-stale');
  });

  it('--run follows a run already started, starting none, and answers its gate', async () => {
    const waiting = { status: 'waiting', gates: [{ stage: 'draft', gate: 'approval', status: 'open', openedAt: '2026-12-12T00:00:00Z' }] };
    const h = harness(runRoute([waiting, 'completed'], [{ seq: 1, kind: 'gate.opened' }], (c) => (
      c.method === 'POST' && new URL(c.url).pathname === '/runs/r-1/gates/draft/approval' ? { status: 202, body: { run: 'r-1' } } : { status: 404, body: { error: 'request.not-found', message: 'no route' } })));
    expect(await runSmoke(['--api', API, '--run', 'r-1', '--answer', 'approve'], h.deps)).toBe(0);
    expect(h.calls.some((c) => c.method === 'POST' && new URL(c.url).pathname === '/runs')).toBe(false);
    expect(h.text()).toContain('answered draft/approval: approve');
    expect(h.text()).toContain('run r-1: completed');
  });

  it('--text-file sends the file as the entry text', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'gf-smoke-'));
    try {
      const file = path.join(dir, 'text.txt');
      writeFileSync(file, 'a'.repeat(240_000));
      const h = harness(runRoute(['completed'], []));
      expect(await runSmoke([...ARGS, '--text-file', file], h.deps)).toBe(0);
      expect(JSON.parse(h.calls.find((c) => c.method === 'POST')!.body!).entry.text).toHaveLength(240_000);
      const missing = harness(runRoute(['completed'], []));
      expect(await runSmoke([...ARGS, '--text-file', path.join(dir, 'none.txt')], missing.deps)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--no-follow starts the run, prints its id and exits 0 without reading it', async () => {
    const h = harness(runRoute(['running'], [{ seq: 1, kind: 'run.started' }]));
    expect(await runSmoke([...ARGS, '--no-follow'], h.deps)).toBe(0);
    expect(h.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(['POST /runs']);
    expect(h.out).toEqual(['started run r-1 (tree minimal)', 'run r-1: started; follow it with gf smoke --api <url> --run r-1']);
    expect(h.sleeps).toEqual([]);
  });

  it('gives every request its own time limit, and a page that moves nothing does not spin', async () => {
    let eventReads = 0;
    const h = harness((c) => {
      const u = new URL(c.url);
      if (c.method === 'POST') return { status: 202, body: { run: 'r-1', status: 'running', runs: ['r-1'] } };
      if (u.pathname === '/runs/r-1/events') {
        eventReads++;
        // A page of items with no usable seq, still pointing further on.
        return { status: 200, body: { events: [{ kind: 'x' }], next: 7 } };
      }
      return { status: 200, body: { status: 'completed', gates: [] } };
    });
    const signals: unknown[] = [];
    const inner = h.deps.fetch;
    h.deps.fetch = async (url, init) => {
      signals.push(init.signal);
      return inner(url, init);
    };
    expect(await runSmoke(ARGS, h.deps)).toBe(0);
    expect(signals.every((sig) => sig instanceof AbortSignal)).toBe(true);
    // Each read moves `after` to the page's `next` at least, so the reads end: one page to 7, one more from 7, per poll.
    expect(eventReads).toBeLessThan(10);
    expect(h.calls.filter((c) => c.url.includes('/events')).map((c) => new URL(c.url).searchParams.get('after'))).toContain('7');
  });

  it('retries POST /runs with the same Idempotency-Key after a timeout or a 5xx', async () => {
    let posts = 0;
    const route = runRoute(['completed'], []);
    const h = harness((c) => {
      if (c.method === 'POST' && new URL(c.url).pathname === '/runs' && ++posts === 2) return { status: 503, body: { message: 'Service Unavailable' } };
      return route(c);
    });
    const inner = h.deps.fetch;
    let first = true;
    h.deps.fetch = async (url, init) => {
      if (init.method === 'POST' && first) {
        first = false;
        posts++;
        h.calls.push({ method: init.method, url, headers: { ...init.headers } });
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return inner(url, init);
    };
    expect(await runSmoke(ARGS, h.deps)).toBe(0);
    const keys = h.calls.filter((c) => c.method === 'POST').map((c) => c.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^smoke-/);
    expect(h.text()).toContain('started run r-1 (tree minimal)');
    expect(h.text()).toContain('run r-1: completed');
  });

  it('gives up on POST /runs after 3 retries', async () => {
    const h = harness(() => ({ status: 502, body: { message: 'Bad Gateway' } }));
    expect(await runSmoke(ARGS, h.deps)).toBe(1);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(4);
    expect(h.text()).toContain('POST /runs answered 502');
  });

  it('a 409 run.duplicate on a retry is the run already started, followed when it names the run', async () => {
    let posts = 0;
    const route = runRoute(['completed'], []);
    const h = harness((c) => {
      if (c.method === 'POST' && new URL(c.url).pathname === '/runs') {
        return ++posts === 1
          ? { status: 504, body: { message: 'Gateway Timeout' } }
          : { status: 409, body: { error: 'run.duplicate', message: 'run "r-1" was already started', run: 'r-1', runs: ['r-1'] } };
      }
      return route(c);
    });
    expect(await runSmoke(ARGS, h.deps)).toBe(0);
    expect(h.text()).toContain('started run r-1 (tree minimal)');
    expect(h.text()).toContain('already started by an earlier try');
    expect(h.text()).toContain('run r-1: completed');

    let tries = 0;
    const g = harness((c) => (++tries === 1
      ? { status: 500, body: { message: 'Internal Server Error' } }
      : { status: 409, body: { error: 'run.duplicate', message: 'already started' } }));
    expect(await runSmoke(ARGS, g.deps)).toBe(1);
    expect(g.text()).toContain('no run id');
  });

  it('prints when the run started, from GET /runs/{run} startedAt, once', async () => {
    const st = { status: 'running', startedAt: '2026-12-12T08:00:00.000Z' };
    const h = harness(runRoute([st, st, { ...st, status: 'completed' }], []));
    expect(await runSmoke(ARGS, h.deps)).toBe(0);
    expect(h.out.filter((l) => l.startsWith('run r-1: started at '))).toEqual(['run r-1: started at 2026-12-12T08:00:00.000Z']);
  });

  it('exits 2 on a usage error', async () => {
    for (const args of [
      [],
      ['--tree', 'minimal'],
      ['--api', API],
      ['--api', 'http://abc123.execute-api.us-east-1.amazonaws.com/', '--tree', 'minimal'],
      ['--api', 'https://example.com/', '--tree', 'minimal'],
      ['--api', API, '--tree', 'minimal', '--bogus'],
      ['--api', API, '--tree', 'a/b'],
      ['--api', API, '--tree', 'minimal', '--run', 'r-1'],
      ['--api', API, '--run', 'r 1'],
      ['--api', API, '--tree', 'minimal', '--text', 'x', '--text-file', 'f'],
      ['--api', API, '--run', 'r-1', '--no-follow'],
    ]) {
      const h = harness(() => ({ status: 500, body: {} }));
      expect(await runSmoke(args, h.deps), args.join(' ')).toBe(2);
      expect(h.calls).toHaveLength(0);
    }
  });

  it('--conformance compares GET /conformance with this checkout', async () => {
    const local = () => ({ specCommit: 's'.repeat(40), runtimeCommit: 'r'.repeat(40), deviations: ['D-1', 'L-2'] });
    const same = harness((c) => (new URL(c.url).pathname === '/conformance' ? { status: 200, body: { ...local(), vocabulary: {}, limits: {} } } : { status: 404, body: {} }), { local });
    expect(await runSmoke(['--api', API, '--conformance'], same.deps)).toBe(0);
    expect(same.calls).toHaveLength(1);
    expect(same.calls[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(same.text()).toContain('conformance matches');

    const differs = harness(() => ({ status: 200, body: { ...local(), deviations: ['D-1', 'D-3'], vocabulary: {}, limits: {} } }), { local });
    expect(await runSmoke(['--api', API, '--conformance'], differs.deps)).toBe(1);
    expect(differs.text()).toContain('only deployed: D-3');
    expect(differs.text()).toContain('only here: L-2');
  });
});
