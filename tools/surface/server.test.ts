import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedgerStore, DEFAULT_LIMITS, REQUESTER_HEADER } from '@glass-factory/runtime';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import { MemoryCollection, makeAuth, memoryStores, REFUSALS, Room, ROOM_REFUSALS } from '@glass-factory/surface';
import type { AnswerRequest, AnswerResult, CommandInfo, RoomMessage, RunLauncher, RunReader, StartRequest } from '@glass-factory/surface';
import { checkTree } from '@glass-factory/tree';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { architectureData } from './architecture.ts';
import type { CodeDetail, CodeIndex } from './code-index.ts';
import { DeploymentApi } from './aws-api.ts';
import { AwsReader } from './aws-reader.ts';
import { AwsTailer } from './aws-tailer.ts';
import { FileRunReader } from './file-reader.ts';
import { fakeDeployment, TEST_CREDENTIALS } from './fixtures/fake-deployment.ts';
import { GraphReferenceResolver } from './references.ts';
import { seedDemo } from './seed.ts';
import { CSP, createSurfaceServer, runPushKey } from './server.ts';
import type { RunFileSource, SurfaceTailer } from './server.ts';
import { sourceSnapshot } from './sources.ts';
import type { Versions } from './versions.ts';

vi.setConfig({ testTimeout: 20_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const architecture = architectureData(ROOT);
const SCRIPT = 'examples/scripts/gate-approve.yaml';
/** A script outside the repository, as `--script` may name one: an absolute path the browser must never see. */
const OUTSIDE_DIR = 'gf-outside-scripts-dir';
const OUTSIDE = path.join(tmpdir(), OUTSIDE_DIR, 'later-review.yaml');
const sources = sourceSnapshot(ROOT, { spec: architecture.spec, runtime: architecture.runtime }, [], [SCRIPT]);
const gateDemo = checkTree(path.join(ROOT, 'examples', 'trees', 'gate-demo'));
const CARRIER = 'packages/runtime/src/carrier/carrier.ts';
const MODULES = new Set(architecture.runtime.nodes.flatMap((n) => (n.kind === 'module' && n.source?.file ? [n.source.file] : [])));
const VERSIONS: Versions = {
  upstream: [], schedule: [], matched: true, graph: { latest: null, base: null, edited: false, delta: null },
  application: [], dirty: [], trees: [], integrity: [],
};
const EXPECTED_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const COMMANDS: CommandInfo[] = [{ command: 'review', tree: 'gate-demo', automation: 'review', displayName: 'Review', mode: null }];
class FakeLauncher implements RunLauncher {
  started: StartRequest[] = [];
  answers: AnswerRequest[] = [];
  result: AnswerResult = { ok: true };
  async commands(): Promise<CommandInfo[]> {
    return COMMANDS.map((c) => ({ ...c }));
  }
  async start(req: StartRequest): Promise<{ run: string }> {
    this.started.push(req);
    return { run: 'r-20261212130000-beef' };
  }
  async answer(req: AnswerRequest): Promise<AnswerResult> {
    this.answers.push(req);
    return this.result;
  }
}

const fakeDetail = (file: string): CodeDetail => ({ file, definitions: [] });
function fakeIndex(): CodeIndex {
  const lookup = async (file: string) => (typeof file === 'string' && MODULES.has(file) ? fakeDetail(file) : null);
  return Object.assign(lookup, { builds: 0, close: vi.fn(async () => undefined) }) as unknown as CodeIndex;
}

const event = (run: string, seq: number, kind: RunEvent['kind'], payload: Record<string, unknown> = {}, extra: Partial<RunEvent> = {}): RunEvent => ({
  schemaVersion: 1, run, seq, time: `2026-12-12T10:00:${String(seq).padStart(2, '0')}.000Z`, tree: 'gate-demo',
  treeCommit: 'tree-1', runtimeCommit: architecture.commits.runtime, specCommit: architecture.commits.spec, mode: null,
  workflow: null, scope: null, stage: null, worker: null, session: null, harness: null, model: null, kind, source: 'runtime',
  spec: [], treeRef: null, component: 'engine', payload, cost: null, durationMs: null, outcome: null, redactions: 0, ...extra,
});
const stateOf = (run: string, status: RunState['status'], extra: Partial<RunState> = {}): RunState => ({
  id: run, tree: 'gate-demo', treeCommit: 'tree-1', automation: 'review', mode: null, status, scopes: {}, gates: [],
  sessions: {}, outputs: {}, driver: { worker: 'foreman', scope: null }, inbox: {}, seq: 0, version: 1,
  startedAt: '2026-12-12T10:00:01.000Z', ...extra,
} as RunState);

// ---- the harness ------------------------------------------------------------------------------------------------

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  bytes: Buffer;
  json: () => any;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

async function start(opts: { publicUrl?: (port: number) => string; join?: boolean; stateDir?: string; messages?: MemoryCollection<RoomMessage>; brokenDir?: string; files?: RunFileSource; tailer?: SurfaceTailer; reader?: RunReader } = {}) {
  const port = await freePort();
  const publicUrl = opts.publicUrl ? opts.publicUrl(port) : `http://127.0.0.1:${port}`;
  const origin = new URL(publicUrl).origin;
  const host = new URL(publicUrl).host;
  const stateDir = opts.stateDir ?? mkdtempSync(path.join(tmpdir(), 'gf-server-'));
  const appDir = mkdtempSync(path.join(tmpdir(), 'gf-app-'));
  mkdirSync(path.join(appDir, 'assets'));
  writeFileSync(path.join(appDir, 'index.html'), '<!doctype html><title>Glass Factory</title>');
  writeFileSync(path.join(appDir, 'assets', 'app.js'), 'console.log(1);');
  const stores = memoryStores();
  const auth = makeAuth({ stores, publicUrl });
  const launcher = new FakeLauncher();
  const reader = opts.reader ?? new FileRunReader(stateDir);
  const codeIndex = fakeIndex();
  const room = new Room({ messages: opts.messages ?? new MemoryCollection<RoomMessage>(), people: stores.people, launcher, references: new GraphReferenceResolver({ architecture, reader, codeIndex }) });
  const revision = { stale: false, check: () => ({ signature: 'sig-1', stale: revision.stale }) };
  const broken = { ...gateDemo.tree, name: 'broken' };
  const surface = createSurfaceServer({
    stateDir, appDir, publicUrl, room, auth, launcher, reader, people: stores.people,
    trees: {
      'gate-demo': { dir: gateDemo.tree.root, tree: gateDemo.tree, commit: 'tree-1', check: { ok: true, findings: [] } },
      broken: { dir: opts.brokenDir ?? gateDemo.tree.root, tree: broken, commit: 'tree-2', check: { ok: false, findings: ['factory.yaml: schemaVersion must be "0.1"'] } },
    },
    scripts: { 'gate-demo/review': SCRIPT, 'gate-demo/review@later': OUTSIDE, 'gate-demo/review@reject': 'examples/scripts/not-in-snapshot.yaml' },
    ledger: new MemoryLedgerStore(), limits: DEFAULT_LIMITS, architecture, versions: VERSIONS, refreshVersions: () => VERSIONS, sources, codeIndex, revision,
    timing: { revalidateMs: 50, tailMs: 25, revisionMs: 25 },
    ...(opts.files ? { files: opts.files } : {}), ...(opts.tailer ? { tailer: opts.tailer } : {}),
  });
  await new Promise<void>((r) => surface.server.listen(port, '127.0.0.1', r));
  const sockets: WebSocket[] = [];
  cleanups.push(() => {
    if (!opts.stateDir) rmSync(stateDir, { recursive: true, force: true });
    rmSync(appDir, { recursive: true, force: true });
  });
  cleanups.push(async () => {
    for (const ws of sockets) ws.terminate();
    await surface.close();
  });

  function request(method: string, url: string, o: { headers?: Record<string, string>; body?: unknown; raw?: string; cookie?: string } = {}): Promise<Reply> {
    const body = o.raw ?? (o.body === undefined ? (method === 'POST' ? '{}' : undefined) : JSON.stringify(o.body));
    const headers: Record<string, string> = {
      Host: host,
      ...(method !== 'GET' ? { Origin: origin, 'Content-Type': 'application/json' } : {}),
      ...(o.cookie ? { Cookie: o.cookie } : {}),
      ...(o.headers ?? {}),
    };
    for (const [k, v] of Object.entries(headers)) if (v === '') delete headers[k];
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const bytes = Buffer.concat(parts);
          const text = bytes.toString('utf8');
          resolve({ status: res.statusCode!, headers: res.headers, text, bytes, json: () => JSON.parse(text) });
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.end(body);
      else req.end();
    });
  }

  const cookieName = new URL(publicUrl).protocol === 'https:' ? 'gf_session' : `gf_session_${port}`;
  async function join(name: string, link: string): Promise<{ cookie: string; reply: Reply; sessionId: string }> {
    const reply = await request('POST', '/api/join', { body: { token: link.split('/').pop(), name } });
    const set = String(reply.headers['set-cookie']?.[0] ?? '');
    const pair = set.split(';')[0]!;
    return { cookie: pair, reply, sessionId: pair.slice(pair.indexOf('=') + 1) };
  }
  const inviteLink = async (r: { link: string } | { message: string }) => {
    if (!('link' in r)) throw new Error('no invite');
    return r.link;
  };

  let owner = { cookie: '', reply: null as unknown as Reply, sessionId: '', id: '' };
  let member = { cookie: '', reply: null as unknown as Reply, sessionId: '', id: '' };
  if (opts.join !== false) {
    const a = await join('Ana Lima', await inviteLink(await auth.createFirstOwnerInvite()));
    owner = { ...a, id: a.reply.json().person.id };
    const ana = (await stores.people.get(owner.id))!;
    const s = await join('Sam Ortiz', await inviteLink(await auth.createInvite(ana, 'member')));
    member = { ...s, id: s.reply.json().person.id };
  }

  /** A WebSocket on /api/live that records every message, and how it closed. */
  async function live(cookie: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Cookie: cookie, Origin: origin, Host: host } });
    sockets.push(ws);
    const messages: any[] = [];
    ws.on('message', (data) => messages.push(JSON.parse(String(data))));
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return { ws, messages, closed };
  }

  /** The status the server answers a WebSocket upgrade with, when it refuses one (101 when it accepts). */
  function upgrade(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/api/live',
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Host: host, Origin: origin, ...headers },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        resolve(101);
      });
      req.on('error', reject);
      req.end();
    });
  }

  const runDir = (run: string) => {
    const d = path.join(stateDir, 'runs', run);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const writeRun = (run: string, events: RunEvent[], state: RunState | null) => {
    const d = runDir(run);
    appendFileSync(path.join(d, 'events.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    if (state) writeFileSync(path.join(d, 'state.json'), JSON.stringify(state));
  };

  return { port, publicUrl, origin, host, stateDir, appDir, auth, stores, launcher, room, revision, codeIndex, request, join, live, upgrade, owner, member, cookieName, writeRun, close: surface.close };
}

const until = async <T>(fn: () => T | undefined, timeout = 3000): Promise<T> => {
  let found: T | undefined;
  await expect.poll(() => (found = fn()) !== undefined, { timeout, interval: 10 }).toBe(true);
  return found!;
};

// ---- tests ------------------------------------------------------------------------------------------------------

describe('runPushKey', () => {
  it('changes with what a runs row shows, its path included, so a row never lags a stage change', () => {
    const base = { status: 'running', openGates: 0, answers: [], costUsd: 0.1, path: ['Request'] } as unknown as Parameters<typeof runPushKey>[0];
    expect(runPushKey({ ...base, path: ['Request', 'Draft'] })).not.toBe(runPushKey(base));
    expect(runPushKey({ ...base, status: 'waiting' })).not.toBe(runPushKey(base));
    expect(runPushKey({ ...base })).toBe(runPushKey(base));
  });
});

describe('createSurfaceServer', () => {
  it('sets the security headers on every response', async () => {
    const s = await start();
    expect(CSP).toBe(EXPECTED_CSP);
    const replies = [
      await s.request('GET', '/'),
      await s.request('GET', '/assets/app.js'),
      await s.request('GET', '/api/me'),
      await s.request('GET', '/api/me', { cookie: s.owner.cookie }),
      await s.request('GET', '/nope.js'),
      await s.request('GET', '/', { headers: { Host: 'evil.test' } }),
      await s.request('POST', '/api/room', { cookie: s.owner.cookie, headers: { Origin: 'http://evil.test' } }),
    ];
    for (const r of replies) {
      expect(r.headers['content-security-policy']).toBe(EXPECTED_CSP);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
    }
  });

  it('refuses a foreign Host', async () => {
    const s = await start();
    expect((await s.request('GET', '/', { headers: { Host: 'evil.test' } })).status).toBe(403);
    expect((await s.request('GET', '/api/me', { headers: { Host: 'evil.test' }, cookie: s.owner.cookie })).status).toBe(403);
    expect((await s.request('GET', '/', { headers: { Host: `localhost:${s.port}` } })).status).toBe(403);
    expect(await s.upgrade({ Host: 'evil.test', Cookie: s.owner.cookie })).toBe(403);
  });

  it('refuses a POST without a matching Origin or with a non-JSON content type', async () => {
    const s = await start();
    expect((await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'hi' }, headers: { Origin: '' } })).status).toBe(403);
    expect((await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'hi' }, headers: { Origin: 'http://evil.test' } })).status).toBe(403);
    expect((await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'hi' }, headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'hi' }, headers: { 'Content-Type': '' } })).status).toBe(415);
    expect((await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'hi' }, headers: { 'Content-Type': 'application/json; charset=utf-8' } })).status).toBe(200);
    expect(await s.room.list()).toHaveLength(1);
  });

  it('refuses a body over 16 kB, and a body that is not a JSON object', async () => {
    const s = await start();
    const big = await s.request('POST', '/api/room', { cookie: s.owner.cookie, raw: JSON.stringify({ text: 'x'.repeat(17 * 1024) }) });
    expect(big.status).toBe(413);
    expect(big.json()).toEqual({ error: 'This request is too large.' });
    for (const raw of ['[]', '"text"', 'null', '{not json', '']) {
      expect((await s.request('POST', '/api/room', { cookie: s.owner.cookie, raw })).status, raw).toBe(400);
    }
    expect(await s.room.list()).toEqual([]);
  });

  it('join sets an HttpOnly SameSite=Strict cookie', async () => {
    const s = await start();
    const set = String(s.owner.reply.headers['set-cookie']?.[0]);
    expect(set).toMatch(/; HttpOnly/);
    expect(set).toMatch(/; SameSite=Strict/);
    expect(set).toMatch(/; Path=\//);
    expect(s.owner.reply.json().person).toEqual({ id: s.owner.id, handle: expect.stringMatching(/^member-[a-z2-7]{6}$/), name: 'Ana Lima', role: 'owner' });
    const me = await s.request('GET', '/api/me', { cookie: s.owner.cookie });
    expect(me.json().person).toMatchObject({ name: 'Ana Lima', role: 'owner' });
  });

  it('loopback cookie carries the port', async () => {
    const s = await start();
    const set = String(s.owner.reply.headers['set-cookie']?.[0]);
    expect(set.startsWith(`gf_session_${s.port}=`)).toBe(true);
    expect(set).not.toMatch(/Secure/);
    const t = await start({ publicUrl: () => 'https://surface.example.test' });
    const tset = String(t.owner.reply.headers['set-cookie']?.[0]);
    expect(tset.startsWith('gf_session=')).toBe(true);
    expect(tset).toMatch(/; Secure/);
    expect((await t.request('GET', '/api/me', { cookie: t.owner.cookie })).status).toBe(200);
    // the loopback cookie name is not the bare one
    expect((await s.request('GET', '/api/me', { cookie: `gf_session=${s.owner.sessionId}` })).status).toBe(401);
  });

  it('every API route but join needs a session', async () => {
    const s = await start();
    const gets = ['/api/me', '/api/people', '/api/commands', '/api/room', '/api/runs', '/api/runs/r-20261212100000-aaaa', '/api/runs/r-20261212100000-aaaa/events/1/teaching',
      '/api/cost', '/api/factory', '/api/factory/gate-demo/file?path=factory.yaml', '/api/factory/gate-demo/history', '/api/factory/gate-demo/walkthrough',
      '/api/architecture', '/api/guide', '/api/versions', '/api/revision', `/api/source?file=${SCRIPT}`, `/api/code?file=${CARRIER}`, '/api/nope'];
    const posts = ['/api/signout', '/api/invites', `/api/people/${s.member.id}/revoke`, '/api/room', '/api/runs/r-20261212100000-aaaa/gates/review/approval'];
    for (const p of gets) {
      const r = await s.request('GET', p);
      expect(r.status, p).toBe(401);
      expect(r.json(), p).toEqual({ error: REFUSALS.signIn });
    }
    for (const p of posts) {
      const r = await s.request('POST', p, { body: { role: 'member', text: 'hi', answer: 'approve', reason: 'ok', openedAt: 'x' } });
      expect(r.status, p).toBe(401);
      expect(r.json(), p).toEqual({ error: REFUSALS.signIn });
    }
    expect(await s.upgrade({})).toBe(401);
    expect((await s.request('GET', '/api/me', { cookie: `${s.cookieName}=not-a-session` })).status).toBe(401);
  });

  it('invites are owner only', async () => {
    const s = await start();
    const refused = await s.request('POST', '/api/invites', { cookie: s.member.cookie, body: { role: 'member' } });
    expect(refused.status).toBe(403);
    expect(refused.json()).toEqual({ error: REFUSALS.ownerOnly });
    const made = await s.request('POST', '/api/invites', { cookie: s.owner.cookie, body: { role: 'member' } });
    expect(made.status).toBe(200);
    expect(Object.keys(made.json()).sort()).toEqual(['expiresAt', 'link']);
    expect(made.json().link.startsWith(`${s.publicUrl}/join/`)).toBe(true);
    expect((await s.request('POST', '/api/invites', { cookie: s.owner.cookie, body: { role: 'admin' } })).status).toBe(400);
  });

  it('room post over 4,000 characters is refused', async () => {
    const s = await start();
    const r = await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'x'.repeat(4001) } });
    expect(r.status).toBe(413);
    expect(r.json()).toEqual({ error: 'Messages are limited to 4,000 characters.' });
    const ok = await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'x'.repeat(4000) } });
    expect(ok.status).toBe(200);
    expect(ok.json()).toHaveLength(1);
    expect(await s.room.list()).toHaveLength(1);
  });

  it('static serving refuses traversal', async () => {
    const s = await start();
    writeFileSync(path.join(s.stateDir, 'secret.txt'), 'do not serve');
    for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/assets/..%2f..%2fpackage.json', '/%2e%2e%5cpackage.json', '/C:/Windows/win.ini', `/${encodeURIComponent(path.join(s.stateDir, 'secret.txt'))}`]) {
      const r = await s.request('GET', p);
      expect(r.text, p).not.toContain('"name": "glass-factory"');
      expect(r.text, p).not.toContain('do not serve');
      expect([200, 404], p).toContain(r.status);
      if (r.status === 200) expect(r.text).toBe('<!doctype html><title>Glass Factory</title>');
    }
  });

  it('static serving answers only listed files', async () => {
    const s = await start();
    const app = await s.request('GET', '/assets/app.js');
    expect(app.status).toBe(200);
    expect(app.headers['content-type']).toMatch(/^text\/javascript/);
    expect(app.text).toBe('console.log(1);');
    // SPA routes get the app's index
    for (const p of ['/', '/runs', '/runs/r-20261212100000-aaaa', '/join/abc']) {
      const r = await s.request('GET', p);
      expect(r.status, p).toBe(200);
      expect(r.headers['content-type']).toMatch(/^text\/html/);
    }
    writeFileSync(path.join(s.appDir, 'assets', 'late.js'), 'late');
    const late = await s.request('GET', '/assets/late.js');
    expect(late.status).toBe(404);
    expect(late.text).not.toContain('late');
  });

  it('source serves only snapshot files', async () => {
    const s = await start();
    const ok = await s.request('GET', `/api/source?file=${encodeURIComponent(SCRIPT)}`, { cookie: s.owner.cookie });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/^text\/plain/);
    expect(ok.text).toBe(sources.text(SCRIPT));
    const md = await s.request('GET', '/api/source?file=DEVIATIONS.md&read=1', { cookie: s.owner.cookie });
    expect(md.json().type).toBe('root');

    // This server's state directory holds no runs, so its tailer reads no file while the spies watch.
    const spies = [
      vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readFile'), vi.spyOn(fs, 'openSync'), vi.spyOn(fs, 'open'), vi.spyOn(fs, 'createReadStream'),
      vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'existsSync'),
      vi.spyOn(fs.promises, 'readFile'), vi.spyOn(fs.promises, 'open'), vi.spyOn(fs.promises, 'stat'), vi.spyOn(fs.promises, 'lstat'),
    ];
    syncBuiltinESMExports();
    try {
      for (const file of ['../.glass/surface/people.json', '.forbidden-names', 'package.json', path.join(ROOT, 'package.json'), path.join(ROOT, SCRIPT), '/etc/passwd', '']) {
        const r = await s.request('GET', `/api/source?file=${encodeURIComponent(file)}`, { cookie: s.owner.cookie });
        expect(r.status, file).toBe(404);
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('code detail answers only for graph modules', async () => {
    const s = await start();
    const ok = await s.request('GET', `/api/code?file=${encodeURIComponent(CARRIER)}`, { cookie: s.owner.cookie });
    expect(ok.status).toBe(200);
    expect(ok.json()).toEqual(fakeDetail(CARRIER));
    for (const file of ['package.json', '../package.json', 'packages/runtime/src/nope.ts', '']) {
      const r = await s.request('GET', `/api/code?file=${encodeURIComponent(file)}`, { cookie: s.owner.cookie });
      expect(r.status, file).toBe(404);
      expect(r.json()).toEqual({ error: 'Choose a TypeScript module from the application map.' });
    }
  });

  it('owner removes a member and their socket closes', async () => {
    const s = await start();
    const sam = await s.live(s.member.cookie);
    const ana = await s.live(s.owner.cookie);
    const r = await s.request('POST', `/api/people/${s.member.id}/revoke`, { cookie: s.owner.cookie, body: {} });
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(await sam.closed).toBe(4401);
    const people = (await s.request('GET', '/api/people', { cookie: s.owner.cookie })).json();
    expect(people.map((p: { name: string }) => p.name)).toEqual(['Ana Lima']);
    expect(Object.keys(people[0]).sort()).toEqual(['handle', 'id', 'name', 'role']);
    expect((await s.request('GET', '/api/me', { cookie: s.member.cookie })).status).toBe(401);
    await until(() => ana.messages.find((m) => m.type === 'people'));
    expect(ana.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('a member cannot remove anyone', async () => {
    const s = await start();
    const r = await s.request('POST', `/api/people/${s.owner.id}/revoke`, { cookie: s.member.cookie, body: {} });
    expect(r.status).toBe(403);
    expect(r.json()).toEqual({ error: 'Only owners can remove members.' });
    const self = await s.request('POST', `/api/people/${s.member.id}/revoke`, { cookie: s.member.cookie, body: {} });
    expect(self.status).toBe(403);
    expect((await s.request('GET', '/api/people', { cookie: s.owner.cookie })).json()).toHaveLength(2);
  });

  it('an owner cannot be removed', async () => {
    const s = await start();
    const r = await s.request('POST', `/api/people/${s.owner.id}/revoke`, { cookie: s.owner.cookie, body: {} });
    expect(r.status).toBe(403);
    expect((await s.request('GET', '/api/me', { cookie: s.owner.cookie })).status).toBe(200);
    expect((await s.request('POST', '/api/people/p-nobody/revoke', { cookie: s.owner.cookie, body: {} })).status).toBe(404);
  });

  it('room post with an unknown reference stores nothing', async () => {
    const s = await start();
    const r = await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'see this', reference: { kind: 'rule', key: 'S-999' } } });
    expect(r.status).toBe(409);
    expect(r.json()).toEqual({ error: ROOM_REFUSALS.reference });
    expect(await s.room.list()).toEqual([]);
    const ok = await s.request('POST', '/api/room', { cookie: s.owner.cookie, body: { text: 'see this', reference: { kind: 'rule', key: 'S-079', label: 'forged' } } });
    expect(ok.status).toBe(200);
    expect(ok.json()[0].reference).toMatchObject({ kind: 'rule', key: 'S-079', build: { runtimeCommit: architecture.commits.runtime, specCommit: architecture.commits.spec } });
    expect(ok.json()[0].reference.label).not.toBe('forged');
  });

  it('a room command starts a run with the requester handle', async () => {
    const s = await start();
    const r = await s.request('POST', '/api/room', { cookie: s.member.cookie, body: { text: '/review ship it' } });
    expect(r.status).toBe(200);
    expect(r.json().map((m: RoomMessage) => m.text)).toEqual(['/review ship it', 'Started run r-20261212130000-beef: Review']);
    const sam = (await s.request('GET', '/api/me', { cookie: s.member.cookie })).json().person;
    expect(s.launcher.started[0]).toMatchObject({ tree: 'gate-demo', automation: 'review', requester: sam.handle, mode: null });
    expect((await s.request('GET', '/api/commands', { cookie: s.member.cookie })).json()).toEqual(COMMANDS);
    expect((await s.request('GET', '/api/room?after=1', { cookie: s.member.cookie })).json().map((m: RoomMessage) => m.seq)).toEqual([2]);
  });

  it('a gate answer goes through the room with the answerer handle', async () => {
    const s = await start();
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'run.started', { automation: 'review' })], stateOf('r-20261212100000-aaaa', 'waiting'));
    const r = await s.request('POST', '/api/runs/r-20261212100000-aaaa/gates/review/approval', { cookie: s.member.cookie, body: { answer: 'approve', reason: 'looks right', openedAt: '2026-12-12T10:00:02.000Z' } });
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    const sam = (await s.request('GET', '/api/me', { cookie: s.member.cookie })).json().person;
    expect(s.launcher.answers).toEqual([{ run: 'r-20261212100000-aaaa', stage: 'review', gate: 'approval', answer: 'approve', reason: 'looks right', by: sam.handle, openedAt: '2026-12-12T10:00:02.000Z' }]);
    expect((await s.request('POST', '/api/runs/r-20261212140000-ffff/gates/review/approval', { cookie: s.member.cookie, body: { answer: 'approve', reason: 'x', openedAt: 'x' } })).status).toBe(404);
  });

  it('a free-text gate answer reaches the launcher with handles for names, and a blank one is refused', async () => {
    const s = await start();
    const RUN = 'r-20261212100000-aaaa';
    s.writeRun(RUN, [event(RUN, 1, 'run.started', { automation: 'review' })], stateOf(RUN, 'waiting'));
    const ana = (await s.request('GET', '/api/me', { cookie: s.owner.cookie })).json().person;
    const url = `/api/runs/${RUN}/gates/review/note`;
    const blank = await s.request('POST', url, { cookie: s.member.cookie, body: { answer: ' ', reason: 'fine', openedAt: 'x' } });
    expect(blank.status).toBe(409);
    expect(blank.json()).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.answer });
    expect(s.launcher.answers).toEqual([]);
    const r = await s.request('POST', url, { cookie: s.member.cookie, body: { answer: 'Ship it once Ana Lima signs the copy', reason: 'Agreed.', openedAt: 'x' } });
    expect(r.status).toBe(200);
    expect(s.launcher.answers.map((a) => a.answer)).toEqual([`Ship it once ${ana.handle} signs the copy`]);
    const said = (await s.request('GET', '/api/room', { cookie: s.member.cookie })).json() as RoomMessage[];
    expect(JSON.stringify(said)).not.toContain('Ana Lima');
  });

  it('a refused or closed gate answer is 409, an answer already given is not an error', async () => {
    const s = await start();
    const RUN = 'r-20261212100000-aaaa';
    s.writeRun(RUN, [event(RUN, 1, 'run.started', { automation: 'review' })], stateOf(RUN, 'waiting'));
    const answer = () => s.request('POST', `/api/runs/${RUN}/gates/review/approval`, { cookie: s.member.cookie, body: { answer: 'approve', reason: 'fine', openedAt: 'x' } });
    s.launcher.result = { ok: false, reason: 'already-answered', by: 'member-aaaaaa', at: '2026-12-12T10:42:00.000Z' };
    expect((await answer()).status).toBe(200);
    s.launcher.result = { ok: false, reason: 'not-open', message: 'This gate is not open.' };
    const closed = await answer();
    expect(closed.status).toBe(409);
    expect(closed.json()).toEqual(s.launcher.result);
    s.launcher.result = { ok: false, reason: 'refused', message: 'The tree changed on disk.' };
    expect((await answer()).status).toBe(409);
    const blank = await s.request('POST', `/api/runs/${RUN}/gates/review/approval`, { cookie: s.member.cookie, body: { answer: 'approve', reason: ' ', openedAt: 'x' } });
    expect(blank.status).toBe(409);
    expect(blank.json()).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.reason });
  });

  it('cost for an unknown run is 404', async () => {
    const s = await start();
    expect((await s.request('GET', '/api/cost?run=r-20261212140000-ffff', { cookie: s.owner.cookie })).status).toBe(404);
    expect((await s.request('GET', '/api/cost', { cookie: s.owner.cookie })).json()).toMatchObject({ run: null });
  });

  it('a shadowing cookie of the same name does not sign anyone out', async () => {
    const s = await start();
    const value = s.owner.cookie.slice(s.owner.cookie.indexOf('=') + 1);
    const both = `${s.cookieName}=bogus; ${s.cookieName}=${value}`;
    expect((await s.request('GET', '/api/me', { cookie: both })).status).toBe(200);
    expect(await s.upgrade({ Cookie: both })).toBe(101);
    expect((await s.request('GET', '/api/me', { cookie: `${s.cookieName}=bogus; ${s.cookieName}=also-bogus` })).status).toBe(401);
  });

  it('a streamed body over 16 kB is refused without a Content-Length', async () => {
    const s = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/room', headers: { Host: s.host, Origin: s.origin, 'Content-Type': 'application/json', Cookie: s.owner.cookie, 'Transfer-Encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('error', () => undefined);
      req.write('{"text":"');
      for (let i = 0; i < 20; i++) req.write('x'.repeat(1024));
      req.end('"}');
      setTimeout(() => reject(new Error('no answer')), 5000).unref();
    });
    expect(status).toBe(413);
    expect(await s.room.list()).toEqual([]);
  });

  it('revalidation fails closed when the session store keeps failing', async () => {
    const s = await start();
    const sam = await s.live(s.member.cookie);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const get = vi.spyOn(s.stores.sessions, 'get').mockRejectedValue(new Error('store unavailable'));
    try {
      expect(await sam.closed).toBe(4401);
    } finally {
      get.mockRestore();
      warn.mockRestore();
    }
  });

  it('runs returns totals for the filtered list', async () => {
    const s = await start();
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'run.started', { automation: 'review' }), event('r-20261212100000-aaaa', 2, 'turn', {}, { cost: { usd: 1.5, inputTokens: 1, outputTokens: 1 } })], stateOf('r-20261212100000-aaaa', 'completed'));
    s.writeRun('r-20261212110000-bbbb', [event('r-20261212110000-bbbb', 1, 'run.started', { automation: 'review' }), event('r-20261212110000-bbbb', 2, 'turn', {}, { cost: { usd: 0.25, inputTokens: 1, outputTokens: 1 } })], stateOf('r-20261212110000-bbbb', 'waiting', { startedAt: '2026-12-12T11:00:00.000Z' }));
    const all = (await s.request('GET', '/api/runs', { cookie: s.owner.cookie })).json();
    expect(all.runs.map((r: { id: string }) => r.id)).toEqual(['r-20261212110000-bbbb', 'r-20261212100000-aaaa']);
    expect(all.totals).toMatchObject({ runs: 2, costUsd: 1.75 });
    expect(all.runs[0]).toMatchObject({ displayName: 'Review', historical: false });
    const waiting = (await s.request('GET', '/api/runs?status=waiting', { cookie: s.owner.cookie })).json();
    expect(waiting.runs.map((r: { id: string }) => r.id)).toEqual(['r-20261212110000-bbbb']);
    expect(waiting.totals).toMatchObject({ runs: 1, costUsd: 0.25, byStatus: { waiting: 1, completed: 0 } });
    // Whether any run is scripted is about the room, not the filter: a filter that lists none still says so.
    expect(all.anyScripted).toBe(false);
    s.writeRun('r-20261212120000-cccc', [event('r-20261212120000-cccc', 1, 'run.started', { automation: 'review' }, { source: 'scripted' })], stateOf('r-20261212120000-cccc', 'completed', { startedAt: '2026-12-12T12:00:00.000Z' }));
    const none = (await s.request('GET', '/api/runs?status=running', { cookie: s.owner.cookie })).json();
    expect(none.runs).toEqual([]);
    expect(none.anyScripted).toBe(true);
    const q = (await s.request('GET', '/api/runs?q=AAAA', { cookie: s.owner.cookie })).json();
    expect(q.runs.map((r: { id: string }) => r.id)).toEqual(['r-20261212100000-aaaa']);
    const detail = await s.request('GET', '/api/runs/r-20261212100000-aaaa', { cookie: s.owner.cookie });
    expect(detail.json().summary).toMatchObject({ id: 'r-20261212100000-aaaa', status: 'completed', displayName: 'Review', historical: false });
    expect((await s.request('GET', '/api/runs/r-20261212140000-ffff', { cookie: s.owner.cookie })).status).toBe(404);
    expect((await s.request('GET', '/api/runs/..%2F..', { cookie: s.owner.cookie })).status).toBe(404);
    const cost = (await s.request('GET', '/api/cost?run=r-20261212100000-aaaa', { cookie: s.owner.cookie })).json();
    expect(cost).toMatchObject({ run: { spent: 0, cap: DEFAULT_LIMITS.runUsd }, total: { spent: 0, cap: DEFAULT_LIMITS.totalUsd } });
  });

  it('a run on another tree commit is historical', async () => {
    const s = await start();
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'run.started', { automation: 'review' }, { treeCommit: 'tree-0' })], stateOf('r-20261212100000-aaaa', 'completed', { treeCommit: 'tree-0' }));
    const runs = (await s.request('GET', '/api/runs', { cookie: s.owner.cookie })).json().runs;
    expect(runs[0]).toMatchObject({ historical: true, displayName: 'Review' });
  });

  it('teaching returns the envelope with handles only', async () => {
    const s = await start();
    const sam = (await s.request('GET', '/api/me', { cookie: s.member.cookie })).json().person;
    const answered = event('r-20261212100000-aaaa', 2, 'gate.answered', { gate: 'approval', answer: 'approve', reason: 'fine', accepted: true, approver: { id: sam.handle, name: sam.handle } }, { stage: 'review', source: 'person', component: 'gates' });
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'run.started', { automation: 'review' }), answered], stateOf('r-20261212100000-aaaa', 'running'));
    const r = await s.request('GET', '/api/runs/r-20261212100000-aaaa/events/2/teaching', { cookie: s.owner.cookie });
    expect(r.status).toBe(200);
    expect(r.json().event).toEqual(answered);
    expect(r.json().teaching.related.statement.id).toBe('S-080');
    expect(r.text).toContain(sam.handle);
    expect(r.text).not.toContain('Sam Ortiz');
    expect((await s.request('GET', '/api/runs/r-20261212100000-aaaa/events/9/teaching', { cookie: s.owner.cookie })).status).toBe(404);
    expect((await s.request('GET', '/api/runs/r-20261212100000-aaaa/events/x/teaching', { cookie: s.owner.cookie })).status).toBe(404);
  });

  it('factory lists each tree\'s check, commit and scripts', async () => {
    const s = await start();
    const read = await s.request('GET', '/api/factory', { cookie: s.owner.cookie });
    // A script outside the repository is named by its file name alone: no directory of it reaches the browser.
    for (const leak of [OUTSIDE, path.dirname(OUTSIDE), JSON.stringify(OUTSIDE).slice(1, -1), OUTSIDE_DIR, tmpdir(), JSON.stringify(tmpdir()).slice(1, -1)]) expect(read.text).not.toContain(leak);
    const trees = read.json();
    expect(trees.map((t: { name: string }) => t.name)).toEqual(['broken', 'gate-demo']);
    const [broken, demo] = trees;
    expect(broken).toMatchObject({ name: 'broken', commit: 'tree-2', check: { ok: false, findings: ['factory.yaml: schemaVersion must be "0.1"'] } });
    expect(demo).toMatchObject({ name: 'gate-demo', commit: 'tree-1', check: { ok: true, findings: [] } });
    expect(demo.files).toContainEqual({ path: 'factory.yaml', kind: 'factory' });
    expect(demo.automations.none.map((c: CommandInfo) => c.command)).toEqual(['review']);
    expect(demo.scripts).toEqual([{ key: 'gate-demo/review', file: SCRIPT }, { key: 'gate-demo/review@later', file: 'later-review.yaml', outside: true }]);
    expect(broken.scripts).toEqual([]);
    for (const t of trees) {
      for (const sc of t.scripts.filter((x: { outside?: boolean }) => !x.outside)) expect((await s.request('GET', `/api/source?file=${encodeURIComponent(sc.file)}`, { cookie: s.owner.cookie })).status).toBe(200);
    }
    const file = (await s.request('GET', '/api/factory/gate-demo/file?path=factory.yaml', { cookie: s.owner.cookie })).json();
    expect(file.file.path).toBe('factory.yaml');
    expect(Array.isArray(file.annotations)).toBe(true);
    expect((await s.request('GET', '/api/factory/gate-demo/file?path=../../package.json', { cookie: s.owner.cookie })).status).toBe(404);
    // A Markdown file's reading: its front matter as data and its body as a syntax tree, for the app's fixed tag table.
    const worker = (await s.request('GET', '/api/factory/gate-demo/file?path=workers%2Fforeman%2Fworker.md&read=1', { cookie: s.owner.cookie })).json();
    expect(worker.meta).toEqual({ description: 'Routes the work.', workerRole: 'foreman' });
    expect(worker.body.type).toBe('root');
    expect(JSON.stringify(worker.body)).toContain('You are the foreman.');
    expect(JSON.stringify(worker.body)).not.toContain('workerRole');
    expect(file.meta).toBeUndefined();
    // The syntax tree carries no source positions: the app never reads them.
    expect(JSON.stringify(worker.body)).not.toContain('"position"');
    expect(file.file.tooLarge).toBeUndefined();
    expect((await s.request('GET', '/api/factory/constructor/walkthrough', { cookie: s.owner.cookie })).status).toBe(404);
    expect((await s.request('GET', '/api/factory/gate-demo/walkthrough', { cookie: s.owner.cookie })).json()[0].trigger.automation).toBe('review');
    expect(Array.isArray((await s.request('GET', '/api/factory/gate-demo/history', { cookie: s.owner.cookie })).json())).toBe(true);
  });

  it('a file too large to show is flagged, and its reading is not parsed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gf-tree-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    fs.cpSync(gateDemo.tree.root, dir, { recursive: true });
    mkdirSync(path.join(dir, 'notes'));
    writeFileSync(path.join(dir, 'notes', 'big.md'), `---\ndescription: big\n---\n${'x'.repeat(300 * 1024)}`);
    const s = await start({ brokenDir: dir });
    const big = (await s.request('GET', `/api/factory/broken/file?path=${encodeURIComponent('notes/big.md')}&read=1`, { cookie: s.owner.cookie })).json();
    expect(big.file.tooLarge).toBe(301);
    expect(big.body).toBeUndefined();
    expect(big.meta).toBeUndefined();
    // A reading is parsed once per file and served again from memory.
    const url = `/api/factory/gate-demo/file?path=${encodeURIComponent('workers/foreman/worker.md')}&read=1`;
    const first = await s.request('GET', url, { cookie: s.owner.cookie });
    expect((await s.request('GET', url, { cookie: s.owner.cookie })).text).toBe(first.text);
  });

  it('architecture, guide, versions and revision answer from what was computed at start', async () => {
    const s = await start();
    const arch = (await s.request('GET', '/api/architecture', { cookie: s.owner.cookie })).json();
    expect(arch.scorecard).toEqual(architecture.scorecard);
    expect(arch.commits).toEqual(architecture.commits);
    const lines = Object.entries(arch.testLines as Record<string, Record<string, number>>);
    expect(lines.length).toBeGreaterThan(0);
    for (const [stmt, files] of lines.slice(0, 5)) for (const [file, line] of Object.entries(files)) expect(sources.testLine(stmt, file)).toBe(line);
    const guide = (await s.request('GET', '/api/guide', { cookie: s.owner.cookie })).json();
    expect(guide.map((g: { event: unknown }) => g.event)).toEqual([null, null, null, null, null]);
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'automation.matched', { automation: 'review' })], null);
    const ran = (await s.request('GET', '/api/guide?run=r-20261212100000-aaaa', { cookie: s.owner.cookie })).json();
    expect(ran[0].event).toMatchObject({ seq: 1, kind: 'automation.matched' });
    expect((await s.request('GET', '/api/versions', { cookie: s.owner.cookie })).json()).toEqual(VERSIONS);
    expect((await s.request('GET', '/api/revision', { cookie: s.owner.cookie })).json()).toEqual({ signature: 'sig-1', stale: false });
  });

  it('live pushes revision when the watch turns stale', async () => {
    const s = await start();
    const a = await s.live(s.owner.cookie);
    s.revision.stale = true;
    expect(await until(() => a.messages.find((m) => m.type === 'revision'))).toEqual({ type: 'revision', stale: true });
    expect(a.messages.filter((m) => m.type === 'revision')).toHaveLength(1);
  });

  it('websocket refuses a foreign Origin or no session', async () => {
    const s = await start();
    expect(await s.upgrade({ Cookie: s.owner.cookie, Origin: 'http://evil.test' })).toBe(403);
    expect(await s.upgrade({ Cookie: s.owner.cookie, Origin: '' })).toBe(403);
    expect(await s.upgrade({})).toBe(401);
    expect(await s.upgrade({ Cookie: `${s.cookieName}=nope` })).toBe(401);
    expect(await s.upgrade({ Cookie: s.owner.cookie })).toBe(101);
  });

  it('websocket refuses a foreign Host, even with a good Origin and session', async () => {
    const s = await start();
    for (const Host of ['evil.test', `evil.test:${s.port}`, `localhost:${s.port}`]) expect(await s.upgrade({ Cookie: s.owner.cookie, Host }), Host).toBe(403);
    expect(await s.upgrade({ Cookie: s.owner.cookie, Host: s.host })).toBe(101);
  });

  it('revoked session closes the socket', async () => {
    const s = await start();
    const sam = await s.live(s.member.cookie);
    const ana = await s.live(s.owner.cookie);
    const t0 = Date.now();
    expect(await s.auth.revokeSession(s.member.sessionId)).toBe(true);
    expect(await sam.closed).toBe(4401);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(ana.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('signing out ends the session and its sockets', async () => {
    const s = await start();
    const sam = await s.live(s.member.cookie);
    const r = await s.request('POST', '/api/signout', { cookie: s.member.cookie, body: {} });
    expect(r.status).toBe(200);
    expect(String(r.headers['set-cookie']?.[0])).toMatch(new RegExp(`^${s.cookieName}=; .*Max-Age=0`));
    expect(await sam.closed).toBe(4401);
    expect((await s.request('GET', '/api/me', { cookie: s.member.cookie })).status).toBe(401);
  });

  it('live pushes a room message and a run event', async () => {
    const s = await start();
    const a = await s.live(s.owner.cookie);
    await s.request('POST', '/api/room', { cookie: s.member.cookie, body: { text: 'hello' } });
    const room = await until(() => a.messages.find((m) => m.type === 'room'));
    expect(room.message).toMatchObject({ seq: 1, text: 'hello' });

    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'run.started', { automation: 'review' })], stateOf('r-20261212100000-aaaa', 'running'));
    const ev = await until(() => a.messages.find((m) => m.type === 'event'));
    expect(ev.event).toMatchObject({ run: 'r-20261212100000-aaaa', seq: 1, kind: 'run.started' });
    expect(ev.item).toMatchObject({ seq: 1, kind: 'run.started', title: expect.any(String) });
    const first = await until(() => a.messages.find((m) => m.type === 'run'));
    expect(first.summary).toMatchObject({ id: 'r-20261212100000-aaaa', status: 'running', displayName: 'Review' });

    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 2, 'turn')], null);
    await until(() => a.messages.find((m) => m.type === 'event' && m.event.seq === 2));
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 3, 'run.completed', {}, { outcome: 'completed', cost: { usd: 0.5, inputTokens: 1, outputTokens: 1 } })], stateOf('r-20261212100000-aaaa', 'completed'));
    const done = await until(() => a.messages.find((m) => m.type === 'run' && m.summary.status === 'completed'));
    expect(done.summary.costUsd).toBe(0.5);
    // the turn changed nothing a summary shows: no run message for it
    expect(a.messages.filter((m) => m.type === 'run')).toHaveLength(2);
    await until(() => a.messages.find((m) => m.type === 'cost'));
    const foreman = await until(() => a.messages.find((m) => m.type === 'room' && m.message.author.kind === 'foreman'));
    expect(foreman.message).toMatchObject({ text: 'Run r-20261212100000-aaaa completed.', run: 'r-20261212100000-aaaa' });
  });

  it('a live event carries only what the clients read, never a whole payload', async () => {
    const s = await start();
    const a = await s.live(s.owner.cookie);
    const RUN = 'r-20261212100000-aaaa';
    const big = 'x'.repeat(500_000);
    s.writeRun(RUN, [
      event(RUN, 1, 'tool.result', { output: big, tool: 'read_file' }, { component: 'host' }),
      event(RUN, 2, 'move.rejected', { tool: 'transition', rule: 'run.not-running', message: 'Not now.', args: { note: big } }),
      event(RUN, 3, 'gate.answered', { gate: 'approval', accepted: false, answer: 'maybe', reason: 'Not sure yet.', approver: { id: 'member-aaaaaa', name: 'member-aaaaaa' } }),
    ], stateOf(RUN, 'running'));
    await until(() => (a.messages.filter((m) => m.type === 'event').length === 3 ? true : undefined));
    const sent = a.messages.filter((m) => m.type === 'event');
    expect(sent.map((m) => m.event)).toEqual([
      { run: RUN, seq: 1, kind: 'tool.result', component: 'host', payload: {} },
      { run: RUN, seq: 2, kind: 'move.rejected', component: 'engine', payload: { tool: 'transition', rule: 'run.not-running', message: 'Not now.' } },
      { run: RUN, seq: 3, kind: 'gate.answered', component: 'engine', payload: { gate: 'approval', accepted: false } },
    ]);
    // The timeline item is the read model's own, capped card text.
    for (const m of sent) expect(JSON.stringify(m).length).toBeLessThan(8_000);
  });

  it('the foreman posts a requester question and a stop', async () => {
    const s = await start();
    s.writeRun('r-20261212100000-aaaa', [event('r-20261212100000-aaaa', 1, 'requester.asked', { question: 'Which branch?' }), event('r-20261212100000-aaaa', 2, 'run.stopped', { rule: 'limit.cost', message: 'The run cap was reached.' })], stateOf('r-20261212100000-aaaa', 'stopped'));
    await expect.poll(async () => (await s.room.list()).map((m) => m.text), { timeout: 3000 }).toEqual(['Which branch?', 'Run r-20261212100000-aaaa stopped: The run cap was reached.']);
    expect((await s.room.list()).every((m) => m.author.kind === 'foreman' && m.run === 'r-20261212100000-aaaa')).toBe(true);
  });

  describe('foreman posts across restarts', () => {
    const RUN = 'r-20261212100000-aaaa';
    const SENTINEL = 'r-20261212150000-0000';
    const shared = () => {
      const stateDir = mkdtempSync(path.join(tmpdir(), 'gf-server-'));
      cleanups.unshift(() => rmSync(stateDir, { recursive: true, force: true }));
      return { stateDir, messages: new MemoryCollection<RoomMessage>() };
    };
    const write = (stateDir: string, run: string, events: RunEvent[]) => {
      mkdirSync(path.join(stateDir, 'runs', run), { recursive: true });
      appendFileSync(path.join(stateDir, 'runs', run, 'events.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    };
    const texts = async (m: MemoryCollection<RoomMessage>) => (await m.list()).sort((a, b) => a.seq - b.seq).map((x) => x.text);
    /** Waits until the server has posted for every event before a sentinel run it is given now. */
    const settled = async (stateDir: string, m: MemoryCollection<RoomMessage>, n: number) => {
      const run = SENTINEL.replace(/0000$/, String(n).padStart(4, '0'));
      write(stateDir, run, [event(run, 1, 'run.completed', {}, { outcome: 'completed' })]);
      await expect.poll(async () => (await texts(m)).includes(`Run ${run} completed.`), { timeout: 3000 }).toBe(true);
    };

    it('restart with an unposted requester.asked posts it once', async () => {
      const { stateDir, messages } = shared();
      write(stateDir, RUN, [event(RUN, 1, 'run.started', { automation: 'review' }), event(RUN, 2, 'requester.asked', { question: 'Which branch?' })]);
      const a = await start({ join: false, stateDir, messages });
      await settled(stateDir, messages, 1);
      expect((await texts(messages)).filter((t) => t === 'Which branch?')).toHaveLength(1);
      const posted = (await messages.list()).find((x) => x.text === 'Which branch?')!;
      expect(posted.author).toEqual({ kind: 'foreman', run: RUN, seq: 2 });
      await a.close();
    });

    it('a second restart posts nothing new', async () => {
      const { stateDir, messages } = shared();
      write(stateDir, RUN, [event(RUN, 1, 'requester.asked', { question: 'Which branch?' }), event(RUN, 2, 'run.stopped', { message: 'The run cap was reached.' })]);
      const a = await start({ join: false, stateDir, messages });
      await settled(stateDir, messages, 1);
      await a.close();
      const before = await texts(messages);
      expect(before).toEqual(['Which branch?', `Run ${RUN} stopped: The run cap was reached.`, `Run ${SENTINEL.replace(/0000$/, '0001')} completed.`]);
      const b = await start({ join: false, stateDir, messages });
      await settled(stateDir, messages, 2);
      expect(await texts(messages)).toEqual([...before, `Run ${SENTINEL.replace(/0000$/, '0002')} completed.`]);
      await b.close();
    });

    it('an event written during shutdown is posted on the next start', async () => {
      const { stateDir, messages } = shared();
      const a = await start({ join: false, stateDir, messages });
      write(stateDir, RUN, [event(RUN, 1, 'requester.asked', { question: 'Which branch?' }), event(RUN, 2, 'run.completed', {}, { outcome: 'completed' })]);
      await a.close();
      const b = await start({ join: false, stateDir, messages });
      await settled(stateDir, messages, 1);
      const all = await texts(messages);
      expect(all.filter((t) => t === 'Which branch?')).toHaveLength(1);
      expect(all.filter((t) => t === `Run ${RUN} completed.`)).toHaveLength(1);
      await b.close();
    });

    it('a start pushes no old event to a socket', async () => {
      const { stateDir, messages } = shared();
      write(stateDir, RUN, [event(RUN, 1, 'run.started', { automation: 'review' }), event(RUN, 2, 'requester.asked', { question: 'Which branch?' })]);
      const s = await start({ stateDir, messages });
      const live = await s.live(s.owner.cookie);
      await settled(stateDir, messages, 1);
      // The server sends the sentinel's event before its room post, but the socket may not have received it yet when
      // the post lands: wait for it there. A socket's messages arrive in order, so nothing sent before it is missed.
      const runs = () => live.messages.filter((m) => m.type === 'event').map((m) => m.event.run);
      await expect.poll(runs, { timeout: 3000 }).toContain(SENTINEL.replace(/0000$/, '0001'));
      expect(runs()).toEqual([SENTINEL.replace(/0000$/, '0001')]);
    });
  });

  it('join is rate limited', async () => {
    const s = await start({ join: false });
    for (let i = 1; i <= 10; i++) {
      const r = await s.request('POST', '/api/join', { body: { token: 'x', name: 'Ana Lima' } });
      expect(r.status, `try ${i}`).toBe(400);
    }
    const r = await s.request('POST', '/api/join', { body: { token: 'x', name: 'Ana Lima' } });
    expect(r.status).toBe(429);
    expect(r.json()).toEqual({ error: 'Too many tries. Wait a minute and try again.' });
  });

  it('close stops the code index and every socket', async () => {
    const s = await start();
    const a = await s.live(s.owner.cookie);
    await cleanups.pop()!(); // the server's own clean-up
    expect(await a.closed).toBeGreaterThan(0);
    expect(s.codeIndex.close).toHaveBeenCalledTimes(1);
  });
});

describe('run files', () => {
  const RUN = '0e1c6a52-4444-5aaa-8aaa-000000000001';
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
  const PAGE = '<!doctype html><script>alert(document.cookie)</script>';

  async function deployment() {
    const fake = await fakeDeployment();
    cleanups.push(() => fake.close());
    fake.runs.set(RUN, {
      state: stateOf(RUN, 'completed'), events: [event(RUN, 1, 'run.started')],
      files: { 'city.html': { bytes: Buffer.from(PAGE), contentType: 'text/html; charset=utf-8' }, 'city.png': { bytes: PNG, contentType: 'image/png' } },
    });
    const reader = new AwsReader(new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS }));
    return { fake, reader };
  }

  it('proxies a deployment run\'s HTML only as a sandboxed download, and its PNG unsniffed', async () => {
    const { fake, reader } = await deployment();
    const s = await start({ reader, files: reader });
    const html = await s.request('GET', `/api/runs/${RUN}/files/city.html`, { cookie: s.member.cookie });
    expect(html.status).toBe(200);
    expect(html.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(html.headers['content-disposition']).toBe('attachment; filename="city.html"');
    expect(html.headers['content-security-policy']).toBe('sandbox');
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    expect(html.text).toBe(PAGE);
    const png = await s.request('GET', `/api/runs/${RUN}/files/city.png`, { cookie: s.member.cookie });
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.headers['cache-control']).toBe('private, max-age=300');
    expect(png.headers['content-disposition']).toBeUndefined();
    expect(Number(png.headers['content-length'])).toBe(PNG.length);
    // the room's cookie never travels to the deployment; the signature does
    const fileReads = fake.seen.filter((x) => x.url.includes('/files/'));
    expect(fileReads.length).toBe(2);
    for (const x of fileReads) {
      expect(x.headers.cookie).toBeUndefined();
      expect(String(x.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 /);
    }
  });

  it('serves a file only to a member, and only a run file name of a known run', async () => {
    const { fake, reader } = await deployment();
    const s = await start({ reader, files: reader });
    const before = fake.seen.filter((x) => x.url.includes('/files/')).length;
    const anon = await s.request('GET', `/api/runs/${RUN}/files/city.html`);
    expect(anon.status).toBe(401);
    expect(anon.headers['content-disposition']).toBeUndefined();
    for (const name of ['..%2Fcity.png', 'CITY.PNG', 'city.svg', '.png', 'a%2Fb.png']) {
      expect((await s.request('GET', `/api/runs/${RUN}/files/${name}`, { cookie: s.member.cookie })).status, name).toBe(404);
    }
    expect((await s.request('GET', `/api/runs/${RUN}/files/other.png`, { cookie: s.member.cookie })).status).toBe(404);
    expect((await s.request('GET', '/api/runs/0e1c6a52-4444-5aaa-8aaa-000000000009/files/city.png', { cookie: s.member.cookie })).status).toBe(404);
    expect((await s.request('GET', `/api/runs/${RUN}/files/city.png/more`, { cookie: s.member.cookie })).status).toBe(404);
    // only the one real name that was not there reached the deployment
    expect(fake.seen.filter((x) => x.url.includes('/files/')).length - before).toBe(1);
  });

  it('serves a local run\'s files from its state directory with the same headers', async () => {
    const s = await start();
    const run = 'r-20261215100000-cafe';
    s.writeRun(run, [event(run, 1, 'run.started')], stateOf(run, 'completed'));
    mkdirSync(path.join(s.stateDir, 'runs', run, 'files'), { recursive: true });
    writeFileSync(path.join(s.stateDir, 'runs', run, 'files', 'city.html'), PAGE);
    writeFileSync(path.join(s.stateDir, 'runs', run, 'files', 'city.png'), PNG);
    const html = await s.request('GET', `/api/runs/${run}/files/city.html`, { cookie: s.owner.cookie });
    expect(html.status).toBe(200);
    expect(html.headers['content-disposition']).toBe('attachment; filename="city.html"');
    expect(html.headers['content-security-policy']).toBe('sandbox');
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    const png = await s.request('GET', `/api/runs/${run}/files/city.png`, { cookie: s.owner.cookie });
    expect(png.headers['cache-control']).toBe('private, max-age=300');
    expect(png.headers['content-type']).toBe('image/png');
    expect((await s.request('GET', `/api/runs/${run}/files/missing.png`, { cookie: s.owner.cookie })).status).toBe(404);
    expect((await s.request('GET', `/api/runs/${run}/files/city.png`)).status).toBe(401);
  });

  it('serves the demo seed\'s pocket-city picture where the room asks for it, as an unsniffed PNG', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'gf-server-seed-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    await seedDemo(stateDir, ROOT, { publicUrl: 'http://127.0.0.1:4399' });
    const reader = new FileRunReader(stateDir);
    const runs = await Promise.all((await reader.list()).map(async (id) => ({ id, state: await reader.state(id) })));
    const city = runs.find((r) => r.state?.automation === 'city' && r.state.status === 'completed');
    expect(city, 'the seeded pocket-city run').toBeDefined();
    const s = await start({ stateDir });
    const png = await s.request('GET', `/api/runs/${city!.id}/files/city.png`, { cookie: s.member.cookie });
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.headers['cache-control']).toBe('private, max-age=300');
    expect(png.headers['content-disposition']).toBeUndefined();
    expect(png.bytes.equals(readFileSync(path.join(ROOT, 'examples', 'scripts', 'pocket-city', 'fixtures', 'city.png')))).toBe(true);
    expect((await s.request('GET', `/api/runs/${city!.id}/files/city.png`)).status).toBe(401);
  });
});

