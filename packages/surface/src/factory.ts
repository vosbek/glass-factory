// The factory model the Factory tab teaches from: a tree's files (read without following symlinks, bounded), each
// YAML key annotated with the spec field it fills, a walkthrough of every automation's route through the blueprint
// with source lines, the tree's git history, and its automations grouped by mode (R-5). Lines come from `yaml` CST
// positions, never from searching the text.
// @anchor support: tree files, spec-field annotations, the blueprint walkthrough, git history and modes for the Factory tab
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMap, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';
import type { Document } from 'yaml';
import type { Tree } from '@glass-factory/tree';
import type { CommandInfo } from './ports.ts';
import { gateCard, stageLabel } from './presentation.ts';
import { commitBody } from './privacy.ts';
import type { GraphLike } from './teaching.ts';

/** One file of a tree, tree-relative with forward slashes. A file over the size cap holds a note instead of its text. */
export interface TreeFile {
  path: string;
  kind: 'factory' | 'worker' | 'automation' | 'runner' | 'webhook' | 'skill' | 'other';
  text: string;
  /** Set only for a file over the size cap: its size in KB. Its `text` is then a note, never the file. */
  tooLarge?: number;
}

/** At most this many files are read from a tree. */
const MAX_FILES = 2000;
/** A file larger than this is not read. */
const MAX_BYTES = 256 * 1024;

const kindOf = (rel: string): TreeFile['kind'] => {
  if (rel === 'factory.yaml') return 'factory';
  if (/^workers\/[^/]+\/worker\.md$/.test(rel)) return 'worker';
  if (/^automations\/[^/]+\/automation\.md$/.test(rel)) return 'automation';
  if (/^runners\/[^/]+\.yaml$/.test(rel)) return 'runner';
  if (/^webhooks\/[^/]+\.yaml$/.test(rel)) return 'webhook';
  if (/^(skills|workers\/[^/]+\/skills)\/(.+\/)?SKILL\.md$/.test(rel)) return 'skill';
  return 'other';
};

/**
 * Every regular file of the tree at `root`, sorted. A hidden name (`.git`, `.env`, an editor's swap file) is skipped
 * with everything under it, since every member can read what is listed, and a symlink is never followed.
 */
export function treeFiles(root: string): TreeFile[] {
  const rels: string[] = [];
  (function walk(rel: string): void {
    const entries = fs.readdirSync(rel ? path.join(root, ...rel.split('/')) : root, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (rels.length >= MAX_FILES) return;
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) rels.push(r);
    }
  })('');
  rels.sort();
  return rels.map((rel) => {
    const abs = path.join(root, ...rel.split('/'));
    const size = fs.lstatSync(abs).size;
    if (size <= MAX_BYTES) return { path: rel, kind: kindOf(rel), text: fs.readFileSync(abs, 'utf8') };
    const kb = Math.ceil(size / 1024);
    return { path: rel, kind: kindOf(rel), text: `(file too large to show: ${kb} KB)`, tooLarge: kb };
  });
}

/** A parsed YAML document with the line counter its positions are read through; `offset` lines precede it. */
interface Located {
  doc: Document;
  lines: LineCounter;
  offset: number;
}

const normalize = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/** Parse YAML text for positions, or null when it does not parse. */
export function locateIn(text: string, offset = 0): Located | null {
  const lines = new LineCounter();
  const doc = parseDocument(normalize(text), { lineCounter: lines, keepSourceTokens: false });
  return doc.errors.length ? null : { doc, lines, offset };
}

const keyText = (k: unknown): string => String(isScalar(k) ? k.value : k);
const lineOf = (y: Located, at: number | undefined): number | null => (at === undefined ? null : y.lines.linePos(at).line + y.offset);

/**
 * The 1-based line of the node at `at`: its key's line (`key`) or its value's line (`value`). An index into a
 * sequence has no key, so both give the item's line. Null when the path is not in the document.
 */
export function lineAt(y: Located | null, at: (string | number)[], which: 'key' | 'value'): number | null {
  if (!y || at.length === 0) return null;
  const last = at[at.length - 1]!;
  if (which === 'key' && typeof last === 'string') {
    const parent = at.length === 1 ? y.doc.contents : y.doc.getIn(at.slice(0, -1), true);
    if (!isMap(parent)) return null;
    const pair = parent.items.find((p) => keyText(p.key) === last);
    return pair ? lineOf(y, (pair.key as { range?: [number, number, number] } | null)?.range?.[0]) : null;
  }
  const node = y.doc.getIn(at, true) as { range?: [number, number, number] } | undefined;
  return lineOf(y, node?.range?.[0]);
}

