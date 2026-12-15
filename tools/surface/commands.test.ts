import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileStores, makeAuth, REFUSALS } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_WARNING, serve, SURFACE_COPY } from './commands.ts';
import type { ServeIo, Surface } from './commands.ts';

vi.setConfig({ testTimeout: 120_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE = path.join(ROOT, 'examples', 'trees', 'gate-demo');
const GATE_NAME = loadTree(GATE).name;
const JOIN = /\/join\/([A-Za-z0-9_-]{43})/;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});
const temp = (prefix: string): string => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** Captures what serve prints; nothing reaches the test log, so no invite link is ever printed. */
function capture(): ServeIo & { text: () => string; errors: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (s) => void out.push(s), err: (s) => void err.push(s), text: () => out.join(''), errors: () => err.join('') };
}

/** An app folder whose index is the sign-in page: what a visitor with no session gets. */
function app(): string {
  const dir = temp('gf-app-');
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Glass Factory</title><main id="join">Sign in</main>');
  return dir;
}

async function start(args: string[], io = capture(), opts: { bindHost?: string } = {}): Promise<{ s: Surface; io: ReturnType<typeof capture>; port: number }> {
  const port = await freePort();
  const s = await serve([...args, '--port', String(port)], io, { appDir: app(), ...opts });
  if (typeof s === 'number') throw new Error(`serve exited ${s}: ${io.errors()}`);
  cleanups.push(() => s.close());
  return { s, io, port };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}
function request(port: number, method: string, url: string, o: { body?: unknown; cookie?: string } = {}): Promise<Reply> {
  const origin = `http://127.0.0.1:${port}`;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, ...(method !== 'GET' ? { Origin: origin, 'Content-Type': 'application/json' } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}) };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(o.body ?? {}));
  });
}

