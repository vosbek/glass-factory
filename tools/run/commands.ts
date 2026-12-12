// Local runs: `gf run`, `gf answer`, `gf resume`, `gf runs`. A tree runs end to end on this machine with the scripted harness; every
// event is written to <state-dir>/runs/<id>/events.jsonl and printed as one line. Scripted events carry no spec
// semantics: the line says so.
// @anchor deviation L-9 D-7: gf run, answer and resume drive local runs with the scripted harness; answer records --by as the gate approver
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import {
  answerGate, explainMatch, fenceHook, FileLedgerStore, FileRunStore, JsonlSink, Ledger, limitsFor, loadScript, matchEntry, resumeRun,
  RunRefused, ScriptedHarness, startRun,
} from '@glass-factory/runtime';
import type { Entry, EngineDeps, EventSink, RunEvent, RunState, Script } from '@glass-factory/runtime';
import { parse } from 'yaml';
import { register } from '../gf.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_STATE = '.glass';
const SUMMARY_MAX = 120;
const NOT_SPEC = ' (not spec semantics)';

export const EXIT_WAITING = 10;

// ---------------------------------------------------------------------------------------------------------------
// Printing

const clip = (s: string, n = SUMMARY_MAX): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= n ? one : `${one.slice(0, n - 3)}...`;
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** A short, kind-specific phrase for one event: where it happened, what it was, and the reason given. Max 120 characters. */
export function summarize(e: Pick<RunEvent, 'kind' | 'stage' | 'worker' | 'payload'>): string {
  const p = e.payload;
  const parts: string[] = [];
  switch (e.kind) {
    case 'entry.received':
      if (str(p.provider) !== undefined) parts.push(`${str(p.provider)}/${str(p.event) ?? ''}`);
      break;
    case 'automation.matched':
    case 'run.started':
      parts.push(`automation ${str(p.automation) ?? ''}`);
      break;
    case 'session.started':
    case 'session.resumed':
      parts.push(`worker ${e.worker ?? ''}`);
      break;
    case 'turn':
      parts.push(`worker ${e.worker ?? ''}`, `${typeof p.toolCalls === 'number' ? p.toolCalls : 0} tool calls`);
      if (str(p.text) !== undefined) parts.push(`says: ${str(p.text)}`);
      break;
    case 'tool.call':
      parts.push(`${str(p.name) ?? ''}${e.worker ? ` by ${e.worker}` : ''}`);
      break;
    case 'tool.result':
      parts.push(`${str(p.name) ?? ''} ${p.ok === true ? 'ok' : 'failed'}`);
      if (p.ok !== true && str(p.content) !== undefined) parts.push(str(p.content)!);
      break;
    default: {
      if (e.worker) parts.push(`worker ${e.worker}`);
      if (e.stage) parts.push(`stage ${e.stage}`);
      if (str(p.gate) !== undefined) parts.push(`gate ${str(p.gate)}`);
      if (str(p.tool) !== undefined) parts.push(`tool ${str(p.tool)}`);
      if (str(p.rule) !== undefined) parts.push(`rule ${str(p.rule)}`);
      if (str(p.answer) !== undefined) parts.push(`answer "${str(p.answer)}"`);
      if (typeof p.accepted === 'boolean') parts.push(p.accepted ? 'accepted' : 'refused');
      const why = str(p.message) ?? str(p.reason) ?? str(p.summary);
      if (why !== undefined) parts.push(why);
    }
  }
  return clip(parts.join(', '));
}

/** `<seq> <kind> [<source>] <summary>`, with the scripted mark after scripted events. */
export function formatEvent(e: RunEvent): string {
  const line = [String(e.seq), e.kind, `[${e.source}]`, summarize(e)].filter((x) => x !== '').join(' ');
  return e.source === 'scripted' ? `${line}${NOT_SPEC}` : line;
}

const printSink: EventSink = { write: async (e) => void process.stdout.write(`${formatEvent(e)}\n`) };

// ---------------------------------------------------------------------------------------------------------------
// Pieces of the engine's dependencies

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
/** `r-` + UTC `YYYYMMDDHHmmss` + `-` + 4 random hex. */
export function newRunId(now: Date = new Date()): string {
  const t = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `r-${t}-${randomBytes(2).toString('hex')}`;
}

/** The engine asks for the run id first (startRun), then for session ids. */
function idSource(first?: string): () => string {
  let pending = first;
  return () => {
    if (pending !== undefined) {
      const id = pending;
      pending = undefined;
      return id;
    }
    return `s-${randomBytes(4).toString('hex')}`;
  };
}

