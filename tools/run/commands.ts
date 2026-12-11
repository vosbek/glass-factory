// Local runs: `gf run`, `gf answer`, `gf runs`. A tree runs end to end on this machine with the scripted harness; every
// event is written to <state-dir>/runs/<id>/events.jsonl and printed as one line. Scripted events carry no spec
// semantics: the line says so.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import {
  answerGate, explainMatch, FileLedgerStore, FileRunStore, JsonlSink, Ledger, limitsFor, loadScript, matchEntry, ScriptedHarness,
  startRun,
} from '@glass-factory/runtime';
import type { Entry, EngineDeps, EventSink, RunEvent, RunState } from '@glass-factory/runtime';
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

const printSink: EventSink = { write: (e) => void process.stdout.write(`${formatEvent(e)}\n`) };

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

function gitHead(dir: string): string {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : 'local';
  } catch {
    return 'local';
  }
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

function depsFor(tree: Tree, treeDir: string, scriptFile: string, stateDir: string, id: string | undefined, runId: string): EngineDeps {
  const { limits, warnings } = limitsFor(tree);
  for (const w of warnings) process.stdout.write(`warning: ${w}\n`);
  const script = loadScript(scriptFile);
  return {
    tree,
    treeCommit: gitHead(treeDir),
    runtimeCommit: gitHead(ROOT),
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
    const deps = depsFor(tree, treeDir, scriptFile, stateDir, id, id);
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
  let meta: RunMeta;
  try {
    meta = JSON.parse(readFileSync(metaPath(stateDir, run), 'utf8')) as RunMeta;
  } catch {
    process.stderr.write(`unknown run "${run}" in ${stateDir}\n`);
    return 2;
  }
  const scriptFile = values.script ?? meta.script;
  let tree: Tree;
  try {
    tree = loadTree(meta.tree);
  } catch (e) {
    process.stderr.write(`cannot load tree ${meta.tree}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const deps = depsFor(tree, meta.tree, scriptFile, stateDir, undefined, run);
  try {
    const state = await answerGate(deps, run, stage, gate, { text: answer, approver: { id: by, name: by }, reason });
    return finish(state, stateDir, scriptFile);
  } catch (e) {
    // Every throw of answerGate is an operator error (unknown run, wrong stage or gate, gate not open, run finished).
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
});

register('runs', async (args) => {
  const { values } = parseArgs({ args, options: { 'state-dir': { type: 'string' } } });
  const stateDir = values['state-dir'] ?? DEFAULT_STATE;
  const runs = new FileRunStore(path.join(stateDir, 'runs')).list();
  const spent = new FileLedgerStore(path.join(stateDir, 'ledger.json')).load().runs;
  for (const r of runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))) {
    process.stdout.write(`${r.id} ${r.tree} ${r.automation} ${r.status} $${(spent[r.id] ?? 0).toFixed(2)}\n`);
  }
  return 0;
});