/** The keys of the mapping at `at` in declared order: the document's when it holds one, else the object's. */
function keysAt(y: Located | null, at: (string | number)[], fallback: Record<string, unknown>): string[] {
  const node = y?.doc.getIn(at, true);
  return isMap(node) ? node.items.map((p) => keyText(p.key)).filter((k) => Object.hasOwn(fallback, k)) : Object.keys(fallback);
}

/** The path of stage `name` in the blueprint, at any depth, or null. Stage names are unique across the blueprint. */
export function stagePath(blueprint: unknown, name: string): string[] | null {
  const visit = (scope: unknown, at: string[]): string[] | null => {
    const stages = obj(obj(scope).stages);
    if (Object.hasOwn(stages, name)) return [...at, 'stages', name];
    for (const [k, v] of Object.entries(stages)) {
      const found = visit(v, [...at, 'stages', k]);
      if (found) return found;
    }
    return null;
  };
  return visit(blueprint, ['blueprint']);
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// ---- Annotations -------------------------------------------------------------------------------------------------

/** The schema a tree file is validated against, by path, or null for a file no schema covers. */
const schemaOf = (rel: string): string | null => {
  if (rel === 'factory.yaml') return 'factory';
  if (/^workers\/[^/]+\/worker\.md$/.test(rel)) return 'worker';
  if (/^automations\/[^/]+\/automation\.md$/.test(rel)) return 'automation';
  if (/^scorers\/[^/]+\/scorer\.md$/.test(rel)) return 'scorer';
  if (/^runners\/[^/]+\.yaml$/.test(rel)) return 'runner';
  if (/^webhooks\/[^/]+\.yaml$/.test(rel)) return 'webhook';
  if (/^benchmarks\/[^/]+\/suite\.yaml$/.test(rel)) return 'benchmark-suite';
  if (/^benchmarks\/[^/]+\/tasks\/[^/]+\.yaml$/.test(rel)) return 'benchmark-task';
  return null;
};

/**
 * The spec graph's schema fields, indexed for walking a document. A base is `<schema>#<pointer>`. A field's parent
 * base drops `allOf`/`oneOf`/`anyOf` members, so a property declared inside one is found from its owner.
 */
interface FieldIndex {
  props: Map<string, string>;
  additional: Map<string, string>;
  items: Map<string, string>;
  refers: Map<string, string[]>;
  labels: Map<string, string>;
}

const indexes = new WeakMap<GraphLike, FieldIndex>();
const baseOf = (id: string): string => id.replace(/^spec:(field|def):/, '');
const ownerOf = (pointerBase: string): string => pointerBase.replace(/(\/(allOf|oneOf|anyOf)\/\d+)+$/, '');

function fieldIndex(spec: GraphLike): FieldIndex {
  const cached = indexes.get(spec);
  if (cached) return cached;
  const index: FieldIndex = { props: new Map(), additional: new Map(), items: new Map(), refers: new Map(), labels: new Map() };
  for (const n of spec.nodes) {
    if (n.kind !== 'field') continue;
    index.labels.set(n.id, n.label);
    const base = baseOf(n.id);
    const prop = /^(.*)\/properties\/([^/]+)$/.exec(base);
    if (prop) index.props.set(`${ownerOf(prop[1]!)}|${prop[2]!.replace(/~1/g, '/').replace(/~0/g, '~')}`, n.id);
    else if (base.endsWith('/additionalProperties')) index.additional.set(ownerOf(base.slice(0, -'/additionalProperties'.length)), n.id);
    else if (base.endsWith('/items')) index.items.set(ownerOf(base.slice(0, -'/items'.length)), n.id);
  }
  for (const e of spec.edges) {
    if (e.kind !== 'refers') continue;
    index.refers.set(e.from, [...(index.refers.get(e.from) ?? []), e.to]);
  }
  indexes.set(spec, index);
  return index;
}

/** The bases a field's value is read against: the field itself, then every definition it refers to, transitively. */
function expand(index: FieldIndex, id: string): string[] {
  const out: string[] = [];
  const queue = [id];
  const seen = new Set<string>();
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    out.push(baseOf(next));
    queue.push(...(index.refers.get(next) ?? []));
  }
  return out;
}

