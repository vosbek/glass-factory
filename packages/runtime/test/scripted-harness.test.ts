import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalRunFileStore, ScriptedHarness, ScriptedSession, loadScript } from '../src/index.ts';
import type { EventInput, RunFileStore, Script, SessionSpec, ToolCall, ToolHost, ToolResult } from '../src/index.ts';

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
    const a = await h.start(spec('alpha'), 's1');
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
    const b = await h.start(spec('beta'), 's2');
    expect((await b.send('m', [])).text).toBe('beta turn');
    expect((await a.send('m', [])).final).toBe('y');
  });

  it('keeps cursors per session: two sessions of one worker replay independently', async () => {
    const h = new ScriptedHarness(script, recorder().host);
    const a = await h.start(spec('alpha'), 'r1');
    const b = await h.start(spec('alpha'), 'r2');
    expect((await a.send('m', [])).text).toBe('one\ntwo');
    expect((await b.send('m', [])).text).toBe('one\ntwo');
    expect((await a.send('m', [])).text).toBe('second turn');
    expect((await b.send('m', [])).text).toBe('second turn');
  });

  it('continues after a failed tool result', async () => {
    const { host } = recorder(false);
    const o = await (await new ScriptedHarness(script, host).start(spec('alpha'), 's')).send('m', []);
    expect(o.toolCalls).toBe(2);
    expect(o.final).toEqual({ done: true });
  });

  it('save then resume continues at the next turn', async () => {
    const { host } = recorder();
    const h = new ScriptedHarness(script, host);
    const a = await h.start(spec('alpha'), 's1');
    await a.send('m', []);
    const state = await a.save();
    expect(state).toEqual({ id: 's1', worker: 'alpha', harnessType: h.type, data: { next: 1 } });
    const r = await h.resume(spec('alpha'), state);
    expect((await r.send('m', [])).text).toBe('second turn');
  });

  it('throws when the script is exhausted, and for unknown workers', async () => {
    const h = new ScriptedHarness(script, recorder().host);
    const b = await h.start(spec('beta'), 's');
    await b.send('m', []);
    await expect(b.send('m', [])).rejects.toThrow('script exhausted for worker beta');
    await expect((await h.start(spec('nobody'), 'q')).send('m', [])).rejects.toThrow('script exhausted for worker nobody');
    for (const name of ['constructor', 'toString', '__proto__']) {
      await expect((await h.start(spec(name), 'q')).send('m', [])).rejects.toThrow(`script exhausted for worker ${name}`);
    }
  });

  it('records message and tools on the session', async () => {
    const s = (await new ScriptedHarness(script, recorder().host).start(spec('beta'), 's')) as ScriptedSession;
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

  it('keeps a __proto__ worker key as data, not as a prototype', () => {
    const sc = load('workers:\n  __proto__:\n    - - say: hi\n');
    expect(Object.getPrototypeOf(sc.workers)).toBeNull();
    expect(Object.hasOwn(sc.workers, '__proto__')).toBe(true);
  });

  it('keeps a __proto__ args key as an own data key without touching the prototype', () => {
    const sc = load('workers:\n  a:\n    - - call: t\n        args: {__proto__: {polluted: 1}, k: 2}\n');
    const step = sc.workers.a![0]![0] as { args: Record<string, unknown> };
    expect(Object.hasOwn(step.args, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(step.args)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(step.args.k).toBe(2);
  });
});

describe('the scripted file step (D-31)', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 2]);
  const scriptDir = () => {
    const d = mkdtempSync(join(tmpdir(), 'gf-script-'));
    mkdirSync(join(d, 'fixtures'));
    writeFileSync(join(d, 'fixtures', 'city.png'), PNG);
    return d;
  };
  const write = (d: string, text: string) => {
    writeFileSync(join(d, 's.yaml'), text);
    return join(d, 's.yaml');
  };

  it('loadScript resolves `from` against the script\'s own directory', () => {
    const d = scriptDir();
    expect(loadScript(write(d, 'workers:\n  a:\n    - - file: { name: city.png, from: fixtures/city.png }\n'))).toEqual({
      workers: { a: [[{ file: { name: 'city.png', from: resolve(d, 'fixtures', 'city.png') } }]] },
    });
  });

  it.each([
    ['a from that escapes the script dir', 'file: { name: x.png, from: ../x.png }'],
    ['an absolute from', `file: { name: x.png, from: ${JSON.stringify(resolve(tmpdir(), 'x.png'))} }`],
    ['a from that climbs out and back', 'file: { name: x.png, from: fixtures/../../x.png }'],
    ['no name', 'file: { from: fixtures/city.png }'],
    ['no from', 'file: { name: city.png }'],
    ['an extra key', 'file: { name: city.png, from: fixtures/city.png, mode: 777 }'],
    ['a file that is not a map', 'file: city.png'],
  ])('loadScript refuses %s', (_n, step) => {
    expect(() => loadScript(write(scriptDir(), `workers:\n  a:\n    - - ${step}\n`))).toThrow(/^invalid script: /);
  });

  it('loadScript refuses a from that does not exist', () => {
    expect(() => loadScript(write(scriptDir(), 'workers:\n  a:\n    - - file: { name: x.png, from: fixtures/missing.png }\n'))).toThrow(/^invalid script: .*does not exist/);
  });

  // Links on win32 need a privilege the test runner lacks.
  it.skipIf(process.platform === 'win32')('loadScript refuses a from whose real path leaves the script dir: a link inside it pointing out (M-8)', () => {
    const d = scriptDir();
    const outside = mkdtempSync(join(tmpdir(), 'gf-outside-'));
    writeFileSync(join(outside, 'secret.png'), PNG);
    symlinkSync(join(outside, 'secret.png'), join(d, 'fixtures', 'link.png'));
    symlinkSync(outside, join(d, 'fixtures', 'linkdir'));
    for (const from of ['fixtures/link.png', 'fixtures/linkdir/secret.png']) {
      expect(() => loadScript(write(d, `workers:\n  a:\n    - - file: { name: x.png, from: ${from} }\n`)), from).toThrow(/^invalid script: .*leaves the script's directory \(by a link\)/);
    }
  });

  function files() {
    const held = new Map<string, Buffer>();
    const store: RunFileStore = {
      async put(tree, run, name, bytes) {
        held.set(`${tree}/${run}/${name}`, Buffer.from(bytes));
      },
      async get(tree, run, name) {
        const b = held.get(`${tree}/${run}/${name}`);
        return b === undefined ? null : { bytes: b, contentType: 'image/png' };
      },
      async list(tree, run) {
        return [...held.keys()].filter((k) => k.startsWith(`${tree}/${run}/`)).map((k) => k.split('/').pop()!);
      },
      async delete(tree, run, name) {
        held.delete(`${tree}/${run}/${name}`);
      },
    };
    return { store, held };
  }

  it('a file step puts the file in the run\'s files and emits file.published; a bad name emits file.refused and puts nothing', async () => {
    const d = scriptDir();
    writeFileSync(join(d, 'fixtures', 'note.txt'), 'x');
    const sc = loadScript(write(d, 'workers:\n  a:\n    - - file: { name: city.png, from: fixtures/city.png }\n      - file: { name: City.PNG, from: fixtures/city.png }\n      - file: { name: notes.png, from: fixtures/note.txt }\n'));
    const { store, held } = files();
    const emitted: EventInput[] = [];
    const h = new ScriptedHarness(sc, recorder().host, { tree: 'case', run: 'r-1', store, emit: (e) => emitted.push(e) });
    const o = await (await h.start(spec('a'), 's1')).send('m', []);
    expect(o.toolCalls).toBe(0);
    expect([...held.keys()]).toEqual(['case/r-1/city.png']);
    expect(emitted).toEqual([
      {
        kind: 'file.published', source: 'scripted', component: 'harness', spec: ['DEVIATIONS.md D-31'], worker: 'a', session: 's1',
        payload: { name: 'city.png', contentType: 'image/png', bytes: PNG.length, sha256: createHash('sha256').update(PNG).digest('hex'), stage: null, worker: 'a' },
      },
      { kind: 'file.refused', source: 'scripted', component: 'harness', spec: ['DEVIATIONS.md D-31'], worker: 'a', session: 's1', payload: { name: 'City.PNG', reason: 'name', worker: 'a' } },
      { kind: 'file.refused', source: 'scripted', component: 'harness', spec: ['DEVIATIONS.md D-31'], worker: 'a', session: 's1', payload: { name: 'notes.png', reason: 'type', worker: 'a' } },
    ]);
  });

  it('without a run file store (a harness made with none), a file step fails the turn', async () => {
    const d = scriptDir();
    const sc = loadScript(write(d, 'workers:\n  a:\n    - - file: { name: city.png, from: fixtures/city.png }\n'));
    await expect((await new ScriptedHarness(sc, recorder().host).start(spec('a'), 's1')).send('m', [])).rejects.toThrow(/^files\.unavailable: /);
  });
});

describe('LocalRunFileStore (D-31)', () => {
  it('keeps a run\'s files at <state-dir>/runs/<id>/files/<name>: put, get, list, delete', async () => {
    const state = mkdtempSync(join(tmpdir(), 'gf-state-'));
    const store = new LocalRunFileStore(state);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await store.put('case', 'r-1', 'city.png', png, 'image/png');
    expect(await store.get('case', 'r-1', 'city.png')).toEqual({ bytes: png, contentType: 'image/png' });
    expect(await store.list('case', 'r-1')).toEqual(['city.png']);
    await store.delete('case', 'r-1', 'city.png');
    expect(await store.list('case', 'r-1')).toEqual([]);
    expect(await store.get('case', 'r-1', 'city.png')).toBeNull();
    await expect(store.put('case', '../r', 'city.png', png, 'image/png')).rejects.toThrow(/^files\.bad-key: /);
  });
});
