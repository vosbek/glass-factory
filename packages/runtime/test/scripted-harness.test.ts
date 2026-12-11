import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ScriptedHarness, ScriptedSession, loadScript } from '../src/index.ts';
import type { Script, SessionSpec, ToolCall, ToolHost, ToolResult } from '../src/index.ts';

const spec = (worker: string): SessionSpec =>
  ({ worker, systemPrompt: '', harness: { type: 'x', model: '', reasoningLevel: null, auth: null }, runner: null, networkPolicy: null, secrets: [], mcpServers: {}, skills: [], requiredRepos: [], sources: {} }) as SessionSpec;

function recorder(ok = true) {
  const calls: Array<{ session: string; call: ToolCall }> = [];
  const host: ToolHost = {
    async call(session, c): Promise<ToolResult> {
      calls.push({ session, call: c });
      return { id: c.id, ok, content: { echoed: c.name } };
    },
  };
  return { calls, host };
}

const script: Script = {
  workers: {
    alpha: [
      [{ say: 'one' }, { call: 'tool_a', args: { x: 1 } }, { say: 'two' }, { call: 'tool_b', args: {} }, { final: { done: true } }],
      [{ say: 'second turn' }],
      [{ final: 'x' }, { final: 'y' }],
    ],
    beta: [[{ say: 'beta turn' }]],
  },
};

describe('ScriptedHarness', () => {
  it('is labelled scripted', () => {
    expect(new ScriptedHarness(script, recorder().host).source).toBe('scripted');
  });

  it('consumes turns in order per worker, with calls in order and final returned', async () => {
    const { calls, host } = recorder();
    const h = new ScriptedHarness(script, host);
    const a = h.start(spec('alpha'), 's1');
    const o1 = await a.send('hi', []);
    expect(o1.text).toBe('one\ntwo');
    expect(o1.toolCalls).toBe(2);
    expect(o1.final).toEqual({ done: true });
    expect(o1.usage).toEqual({ usd: 0.01, inputTokens: 100, outputTokens: 50 });
    expect(calls.map((c) => [c.session, c.call.id, c.call.name, c.call.args])).toEqual([
      ['s1', 's1-0-1', 'tool_a', { x: 1 }],
      ['s1', 's1-0-3', 'tool_b', {}],
    ]);
    const o2 = await a.send('again', []);
    expect(o2).toMatchObject({ text: 'second turn', toolCalls: 0, final: null });
    // other worker has its own cursor
    const b = h.start(spec('beta'), 's2');
    expect((await b.send('m', [])).text).toBe('beta turn');
    expect((await a.send('m', [])).final).toBe('y');
  });

  it('continues after a failed tool result', async () => {
    const { host } = recorder(false);
    const o = await new ScriptedHarness(script, host).start(spec('alpha'), 's').send('m', []);
    expect(o.toolCalls).toBe(2);
    expect(o.final).toEqual({ done: true });
  });

  it('save then resume continues at the next turn', async () => {
    const { host } = recorder();
    const h = new ScriptedHarness(script, host);
    const a = h.start(spec('alpha'), 's1');
    await a.send('m', []);
    const state = a.save();
    expect(state).toEqual({ id: 's1', worker: 'alpha', harnessType: h.type, data: { next: 1 } });
    const r = h.resume(spec('alpha'), state);
    expect((await r.send('m', [])).text).toBe('second turn');
  });

  it('throws when the script is exhausted, and for unknown workers', async () => {
    const h = new ScriptedHarness(script, recorder().host);
    const b = h.start(spec('beta'), 's');
    await b.send('m', []);
    await expect(b.send('m', [])).rejects.toThrow('script exhausted for worker beta');
    await expect(h.start(spec('nobody'), 'q').send('m', [])).rejects.toThrow('script exhausted for worker nobody');
  });

  it('records message and tools on the session', async () => {
    const s = new ScriptedHarness(script, recorder().host).start(spec('beta'), 's') as ScriptedSession;
    await s.send('hello', [{ name: 't', description: 'd', inputSchema: {} }]);
    expect(s.received).toEqual([{ message: 'hello', tools: ['t'] }]);
  });
});

describe('loadScript', () => {
  const load = (text: string) => {
    const p = join(mkdtempSync(join(tmpdir(), 'gf-script-')), 's.yaml');
    writeFileSync(p, text);
    return loadScript(p);
  };

  it('parses yaml', () => {
    expect(load('workers:\n  a:\n    - - say: hi\n      - call: t\n        args: {k: 1}\n      - final: 2\n')).toEqual({
      workers: { a: [[{ say: 'hi' }, { call: 't', args: { k: 1 } }, { final: 2 }]] },
    });
  });

  it.each([
    ['unknown step key', 'workers:\n  a:\n    - - shout: hi\n'],
    ['two keys', 'workers:\n  a:\n    - - say: hi\n        final: 1\n'],
    ['non-array turns', 'workers:\n  a: nope\n'],
    ['turn not array', 'workers:\n  a:\n    - say: hi\n'],
    ['no workers', 'foo: 1\n'],
    ['call without args object', 'workers:\n  a:\n    - - call: t\n'],
  ])('rejects %s', (_n, text) => {
    expect(() => load(text)).toThrow(/^invalid script: /);
  });
});