describe('a published picture in the room', () => {
  const RUN = 'r-20261215100000-c1c1';
  const asked = (run: string, seq: number, text = 'Gion, Kyoto') =>
    event(run, seq, 'turn', {
      message: `Draw the place.\n\n${REQUESTER_HEADER}\n${JSON.stringify({ requesterContent: true, text, requester: { id: 'member-aaaaaa', name: 'member-aaaaaa' }, excerpt: [] }, null, 2)}`,
    }, { worker: 'foreman' });
  const published = (run: string, seq: number, name: string, sha: string) =>
    event(run, seq, 'file.published', { name, contentType: name.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8', bytes: 11, sha256: sha, stage: 'draw', worker: 'cartographer' }, { stage: 'draw', worker: 'cartographer' });
  const cards = async (room: Room) => (await room.list()).filter((m) => m.file !== undefined);
  const card = (run: string, seq: number) => ({
    author: { kind: 'foreman', run, seq }, run, text: 'Published city.png from stage draw.', file: { name: 'city.png', seq, label: 'Gion, Kyoto' },
  });

  it('posts one card per published PNG version, linking to its run, and none for the page', async () => {
    const s = await start();
    const live = await s.live(s.member.cookie);
    s.writeRun(RUN, [event(RUN, 1, 'run.started', { automation: 'city' }), asked(RUN, 2), published(RUN, 3, 'city.png', 'a'.repeat(64)), published(RUN, 4, 'city.html', 'b'.repeat(64))], stateOf(RUN, 'running'));
    await expect.poll(async () => (await cards(s.room)).length, { timeout: 3000 }).toBe(1);
    // A redraw publishes city.png again: a second card, for the new version.
    s.writeRun(RUN, [published(RUN, 5, 'city.png', 'c'.repeat(64))], null);
    await expect.poll(async () => (await cards(s.room)).length, { timeout: 3000 }).toBe(2);
    expect(await cards(s.room)).toMatchObject([card(RUN, 3), card(RUN, 5)]);
    // Pushed to the room as they are posted, and the live event names the file, so an open run page can show it.
    await expect.poll(() => live.messages.filter((m) => m.type === 'room' && m.message.file).map((m) => m.message.file.seq), { timeout: 3000 }).toEqual([3, 5]);
    const pushed = live.messages.find((m) => m.type === 'event' && m.event.seq === 5);
    expect(pushed.event.payload).toEqual({ name: 'city.png', contentType: 'image/png', sha256: 'c'.repeat(64), stage: 'draw' });
  });

  it('a restart posts no card again, and catches up one it missed', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'gf-server-'));
    cleanups.unshift(() => rmSync(stateDir, { recursive: true, force: true }));
    const messages = new MemoryCollection<RoomMessage>();
    const write = (events: RunEvent[]) => {
      mkdirSync(path.join(stateDir, 'runs', RUN), { recursive: true });
      appendFileSync(path.join(stateDir, 'runs', RUN, 'events.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    };
    write([event(RUN, 1, 'run.started', { automation: 'city' }), asked(RUN, 2), published(RUN, 3, 'city.png', 'a'.repeat(64))]);
    const a = await start({ join: false, stateDir, messages });
    await expect.poll(async () => (await messages.list()).filter((m) => m.file).length, { timeout: 3000 }).toBe(1);
    await a.close();
    write([published(RUN, 4, 'city.png', 'b'.repeat(64)), event(RUN, 5, 'run.completed', {}, { outcome: 'completed' })]);
    const b = await start({ join: false, stateDir, messages });
    await expect.poll(async () => (await messages.list()).some((m) => m.text === `Run ${RUN} completed.`), { timeout: 3000 }).toBe(true);
    await b.close();
    // One server per state directory: a third start, after the second stopped, replays every event and posts nothing.
    const before = (await messages.list()).length;
    const c = await start({ join: false, stateDir, messages });
    await new Promise((r) => setTimeout(r, 300));
    await c.close();
    expect((await messages.list()).length).toBe(before);
    expect((await messages.list()).filter((m) => m.file).map((m) => m.file!.seq)).toEqual([3, 4]);
  });

  it('in --api mode, the card comes from the deployment\'s event stream, once', async () => {
    const RUN_API = '0e1c6a52-5555-5aaa-8aaa-000000000001';
    const fake = await fakeDeployment();
    cleanups.push(() => fake.close());
    fake.runs.set(RUN_API, { state: stateOf(RUN_API, 'running', { seq: 2 }), events: [event(RUN_API, 1, 'run.started', { automation: 'city' }), asked(RUN_API, 2)], files: {} });
    const reader = new AwsReader(new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS }));
    const tailer = new AwsTailer(reader, { runMs: 20, listMs: 20 });
    const s = await start({ reader, files: reader, tailer });
    await expect.poll(() => fake.seen.filter((x) => x.url.startsWith(`/runs/${RUN_API}/events`)).length, { timeout: 3000 }).toBeGreaterThan(0);
    const run = fake.runs.get(RUN_API)!;
    run.events.push(published(RUN_API, 3, 'city.png', 'a'.repeat(64)));
    run.state = stateOf(RUN_API, 'running', { seq: 3 });
    await expect.poll(async () => (await cards(s.room)).length, { timeout: 5000 }).toBe(1);
    expect((await cards(s.room))[0]).toMatchObject(card(RUN_API, 3));
    await new Promise((r) => setTimeout(r, 200));
    expect(await cards(s.room)).toHaveLength(1);
  });
});

