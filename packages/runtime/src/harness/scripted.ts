// Replays a YAML script of turns so runs can be exercised without a model. Everything it produces is
// labelled source 'scripted': not spec semantics. A `file` step publishes a run file as a session would (D-31).
// @anchor deviation L-9 D-31: local runs replay a scripted harness in place of a model, labelled not spec semantics; a script's file step publishes a run file from beside the script
import { readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import type { EventInput } from '../events/envelope.ts';
import { publishRunFile, runFilesOf } from '../run-files.ts';
import type { RunFileStore } from '../run-files.ts';
import type { Harness, Session, SessionState, ToolDef, ToolHost, TurnOutcome } from './port.ts';
import type { SessionSpec } from '../session-spec.ts';

/**
 * A step of a scripted turn. `file` publishes the file at `from` (an absolute path once loaded: the script names it
 * relative to its own directory, and never outside it) as the run file `name` (D-31).
 */
export type ScriptStep =
  | { say: string }
  | { call: string; args: Record<string, unknown> }
  | { final: unknown }
  | { file: { name: string; from: string } };
export type Script = { workers: Record<string, ScriptStep[][]> };

/** Where a scripted session's `file` steps publish: the run's files, and the run's bus. */
export interface ScriptFiles {
  tree: string;
  run: string;
  store: RunFileStore;
  emit: (e: EventInput) => void;
}

const bad = (reason: string): never => {
  throw new Error(`invalid script: ${reason}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Whether `path` is `base` itself or outside it. */
const leaves = (base: string, path: string): boolean => {
  const rel = relative(base, path);
  return rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

/**
 * A `file` step's `from`, resolved against the script's directory: its real path, links resolved, which must be in
 * that directory's real path too. One that leaves it, by `..` or by a link, or that is not there, is refused.
 */
function fileFrom(base: string, from: string, where: string): string {
  if (from === '' || isAbsolute(from)) return bad(`${where}: file.from must be a path relative to the script's directory`);
  const abs = resolve(base, from);
  if (leaves(base, abs)) return bad(`${where}: file.from "${from}" leaves the script's directory`);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return bad(`${where}: file.from "${from}" does not exist`);
  }
  if (leaves(realpathSync(base), real)) return bad(`${where}: file.from "${from}" leaves the script's directory (by a link)`);
  return real;
}

export function loadScript(path: string): Script {
  const base = dirname(resolve(path));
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
        if (keys[0] === 'file') {
          const f = step.file;
          if (!isObj(f) || Object.keys(f).sort().join() !== 'from,name') return bad(`${where}: file needs exactly a name and a from`);
          if (typeof f.name !== 'string' || typeof f.from !== 'string') return bad(`${where}: file.name and file.from must be strings`);
          return { file: { name: f.name, from: fileFrom(base, f.from, where) } };
        }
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
    private readonly files?: ScriptFiles,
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
      } else if ('file' in step) await this.publish(step.file);
      else final = step.final;
    }
    return { text: said.join('\n'), toolCalls, usage: { ...USAGE }, final };
  }

  async save(): Promise<SessionState> {
    return { id: this.id, worker: this.worker, harnessType: this.harnessType, data: { next: this.next } };
  }

  /** A `file` step: the file beside the script, published as the run file `name` (or refused), with its event. */
  private async publish(file: { name: string; from: string }): Promise<void> {
    const f = this.files;
    if (f === undefined) throw new Error(`files.unavailable: worker ${this.worker}'s script publishes "${file.name}", but this run keeps no run files`);
    const bytes = await readFile(file.from);
    f.emit(await publishRunFile(runFilesOf(f.store, f.tree, f.run), file.name, bytes, { worker: this.worker, component: 'harness', source: 'scripted', session: this.id }));
  }
}

/**
 * Cursors are per session, not per worker: two sessions of one worker started from the same harness each replay
 * from turn 0, so concurrent runs sharing a harness never steal each other's turns. A script describes one run.
 */
export class ScriptedHarness implements Harness {
  readonly type = 'scripted';
  readonly source = 'scripted' as const;

  /** `files`: where `file` steps publish; without it a `file` step fails its turn (`files.unavailable`). */
  constructor(
    private readonly script: Script,
    private readonly host: ToolHost,
    private readonly files?: ScriptFiles,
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
    return new ScriptedSession(id, worker, this.type, Object.hasOwn(this.script.workers, worker) ? this.script.workers[worker]! : [], this.host, next, this.files);
  }
}
