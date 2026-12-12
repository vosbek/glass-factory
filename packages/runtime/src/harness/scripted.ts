// Replays a YAML script of turns so runs can be exercised without a model. Everything it produces is
// labelled source 'scripted': not spec semantics.
// @anchor deviation L-9: local runs replay a scripted harness in place of a model, labelled not spec semantics
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { Harness, Session, SessionState, ToolDef, ToolHost, TurnOutcome } from './port.ts';
import type { SessionSpec } from '../session-spec.ts';

export type ScriptStep = { say: string } | { call: string; args: Record<string, unknown> } | { final: unknown };
export type Script = { workers: Record<string, ScriptStep[][]> };

const bad = (reason: string): never => {
  throw new Error(`invalid script: ${reason}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function loadScript(path: string): Script {
  const doc: unknown = parse(readFileSync(path, 'utf8'));
  if (!isObj(doc) || !isObj(doc.workers)) return bad('expected a top-level `workers` map');
  const workers: Record<string, ScriptStep[][]> = Object.create(null);
  for (const [w, turns] of Object.entries(doc.workers)) {
    if (!Array.isArray(turns)) return bad(`worker ${w}: turns must be an array`);
    workers[w] = turns.map((turn, ti) => {
      if (!Array.isArray(turn)) return bad(`worker ${w} turn ${ti}: a turn must be an array of steps`);
      return turn.map((step, si): ScriptStep => {
        const where = `worker ${w} turn ${ti} step ${si}`;
        if (!isObj(step)) return bad(`${where}: a step must be a map`);
        const keys = Object.keys(step);
        if (keys.length === 0) return bad(`${where}: empty step`);
        if (keys.includes('call')) {
          const extra = keys.filter((k) => k !== 'call' && k !== 'args');
          if (extra.length > 0) return bad(`${where}: unknown step key ${extra[0]}`);
          if (typeof step.call !== 'string') return bad(`${where}: call must be a string`);
          if (!isObj(step.args)) return bad(`${where}: call needs an args map`);
          return { call: step.call, args: Object.fromEntries(Object.entries(step.args)) };
        }
        if (keys.length > 1) return bad(`${where}: a step has exactly one key, got ${keys.join(', ')}`);
        if (keys[0] === 'say') {
          if (typeof step.say !== 'string') return bad(`${where}: say must be a string`);
          return { say: step.say };
        }
        if (keys[0] === 'final') return { final: step.final };
        return bad(`${where}: unknown step key ${keys[0]}`);
      });
    });
  }
  return { workers };
}

const USAGE = { usd: 0.01, inputTokens: 100, outputTokens: 50 } as const;

export class ScriptedSession implements Session {
  /** What each send was given; recorded for tests, does not affect replay. */
  readonly received: Array<{ message: string; tools: string[] }> = [];

  constructor(
    readonly id: string,
    readonly worker: string,
    private readonly harnessType: string,
    private readonly turns: ScriptStep[][],
    private readonly host: ToolHost,
    private next: number,
  ) {}

  async send(message: string, tools: ToolDef[]): Promise<TurnOutcome> {
    this.received.push({ message, tools: tools.map((t) => t.name) });
    const turnIndex = this.next;
    const turn = this.turns[turnIndex];
    if (turn === undefined) throw new Error(`script exhausted for worker ${this.worker}`);
    this.next = turnIndex + 1;
    const said: string[] = [];
    let toolCalls = 0;
    let final: unknown | null = null;
    for (const [stepIndex, step] of turn.entries()) {
      if ('say' in step) said.push(step.say);
      else if ('call' in step) {
        toolCalls += 1;
        await this.host.call(this.id, { id: `${this.id}-${turnIndex}-${stepIndex}`, name: step.call, args: step.args });
      } else final = step.final;
    }
    return { text: said.join('\n'), toolCalls, usage: { ...USAGE }, final };
  }

  async save(): Promise<SessionState> {
    return { id: this.id, worker: this.worker, harnessType: this.harnessType, data: { next: this.next } };
  }
}

/**
 * Cursors are per session, not per worker: two sessions of one worker started from the same harness each replay
 * from turn 0, so concurrent runs sharing a harness never steal each other's turns. A script describes one run.
 */
export class ScriptedHarness implements Harness {
  readonly type = 'scripted';
  readonly source = 'scripted' as const;

  constructor(
    private readonly script: Script,
    private readonly host: ToolHost,
  ) {}

  async start(spec: SessionSpec, id: string): Promise<Session> {
    return this.make(spec.worker, id, 0);
  }

  async resume(spec: SessionSpec, state: SessionState): Promise<Session> {
    const d = state.data;
    const next = isObj(d) && typeof d.next === 'number' ? d.next : 0;
    return this.make(spec.worker, state.id, next);
  }

  private make(worker: string, id: string, next: number): ScriptedSession {
    return new ScriptedSession(id, worker, this.type, Object.hasOwn(this.script.workers, worker) ? this.script.workers[worker]! : [], this.host, next);
  }
}