function gitHead(dir: string): string | null {
  const out = git(dir, 'rev-parse', 'HEAD')?.trim() ?? '';
  return /^[0-9a-f]{40}$/.test(out) ? out : null;
}

const git = (dir: string, ...args: string[]): string | null => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

/** The tree layout of SPEC.md §2: only these paths are a tree's content. Anything else in its folder (a state dir) is not. */
const LAYOUT = ['factory.yaml', 'stages', 'workers', 'skills', 'automations', 'runners', 'webhooks', 'scorers', 'benchmarks'];

/** The first 12 hex digits of a SHA-256 over the layout files' tree-relative paths and contents, in path order. */
function layoutHash(dir: string): string {
  const files: string[] = [];
  for (const top of LAYOUT) {
    const p = path.join(dir, top);
    let isDir: boolean;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) files.push(top);
    else
      for (const e of readdirSync(p, { recursive: true, withFileTypes: true }))
        if (e.isFile()) files.push(path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
  }
  const h = createHash('sha256');
  for (const f of files.sort()) h.update(`${f}\0`).update(readFileSync(path.join(dir, f))).update('\0');
  return h.digest('hex').slice(0, 12);
}

/**
 * What a run is pinned to. A tree in git: the git tree object of its folder at HEAD (so a commit elsewhere in the repo
 * does not move it), with `-dirty-<layout hash>` appended when the layout has uncommitted or untracked changes. A tree
 * outside git (or not yet committed): `local-<layout hash>`. Only the SPEC.md §2 layout counts, so a state dir inside
 * the tree folder does not. `gf run` records it; `gf answer` and `gf resume` compute it again and the engine refuses
 * the run when it differs (run.tree-changed).
 */
export function treeCommitOf(dir: string): string {
  const prefix = git(dir, 'rev-parse', '--show-prefix')?.trim().replace(/\/$/, '');
  const object = prefix === undefined ? null : git(dir, 'rev-parse', prefix === '' ? 'HEAD^{tree}' : `HEAD:${prefix}`)?.trim() ?? null;
  if (object === null || !/^[0-9a-f]{40}$/.test(object)) return `local-${layoutHash(dir)}`;
  const status = git(dir, 'status', '--porcelain', '--untracked-files=all', '--', ...LAYOUT);
  return status === null || status.trim() !== '' ? `${object}-dirty-${layoutHash(dir)}` : object;
}

function specCommit(): string {
  const doc: unknown = parse(readFileSync(path.join(ROOT, 'vendor', 'open-factory-spec', 'PINNED.yaml'), 'utf8'));
  const c = typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>).commit : undefined;
  return typeof c === 'string' ? c : 'unknown';
}

interface RunMeta {
  /** Absolute tree directory: `gf answer` finds the tree again from it. */
  tree: string;
  script: string;
}

const metaPath = (stateDir: string, id: string): string => path.join(stateDir, 'runs', id, 'meta.json');

/** The scripted harness's script, or null after saying why (an operator error: exit 2). */
function readScript(file: string): Script | null {
  try {
    return loadScript(file);
  } catch (e) {
    process.stderr.write(`cannot load script ${file}: ${e instanceof Error ? e.message : String(e)}\n`);
    return null;
  }
}

