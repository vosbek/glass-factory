import { describe, expect, it } from 'vitest';
import { LocalInvoker, RemoteHarness, WORKER_EVENT_KINDS } from '../src/index.ts';
import type { AgentInvoker, EventInput, SessionSpec, StepRequest, StepResponse, ToolCall, ToolHost } from '../src/index.ts';

const spec = (worker: string, runner: string | null = 'base'): SessionSpec =>
  ({ worker, systemPrompt: '', harness: { type: 'x', model: '', reasoningLevel: null, auth: null }, runner, networkPolicy: null, secrets: [], mcpServers: {}, skills: [], requiredRepos: [], sources: {} }) as SessionSpec;

const OUTCOME = { text: 'done', toolCalls: 2, usage: { usd: 0.02, inputTokens: 10, outputTokens: 5 }, final: null };
const tap = (kind: 'tool.call' | 'tool.result', name: string): EventInput => ({ kind, source: 'runtime', component: 'hooks.tap', payload: { name } });

/** An invoker that answers each step from a list and records what it was sent. */
function scripted(responses: Array<StepResponse | Error | 'hang'>) {
  const sent: Array<{ target: { runtime: string; session: string }; body: StepRequest }> = [];
  const invoker: AgentInvoker = {
    async invoke(target, body) {
      sent.push({ target, body: structuredClone(body) });
      const r = responses.shift();
      if (r === undefined) throw new Error('no more responses');
      if (r === 'hang') return new Promise<StepResponse>(() => undefined);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { sent, invoker };
}

interface RigOpts {
  held?: () => string | null;
  stepTimeoutMs?: number;
  /** Runs inside the driver's host before it answers a runtime tool call. */
  onCall?: (c: ToolCall) => void;
}

function rig(responses: Array<StepResponse | Error | 'hang'>, opts: RigOpts = {}) {
  const { sent, invoker } = scripted(responses);
  const emitted: EventInput[] = [];
  const calls: ToolCall[] = [];
  const { onCall, ...rest } = opts;
  const host: ToolHost = {
    async call(_s, c) {
      calls.push(c);
      onCall?.(c);
      return { id: c.id, ok: true, content: `ran ${c.name}` };
    },
  };
  const h = new RemoteHarness({
    invoker, runtimeFor: (s) => `rt-${s.runner ?? 'default'}`, host, source: 'scripted', type: 'remote',
    run: 'run-1', emit: (e) => emitted.push(e), ...rest,
  });
  return { h, sent, emitted, calls };
}

const call = (name: string): ToolCall => ({ id: `c-${name}`, name, args: { reason: 'r' } });
const state = (data: unknown) => ({ id: 's-1', worker: 'foreman', harnessType: 'scripted', data });

describe('RemoteHarness', () => {
  it('steps a turn: message, each runtime tool call through the host, tool-result, until turn-end; events in order', async () => {
    const r = rig([
      { kind: 'tool-call', call: call('dispatch_stage'), events: [tap('tool.call', 'bash'), tap('tool.result', 'bash')] },
      { kind: 'tool-call', call: call('transition'), events: [] },
      { kind: 'turn-end', outcome: OUTCOME, state: state({ next: 1 }), events: [tap('tool.call', 'grep')] },
    ]);
    const s = await r.h.start(spec('foreman'), 's-1');
    const tools = [{ name: 'dispatch_stage', description: '', inputSchema: {} }];
    const out = await s.send('Go.', tools);
    expect(out).toEqual(OUTCOME);
    expect(r.calls.map((c) => c.name)).toEqual(['dispatch_stage', 'transition']);
    expect(r.sent.map((x) => x.body.input.kind)).toEqual(['message', 'tool-result', 'tool-result']);
    expect(r.sent[0]).toEqual({
      target: { runtime: 'rt-base', session: 's-1' },
      body: { op: 'session.step', run: 'run-1', worker: 'foreman', session: 's-1', spec: spec('foreman'), input: { kind: 'message', text: 'Go.', tools } },
    });
    expect(r.sent[1]!.body.input).toEqual({ kind: 'tool-result', result: { id: 'c-dispatch_stage', ok: true, content: 'ran dispatch_stage' } });
    // The worker never names the session or worker of an event: the driver sets both.
    expect(r.emitted.map((e) => [e.kind, e.payload!.name, e.session, e.worker])).toEqual([
      ['tool.call', 'bash', 's-1', 'foreman'], ['tool.result', 'bash', 's-1', 'foreman'], ['tool.call', 'grep', 's-1', 'foreman'],
    ]);
    expect(await s.save()).toEqual(state({ next: 1 }));
  });

  it('sends no state for a new session, the saved state on resume, then the state of the last turn', async () => {
    const end = (n: number): StepResponse => ({ kind: 'turn-end', outcome: OUTCOME, state: state({ next: n }), events: [] });
    const r = rig([end(1), end(4), end(5)]);
    const fresh = await r.h.start(spec('foreman'), 's-1');
    expect(await fresh.save()).toEqual({ id: 's-1', worker: 'foreman', harnessType: 'remote', data: null });
    await fresh.send('a', []);
    expect(r.sent[0]!.body.state).toBeUndefined();
    const resumed = await r.h.resume(spec('foreman'), state({ next: 3 }));
    await resumed.send('b', []);
    expect(r.sent[1]!.body.state).toEqual(state({ next: 3 }));
    await resumed.send('c', []);
    expect(r.sent[2]!.body.state).toEqual(state({ next: 4 }));
    // A saved session that never finished a turn resumes as new.
    const never = await r.h.resume(spec('foreman'), { id: 's-2', worker: 'foreman', harnessType: 'remote', data: null });
    expect(never.id).toBe('s-2');
  });

  it('tells the worker to hold its own tools once the run no longer runs', async () => {
    let status: string | null = null;
    const r = rig(
      [
        { kind: 'tool-call', call: call('open_gate'), events: [] },
        { kind: 'turn-end', outcome: OUTCOME, state: state({}), events: [] },
      ],
      { held: () => status, onCall: () => (status = 'The run is waiting.') },
    );
    const s = await r.h.start(spec('foreman'), 's-1');
    await s.send('Go.', []);
    expect(r.sent[0]!.body.input).not.toHaveProperty('hold');
    expect(r.sent[1]!.body.input).toMatchObject({ kind: 'tool-result', hold: 'The run is waiting.' });
  });

  it('refuses an event kind only the runtime writes: the turn fails', async () => {
    const forged: EventInput = { kind: 'run.completed', source: 'runtime', component: 'engine', payload: {} };
    const r = rig([{ kind: 'turn-end', outcome: OUTCOME, state: state({}), events: [forged] }]);
    const s = await r.h.start(spec('foreman'), 's-1');
    await expect(s.send('Go.', [])).rejects.toThrow(/run\.completed/);
    expect(r.emitted).toEqual([]);
    expect(WORKER_EVENT_KINDS).toContain('tool.result');
    expect(WORKER_EVENT_KINDS).not.toContain('run.completed');
  });

  it('a step whose response never comes fails after stepTimeoutMs', async () => {
    const r = rig(['hang'], { stepTimeoutMs: 20 });
    const s = await r.h.start(spec('foreman'), 's-1');
    await expect(s.send('Go.', [])).rejects.toThrow(/step\.timeout/);
  });

  it('an invoker error ends the send with that error', async () => {
    const r = rig([{ kind: 'tool-call', call: call('dispatch_stage'), events: [] }, new Error('424 session gone')]);
    const s = await r.h.start(spec('foreman'), 's-1');
    await expect(s.send('Go.', [])).rejects.toThrow('424 session gone');
  });
});

describe('LocalInvoker', () => {
  it('hands each step to the handler as plain data, as a network hop would', async () => {
    const seen: StepRequest[] = [];
    const reply: StepResponse = { kind: 'turn-end', outcome: OUTCOME, state: state({ at: new Date(0) }), events: [] };
    const inv = new LocalInvoker({ handle: async (req) => (seen.push(req), reply) });
    const body: StepRequest = { op: 'session.step', run: 'r', worker: 'w', session: 's', spec: spec('w'), input: { kind: 'message', text: 'hi', tools: [] } };
    const out = await inv.invoke({ runtime: 'rt', session: 's' }, body);
    expect(seen[0]).toEqual(body);
    expect(seen[0]).not.toBe(body);
    expect(out).toEqual({ ...reply, state: state({ at: '1970-01-01T00:00:00.000Z' }) });
    expect(inv.calls).toEqual([{ runtime: 'rt', session: 's' }]);
  });
});
