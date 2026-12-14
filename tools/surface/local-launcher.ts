// The local launcher: the surface's RunLauncher over the engine in this process, with the scripted harness. A room
// command starts the automation whose chat trigger names it, with the D-6 entry `gf run` builds; a gate answer goes to
// `answerGate` with the answerer's handle as both the approver's id and name, one answer at a time per run, and the run
// goes on with the script named for that answer (`<tree>/<automation>@<answer>`), else the automation's own. Scripts
// are files: none is built here, and no tree, command or answer is named here. Events go to the engine's own JSONL sink
// at <stateDir>/runs/<id>/events.jsonl, the one file the run reader and the tailer read.
// @anchor support: the surface's local RunLauncher, driving the engine in-process with scripted runs and one answer per gate
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { answerGate, Carrier, compileGraph, fenceHook, FileRunStore, gateAlternatives, loadScript, matchEntry, RunRefused, startRun } from '@glass-factory/runtime';
import type { Entry, GateRecord, RunEvent, RunState, Script } from '@glass-factory/runtime';
import { automationsByMode, HANDLE, Mutex } from '@glass-factory/surface';
import type { AnswerRequest, AnswerResult, CommandInfo, RunLauncher, StartRequest } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { depsFor, metaPath, newRunId } from '../run/local.ts';
import type { RunMeta } from '../run/local.ts';
import { treeCommitOf } from '../run/tree-pin.ts';
import { eventsIn, RUN_DIR } from './file-reader.ts';

/** The plain copy of the launcher's refusals. */
export const LAUNCHER_COPY = {
  noScript: (key: string) => `No local script for ${key}. Add one with --script ${key}=<file>.`,
  badScript: (key: string) => `The local script for ${key} could not be read. Check the file given with --script.`,
  failed: 'This definition failed local checks. See Factory.',
  treeChanged: 'This factory changed after the run started. Restore that revision to answer.',
  noTree: 'The factory this run started on is not loaded here.',
  noCommand: (command: string) => `No automation answers /${command}.`,
  noRun: 'No run has that id.',
  notOpen: 'This gate is not open.',
  reopened: 'This gate has opened again since. Answer the gate that is open now.',
  notMember: 'Only a member of the room can answer a gate.',
} as const;

export interface LocalLauncherOptions {
  stateDir: string;
  /** Each tree's directory, keyed by the name its factory.yaml gives it (the name its runs carry). */
  trees: Record<string, string>;
  /** `<tree>/<automation>` or `<tree>/<automation>@<answer>` to a script file. */
  scripts: Record<string, string>;
  /** Trees that failed their local checks: their commands are listed, and refused. */
  failed?: Iterable<string>;
}

const own = <T>(rec: Record<string, T>, key: string): T | undefined => (Object.hasOwn(rec, key) ? rec[key] : undefined);
const refused = (message: string): AnswerResult => ({ ok: false, reason: 'refused', message });
const notOpen = (message: string): AnswerResult => ({ ok: false, reason: 'not-open', message });

/** Whether `answer` starts with `alt` as a whole word or phrase, as the carrier matches a gate answer. */
const answerMatches = (answer: string, alt: string): boolean =>
  answer === alt || (answer.startsWith(alt) && !/[\p{L}\p{N}_-]/u.test(answer.charAt(alt.length)));

/** Every alternative a gate of `tree` lists in its `outputs`, once each, in blueprint order: the answers no name may equal. */
export function gateAnswers(tree: Tree): string[] {
  const graph = compileGraph(tree);
  const out = new Set<string>();
  for (const stage of graph?.stages.values() ?? []) for (const g of stage.gates) for (const alt of gateAlternatives(g.outputs ?? '')) out.add(alt);
  return [...out];
}

export class LocalLauncher implements RunLauncher {
  private readonly stateDir: string;
  private readonly dirs: Record<string, string> = {};
  private readonly trees: Record<string, Tree> = {};
  private readonly scripts: Record<string, string>;
  private readonly failed: Set<string>;
  /** One lock per run with answers in flight; dropped when its last answer settles, so the map never grows. */
  private readonly locks = new Map<string, { mutex: Mutex; users: number }>();

  constructor(opts: LocalLauncherOptions) {
    this.stateDir = path.resolve(opts.stateDir);
    for (const [name, dir] of Object.entries(opts.trees)) {
      const tree = loadTree(dir);
      if (tree.name !== name) throw new Error(`The tree in ${dir} is named ${tree.name}, not ${name}.`);
      this.dirs[name] = path.resolve(dir);
      this.trees[name] = tree;
    }
    this.scripts = { ...opts.scripts };
    this.failed = new Set(opts.failed ?? []);
  }