function depsFor(tree: Tree, treeDir: string, script: Script, stateDir: string, id: string | undefined, runId: string): EngineDeps {
  const { limits, warnings } = limitsFor(tree);
  for (const w of warnings) process.stdout.write(`warning: ${w}\n`);
  return {
    tree,
    treeCommit: treeCommitOf(treeDir),
    runtimeCommit: gitHead(ROOT) ?? 'local',
    specCommit: specCommit(),
    harness: (host) => new ScriptedHarness(script, host),
    store: new FileRunStore(path.join(stateDir, 'runs')),
    ledger: new Ledger(new FileLedgerStore(path.join(stateDir, 'ledger.json')), limits, () => new Date()),
    limits,
    sinks: [new JsonlSink(path.join(stateDir, 'runs', runId, 'events.jsonl')), printSink],
    clock: () => new Date(),
    newId: idSource(id),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Results

function openGateCommand(state: RunState, stateDir: string, scriptFile: string, allowed: Map<string, string>): string[] {
  const extra = `${stateDir === DEFAULT_STATE ? '' : ` --state-dir ${quote(stateDir)}`} --script ${quote(scriptFile)}`;
  return state.gates.filter((g) => g.status === 'open').map((g) => {
    const answers = allowed.get(`${g.stage}/${g.gate}`) ?? 'answer';
    return `gf answer --run ${state.id} --stage ${g.stage} --gate ${g.gate} --answer ${quote(`<${answers}>`)} --by "<name>" --reason "<text>"${extra}`;
  });
}

function readAllowed(stateDir: string, id: string): Map<string, string> {
  const allowed = new Map<string, string>();
  try {
    for (const line of readFileSync(path.join(stateDir, 'runs', id, 'events.jsonl'), 'utf8').split('\n')) {
      if (line === '') continue;
      const e = JSON.parse(line) as RunEvent;
      if (e.kind === 'gate.opened' && e.stage !== null && typeof e.payload.gate === 'string' && typeof e.payload.outputs === 'string') {
        allowed.set(`${e.stage}/${e.payload.gate}`, e.payload.outputs);
      }
    }
  } catch {
    // no events yet: the placeholder stays generic
  }
  return allowed;
}

/** Print the final line (and the answer command when waiting). Returns the exit code of this run. */
function finish(state: RunState, stateDir: string, scriptFile: string): number {
  process.stdout.write(`run ${state.id}: ${state.status}${state.stopReason !== undefined ? ` (${state.stopReason})` : ''}\n`);
  if (state.status === 'waiting') {
    for (const c of openGateCommand(state, stateDir, scriptFile, readAllowed(stateDir, state.id))) process.stdout.write(`${c}\n`);
    return EXIT_WAITING;
  }
  return state.status === 'completed' ? 0 : 1;
}

/** Quote a word for a shell command line when it has spaces or shell characters. */
const quote = (w: string): string => (/^[\w./:@%+=,-]+$/.test(w) ? w : `"${w.replace(/(["\\$`])/g, '\\$1')}"`);

const worst = (codes: number[]): number => (codes.includes(1) ? 1 : codes.includes(EXIT_WAITING) ? EXIT_WAITING : 0);

// ---------------------------------------------------------------------------------------------------------------
// Commands

const RUN_USAGE =
  'usage: gf run --tree <dir> --entry <provider>/<event> [--field k=v ...] [--schedule <name>] [--text <message>] [--excerpt <line> ...] --script <file> [--mode <mode>] [--state-dir .glass]\n';
const ANSWER_USAGE =
  'usage: gf answer --run <id> --stage <stage> --gate <gate> --answer <text> --by <name> --reason <text> [--script <file>] [--state-dir .glass]\n';
const RESUME_USAGE = 'usage: gf resume --run <id> [--script <file>] [--state-dir .glass]\n';

/**
 * Exit code for a throw of answerGate or resumeRun: 2 when the request cannot apply to the run (RunRefused: unknown
 * run, gate not open, tree changed), 1 when the engine itself failed (a store or sink that could not write).
 */
function failed(e: unknown): number {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  return e instanceof RunRefused ? 2 : 1;
}