describe('deployment notices', () => {
  it('says in the room, once each, when the deployment cannot be reached and when it answers again', async () => {
    const notice = new Set<(n: { kind: string; reachable: boolean; message: string }) => void>();
    const tailer: SurfaceTailer = {
      on: () => () => undefined, start: () => undefined, stop: async () => undefined, tick: async () => undefined,
      onNotice: (fn) => {
        notice.add(fn);
        return () => void notice.delete(fn);
      },
    };
    const s = await start({ tailer });
    const live = await s.live(s.member.cookie);
    for (const fn of notice) fn({ kind: 'deployment.unreachable', reachable: false, message: "Can't reach the deployment. Retrying." });
    await expect.poll(async () => (await s.room.list()).map((m) => m.text)).toEqual(["Can't reach the deployment. Retrying."]);
    for (const fn of notice) fn({ kind: 'deployment.reachable', reachable: true, message: 'The deployment answers again.' });
    await expect.poll(async () => (await s.room.list()).map((m) => m.text)).toEqual(["Can't reach the deployment. Retrying.", 'The deployment answers again.']);
    expect((await s.room.list()).every((m) => m.author.kind === 'system')).toBe(true);
    await expect.poll(() => live.messages.filter((m) => m.type === 'deployment')).toEqual([
      { type: 'deployment', reachable: false, message: "Can't reach the deployment. Retrying." },
      { type: 'deployment', reachable: true, message: 'The deployment answers again.' },
    ]);
  });
});