  /** Every enabled automation with a chat/command trigger, one entry per command, trees in name order. */
  async commands(): Promise<CommandInfo[]> {
    return Object.keys(this.trees)
      .sort()
      .flatMap((name) => Object.values(automationsByMode(this.trees[name]!)).flat())
      .sort((a, b) => (a.tree < b.tree ? -1 : a.tree > b.tree ? 1 : 0) || (a.automation < b.automation ? -1 : a.automation > b.automation ? 1 : 0));
  }

  /** Starts the automation `req` names and runs it to its first wait or its end. */
  async start(req: StartRequest): Promise<{ run: string } | { refused: string }> {
    const info = (await this.commands()).find((c) => c.tree === req.tree && c.automation === req.automation && c.command === req.command);
    if (!info) return { refused: LAUNCHER_COPY.noCommand(req.command) };
    if (this.failed.has(info.tree)) return { refused: LAUNCHER_COPY.failed };
    const key = `${info.tree}/${info.automation}`;
    const file = own(this.scripts, key);
    if (file === undefined) return { refused: LAUNCHER_COPY.noScript(key) };
    const script = this.script(file);
    if (script === null) return { refused: LAUNCHER_COPY.badScript(key) };
    const dir = this.dirs[info.tree]!;
    // The tree as it is on disk now: the run is pinned to what it runs on.
    const tree = this.load(dir, info.tree);
    if (tree === null) return { refused: LAUNCHER_COPY.failed };

    // The D-6 entry `gf run` builds; every person in it is a handle.
    const entry: Entry = { provider: 'chat', event: 'command', fields: { command: info.command }, text: req.text, excerpt: req.excerpt === '' ? [] : [req.excerpt] };
    if (HANDLE.test(req.requester)) entry.requester = { id: req.requester, name: req.requester };
    const match = matchEntry(tree, entry).find((m) => m.automation === info.automation);
    if (!match) return { refused: LAUNCHER_COPY.noCommand(req.command) };

    const id = this.claim();
    writeFileSync(metaPath(this.stateDir, id), `${JSON.stringify({ tree: dir, script: path.resolve(file) } satisfies RunMeta, null, 2)}\n`);
    await startRun(depsFor(tree, dir, script, this.stateDir, id, id), match, info.mode, entry);
    return { run: id };
  }

  /**
   * Answers an open gate, one answer at a time per run: the first answer to a gate opening wins and the run goes on;
   * a later one gets `already-answered` with who answered and when. An unknown gate, an answer outside the gate's
   * outputs, or a tree changed since the run started is refused before the engine writes anything.
   */
  answer(req: AnswerRequest): Promise<AnswerResult> {
    if (typeof req.run !== 'string' || !RUN_DIR.test(req.run)) return Promise.resolve(notOpen(LAUNCHER_COPY.noRun));
    let lock = this.locks.get(req.run);
    if (!lock) this.locks.set(req.run, (lock = { mutex: new Mutex(), users: 0 }));
    const held = lock;
    held.users++;
    return held.mutex.run(() => this.answerNow(req)).finally(() => {
      if (--held.users === 0 && this.locks.get(req.run) === held) this.locks.delete(req.run);
    });
  }