/** Reads a run's meta.json and loads its tree: the engine's dependencies for `gf answer` and `gf resume`, or an exit code. */
function reopen(run: string, stateDir: string, script: string | undefined): { deps: EngineDeps; scriptFile: string } | number {
  // Run ids name directories (FileRunStore): one plain path segment.
  if (run === '' || run === '.' || run === '..' || /[\\/]/.test(run)) {
    process.stderr.write(`bad run id "${run}": a run id is one path segment, as gf run printed it\n`);
    return 2;
  }
  let meta: RunMeta;
  try {
    meta = JSON.parse(readFileSync(metaPath(stateDir, run), 'utf8')) as RunMeta;
  } catch {
    process.stderr.write(`unknown run "${run}" in ${stateDir}\n`);
    return 2;
  }
  const scriptFile = script ?? meta.script;
  let tree: Tree;
  try {
    tree = loadTree(meta.tree);
  } catch (e) {
    process.stderr.write(`cannot load tree ${meta.tree}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const loaded = readScript(scriptFile);
  if (loaded === null) return 2;
  return { deps: depsFor(tree, meta.tree, loaded, stateDir, undefined, run), scriptFile };
}

register('run', async (args) => {
  const { values } = parseArgs({
    args,
    options: {
      tree: { type: 'string' }, entry: { type: 'string' }, field: { type: 'string', multiple: true }, schedule: { type: 'string' },
      text: { type: 'string' }, excerpt: { type: 'string', multiple: true }, script: { type: 'string' }, mode: { type: 'string' },
      'state-dir': { type: 'string' },
    },
  });
  const usage = (msg: string): number => {
    process.stderr.write(`${msg}\n${RUN_USAGE}`);
    return 2;
  };
  if (values.tree === undefined || values.entry === undefined || values.script === undefined) return usage('--tree, --entry and --script are required');
  const slash = values.entry.indexOf('/');
  if (slash <= 0 || slash === values.entry.length - 1) return usage(`--entry must be <provider>/<event>, got "${values.entry}"`);
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const f of values.field ?? []) {
    const eq = f.indexOf('=');
    if (eq <= 0) return usage(`--field must be k=v, got "${f}"`);
    fields[f.slice(0, eq)] = f.slice(eq + 1);
  }
  const entry: Entry = { provider: values.entry.slice(0, slash), event: values.entry.slice(slash + 1), fields: { ...fields } };
  if (values.schedule !== undefined) entry.schedule = values.schedule;
  if (values.text !== undefined) entry.text = values.text;
  if (values.excerpt !== undefined) entry.excerpt = values.excerpt;

  const treeDir = path.resolve(values.tree);
  const scriptFile = values.script;
  const stateDir = values['state-dir'] ?? DEFAULT_STATE;
  let tree: Tree;
  try {
    tree = loadTree(treeDir);
  } catch (e) {
    process.stderr.write(`cannot load tree ${values.tree}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  // A malformed x-glass-factory section would throw inside the engine after the run's files exist; check it first.
  try {
    fenceHook(tree);
  } catch (e) {
    process.stderr.write(`invalid x-glass-factory in tree ${values.tree}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const script = readScript(scriptFile);
  if (script === null) return 2;
  const matches = matchEntry(tree, entry);
  if (matches.length === 0) {
    process.stdout.write(`no automation matches ${entry.provider}/${entry.event}\n`);
    for (const x of explainMatch(tree, entry)) process.stdout.write(`${x.automation}: ${x.matched ? 'matched' : 'not matched'}: ${x.reason}\n`);
    return 2;
  }
  const codes: number[] = [];
  for (const m of matches) {
    const id = newRunId();
    mkdirSync(path.join(stateDir, 'runs', id), { recursive: true });
    writeFileSync(metaPath(stateDir, id), `${JSON.stringify({ tree: treeDir, script: path.resolve(scriptFile) } satisfies RunMeta, null, 2)}\n`);
    const deps = depsFor(tree, treeDir, script, stateDir, id, id);
    const state = await startRun(deps, m, values.mode ?? null, entry);
    codes.push(finish(state, stateDir, scriptFile));
  }
  return worst(codes);
});

register('answer', async (args) => {
  const { values } = parseArgs({
    args,
    options: {
      run: { type: 'string' }, stage: { type: 'string' }, gate: { type: 'string' }, answer: { type: 'string' }, by: { type: 'string' },
      reason: { type: 'string' }, script: { type: 'string' }, 'state-dir': { type: 'string' },
    },
  });
  const { run, stage, gate, answer, by, reason } = values;
  if (run === undefined || stage === undefined || gate === undefined || answer === undefined || by === undefined || reason === undefined) {
    process.stderr.write(`--run, --stage, --gate, --answer, --by and --reason are required\n${ANSWER_USAGE}`);
    return 2;
  }
  const stateDir = values['state-dir'] ?? DEFAULT_STATE;
  const opened = reopen(run, stateDir, values.script);
  if (typeof opened === 'number') return opened;
  try {
    // Until the Room brings identities (plan 3), the local CLI records `--by` as both the approver's id and name (L-9).
    const state = await answerGate(opened.deps, run, stage, gate, { text: answer, approver: { id: by, name: by }, reason });
    return finish(state, stateDir, opened.scriptFile);
  } catch (e) {
    return failed(e);
  }
});

register('resume', async (args) => {
  const { values } = parseArgs({ args, options: { run: { type: 'string' }, script: { type: 'string' }, 'state-dir': { type: 'string' } } });
  if (values.run === undefined) {
    process.stderr.write(`--run is required\n${RESUME_USAGE}`);
    return 2;
  }
  const stateDir = values['state-dir'] ?? DEFAULT_STATE;
  const opened = reopen(values.run, stateDir, values.script);
  if (typeof opened === 'number') return opened;
  try {
    const state = await resumeRun(opened.deps, values.run);
    return finish(state, stateDir, opened.scriptFile);
  } catch (e) {
    return failed(e);
  }
});

register('runs', async (args) => {
  const { values } = parseArgs({ args, options: { 'state-dir': { type: 'string' } } });
  const stateDir = values['state-dir'] ?? DEFAULT_STATE;
  const runs = await new FileRunStore(path.join(stateDir, 'runs')).list();
  const spent = (await new FileLedgerStore(path.join(stateDir, 'ledger.json')).load()).state.runs;
  for (const r of runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))) {
    process.stdout.write(`${r.id} ${r.tree} ${r.automation} ${r.status} $${(spent[r.id] ?? 0).toFixed(2)}\n`);
  }
  return 0;
});
