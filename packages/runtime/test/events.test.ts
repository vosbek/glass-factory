import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EVENT_KINDS, EventBus, JsonlSink, MemorySink, redact } from '../src/index.ts';

const base = { run: 'r1', tree: 'acmecorp', treeCommit: 't', runtimeCommit: 'rt', specCommit: 's' };

describe('events', () => {
  it('has exactly 39 kinds', () => {
    expect(EVENT_KINDS).toHaveLength(39);
    expect(new Set(EVENT_KINDS).size).toBe(39);
  });

  it('has the foreman move kinds added for the foreman tools', () => {
    for (const k of ['move.rejected', 'scope.entered', 'gate.skipped', 'requester.asked']) expect(EVENT_KINDS).toContain(k);
  });

  it('seq starts at 1 per bus; time from clock', () => {
    const sink = new MemorySink();
    const clock = () => new Date('2026-12-11T10:00:00.000Z');
    const bus = new EventBus(base, [sink], { clock });
    const a = bus.emit({ kind: 'run.started', source: 'runtime', component: 'x' });
    const b = bus.emit({ kind: 'turn', source: 'scripted', component: 'x' });
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(a.time).toBe('2026-12-11T10:00:00.000Z');
    expect(a).toMatchObject({ schemaVersion: 1, mode: null, spec: [], payload: {}, cost: null, redactions: 0, tree: 'acmecorp' });
    expect(new EventBus(base, [], {}).emit({ kind: 'turn', source: 'runtime', component: 'x' }).seq).toBe(1);
    expect(sink.events).toHaveLength(2);
  });

  it('rejects unknown kind', () => {
    const bus = new EventBus(base, [], {});
    // @ts-expect-error not an event kind
    expect(() => bus.emit({ kind: 'nope', source: 'runtime', component: 'x' })).toThrow('unknown event kind: nope');
  });

  it('redacts secrets and emails, counts them', () => {
    const sink = new MemorySink();
    const bus = new EventBus(base, [sink], { secrets: ['hunter2-token', 'abc'] });
    const e = bus.emit({
      kind: 'tool.result', source: 'harness', component: 'x',
      payload: { out: 'key hunter2-token here', nested: ['mail me at bob@acmecorp.example', 'abc'] },
    });
    expect(e.payload).toEqual({ out: 'key [redacted] here', nested: ['mail me at [redacted]', 'abc'] });
    expect(e.redactions).toBe(2);
    expect(JSON.stringify(sink.events)).not.toContain('hunter2');
    bus.setSecrets(['zzzz']);
    expect(bus.emit({ kind: 'turn', source: 'runtime', component: 'x', payload: { t: 'zzzz zzzz' } }).redactions).toBe(2);
  });

  it('redact leaves keys and non-strings', () => {
    expect(redact({ 'a@b.co': 1, n: null, k: 'a@b.co' }, [])).toEqual({ value: { 'a@b.co': 1, n: null, k: '[redacted]' }, count: 1 });
  });

  it('JsonlSink writes one parseable line per event, creating dirs', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'gf-')), 'a', 'b', 'ev.jsonl');
    const bus = new EventBus(base, [new JsonlSink(p)], {});
    bus.emit({ kind: 'run.started', source: 'runtime', component: 'x' });
    bus.emit({ kind: 'run.completed', source: 'runtime', component: 'x' });
    const lines = readFileSync(p, 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).seq)).toEqual([1, 2]);
  });
});

describe('redact hardening', () => {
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
