import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EVENT_FIELD_MAX, EVENT_KINDS, EVENT_MAX_BYTES, EventBus, JsonlSink, MemorySink, redact, WORKER_EVENT_KINDS } from '../src/index.ts';
import type { EventSink, RunEvent } from '../src/index.ts';

const base = { run: 'r1', tree: 'acmecorp', treeCommit: 't', runtimeCommit: 'rt', specCommit: 's' };

describe('events', () => {
  it('has exactly 42 kinds', () => {
    expect(EVENT_KINDS).toHaveLength(42);
    expect(new Set(EVENT_KINDS).size).toBe(42);
  });

  it('has the run file kinds (D-31), which a worker session may return in a step', () => {
    for (const k of ['file.published', 'file.refused'] as const) {
      expect(EVENT_KINDS).toContain(k);
      expect(WORKER_EVENT_KINDS).toContain(k);
    }
  });

  it('has the foreman move kinds added for the foreman tools', () => {
    for (const k of ['move.rejected', 'scope.entered', 'gate.skipped', 'requester.asked', 'model.call']) expect(EVENT_KINDS).toContain(k);
  });

  it('seq starts at 1 per bus; time from clock', async () => {
    const sink = new MemorySink();
    const clock = () => new Date('2026-12-11T10:00:00.000Z');
    const bus = new EventBus(base, [sink], { clock });
    const a = bus.emit({ kind: 'run.started', source: 'runtime', component: 'x' });
    const b = bus.emit({ kind: 'turn', source: 'scripted', component: 'x' });
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(a.time).toBe('2026-12-11T10:00:00.000Z');
    expect(a).toMatchObject({ schemaVersion: 1, mode: null, spec: [], payload: {}, cost: null, redactions: 0, tree: 'acmecorp' });
    expect(new EventBus(base, [], {}).emit({ kind: 'turn', source: 'runtime', component: 'x' }).seq).toBe(1);
    await bus.flush();
    expect(sink.events).toHaveLength(2);
  });

  it('rejects unknown kind', () => {
    const bus = new EventBus(base, [], {});
    // @ts-expect-error not an event kind
    expect(() => bus.emit({ kind: 'nope', source: 'runtime', component: 'x' })).toThrow('unknown event kind: nope');
  });

  it('redacts secrets and emails, counts them', async () => {
    const sink = new MemorySink();
    const bus = new EventBus(base, [sink], { secrets: ['hunter2-token', 'abc'] });
    const e = bus.emit({
      kind: 'tool.result', source: 'harness', component: 'x',
      payload: { out: 'key hunter2-token here', nested: ['mail me at bob@acmecorp.example', 'abc'] },
    });
    expect(e.payload).toEqual({ out: 'key [redacted] here', nested: ['mail me at [redacted]', 'abc'] });
    expect(e.redactions).toBe(2);
    await bus.flush();
    expect(JSON.stringify(sink.events)).not.toContain('hunter2');
    bus.setSecrets(['zzzz']);
    expect(bus.emit({ kind: 'turn', source: 'runtime', component: 'x', payload: { t: 'zzzz zzzz' } }).redactions).toBe(2);
  });

  it('redact leaves keys and non-strings', () => {
    expect(redact({ 'a@b.co': 1, n: null, k: 'a@b.co' }, [])).toEqual({ value: { 'a@b.co': 1, n: null, k: '[redacted]' }, count: 1 });
  });

  it('JsonlSink writes one parseable line per event, creating dirs', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'gf-')), 'a', 'b', 'ev.jsonl');
    const bus = new EventBus(base, [new JsonlSink(p)], {});
    bus.emit({ kind: 'run.started', source: 'runtime', component: 'x' });
    bus.emit({ kind: 'run.completed', source: 'runtime', component: 'x' });
    await bus.flush();
    const lines = readFileSync(p, 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).seq)).toEqual([1, 2]);
  });
});

