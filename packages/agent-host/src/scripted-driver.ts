// The plan 2 scripted harness behind the step protocol: the same script format, replayed one step at a time, so runs
// go end to end through the remote harness without a model. Everything it produces is labelled scripted by its harness.
// @anchor deviation L-9: the scripted script replayed behind the step protocol, in place of a model, labelled not spec semantics
import type { Script, ScriptStep, SessionSpec, SessionState, StepResponse, ToolCall, ToolHost } from '@glass-factory/runtime';
import type { LiveSession, SessionDriver, StepInput } from './session-driver.ts';

/** The usage of every scripted turn, as `ScriptedSession` reports it. */
const USAGE = { usd: 0.01, inputTokens: 100, outputTokens: 50 } as const;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export class ScriptedSessionDriver implements SessionDriver {
  readonly type = 'scripted';

  constructor(private readonly script: Script) {}

  async start(spec: SessionSpec, sessionId: string, sandboxHost: ToolHost): Promise<LiveSession> {
    return new ScriptedLiveSession(sessionId, spec.worker, this.turnsOf(spec.worker), sandboxHost, 0);
  }

  async resume(spec: SessionSpec, state: SessionState, sandboxHost: ToolHost): Promise<LiveSession> {
    const next = isObj(state.data) && typeof state.data.next === 'number' ? state.data.next : 0;
    return new ScriptedLiveSession(state.id, spec.worker, this.turnsOf(spec.worker), sandboxHost, next);
  }

  private turnsOf(worker: string): ScriptStep[][] {
    return Object.hasOwn(this.script.workers, worker) ? this.script.workers[worker]! : [];
  }
}

interface Turn {
  index: number;
  /** The next step of the turn to run. */
  at: number;
  /** The runtime tools sent with the message: only these pause the step; any other call is the session's own tool. */
  runtime: Set<string>;
  said: string[];
  toolCalls: number;
  final: unknown | null;
  /** The runtime tool call this turn is paused on. */
  waiting: string | null;
}

class ScriptedLiveSession implements LiveSession {
  private turn: Turn | null = null;

  constructor(
    readonly id: string,
    private readonly worker: string,
    private readonly turns: ScriptStep[][],
    private readonly sandbox: ToolHost,
    private next: number,
  ) {}

  async step(input: StepInput): Promise<StepResponse> {
    let t = this.turn;
    if (input.kind === 'message') {
      if (t !== null) throw new Error(`session "${this.id}" is in a turn; a new turn cannot start before it ends`);
      const index = this.next;
      if (this.turns[index] === undefined) throw new Error(`script exhausted for worker ${this.worker}`);
      this.next = index + 1;
      t = this.turn = { index, at: 0, runtime: new Set(input.tools.map((d) => d.name)), said: [], toolCalls: 0, final: null, waiting: null };
    } else {
      if (t === null || t.waiting === null) throw new Error(`session "${this.id}" has no tool call waiting for a result`);
      if (input.result.id !== t.waiting) throw new Error(`session "${this.id}" waits for the result of ${t.waiting}, not ${input.result.id}`);
      t.waiting = null;
    }
    return this.run(t);
  }

  async save(): Promise<SessionState> {
    return { id: this.id, worker: this.worker, harnessType: 'scripted', data: { next: this.next } };
  }

  private async run(t: Turn): Promise<StepResponse> {
    const steps = this.turns[t.index]!;
    while (t.at < steps.length) {
      const stepIndex = t.at++;
      const step = steps[stepIndex]!;
      if ('say' in step) t.said.push(step.say);
      else if ('call' in step) {
        t.toolCalls += 1;
        const call: ToolCall = { id: `${this.id}-${t.index}-${stepIndex}`, name: step.call, args: step.args };
        if (t.runtime.has(call.name)) {
          t.waiting = call.id;
          return { kind: 'tool-call', call, events: [] };
        }
        await this.sandbox.call(this.id, call);
      } else if ('file' in step) {
        // A worker host's session publishes what it writes to gf-out/ (D-31); a script names no file here.
        throw new Error(`files.unavailable: worker ${this.worker}'s script publishes "${step.file.name}"; file steps run only in local runs`);
      } else t.final = step.final;
    }
    this.turn = null;
    return {
      kind: 'turn-end',
      outcome: { text: t.said.join('\n'), toolCalls: t.toolCalls, usage: { ...USAGE }, final: t.final },
      state: await this.save(),
      events: [],
    };
  }
}