describe('no principal reaches a browser (T6-5)', () => {
  const ARN = 'arn:aws:iam::111122223333:role/acme-operator';
  const STS = 'arn:aws:sts::111122223333:assumed-role/acme-operator/dana-session';
  const RUN = '0e1c6a52-6666-5aaa-8aaa-000000000001';
  const OUTSIDE = '0e1c6a52-6666-5aaa-8aaa-000000000002';
  const leaks = (text: string) => expect(text).not.toMatch(/111122223333|arn:aws|acme-operator|dana-session/);

  function answeredRun(run: string, approver: { id: string; name: string }) {
    const events = [
      event(run, 1, 'run.started', { automation: 'review' }),
      event(run, 2, 'gate.opened', { gate: 'approval', outputs: 'approve | reject' }, { stage: 'review' }),
      event(run, 3, 'gate.answered', { gate: 'approval', answer: 'approve', reason: 'fine', accepted: true, approver }, { stage: 'review', source: 'person', component: 'gates' }),
      event(run, 4, 'run.stopped', { message: `the runner role ${ARN} may not do that` }),
    ];
    const state = stateOf(run, 'stopped', {
      seq: 4, gates: [{ stage: 'review', gate: 'approval', status: 'answered', openedAt: events[1]!.time, at: events[2]!.time, answer: 'approve', reason: 'fine', approver }],
    } as Partial<RunState>);
    return { events, state };
  }

  it('in --api mode, the runs list, a run\'s page and the inspector show a handle or operator, never the ARN', async () => {
    const fake = await fakeDeployment();
    cleanups.push(() => fake.close());
    fake.runs.set(RUN, { ...answeredRun(RUN, { id: STS, name: 'member-abcdef via dana-session' }), files: {} });
    fake.runs.set(OUTSIDE, { ...answeredRun(OUTSIDE, { id: ARN, name: 'dana-session' }), files: {} });
    const reader = new AwsReader(new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS }));
    const s = await start({ reader, files: reader });
    await reader.events(RUN);
    await reader.events(OUTSIDE);
    const list = await s.request('GET', '/api/runs', { cookie: s.member.cookie });
    leaks(list.text);
    const page = await s.request('GET', `/api/runs/${RUN}`, { cookie: s.member.cookie });
    expect(page.status).toBe(200);
    leaks(page.text);
    expect(page.json().summary.answers.map((a: { by: string }) => a.by)).toEqual(['member-abcdef']);
    const outside = await s.request('GET', `/api/runs/${OUTSIDE}`, { cookie: s.member.cookie });
    leaks(outside.text);
    expect(outside.json().summary.answers.map((a: { by: string }) => a.by)).toEqual(['operator']);
    for (const seq of [3, 4]) {
      const r = await s.request('GET', `/api/runs/${RUN}/events/${seq}/teaching`, { cookie: s.member.cookie });
      expect(r.status).toBe(200);
      leaks(r.text);
    }
    const answered = (await s.request('GET', `/api/runs/${RUN}/events/3/teaching`, { cookie: s.member.cookie })).json().event;
    expect(answered.payload.approver).toEqual({ id: 'member-abcdef', name: 'member-abcdef' });
    const stopped = (await s.request('GET', `/api/runs/${RUN}/events/4/teaching`, { cookie: s.member.cookie })).json().event;
    expect(stopped.payload.message).toBe('the runner role arn:…:role may not do that');
  });

  it('in every mode, the room stream (pushed events and foreman posts) carries no ARN', async () => {
    const s = await start();
    const live = await s.live(s.member.cookie);
    const run = 'r-20261215110000-beef';
    const { events, state } = answeredRun(run, { id: STS, name: 'member-abcdef via dana-session' });
    s.writeRun(run, events, state);
    await expect.poll(async () => (await s.room.list()).map((m) => m.text), { timeout: 5000 }).toContain(`Run ${run} stopped: the runner role arn:…:role may not do that`);
    await expect.poll(() => live.messages.filter((m) => m.type === 'event').length, { timeout: 5000 }).toBe(4);
    leaks(JSON.stringify(live.messages));
    leaks(JSON.stringify(await s.room.list()));
    const item = live.messages.find((m) => m.type === 'event' && m.event.kind === 'gate.answered').item;
    expect(item.explanation).toContain('member-abcdef');
  });
});