/**
 * Each key of a YAML file, or of a Markdown file's front matter, with the spec field it fills: `keyPath` is dotted
 * with `[i]` for list items, `node` a `spec:field:` id. `$defs` are followed through the spec graph's `refers` edges.
 * A key with no field node is left out, and so is everything under it.
 */
export function annotate(file: TreeFile, spec: GraphLike): { line: number; keyPath: string; node: string; label: string }[] {
  const schema = schemaOf(file.path);
  if (!schema) return [];
  let text = normalize(file.text);
  let offset = 0;
  if (file.path.endsWith('.md')) {
    const lines = text.split('\n');
    if (lines[0]!.trimEnd() !== '---') return [];
    const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
    if (end < 0) return [];
    text = lines.slice(1, end).join('\n');
    offset = 1;
  }
  const y = locateIn(text, offset);
  if (!y) return [];
  const index = fieldIndex(spec);
  const out: { line: number; keyPath: string; node: string; label: string }[] = [];
  const visit = (node: unknown, bases: string[], keyPath: string): void => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const k = keyText(pair.key);
        const field = bases.map((b) => index.props.get(`${b}|${k}`)).find((f) => f !== undefined)
          ?? bases.map((b) => index.additional.get(b)).find((f) => f !== undefined);
        if (!field) continue;
        const at = keyPath ? `${keyPath}.${k}` : k;
        const line = lineOf(y, (pair.key as { range?: [number, number, number] } | null)?.range?.[0]);
        if (line !== null) out.push({ line, keyPath: at, node: field, label: index.labels.get(field) ?? k });
        visit(pair.value, expand(index, field), at);
      }
    } else if (isSeq(node)) {
      const item = bases.map((b) => index.items.get(b)).find((f) => f !== undefined);
      if (!item) return;
      node.items.forEach((v, i) => visit(v, expand(index, item), `${keyPath}[${i}]`));
    }
  };
  visit(y.doc.contents, [`${schema}#`], '');
  return out;
}

// ---- Walkthrough -------------------------------------------------------------------------------------------------

type WalkStage = {
  key: string;
  label: string;
  description: string;
  worker: string;
  prompt: string;
  line: number | null;
  gates: { name: string; prompt: string; alternatives: string[]; line: number | null }[];
  to: { when: string | null; to: string; line: number | null }[];
};

/** The chat commands an automation's triggers declare (`{provider: chat, event: command, filter.command}`). */
function commandsOf(meta: Obj): string[] {
  const out: string[] = [];
  for (const t of Array.isArray(meta.triggers) ? meta.triggers : []) {
    const trigger = obj(t);
    if (trigger.provider !== 'chat' || trigger.event !== 'command') continue;
    const c = obj(trigger.filter).command;
    for (const v of Array.isArray(c) ? c : [c]) if (typeof v === 'string' || typeof v === 'number') out.push(String(v));
  }
  return out;
}

/**
 * One entry per automation, in name order: its trigger, the stage a run starts at, and every stage of the blueprint
 * in declared order (nested scopes after their stage) with its gates and routes and their lines in `factory.yaml`.
 * Labels come from `stageLabel`; keys are never replaced (S-082).
 */
