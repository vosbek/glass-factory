import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS, EventBus, Ledger, MemoryLedgerStore, MemorySink,
  egressHook, fenceHook, ledgerHook, leakHook, tapHook, wrapHost,
} from '../src/index.ts';
import type { Hook, HookContext, SessionSpec, ToolCall, ToolHost, ToolResult } from '../src/index.ts';

const base = { run: 'r1', tree: 'acmecorp', treeCommit: 't', runtimeCommit: 'rt', specCommit: 's' };

function treeWith(extra: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gf-hooks-'));
  const put = (p: string, c: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  };
  put('factory.yaml', `name: acmecorp\n${extra}`);
  put('workers/boss/worker.md', '---\nworkerRole: foreman\n---\nYou are boss.\n');
  return loadTree(dir);
}

const spec = (networkPolicy: Record<string, unknown> | null): SessionSpec => ({
  worker: 'boss', systemPrompt: '', harness: { type: 'scripted', model: '', reasoningLevel: null, auth: null },
  runner: null, networkPolicy, secrets: [], mcpServers: {}, skills: [], requiredRepos: [], sources: {},
});

function setup(hooks: (bus: EventBus) => Hook[], networkPolicy: Record<string, unknown> | null = null, secrets: string[] = []) {
  const sink = new MemorySink();
  const bus = new EventBus(base, [sink], { secrets });
  const calls: ToolCall[] = [];
  let content: unknown = 'ok';
  const host: ToolHost = {
    async call(_s, c): Promise<ToolResult> {
      calls.push(c);
      return { id: c.id, ok: true, content };
    },
  };
  const ctx: HookContext = { run: 'r1', session: 's1', worker: 'boss', spec: spec(networkPolicy), bus };
  const wrapped = wrapHost(host, hooks(bus), () => ctx);
  return { wrapped, calls, sink, setContent: (c: unknown) => { content = c; } };
}
const call = (name: string, args: Record<string, unknown> = {}, id = 'c1'): ToolCall => ({ id, name, args });

describe('wrapHost', () => {
  it('runs pre hooks in order, first refusal wins, tool not called, posts still run', async () => {
    const order: string[] = [];
    const mk = (name: string, allow: boolean): Hook => ({
      name,
      pre: () => { order.push(`pre:${name}`); return allow ? { allow: true } : { allow: false, rule: `r.${name}`, message: `no ${name}` }; },
      post: (_c, _k, r) => { order.push(`post:${name}`); return r; },
    });
    const { wrapped, calls } = setup(() => [mk('a', true), mk('b', false), mk('c', false)]);
    const r = await wrapped.call('s1', call('t'));
    expect(r).toEqual({ id: 'c1', ok: false, content: 'no b' });
    expect(calls).toHaveLength(0);
    expect(order).toEqual(['pre:a', 'pre:b', 'post:a', 'post:b', 'post:c']);
  });
});

describe('fenceHook', () => {
  const tree = treeWith(`x-glass-factory:
  fences:
    - { tool: bash, deny: "rm -rf", reason: no recursive delete }
    - { tool: "*", deny: "\\\\.env", reason: no env files }
`);
  it('refuses a matching call, never calls the tool, rule fence.<index>', async () => {
    const { wrapped, calls } = setup(() => [fenceHook(tree)]);
    const r = await wrapped.call('s1', call('bash', { cmd: 'rm -rf /' }));
    expect(r.ok).toBe(false);
    expect(r.content).toContain('no recursive delete');
    const r2 = await wrapped.call('s1', call('read', { path: '/x/.env' }, 'c2'));
    expect(r2).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
    expect((await wrapped.call('s1', call('read', { path: '/x/a.txt' }, 'c3'))).ok).toBe(true);
    expect((await wrapped.call('s1', call('other', { cmd: 'rm -rf /' }, 'c4'))).ok).toBe(true);
  });
  it('reports the fence rule in the verdict', () => {
    const h = fenceHook(tree);
    const ctx = { run: 'r', session: 's', worker: 'w', spec: spec(null), bus: new EventBus(base, [], {}) };
    expect(h.pre!(ctx, call('read', { p: '.env' }))).toMatchObject({ allow: false, rule: 'fence.1' });
  });
  it('invalid regex throws at creation with the index; no fences allows', () => {
    const bad = treeWith('x-glass-factory:\n  fences:\n    - { tool: bash, deny: "(", reason: x }\n');
    expect(() => fenceHook(bad)).toThrow(/fence 0/);
    expect(fenceHook(treeWith('')).pre!({ run: 'r', session: 's', worker: 'w', spec: spec(null), bus: new EventBus(base, [], {}) }, call('x'))).toEqual({ allow: true });
  });
});