describe('redact hardening', () => {
  it('runs in linear time on a long run of address characters without an @ (a minified file, a base64 blob): I-5', () => {
    const t0 = Date.now();
    const blob = 'Zm9vYmFy'.repeat(64_000);
    expect(redact({ s: blob }, ['sekrit-value']).value).toEqual({ s: blob });
    expect(redact({ s: `${blob} mail ana@example.com` }, []).value).toEqual({ s: `${blob} mail [redacted]` });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('a later secret cannot corrupt an earlier [redacted] marker', () => {
    expect(redact('token-abc and dact', ['token-abc', 'dact', 'reda']).value).toBe('[redacted] and [redacted]');
    expect(redact('xx secret1 yy', ['secret1', 'redacted', 'cret']).value).toBe('xx [redacted] yy');
  });
  it('covers partial overlaps and prefers the longest secret', () => {
    expect(redact('abcdefgh', ['abcdef', 'cdefgh']).value).toBe('[redacted]gh');
    expect(redact('abcdefgh', ['abcd', 'abcdefgh']).value).toEqual('[redacted]');
  });
  it('escapes regex metacharacters in secrets', () => {
    expect(redact('a.b*c(d', ['a.b*c(d']).value).toBe('[redacted]');
    expect(redact('axb', ['a.b+']).value).toBe('axb');
  });
  it('passes Date, Error, Map and class instances through a JSON round-trip', () => {
    class Box { constructor(public note: string) {} }
    const r = redact({ d: new Date('2026-12-11T10:00:00.000Z'), e: new Error('boom hunter2-token'), m: new Map([[1, 2]]), b: new Box('x hunter2-token') }, ['hunter2-token']);
    expect(r.value).toEqual({
      d: '2026-12-11T10:00:00.000Z',
      e: { name: 'Error', message: 'boom [redacted]' },
      m: {},
      b: { note: 'x [redacted]' },
    });
    expect(r.count).toBe(2);
  });
  it('replaces a revisited ancestor with [circular]; shared siblings are fine', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a['self'] = a;
    const shared = { k: 'v' };
    expect(redact({ a, x: shared, y: shared }, []).value).toEqual({ a: { name: 'a', self: '[circular]' }, x: { k: 'v' }, y: { k: 'v' } });
  });
});

describe('EventBus queue and flush', () => {
  it('emit queues; flush writes the queue in order, one event at a time, to every sink', async () => {
    const log: string[] = [];
    const slow: EventSink = {
      async write(e: RunEvent) {
        log.push(`start ${e.seq}`);
        await new Promise((r) => setTimeout(r, 2));
        log.push(`end ${e.seq}`);
      },
    };
    const mem = new MemorySink();
    const bus = new EventBus(base, [slow, mem], {});
    bus.emit({ kind: 'run.started', source: 'runtime', component: 'x' });
    bus.emit({ kind: 'turn', source: 'runtime', component: 'x' });
    expect(mem.events).toEqual([]);
    const first = bus.flush();
    bus.emit({ kind: 'run.completed', source: 'runtime', component: 'x' });
    await Promise.all([first, bus.flush()]);
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
    expect(mem.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    await bus.flush();
    expect(mem.events).toHaveLength(3);
  });

  it('a sink that fails keeps the unwritten events queued and rejects the flush', async () => {
    let fail = true;
    const mem = new MemorySink();
    const flaky: EventSink = { async write(e) { if (fail && e.seq === 2) throw new Error('sink down'); mem.events.push(e); } };
    const bus = new EventBus(base, [flaky], {});
    bus.emit({ kind: 'run.started', source: 'runtime', component: 'x' });
    bus.emit({ kind: 'turn', source: 'runtime', component: 'x' });
    await expect(bus.flush()).rejects.toThrow('sink down');
    expect(mem.events.map((e) => e.seq)).toEqual([1]);
    fail = false;
    await bus.flush();
    expect(mem.events.map((e) => e.seq)).toEqual([1, 2]);
  });
});

describe('events are bounded at the bus (I-5)', () => {
  const base = { run: 'r1', tree: 't', treeCommit: 'tc', runtimeCommit: 'rc', specCommit: 'sc' };
  const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
  const bytes = (e: unknown) => Buffer.byteLength(JSON.stringify(e), 'utf8');

  it('a 300 KB Write: its content is cut to a head with a marker that keeps the original length and sha256; the event stays well under 200 KiB', () => {
    expect(EVENT_MAX_BYTES).toBeLessThanOrEqual(128 * 1024);
    const content = 'line of a generated file\n'.repeat(12_000);
    expect(content.length).toBeGreaterThanOrEqual(300_000);
    const bus = new EventBus(base, []);
    const e = bus.emit({ kind: 'tool.call', source: 'runtime', component: 'hooks.tap', payload: { id: 'c1', name: 'Write', args: { file_path: '/work/big.txt', content } } });
    expect(bytes(e)).toBeLessThan(EVENT_MAX_BYTES);
    const args = e.payload.args as { file_path: string; content: string };
    expect(args.file_path).toBe('/work/big.txt');
    expect(args.content.length).toBeLessThan(content.length);
    expect(content.startsWith(args.content.slice(0, EVENT_FIELD_MAX / 2))).toBe(true);
    expect(args.content).toContain(`[truncated by the runtime: ${content.length} characters, sha256 ${sha(content)}]`);
    expect(e.payload.truncated).toBe(true);
  });

  it('many large fields, or a large result: cut harder until the event fits; small events are left as they are', () => {
    const bus = new EventBus(base, []);
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, 'y'.repeat(EVENT_FIELD_MAX)]));
    const e = bus.emit({ kind: 'tool.result', source: 'runtime', component: 'hooks.tap', payload: { id: 'c2', name: 'mcp__x__dump', ok: true, content: [{ type: 'text', text: 'z'.repeat(500_000) }], many } });
    expect(bytes(e)).toBeLessThan(EVENT_MAX_BYTES);
    expect(JSON.stringify(e)).toContain(`sha256 ${sha('z'.repeat(500_000))}`);
    // Multi-byte text is measured in bytes.
    const wide = bus.emit({ kind: 'tool.call', source: 'runtime', component: 'hooks.tap', payload: { args: { content: '\u{1F600}'.repeat(100_000) } } });
    expect(bytes(wide)).toBeLessThan(EVENT_MAX_BYTES);
    const small = bus.emit({ kind: 'tool.call', source: 'runtime', component: 'hooks.tap', payload: { id: 'c3', name: 'Read', args: { file_path: '/work/a' } } });
    expect(small.payload).toEqual({ id: 'c3', name: 'Read', args: { file_path: '/work/a' } });
  });
});