describe('the first look at a deployment\'s runs (M-1)', () => {
  it('lists 50 runs never read at once, from their list lines, and reads them in the background', async () => {
    const fake = await fakeDeployment();
    cleanups.push(() => fake.close());
    const ids = Array.from({ length: 50 }, (_, i) => `0e1c6a52-7777-5aaa-8aaa-0000000000${String(i).padStart(2, '0')}`);
    for (const id of ids) fake.runs.set(id, { state: stateOf(id, 'completed', { seq: 1 }), events: [event(id, 1, 'run.started')], files: {}, listed: 'completed' });
    const reader = new AwsReader(new DeploymentApi({ api: fake.url, region: 'eu-west-1', credentials: async () => TEST_CREDENTIALS }));
    await reader.list();
    fake.delay = 1000;
    const s = await start({ reader, files: reader });
    const began = performance.now();
    const r = await s.request('GET', '/api/runs', { cookie: s.member.cookie });
    expect(performance.now() - began).toBeLessThan(800);
    expect(r.json().runs.map((x: { id: string }) => x.id).sort()).toEqual(ids);
    expect(r.json().runs.every((x: { status: string }) => x.status === 'completed')).toBe(true);
    // one run's events and state share one first read
    fake.delay = 0;
    const single = '0e1c6a52-7777-5aaa-8aaa-000000000099';
    fake.runs.set(single, { state: stateOf(single, 'completed', { seq: 1 }), events: [event(single, 1, 'run.started')], files: {} });
    reader.note(single);
    await Promise.all([reader.events(single), reader.state(single)]);
    expect(fake.seen.filter((x) => x.url === `/runs/${single}`).length).toBe(1);
  }, 60_000);
});