describe('egressHook', () => {
  const go = (policy: Record<string, unknown> | null, args: Record<string, unknown>) => {
    const s = setup(() => [egressHook()], policy);
    return s.wrapped.call('s1', call('fetch', args)).then((r) => ({ r, kinds: s.sink.events.map((e) => e.kind), calls: s.calls }));
  };
  it('null policy allows', async () => {
    const { r, kinds } = await go(null, { url: 'https://example.com/x' });
    expect(r.ok).toBe(true);
    expect(kinds).toEqual(['egress.allowed']);
  });
  it('{} denies all', async () => {
    const { r, kinds, calls } = await go({}, { url: 'https://example.com' });
    expect(r.ok).toBe(false);
    expect(kinds).toEqual(['egress.denied']);
    expect(calls).toHaveLength(0);
  });
  it('allowedHosts allows a.example, denies b.example; case-insensitive; port stripped', async () => {
    const p = { allowedHosts: ['a.example'] };
    expect((await go(p, { url: 'https://A.example:8443/p' })).r.ok).toBe(true);
    expect((await go(p, { host: 'a.example:22' })).r.ok).toBe(true);
    expect((await go(p, { url: 'https://b.example' })).r.ok).toBe(false);
  });
  it('deniedHosts wins over allowedHosts; denylist alone allows others', async () => {
    expect((await go({ allowedHosts: ['a.example'], deniedHosts: ['a.example'] }, { host: 'a.example' })).r.ok).toBe(false);
    expect((await go({ deniedHosts: ['x.example'] }, { host: 'y.example' })).r.ok).toBe(true);
    expect((await go({ deniedHosts: ['x.example'] }, { host: 'x.example' })).r.ok).toBe(false);
  });
  it('walks args deeply; every host must be allowed; no hosts means no events', async () => {
    const p = { allowedHosts: ['a.example'] };
    expect((await go(p, { nested: [{ url: 'https://a.example' }, { host: 'b.example' }] })).r.ok).toBe(false);
    const none = await go({}, { path: '/tmp/x' });
    expect(none.r.ok).toBe(true);
    expect(none.kinds).toEqual([]);
  });
  it('an unparseable url is refused when a policy applies', async () => {
    expect((await go({ allowedHosts: ['a.example'] }, { url: 'not a url' })).r.ok).toBe(false);
    expect((await go(null, { url: 'not a url' })).r.ok).toBe(true);
  });
});

describe('leakHook', () => {
  it('redacts secret values from the result and the event', async () => {
    const { wrapped, sink, setContent } = setup(() => [tapHook(), leakHook(['hunter2-token'])], null, ['hunter2-token']);
    setContent({ out: 'key hunter2-token here' });
    const r = await wrapped.call('s1', call('read'));
    expect(r.content).toEqual({ out: 'key [redacted] here' });
    expect(JSON.stringify(sink.events)).not.toContain('hunter2');
    expect(sink.events.find((e) => e.kind === 'tool.result')!.redactions).toBe(1);
  });
});

describe('tapHook', () => {
  it('emits tool.call and tool.result carrying the verdicts', async () => {
    const tree = treeWith('x-glass-factory:\n  fences:\n    - { tool: bash, deny: "rm", reason: nope }\n');
    const { wrapped, sink } = setup(() => [tapHook(), fenceHook(tree), egressHook()]);
    await wrapped.call('s1', call('read', { path: 'a' }, 'c1'));
    await wrapped.call('s1', call('bash', { cmd: 'rm x' }, 'c2'));
    const ev = sink.events.filter((e) => e.kind === 'tool.call' || e.kind === 'tool.result');
    expect(ev.map((e) => [e.kind, e.payload['id']])).toEqual([['tool.call', 'c1'], ['tool.result', 'c1'], ['tool.call', 'c2'], ['tool.result', 'c2']]);
    expect(ev[0]).toMatchObject({ session: 's1', worker: 'boss', payload: { name: 'read', args: { path: 'a' } } });
    expect(ev[1]!.payload['verdicts']).toEqual([{ hook: 'fence', allow: true }, { hook: 'egress', allow: true }]);
    expect(ev[1]!.payload['ok']).toBe(true);
    expect(ev[3]!.payload['verdicts']).toEqual([{ hook: 'fence', allow: false, rule: 'fence.0', message: 'nope' }]);
    expect(ev[3]!.payload['ok']).toBe(false);
  });
});

describe('ledgerHook', () => {
  it('refuses once maxTurns tool calls are used', async () => {
    const ledger = new Ledger(new MemoryLedgerStore(), { ...DEFAULT_LIMITS, maxTurns: 2 }, () => new Date('2026-12-11T10:00:00Z'));
    const { wrapped, calls } = setup(() => [ledgerHook(ledger)]);
    expect((await wrapped.call('s1', call('t', {}, 'a'))).ok).toBe(true);
    expect((await wrapped.call('s1', call('t', {}, 'b'))).ok).toBe(true);
    const r = await wrapped.call('s1', call('t', {}, 'c'));
    expect(r).toMatchObject({ ok: false });
    expect(String(r.content)).toContain('2 turns');
    expect(calls).toHaveLength(2);
  });
});