async function join(port: number, printed: string, name: string): Promise<string> {
  const token = JOIN.exec(printed)?.[1];
  if (!token) throw new Error('no link was printed');
  const reply = await request(port, 'POST', '/api/join', { body: { token, name } });
  expect(reply.status).toBe(200);
  return String(reply.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
}

describe('gf surface serve', () => {
  it('serve --demo prints a sign-in link and serves /api/me after join', async () => {
    const state = temp('gf-surface-');
    const { port, io } = await start(['--demo', '--state-dir', state]);
    expect(io.text()).toMatch(new RegExp(`http://127\\.0\\.0\\.1:${port}/join/`));
    const cookie = await join(port, io.text(), 'Visitor');
    const me = await request(port, 'GET', '/api/me', { cookie });
    expect(me.status).toBe(200);
    expect(JSON.parse(me.text).person).toMatchObject({ name: 'Visitor', role: 'owner' });
    const runs = await request(port, 'GET', '/api/runs', { cookie });
    expect(JSON.parse(runs.text).runs.length).toBeGreaterThanOrEqual(5);
    const commands = JSON.parse((await request(port, 'GET', '/api/commands', { cookie })).text) as { command: string }[];
    expect(commands.map((c) => c.command).sort()).toEqual(['city', 'review']);
  });

  it('serve refuses a name that is a gate answer of a loaded tree, or under 3 letters, with the join page copy', async () => {
    const state = temp('gf-surface-');
    const { port, io } = await start(['--demo', '--state-dir', state]);
    const token = JOIN.exec(io.text())![1]!;
    for (const [name, message] of [['Approve', REFUSALS.reserved], ['reject', REFUSALS.reserved], ['Al', REFUSALS.short]] as const) {
      const reply = await request(port, 'POST', '/api/join', { body: { token, name } });
      expect(reply.status).toBe(400);
      expect(reply.text).toContain(message);
    }
    // the link is still good for a name that is neither
    await join(port, io.text(), 'Visitor');
  });

  it('a second --demo start prints a fresh link and seeds nothing more', async () => {
    const state = temp('gf-surface-');
    const first = await start(['--demo', '--state-dir', state]);
    const runs = readdirSync(path.join(state, 'runs')).length;
    await first.s.close();
    const second = await start(['--demo', '--state-dir', state]);
    expect(JOIN.exec(second.io.text())?.[1]).toBeDefined();
    expect(JOIN.exec(second.io.text())?.[1]).not.toBe(JOIN.exec(first.io.text())?.[1]);
    // only the newest demo link works: the one printed before is withdrawn
    const old = JOIN.exec(first.io.text())![1]!;
    expect((await request(second.port, 'POST', '/api/join', { body: { token: old, name: 'Early' } })).status).toBe(400);
    await join(second.port, second.io.text(), 'Visitor');
    expect(readdirSync(path.join(state, 'runs'))).toHaveLength(runs);
  });

  it('--host other than loopback prints the warning', async () => {
    const state = temp('gf-surface-');
    const port = await freePort();
    const io = capture();
    // The test listens on loopback all the same: only the host serve was asked for differs.
    const s = await serve(['--demo', '--state-dir', state, '--host', '0.0.0.0', '--port', String(port), '--public-url', `http://127.0.0.1:${port}`], io, { appDir: app(), bindHost: '127.0.0.1' });
    if (typeof s === 'number') throw new Error(io.errors());
    cleanups.push(() => s.close());
    expect(HOST_WARNING).toBe('Listening beyond this machine: anyone who can reach it can try invite links.');
    expect(io.errors()).toContain(HOST_WARNING);

    const quiet = await start(['--demo', '--state-dir', temp('gf-surface-')]);
    expect(quiet.io.errors()).not.toContain(HOST_WARNING);
  });

  it('a wildcard host needs a public URL', async () => {
    const io = capture();
    expect(await serve(['--state-dir', temp('gf-surface-'), '--host', '0.0.0.0', '--port', String(await freePort())], io, { appDir: app() })).toBe(2);
    expect(io.errors()).toContain(SURFACE_COPY.publicUrl);
  });

  it('--demo never serves an owner link', async () => {
    const state = temp('gf-surface-');
    const { port } = await start(['--demo', '--state-dir', state]);
    for (const url of ['/', '/room', '/join']) {
      const page = await request(port, 'GET', url);
      expect(page.status).toBe(200);
      expect(page.headers.location).toBeUndefined();
      expect(page.text).toContain('id="join"');
      expect(page.text).not.toMatch(JOIN);
    }
    const me = await request(port, 'GET', '/api/me');
    expect(me.status).toBe(401);
    expect(JSON.parse(me.text)).toEqual({ error: REFUSALS.signIn });
  });

  it('a tree that fails its check is loaded but cannot start runs', async () => {
    const state = temp('gf-surface-');
    const tree = path.join(temp('gf-tree-'), 'gate-demo');
    cpSync(GATE, tree, { recursive: true });
    const factory = path.join(tree, 'factory.yaml');
    writeFileSync(factory, readFileSync(factory, 'utf8').replace('schemaVersion: "0.1"', 'schemaVersion: "9.9"'));
    const { port, io } = await start(['--state-dir', state, '--tree', tree, '--script', `${GATE_NAME}/review=${path.join(ROOT, 'examples', 'scripts', 'gate-approve.yaml')}`]);
    const cookie = await join(port, io.text(), 'First owner');
    const trees = JSON.parse((await request(port, 'GET', '/api/factory', { cookie })).text) as { name: string; check: { ok: boolean; findings: string[] } }[];
    expect(trees).toHaveLength(1);
    expect(trees[0]).toMatchObject({ name: GATE_NAME, check: { ok: false } });
    expect(trees[0]!.check.findings.join('\n')).toMatch(/schemaVersion/);
    const posted = await request(port, 'POST', '/api/room', { cookie, body: { text: '/review make it blue' } });
    expect(posted.status).toBe(200);
    expect((JSON.parse(posted.text) as { text: string }[]).map((m) => m.text)).toContain(SURFACE_COPY.failed);
    expect(SURFACE_COPY.failed).toBe('This definition failed local checks. See Factory.');
    expect(existsSync(path.join(state, 'runs')) ? readdirSync(path.join(state, 'runs')) : []).toEqual([]);
  });

  it('a second serve on the same state directory exits', async () => {
    const state = temp('gf-surface-');
    await start(['--demo', '--state-dir', state]);
    const io = capture();
    expect(await serve(['--demo', '--state-dir', state, '--port', String(await freePort())], io, { appDir: app() })).toBe(1);
    expect(io.errors()).toContain(`Another surface is already using ${state}.`);
  });

  it('the lock goes with the server, so the next serve starts', async () => {
    const state = temp('gf-surface-');
    const first = await start(['--demo', '--state-dir', state]);
    await first.s.close();
    await start(['--demo', '--state-dir', state]);
  });

  it('a lock left by a stopped process is taken over', async () => {
    const state = temp('gf-surface-');
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    mkdirSync(path.join(state, 'surface'), { recursive: true });
    writeFileSync(path.join(state, 'surface', 'serve.lock'), `${JSON.stringify({ pid: gone, publicUrl: 'http://127.0.0.1:1' })}\n`);
    const { s } = await start(['--demo', '--state-dir', state]);
    expect(JSON.parse(readFileSync(path.join(state, 'surface', 'serve.lock'), 'utf8')).pid).toBe(process.pid);
    await s.close();
    expect(existsSync(path.join(state, 'surface', 'serve.lock'))).toBe(false);
  });

  it('a first run with no owner prints an owner link, and only the newest one works', async () => {
    const state = temp('gf-surface-');
    const first = await start(['--state-dir', state]);
    expect(first.io.text()).toMatch(JOIN);
    await first.s.close();
    const second = await start(['--state-dir', state]);
    const old = JOIN.exec(first.io.text())![1]!;
    expect((await request(second.port, 'POST', '/api/join', { body: { token: old, name: 'Early' } })).status).toBe(400);
    await join(second.port, second.io.text(), 'First owner');
  });

  it('leaves no usable first-owner invite once an owner exists', async () => {
    const state = temp('gf-surface-');
    const stores = fileStores(path.join(state, 'surface'));
    mkdirSync(path.join(state, 'surface'), { recursive: true });
    const auth = makeAuth({ stores, publicUrl: 'http://127.0.0.1:1' });
    const spare = await auth.createFirstOwnerInvite();
    const used = await auth.createFirstOwnerInvite();
    if (!('link' in spare) || !('link' in used)) throw new Error('no invite');
    const owner = await auth.redeemInvite(used.link.split('/').pop()!, 'First owner');
    if (!('person' in owner)) throw new Error('no owner');

    const { io } = await start(['--state-dir', state]);
    expect(io.text()).not.toMatch(JOIN);
    expect((await stores.invites.list()).filter((i) => i.createdBy === null && !i.usedAt)).toEqual([]);
    // Even with every owner gone, the spare link makes nobody an owner.
    await auth.revokePerson(owner.person.id);
    expect(await auth.redeemInvite(spare.link.split('/').pop()!, 'Late owner')).toMatchObject({ status: 400, message: REFUSALS.invalid });
  });
});

describe('gf surface invite', () => {
  it('prints a link made by the owner, for the role asked', async () => {
    const state = temp('gf-surface-');
    const { invite } = await import('./commands.ts');
    const none = capture();
    expect(await invite(['--state-dir', state], none)).toBe(1);
    expect(none.errors()).toContain(SURFACE_COPY.noOwner);

    const stores = fileStores(path.join(state, 'surface'));
    const auth = makeAuth({ stores, publicUrl: 'http://127.0.0.1:1' });
    const first = await auth.createFirstOwnerInvite();
    if (!('link' in first)) throw new Error('no invite');
    await auth.redeemInvite(first.link.split('/').pop()!, 'First owner');

    const io = capture();
    expect(await invite(['--state-dir', state, '--role', 'member'], io)).toBe(0);
    const token = JOIN.exec(io.text())![1]!;
    const joined = await auth.redeemInvite(token, 'New member');
    expect('person' in joined && joined.person.role).toBe('member');
    const bad = capture();
    expect(await invite(['--state-dir', state, '--role', 'admin'], bad)).toBe(2);
  });
});