  private async answerNow(req: AnswerRequest): Promise<AnswerResult> {
    if (typeof req.by !== 'string' || !HANDLE.test(req.by)) return refused(LAUNCHER_COPY.notMember);
    const store = new FileRunStore(path.join(this.stateDir, 'runs'));
    const state = await store.load(req.run);
    if (!state) return notOpen(LAUNCHER_COPY.noRun);
    const openedAt = typeof req.openedAt === 'string' && req.openedAt !== '' ? req.openedAt : undefined;

    const open = state.status === 'waiting' ? state.gates.find((g) => g.stage === req.stage && g.gate === req.gate && g.status === 'open') : undefined;
    if (!open || (openedAt !== undefined && open.openedAt !== openedAt)) {
      const first = this.answeredBefore(state, req, openedAt);
      if (first) return first;
      return notOpen(open ? LAUNCHER_COPY.reopened : LAUNCHER_COPY.notOpen);
    }

    const dir = own(this.dirs, state.tree);
    if (dir === undefined) return refused(LAUNCHER_COPY.noTree);
    if (this.failed.has(state.tree)) return refused(LAUNCHER_COPY.failed);
    if (treeCommitOf(dir) !== state.treeCommit) return refused(LAUNCHER_COPY.treeChanged);
    const tree = this.load(dir, state.tree);
    if (tree === null) return refused(LAUNCHER_COPY.failed);

    // The carrier's own check, so a refused answer never reaches the run: the room only ever records accepted ones.
    const graph = compileGraph(tree);
    const decision = new Carrier(tree, graph).validateGateAnswer(req.stage, req.gate, typeof req.answer === 'string' ? req.answer : '');
    if (!decision.ok) return { ok: false, reason: 'refused', message: decision.message, rule: decision.rule };

    const base = `${state.tree}/${state.automation}`;
    const said = req.answer.trim().toLowerCase();
    const outputs = graph?.stages.get(req.stage)?.gates.find((g) => g.name === req.gate)?.outputs ?? '';
    const alt = gateAlternatives(outputs).find((a) => answerMatches(said, a));
    const key = alt !== undefined && own(this.scripts, `${base}@${alt}`) !== undefined ? `${base}@${alt}` : base;
    const file = own(this.scripts, key);
    if (file === undefined) return refused(LAUNCHER_COPY.noScript(base));
    const script = this.script(file);
    if (script === null) return refused(LAUNCHER_COPY.badScript(key));

    const seq = state.seq;
    try {
      await answerGate(depsFor(tree, dir, script, this.stateDir, undefined, req.run), req.run, req.stage, req.gate, {
        text: req.answer,
        approver: { id: req.by, name: req.by },
        reason: req.reason,
        ...(openedAt !== undefined ? { openedAt } : {}),
      });
    } catch (e) {
      if (!(e instanceof RunRefused)) throw e;
      if (e.rule === 'run.tree-changed') return refused(LAUNCHER_COPY.treeChanged);
      const now = await store.load(req.run);
      const first = now ? this.answeredBefore(now, req, openedAt) : null;
      if (first) return first;
      return notOpen(e.rule === 'gate.answer-stale' ? LAUNCHER_COPY.reopened : LAUNCHER_COPY.notOpen);
    }
    // The engine's word on it: an accepted gate.answered of this gate written by this call.
    const written = this.events(req.run).filter((e) => e.seq > seq && e.kind === 'gate.answered' && e.stage === req.stage && e.payload.gate === req.gate);
    if (written.some((e) => e.payload.accepted === true)) return { ok: true };
    const why = written.find((e) => typeof e.payload.message === 'string')?.payload.message;
    return refused(typeof why === 'string' ? why : LAUNCHER_COPY.notOpen);
  }

  /** Who answered this gate opening first, and when: from its record in the state, else from the accepted event. */
  private answeredBefore(state: RunState, req: AnswerRequest, openedAt: string | undefined): AnswerResult | null {
    const rec: GateRecord | undefined = state.gates.find(
      (g) => g.stage === req.stage && g.gate === req.gate && g.status === 'answered' && (openedAt === undefined || g.openedAt === openedAt),
    );
    if (rec?.approver) return { ok: false, reason: 'already-answered', by: rec.approver.id, at: rec.at ?? '' };
    // A loop back into the stage drops its gate records; the events keep every answer.
    const accepted = this.events(req.run).filter(
      (e) => e.kind === 'gate.answered' && e.payload.accepted === true && e.stage === req.stage && e.payload.gate === req.gate && (openedAt === undefined || e.time >= openedAt),
    );
    const first = openedAt === undefined ? accepted[accepted.length - 1] : accepted[0];
    const approver = first?.payload.approver as { id?: unknown } | undefined;
    return first && typeof approver?.id === 'string' ? { ok: false, reason: 'already-answered', by: approver.id, at: first.time } : null;
  }

  private events(run: string): RunEvent[] {
    try {
      return eventsIn(readFileSync(path.join(this.stateDir, 'runs', run, 'events.jsonl'), 'utf8'), run);
    } catch {
      return [];
    }
  }

  /** The tree in `dir` as it is now, or null when it no longer loads under its name or its x-glass-factory is invalid. */
  private load(dir: string, name: string): Tree | null {
    try {
      const tree = loadTree(dir);
      if (tree.name !== name) return null;
      fenceHook(tree);
      return tree;
    } catch {
      return null;
    }
  }

  private script(file: string): Script | null {
    try {
      return loadScript(file);
    } catch {
      return null;
    }
  }

  /** A fresh run id whose directory this call made, so two starts in one second never share one. */
  private claim(): string {
    const runs = path.join(this.stateDir, 'runs');
    mkdirSync(runs, { recursive: true });
    for (;;) {
      const id = newRunId();
      try {
        mkdirSync(path.join(runs, id));
        return id;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
  }
}