export function walkthrough(tree: Tree, files: TreeFile[]): {
  trigger: { automation: string; command: string | null; file: string };
  start: string;
  stages: WalkStage[];
}[] {
  const factory = files.find((f) => f.path === 'factory.yaml');
  const y = factory ? locateIn(factory.text) : null;
  const blueprint = obj(tree.factory.blueprint);
  const stages: WalkStage[] = [];
  const visit = (scope: Obj, at: string[]): void => {
    const all = obj(scope.stages);
    for (const key of keysAt(y, [...at, 'stages'], all)) {
      const s = obj(all[key]);
      const here = [...at, 'stages', key];
      const gateMap = obj(s.gates);
      const gates = keysAt(y, [...here, 'gates'], gateMap).map((name) => {
        const g = obj(gateMap[name]);
        const card = gateCard({ prompt: str(g.prompt), outputs: str(g.outputs) });
        return { name, prompt: card.prompt, alternatives: card.alternatives, line: lineAt(y, [...here, 'gates', name, 'prompt'], 'value') ?? lineAt(y, [...here, 'gates', name], 'key') };
      });
      const to = typeof s.to === 'string'
        ? [{ when: null, to: s.to, line: lineAt(y, [...here, 'to'], 'value') }]
        : (Array.isArray(s.to) ? s.to : []).map((e, i) => {
          const edge = obj(e);
          return { when: typeof edge.when === 'string' ? edge.when : null, to: str(edge.stage), line: lineAt(y, [...here, 'to', i], 'value') };
        });
      const prompt = typeof s.prompt === 'string' ? s.prompt : typeof obj(s.prompt).file === 'string' ? `file: ${str(obj(s.prompt).file)}` : '';
      const { label, description } = stageLabel(key, s);
      stages.push({ key, label, description, worker: str(s.worker), prompt, line: lineAt(y, [...here, 'prompt'], 'value') ?? lineAt(y, here, 'key'), gates, to });
      if (s.stages !== undefined) visit(s, here);
    }
  };
  visit(blueprint, ['blueprint']);
  const startTo = obj(blueprint.start).to;
  const rootStart = typeof startTo === 'string' ? startTo : Array.isArray(startTo) ? str(obj(startTo[0]).stage) : '';
  return Object.keys(tree.automations).sort().map((automation) => {
    const meta = tree.automations[automation]!.meta;
    return {
      trigger: { automation, command: commandsOf(meta)[0] ?? null, file: `automations/${automation}/automation.md` },
      start: typeof meta.stage === 'string' ? meta.stage : rootStart,
      stages,
    };
  });
}

// ---- History and modes -------------------------------------------------------------------------------------------

/** A git object id: SHA-1 (40 hex) or SHA-256 (64 hex). A history record whose id is not one is malformed. */
export const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** At most this many commits of history are read. */
const MAX_HISTORY = 200;

/**
 * The tree's commits, newest first, from local git (R-4): subject, body and a PR number parsed from `(#n)`, with the
 * sha and date. No author name is read, and the body's trailers are dropped: the room shows its own members' names,
 * never git's. Git runs through
 * `execFileSync`, never a shell. A directory outside a repository has no history.
 */
export function treeHistory(root: string): { sha: string; date: string; subject: string; body: string; pr: number | null }[] {
  let out: string;
  try {
    out = execFileSync('git', ['log', '--follow', '-n', String(MAX_HISTORY), '--format=%H%x1f%aI%x1f%s%x1f%b%x1e', '--', '.'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return [];
  }
  return out
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter((r) => r.trim() !== '')
    .flatMap((r) => {
      const [sha = '', date = '', subject = '', body = ''] = r.split('\x1f');
      // A body holding the separator splits its record: a piece without a valid object id is skipped.
      if (!OBJECT_ID.test(sha)) return [];
      const pr = /\(#(\d+)\)/.exec(subject);
      // The body without its trailers (Co-authored-by and the like) or any emailed credit line (commitBody).
      return [{ sha, date, subject, body: commitBody(body), pr: pr ? Number(pr[1]) : null }];
    })
    .slice(0, MAX_HISTORY);
}

const MODES = new Set(['supervised', 'twilight', 'dark']);

/** The mode a `displayName` names: its suffix after ` · `, lowercased, when that is a mode; else null (R-5). */
export function modeOf(displayName: string): CommandInfo['mode'] {
  const at = displayName.lastIndexOf(' · ');
  if (at < 0) return null;
  const mode = displayName.slice(at + 3).trim().toLowerCase();
  return MODES.has(mode) ? (mode as CommandInfo['mode']) : null;
}

/**
 * The room commands of the tree, grouped by mode. Only enabled automations with a chat command trigger are listed,
 * one entry per command, in automation name order; `displayName` falls back to the automation name.
 */
export function automationsByMode(tree: Tree): Record<'supervised' | 'twilight' | 'dark' | 'none', CommandInfo[]> {
  const out: Record<'supervised' | 'twilight' | 'dark' | 'none', CommandInfo[]> = { supervised: [], twilight: [], dark: [], none: [] };
  for (const automation of Object.keys(tree.automations).sort()) {
    const meta = tree.automations[automation]!.meta;
    if (meta.enabled === false) continue;
    const displayName = typeof meta.displayName === 'string' && meta.displayName.trim() ? meta.displayName : automation;
    const mode = modeOf(displayName);
    for (const command of commandsOf(meta)) out[mode ?? 'none'].push({ command, tree: tree.name, automation, displayName, mode });
  }
  return out;
}
