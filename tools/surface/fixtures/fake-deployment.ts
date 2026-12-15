// A fake deployment API on loopback for the surface's AWS adapter tests: the runs API's routes and shapes (runs-api.ts,
// entry.ts, answer-gate.ts) over in-memory runs, with every request recorded and failures injectable. Never AWS.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import { runFileHeaders } from '@glass-factory/runtime';

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeRun {
  state: RunState | null;
  events: RunEvent[];
  files: Record<string, { bytes: Buffer; contentType: string }>;
  /** The summary status `GET /runs` lists (default: the state's, else running). */
  listed?: string;
}

type Override = (req: Seen) => { status: number; body?: unknown } | 'drop' | null;

export interface FakeDeployment {
  url: string;
  runs: Map<string, FakeRun>;
  seen: Seen[];
  /** Answers a request before the routes do: a status and body, `drop` (the connection is cut), or null to go on. */
  override: Override | null;
  /** `POST /runs`: what to answer (default: 202 with a run id made from the key, 409 `run.duplicate` on a repeat). */
  onStart: ((req: Seen) => { status: number; body: unknown }) | null;
  /** `POST /runs/{run}/gates/{stage}/{gate}` (default: 202 accepted). */
  onAnswer: ((req: Seen) => { status: number; body: unknown }) | null;
  /** How many runs, or events, per page. */
  page: number;
  /** A pause before every answer, in ms. */
  delay: number;
  /** Serves `GET /runs/{run}/files/{name}` itself when set (a raw, streamed answer). */
  onFile: ((name: string, res: http.ServerResponse) => void) | null;
  close(): Promise<void>;
}

export const fakeEvent = (run: string, seq: number, kind: RunEvent['kind'] = 'turn', payload: Record<string, unknown> = {}): RunEvent => ({
  schemaVersion: 1, run, seq, time: `2026-12-15T10:00:${String(seq % 60).padStart(2, '0')}.000Z`, tree: 'gate-demo', treeCommit: 't1',
  runtimeCommit: 'r1', specCommit: 's1', mode: null, workflow: null, scope: null, stage: null, worker: null, session: null,
  harness: null, model: null, kind, source: 'runtime', spec: [], treeRef: null, component: 'engine', payload, cost: null,
  durationMs: null, outcome: null, redactions: 0,
});

export const fakeState = (run: string, status: RunState['status'], extra: Partial<RunState> = {}): RunState => ({
  id: run, tree: 'gate-demo', treeCommit: 't1', automation: 'review', mode: null, status, scopes: {}, gates: [],
  sessions: {}, outputs: {}, driver: { worker: 'foreman', scope: null }, seq: 0, version: 1,
  startedAt: '2026-12-15T10:00:00.000Z', ...extra,
} as RunState);

export async function fakeDeployment(): Promise<FakeDeployment> {
  const runs = new Map<string, FakeRun>();
  const seen: Seen[] = [];
  const keys = new Map<string, string>();
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(text);
  };
  const fake: FakeDeployment = {
    url: '', runs, seen, override: null, onStart: null, onAnswer: null, page: 100, delay: 0, onFile: null,
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => void (async () => {
      if (fake.delay > 0) await new Promise((r) => setTimeout(r, fake.delay));
      const s: Seen = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body: Buffer.concat(parts).toString('utf8') };
      seen.push(s);
      const o = fake.override?.(s) ?? null;
      if (o === 'drop') {
        req.socket.destroy();
        return;
      }
      if (o !== null) return send(res, o.status, o.body ?? { error: 'fake.failed', message: 'failed' });
      const url = new URL(s.url, 'http://fake');
      const seg = url.pathname.split('/').filter((x) => x !== '').map(decodeURIComponent);
      if (s.method === 'GET' && seg.length === 1 && seg[0] === 'runs') {
        const all = [...runs.entries()].reverse();
        const from = Number(url.searchParams.get('cursor') ?? 0);
        const slice = all.slice(from, from + fake.page);
        const next = from + fake.page < all.length ? String(from + fake.page) : null;
        return send(res, 200, {
          runs: slice.map(([id, r]) => ({ run: id, tree: 'gate-demo', automation: 'review', status: r.listed ?? r.state?.status ?? 'running', stopReason: null, startedAt: '2026-12-15T10:00:00.000Z' })),
          next,
        });
      }
      if (s.method === 'POST' && seg.length === 1 && seg[0] === 'runs') {
        if (fake.onStart) {
          const r = fake.onStart(s);
          return send(res, r.status, r.body);
        }
        const key = String(s.headers['idempotency-key'] ?? '');
        const known = keys.get(key);
        if (known !== undefined) return send(res, 409, { error: 'run.duplicate', message: 'already started', run: known, runs: [known] });
        const id = `00000000-0000-5000-8000-${String(keys.size + 1).padStart(12, '0')}`;
        keys.set(key, id);
        runs.set(id, { state: null, events: [], files: {} });
        return send(res, 202, { run: id, status: 'running', runs: [id] });
      }
      const run = seg[1] !== undefined ? runs.get(seg[1]) : undefined;
      if (s.method === 'POST' && seg[0] === 'runs' && seg.length === 5 && seg[2] === 'gates') {
        if (fake.onAnswer) {
          const r = fake.onAnswer(s);
          return send(res, r.status, r.body);
        }
        return send(res, 202, { run: seg[1], stage: seg[3], gate: seg[4], accepted: true });
      }
      if (s.method !== 'GET' || seg[0] !== 'runs') return send(res, 404, { error: 'request.not-found', message: 'no route' });
      if (!run) return send(res, 404, { error: 'run.unknown', message: 'no such run' });
      if (seg.length === 2) return run.state ? send(res, 200, run.state) : send(res, 404, { error: 'run.unknown', message: 'not stored yet' });
      if (seg.length === 3 && seg[2] === 'events') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const more = run.events.filter((e) => e.seq > after).sort((a, b) => a.seq - b.seq);
        const page = more.slice(0, fake.page);
        return send(res, 200, { events: page, next: more.length > fake.page ? page.at(-1)!.seq : null });
      }
      if (seg.length === 3 && seg[2] === 'files') {
        return send(res, 200, { files: Object.entries(run.files).map(([name, f]) => ({ name, contentType: f.contentType, bytes: f.bytes.length })) });
      }
      if (seg.length === 4 && seg[2] === 'files') {
        if (fake.onFile) return fake.onFile(seg[3]!, res);
        const f = run.files[seg[3]!];
        if (!f) return send(res, 404, { error: 'files.not-found', message: 'no such file' });
        res.writeHead(200, { ...runFileHeaders(seg[3]!, f.contentType), 'content-length': f.bytes.length });
        res.end(f.bytes);
        return;
      }
      return send(res, 404, { error: 'request.not-found', message: 'no route' });
    })());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  fake.close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  return fake;
}

/** Invented signing credentials: what the default chain would give, never a real key. */
export const TEST_CREDENTIALS = { accessKeyId: 'TESTKEYIDINVENTED0001', secretAccessKey: 'invented-secret-for-tests-only', sessionToken: 'invented-session-token' };
