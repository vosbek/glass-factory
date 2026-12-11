// The upstream spec watch: compare the vendored spec (vendor/open-factory-spec, pinned in PINNED.yaml) with an
// upstream clone, and say what changed, which mapped statements it touches, which normative lines are new, which
// trees break against the new schemas, and what we must do. Reads the clone's git objects only, never its working
// tree; without --write it changes nothing under vendor/.
// @anchor support: compares the vendored spec with upstream and reports what changed and what we must do
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTree, validateSchemas } from '@glass-factory/tree';
import type { Finding, Tree } from '@glass-factory/tree';
import { DEVIATIONS_FILE, loadDeviations } from '../conformance/deviations.ts';
import { LINE_SOURCE, NORMATIVE, SCHEMA_SOURCE, STATEMENTS_FILE, loadStatements, sourceText } from '../conformance/statements.ts';
import type { Statement } from '../conformance/statements.ts';
import { PIN_FILE, VENDORED, git, listFiles, parseSchemaVersion, readPin, readUpstreamFiles, resolveCommit, vendorPath, writePin } from './pin.ts';
import { renderReport } from './report.ts';

export type StatementState = 'unchanged' | 'moved' | 'changed' | 'removed';
export type Rank = 'breaking' | 'new-feature' | 'wording';

export interface SpecChange {
  pinned: string;
  upstream: string;
  pinnedFound: boolean;
  schemaVersion: { from: string; to: string };
  commits: Array<{ sha: string; date: string; subject: string }>;
  files: Array<{ path: string; change: 'added' | 'modified' | 'deleted' }>;
  /** `moved`: lines whose text is unchanged but whose position moved, as `<file>:<old> → <file>:<new>: <text>`. */
  sections: Array<{ heading: string; added: string[]; removed: string[]; moved?: string[] }>;
  /**
   * One entry per statement in statements.yaml. `newSource` is where a moved statement's quote now sits; on a
   * changed statement it is where the reworded text sits, when the line diff can tell. `source`, `status` and
   * `text` (the upstream text now at `newSource`) are for the report.
   */
  statements: Array<{ id: string; state: StatementState; newSource?: string; source?: string; status?: string; text?: string }>;
  newNormative: Array<{ source: string; text: string }>;
  treeImpact: Array<{ tree: string; findings: Finding[] }>;
  actions: Array<{ rank: Rank; text: string }>;
  /**
   * Top-level upstream paths outside the vendored set (SPEC.md, LICENSE, docs, schemas) that are new since the
   * pin; every such path when the pinned commit is not in upstream history (there is no way to tell which are new).
   */
  newUpstreamPaths: string[];
  /**
   * Vendored files that differ from upstream at the pinned commit (changed, missing or extra), when the pinned
   * commit is in the clone; empty when they match or when the pinned commit cannot be read.
   */
  vendoredMismatch: string[];
}

export interface DiffOptions {
  /** statements.yaml to classify; defaults to this checkout's. */
  statementsFile?: string;
  /** DEVIATIONS.md to cite in actions; defaults to this checkout's. */
  deviationsFile?: string;
  /** Tree dirs to check against the upstream schemas; defaults to every conformance/fixtures/pass/* fixture. */
  trees?: string[];
  /** Also check the pass fixtures (default true). Only tests of unrelated behavior turn this off. */
  fixtures?: boolean;
}

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const VENDOR_DIR = path.join(REPO, 'vendor', 'open-factory-spec');
const PASS_FIXTURES = path.join(REPO, 'conformance', 'fixtures', 'pass');
const SPEC_CHANGES = path.join(REPO, 'conformance', 'spec-changes');
const RANKS: Rank[] = ['breaking', 'new-feature', 'wording'];

/** Every pass fixture directory, sorted. */
export function passFixtures(): string[] {
  return fs.readdirSync(PASS_FIXTURES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(PASS_FIXTURES, e.name)).sort();
}

/** The pass fixtures plus any extra trees, de-duplicated by resolved path. Tree impact always covers the fixtures. */
export function withPassFixtures(extra: string[] = []): string[] {
  const seen = new Set<string>();
  return [...passFixtures(), ...extra].filter((t) => {
    const k = path.resolve(t);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---- text helpers ------------------------------------------------------------------------------------------
export const linesOf = (bytes: Buffer): string[] => bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
const isBinary = (bytes: Buffer): boolean => bytes.includes(0);
const isMarkdown = (file: string) => file.endsWith('.md');
const isSchema = (file: string) => file.startsWith('schemas/') && file.endsWith('.json');
const fileOrder = (f: string) => (f === 'SPEC.md' ? 0 : f.startsWith('docs/') ? 1 : f.startsWith('schemas/') ? 2 : 3);
const byFileOrder = (a: string, b: string) => fileOrder(a) - fileOrder(b) || (a < b ? -1 : a > b ? 1 : 0);
const lineSource = (file: string, from: number, to: number) => (to > from ? `${file}:${from}-${to}` : `${file}:${from}`);

type Op = { kind: 'same'; a: number; b: number } | { kind: 'del'; a: number } | { kind: 'add'; b: number };

/** A line diff (longest common subsequence), as ops in order; indices are 0-based. */
export function lineDiff(a: string[], b: string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const n = A.length;
  const m = B.length;
  const lcs = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * (m + 1) + j] = A[i] === B[j] ? lcs[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(lcs[(i + 1) * (m + 1) + j]!, lcs[i * (m + 1) + j + 1]!);
    }
  }
  const ops: Op[] = [];
  for (let k = 0; k < pre; k++) ops.push({ kind: 'same', a: k, b: k });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) ops.push({ kind: 'same', a: pre + i++, b: pre + j++ });
    else if (j < m && (i === n || lcs[i * (m + 1) + j + 1]! >= lcs[(i + 1) * (m + 1) + j]!)) ops.push({ kind: 'add', b: pre + j++ });
    else ops.push({ kind: 'del', a: pre + i++ });
  }
  for (let k = 0; k < suf; k++) ops.push({ kind: 'same', a: a.length - suf + k, b: b.length - suf + k });
  return ops;
}

/** Old line → new line (0-based): equal lines map to each other; in a replaced hunk the i-th removed maps to the i-th added. */
function lineMap(ops: Op[]): Map<number, number> {
  const map = new Map<number, number>();
  let dels: number[] = [];
  let adds: number[] = [];
  const flush = () => {
    dels.forEach((d, k) => { if (k < adds.length) map.set(d, adds[k]!); });
    dels = [];
    adds = [];
  };
  for (const op of ops) {
    if (op.kind === 'same') { flush(); map.set(op.a, op.b); }
    else if (op.kind === 'del') dels.push(op.a);
    else adds.push(op.b);
  }
  flush();
  return map;
}

/** For each line, the heading it sits under: `SPEC.md § <heading>` (nearest #, ## or ### outside code fences), or the file. */
function headingsOf(file: string, lines: string[]): string[] {
  if (file !== 'SPEC.md') return lines.map(() => file);
  const out: string[] = [];
  let current = `${file} (before the first heading)`;
  let fence: string | undefined;
  for (const line of lines) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === undefined) fence = f[1]![0]!.repeat(f[1]!.length);
      else if (f[1]!.startsWith(fence)) fence = undefined;
    } else if (fence === undefined) {
      const h = /^#{1,3}\s+(.*\S)\s*$/.exec(line);
      if (h) current = `${file} § ${h[1]}`;
    }
    out.push(current);
  }
  return out;
}

// ---- JSON helpers ------------------------------------------------------------------------------------------
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const esc = (k: string) => k.replace(/~/g, '~0').replace(/\//g, '~1');

function resolvePointer(doc: unknown, pointer: string): unknown {
  let node = doc;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    node = node !== null && typeof node === 'object' && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
  }
  return node;
}

/** JSON with object keys sorted, so key order never reads as a change. */
const canon = (v: unknown): string | undefined =>
  JSON.stringify(v, (_k, x: unknown) => (isObj(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) : x));

/** One differing pointer: `before`/`after` are the old and new values; `undefined` means absent. */
interface JsonChange { pointer: string; before: unknown; after: unknown }

/** Each pointer whose value differs. Objects and equal-length arrays holding objects recurse. */
function jsonDiff(a: unknown, b: unknown, ptr: string, out: JsonChange[]): void {
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const p = `${ptr}/${esc(k)}`;
      if (!Object.hasOwn(b, k)) out.push({ pointer: p, before: a[k], after: undefined });
      else if (!Object.hasOwn(a, k)) out.push({ pointer: p, before: undefined, after: b[k] });
      else jsonDiff(a[k], b[k], p, out);
    }
  } else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.some((x) => x !== null && typeof x === 'object')) {
    a.forEach((x, k) => jsonDiff(x, b[k], `${ptr}/${k}`, out));
  } else if (canon(a) !== canon(b)) {
    out.push({ pointer: ptr, before: a, after: b });
  }
}

// ---- schema constraint changes -----------------------------------------------------------------------------
/** Keywords that only annotate: a change to one is wording, not a constraint change. */
const ANNOTATIONS = new Set(['description', 'title', 'examples', 'default', '$comment', 'markdownDescription', 'deprecated', 'readOnly', 'writeOnly', '$id', '$schema']);
/** Keywords whose children are named subschemas (a property, a definition), not keywords. */
const CONTAINERS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const MINS = new Set(['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties', 'minContains']);
const MAXES = new Set(['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties', 'maxContains']);
/** Constraint keywords whose removal can only loosen and whose addition can only tighten. */
const CONSTRAINTS = new Set([
  'enum', 'const', 'type', 'required', 'pattern', 'format', '$ref', 'items', 'prefixItems', 'contains', 'oneOf', 'anyOf', 'allOf', 'not',
  'if', 'then', 'else', 'dependentRequired', 'propertyNames', 'uniqueItems', 'multipleOf', ...MINS, ...MAXES,
]);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const shown = (v: unknown[]) => v.map((x) => JSON.stringify(x)).join(', ');

/**
 * Rank one schema change: `breaking` when it tightens (or when that cannot be told), `new-feature` when it
 * loosens or adds, `undefined` for annotations and no-op changes. `what` says what happened, in words.
 */
export function rankSchemaChange(c: JsonChange): { rank: Rank; what: string } | undefined {
  const segs = c.pointer.split('/').slice(1).map((x) => x.replace(/~1/g, '/').replace(/~0/g, '~'));
  const key = segs.at(-1);
  const parent = segs.at(-2);
  const { before: a, after: b } = c;
  if (key === undefined) return a === undefined ? { rank: 'new-feature', what: 'new schema file' } : b === undefined ? { rank: 'breaking', what: 'schema file removed' } : { rank: 'breaking', what: 'schema replaced' };
  if (parent !== undefined && CONTAINERS.has(parent)) {
    const noun = parent === 'properties' || parent === 'patternProperties' ? 'property' : 'definition';
    if (a === undefined) return { rank: 'new-feature', what: `adds ${noun} "${key}"` };
    if (b === undefined) return { rank: 'breaking', what: `removes ${noun} "${key}"` };
    return { rank: 'breaking', what: `replaces ${noun} "${key}"` };
  }
  if (/^\d+$/.test(key)) return { rank: 'breaking', what: `changes entry ${key} of ${parent ?? 'the schema'}` };
  if (ANNOTATIONS.has(key)) return undefined;
  if (key === 'additionalProperties' || key === 'unevaluatedProperties') {
    const closed = (v: unknown) => v === false;
    if (!closed(a) && closed(b)) return { rank: 'breaking', what: `${key} ${a === undefined ? 'absent' : JSON.stringify(a)} → false: unknown keys are now rejected` };
    if (closed(a) && !closed(b)) return { rank: 'new-feature', what: `${key} false → ${b === undefined ? 'absent' : JSON.stringify(b)}: unknown keys are now allowed` };
    if ((a === undefined || a === true) && (b === undefined || b === true)) return undefined;
    return { rank: 'breaking', what: `${key} changes` };
  }
  if (a === undefined) return { rank: 'breaking', what: CONSTRAINTS.has(key) ? `adds ${key} ${JSON.stringify(b)}` : `adds "${key}"` };
  if (b === undefined) return CONSTRAINTS.has(key) ? { rank: 'new-feature', what: `drops ${key} ${JSON.stringify(a)}` } : { rank: 'breaking', what: `removes "${key}"` };
  if (key === 'enum' || key === 'required' || key === 'type') {
    const lost = list(a).filter((x) => !list(b).some((y) => canon(y) === canon(x)));
    const gained = list(b).filter((x) => !list(a).some((y) => canon(y) === canon(x)));
    const verb = key === 'required' ? ['gains', 'drops'] : ['loses', 'gains'];
    // For required, a gained entry tightens; for enum and type, a lost value tightens.
    const tight = key === 'required' ? gained : lost;
    const loose = key === 'required' ? lost : gained;
    if (tight.length) return { rank: 'breaking', what: `${key} ${verb[0]} ${shown(tight)}${loose.length ? ` (and ${verb[1]} ${shown(loose)})` : ''}` };
    if (loose.length) return { rank: 'new-feature', what: `${key} ${verb[1]} ${shown(loose)}` };
    return undefined; // same members, new order
  }
  if ((MINS.has(key) || MAXES.has(key)) && typeof a === 'number' && typeof b === 'number') {
    const tighter = MINS.has(key) ? b > a : b < a;
    return { rank: tighter ? 'breaking' : 'new-feature', what: `${key} ${a} → ${b}` };
  }
  return { rank: 'breaking', what: `${key} ${JSON.stringify(a)} → ${JSON.stringify(b)}` };
}

/** Every (pointer, value) under `doc` where `pick` returns a value. */
function walk<T>(doc: unknown, pick: (node: Record<string, unknown>) => T | undefined, ptr = '', out: Array<[string, T]> = []): Array<[string, T]> {
  if (isObj(doc)) {
    const v = pick(doc);
    if (v !== undefined) out.push([ptr, v]);
    for (const [k, x] of Object.entries(doc)) walk(x, pick, `${ptr}/${esc(k)}`, out);
  } else if (Array.isArray(doc)) doc.forEach((x, k) => walk(x, pick, `${ptr}/${k}`, out));
  return out;
}

const parseJson = (bytes: Buffer | undefined): unknown => {
  if (!bytes) return undefined;
  try { return JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
};

// ---- git ---------------------------------------------------------------------------------------------------
const gitOk = (clone: string, args: string[]) => spawnSync('git', ['-C', clone, ...args], { stdio: 'ignore' }).status === 0;

/**
 * The vendored files that differ from upstream at `commit` (changed, missing or extra), sorted; undefined when the
 * clone does not have `commit`. PINNED.yaml hashes only prove the files match the pin file, which can be edited in
 * the same commit; this compares the bytes with the commit itself.
 */
export function vendoredMismatch(vendorDir: string, clone: string, commit: string): string[] | undefined {
  if (!/^[0-9a-f]{4,64}$/i.test(commit) || !gitOk(clone, ['cat-file', '-e', `${commit}^{commit}`])) return undefined;
  const pinned = readUpstreamFiles(clone, commit);
  const local = listFiles(vendorDir).filter((f) => f !== PIN_FILE);
  const out = new Set<string>();
  for (const f of local) if (!pinned.get(f)?.equals(fs.readFileSync(path.join(vendorDir, f)))) out.add(f);
  for (const f of pinned.keys()) if (!local.includes(f)) out.add(f);
  return [...out].sort(byFileOrder);
}

/** True when `commit` exists in the clone and is an ancestor of (or equal to) `head`. */
function inHistory(clone: string, commit: string, head: string): boolean {
  return /^[0-9a-f]{4,64}$/i.test(commit) && gitOk(clone, ['cat-file', '-e', `${commit}^{commit}`]) && gitOk(clone, ['merge-base', '--is-ancestor', commit, head]);
}

/** Top-level paths at `sha` outside VENDORED, minus those already at `since` (all of them when `since` is unknown). */
function newTopLevel(clone: string, sha: string, since: string | undefined): string[] {
  const top = (c: string) => git(clone, ['ls-tree', '-z', '--name-only', c]).toString('utf8').split('\0').filter(Boolean);
  const old = new Set(since ? top(since) : []);
  return top(sha).filter((p) => !VENDORED.includes(p) && !old.has(p)).sort();
}

function commitsBetween(clone: string, from: string, to: string): SpecChange['commits'] {
  const out = git(clone, ['log', '--format=%H%x1f%cI%x1f%s', `${from}..${to}`]).toString('utf8');
  return out.split('\n').filter(Boolean).map((l) => {
    const [sha, date, subject] = l.split('\x1f');
    return { sha: sha!, date: date!, subject: subject ?? '' };
  });
}

// ---- statements --------------------------------------------------------------------------------------------
interface Upstream {
  dir: string;
  files: Map<string, Buffer>;
  /** Markdown files: trimmed lines. */
  lines: Map<string, string[]>;
  /** Schemas: parsed JSON. */
  schemas: Map<string, unknown>;
  /** Per old markdown file: old line → new line (0-based). */
  maps: Map<string, Map<number, number>>;
  /** The vendored copy: markdown trimmed lines and parsed schemas, for counting copies that already existed. */
  oldLines: Map<string, string[]>;
  oldSchemas: Map<string, unknown>;
}

/** Start indices (0-based) of every block of `want` in each file's lines. */
function blockHits(files: Map<string, string[]>, want: string[]): Array<[file: string, start: number]> {
  const out: Array<[string, number]> = [];
  for (const [f, lines] of files) {
    for (let i = 0; i + want.length <= lines.length; i++) if (want.every((w, k) => lines[i + k] === w)) out.push([f, i]);
  }
  return out;
}

const descriptionHits = (schemas: Map<string, unknown>, text: string): Array<[file: string, pointer: string]> =>
  [...schemas].flatMap(([f, doc]) => walk(doc, (n) => (typeof n.description === 'string' && n.description.trim() === text ? true : undefined)).map(([p]) => [f, p] as [string, string]));

/**
 * Where `text` (lines joined with "\n", each trimmed), once at `file`:`start` (0-based) in the vendored copy, now
 * sits upstream. It counts as moved only when upstream holds more copies than the vendored copy held outside that
 * location; otherwise a copy that was already there would hide a rewording. Same file first, nearest to `start`.
 */
function findLines(up: Upstream, text: string, file: string, start: number): string | undefined {
  const want = text.split('\n');
  if (want.every((l) => l === '')) return undefined;
  const now = blockHits(up.lines, want);
  const before = blockHits(up.oldLines, want).filter(([f, i]) => !(f === file && i === start));
  if (now.length <= before.length) return undefined;
  const best = now.sort(([f1, i1], [f2, i2]) => Number(f2 === file) - Number(f1 === file) || byFileOrder(f1, f2) || Math.abs(i1 - start) - Math.abs(i2 - start))[0]!;
  return lineSource(best[0], best[1] + 1, best[1] + want.length);
}

/** Where a schema description equal to `text`, once at `file`#`pointer`, now sits upstream: same count rule as findLines. */
function findDescription(up: Upstream, text: string, file: string, pointer: string): string | undefined {
  const now = descriptionHits(up.schemas, text);
  const before = descriptionHits(up.oldSchemas, text).filter(([f, p]) => !(f === file && p === pointer));
  if (now.length <= before.length) return undefined;
  const best = now.sort(([f1], [f2]) => Number(f2 === file) - Number(f1 === file) || (f1 < f2 ? -1 : f1 > f2 ? 1 : 0))[0]!;
  return `${best[0]}#${best[1]}`;
}

interface SourceResult { state: StatementState; at?: string; covers: string[] }

/** Classify one statement source against upstream. `covers` are the upstream locations it now maps to. */
function classifySource(vendorDir: string, up: Upstream, source: string, quotePart: string | undefined): SourceResult {
  let old: string;
  try {
    old = sourceText(vendorDir, source);
  } catch {
    if (quotePart === undefined) return { state: 'removed', covers: [] };
    old = quotePart;
  }
  const line = LINE_SOURCE.exec(source);
  if (line) {
    const [, file, a, b] = line;
    const from = Number(a);
    const to = b === undefined ? from : Number(b);
    const range = (s: string) => {
      const m = LINE_SOURCE.exec(s)!;
      const lo = Number(m[2]);
      const hi = m[3] === undefined ? lo : Number(m[3]);
      return Array.from({ length: hi - lo + 1 }, (_, k) => `${m[1]}:${lo + k}`);
    };
    if (up.lines.has(file!)) {
      let now: string | undefined;
      try { now = sourceText(up.dir, source); } catch { now = undefined; }
      if (now === old) return { state: 'unchanged', at: source, covers: range(source) };
    }
    const found = findLines(up, old, file!, from - 1);
    if (found) return { state: 'moved', at: found, covers: range(found) };
    if (!up.lines.has(file!)) return { state: 'removed', covers: [] };
    // Changed: follow the line diff to where the reworded lines now sit.
    const map = up.maps.get(file!);
    const mapped = Array.from({ length: to - from + 1 }, (_, k) => map?.get(from - 1 + k)).filter((x): x is number => x !== undefined);
    if (!mapped.length) return { state: 'changed', covers: [] };
    const lo = Math.min(...mapped) + 1;
    const hi = Math.max(...mapped) + 1;
    const at = lineSource(file!, lo, hi);
    return { state: 'changed', at, covers: range(at) };
  }
  const schema = SCHEMA_SOURCE.exec(source);
  // A source form this watch cannot read: say changed, never quietly unchanged.
  if (!schema) return { state: 'changed', covers: [] };
  const file = `schemas/${schema[1]}.schema.json`;
  const pointer = schema[2]!;
  // The whole node at the pointer counts, not just its description: a narrowed enum under it is a change.
  const oldNode = resolvePointer(up.oldSchemas.get(file), pointer);
  const doc = up.schemas.get(file);
  const node = doc === undefined ? undefined : resolvePointer(doc, pointer);
  if (node !== undefined && canon(node) === canon(oldNode)) return { state: 'unchanged', at: source, covers: [source] };
  if (node !== undefined) return { state: 'changed', at: source, covers: [source] };
  const found = findDescription(up, old, file, pointer);
  if (!found) return { state: 'removed', covers: [] };
  const [f, p] = found.split('#') as [string, string];
  return { state: canon(resolvePointer(up.schemas.get(f), p)) === canon(oldNode) ? 'moved' : 'changed', at: found, covers: [found] };
}

function upstreamText(up: Upstream, at: string): string | undefined {
  try { return sourceText(up.dir, at); } catch { return undefined; }
}

function classifyStatements(vendorDir: string, up: Upstream, statements: Statement[]) {
  const covered = new Set<string>();
  const order: StatementState[] = ['unchanged', 'moved', 'changed', 'removed'];
  const out: SpecChange['statements'] = [];
  for (const s of statements) {
    const sources = Array.isArray(s.sources) ? s.sources.filter((x): x is string => typeof x === 'string') : [];
    const parts = typeof s.quote === 'string' && sources.length === 1 ? [s.quote] : [];
    const results = sources.map((src, k) => classifySource(vendorDir, up, src, parts[k]));
    for (const r of results) for (const c of r.covers) covered.add(c);
    const state = results.reduce<StatementState>((acc, r) => (order.indexOf(r.state) > order.indexOf(acc) ? r.state : acc), 'unchanged');
    const entry: SpecChange['statements'][number] = { id: String(s.id), state, source: sources.join(', '), status: String(s.status) };
    if ((state === 'moved' || state === 'changed') && results.every((r) => r.at)) {
      entry.newSource = results.map((r) => r.at!).join(', ');
      const text = results.map((r) => upstreamText(up, r.at!)).filter((t): t is string => t !== undefined).join('\n');
      if (state === 'changed' && text) entry.text = text;
    }
    out.push(entry);
  }
  return { statements: out, covered };
}

// ---- trees -------------------------------------------------------------------------------------------------
const findingKey = (f: Finding) => `${f.rule}\0${f.file}\0${f.path ?? ''}\0${f.message}`;
const treeLabel = (dir: string) => {
  const rel = path.relative(REPO, path.resolve(dir));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : dir;
};

/** Schema findings each tree gets from the upstream schemas and did not get from the pinned ones. */
function treeImpact(trees: string[], oldSchemas: string, newSchemas: string): SpecChange['treeImpact'] {
  return trees.map((dir) => {
    const tree = treeLabel(dir);
    let loaded: Tree;
    try {
      loaded = loadTree(dir);
    } catch (e) {
      return { tree, findings: [{ rule: 'tree.load', file: dir, message: e instanceof Error ? e.message : String(e), spec: 'SPEC.md', level: 'error' as const }] };
    }
    const check = (schemaDir: string): Finding[] => {
      try {
        return validateSchemas(loaded, schemaDir);
      } catch (e) {
        return [{ rule: 'schema', file: 'factory.yaml', message: `cannot validate against the upstream schemas: ${e instanceof Error ? e.message : String(e)}`, spec: 'schemas', level: 'error' }];
      }
    };
    const before = new Set((fs.existsSync(oldSchemas) ? check(oldSchemas) : []).map(findingKey));
    return { tree, findings: check(newSchemas).filter((f) => !before.has(findingKey(f))) };
  });
}

// ---- actions -----------------------------------------------------------------------------------------------
function buildActions(change: Omit<SpecChange, 'actions'>, statements: Statement[], deviationsFile: string, schemaChanges: Array<JsonChange & { file: string }>): SpecChange['actions'] {
  const actions: SpecChange['actions'] = [];
  const byId = new Map(statements.map((s) => [String(s.id), s]));
  const devs = new Map<string, string[]>();
  for (const d of loadDeviations(deviationsFile)) for (const id of d.statements) devs.set(id, [...(devs.get(id) ?? []), d.id]);
  const revisit = (id: string) => {
    const ids = [...new Set([...(devs.get(id) ?? []), ...(byId.get(id)?.deviation ? [byId.get(id)!.deviation!] : [])])];
    return ids.length ? ` Revisit ${ids.join(', ')} in DEVIATIONS.md.` : '';
  };

  if (change.vendoredMismatch.length) {
    actions.push({ rank: 'breaking', text: `Vendored copy differs from the pinned commit ${change.pinned.slice(0, 7)}: ${change.vendoredMismatch.join(', ')}. The vendored spec must be byte-identical to the commit in PINNED.yaml; find out who changed it and why, then restore it with \`gf spec-pin\` before re-pinning.` });
  }
  const { from, to } = change.schemaVersion;
  if (from !== to) {
    actions.push({ rank: 'breaking', text: `schemaVersion moves from "${from}" to "${to}": every tree's factory.yaml and the runtime's version check must change together. Plan the migration before re-pinning.` });
  }
  for (const s of change.statements) {
    if (s.state !== 'changed' && s.state !== 'removed') continue;
    const st = byId.get(s.id);
    const where = s.state === 'changed' ? `changed at ${s.source}${s.newSource && s.newSource !== s.source ? ` (now ${s.newSource})` : ''}` : `removed from ${s.source}`;
    if (st?.status === 'carried') {
      actions.push({ rank: 'breaking', text: `${s.id} (carried by ${st.carrier ?? 'the runtime'}) ${where}: re-read the new text, update the statement in conformance/statements.yaml, then fix the carrier and its tests (${(st.tests ?? []).length} cited).${revisit(s.id)}` });
    } else if (st?.status === 'gap-fill' || st?.status === 'deviation') {
      // The logged choice was made against the old text: it may now contradict the spec, or no longer be needed.
      actions.push({ rank: 'breaking', text: `${s.id} (${st.status}) ${where}: the logged difference was decided against the old text; re-read the new text, decide whether the entry still holds, then update the statement and the entry.${revisit(s.id)}` });
    } else if (st?.status === 'limit' || st?.status === 'extension') {
      // Upstream may now offer what the limit logs as missing, or define what the extension adds.
      actions.push({ rank: 'new-feature', text: `${s.id} (${st.status}) ${where}: upstream may now offer or define what the entry logs; re-read the new text and update the statement and the entry.${revisit(s.id)}` });
    } else {
      actions.push({ rank: 'wording', text: `${s.id} (${s.status}) ${where}: update the statement in conformance/statements.yaml.${revisit(s.id)}` });
    }
  }
  // Every schema constraint change not already reported through a changed or removed carried statement.
  const carriedPointers = change.statements
    .filter((s) => (s.state === 'changed' || s.state === 'removed') && byId.get(s.id)?.status === 'carried')
    .flatMap((s) => (s.source ?? '').split(', ').filter((x) => x.startsWith('schemas/')));
  for (const c of schemaChanges) {
    const at = `${c.file}#${c.pointer}`;
    if (carriedPointers.some((p) => at === p || at.startsWith(`${p}/`))) continue;
    const r = rankSchemaChange(c);
    if (!r) continue;
    actions.push(r.rank === 'breaking'
      ? { rank: 'breaking', text: `Schema tightens at ${at}: ${r.what}. Check every tree and the runtime against it before re-pinning.` }
      : { rank: 'new-feature', text: `Schema loosens or adds at ${at}: ${r.what}. Decide whether the runtime supports it.` });
  }
  for (const p of change.newUpstreamPaths) {
    actions.push({ rank: 'new-feature', text: `Upstream has \`${p}\` at the top level and we do not vendor it. Read it; if it holds normative content, add it to VENDORED in tools/spec/pin.ts.` });
  }
  // Failing trees, grouped by their first error so one upstream change is one action.
  const failing = new Map<string, string[]>();
  for (const t of change.treeImpact) {
    const first = t.findings.find((f) => f.level === 'error');
    if (first) failing.set(`${first.file}: ${first.message}`, [...(failing.get(`${first.file}: ${first.message}`) ?? []), t.tree]);
  }
  for (const [first, trees] of failing) {
    actions.push({ rank: 'breaking', text: `${trees.length === 1 ? `${trees[0]} fails` : `${trees.length} trees fail`} against the upstream schemas (first error: ${first})${trees.length > 1 ? `: ${trees.join(', ')}` : ''}. Fix the trees or the runtime before re-pinning.` });
  }
  for (const nn of change.newNormative) {
    actions.push({ rank: 'new-feature', text: `Map the new normative statement at ${nn.source} in conformance/statements.yaml as carried, planned or a logged difference: ${nn.text}` });
  }
  const moved = change.statements.filter((s) => s.state === 'moved');
  if (moved.length) {
    actions.push({ rank: 'wording', text: `Update the sources of ${moved.length} moved statement${moved.length > 1 ? 's' : ''} in conformance/statements.yaml: ${moved.map((s) => `${s.id} → ${s.newSource}`).join(', ')}.` });
  }
  actions.push({
    rank: 'wording',
    text: change.files.length
      ? `Re-vendor at ${change.upstream.slice(0, 7)} with \`gf spec-watch --upstream <clone> --write\`, then \`gf spec-integrity\` and \`gf statements\` must pass.`
      : `No vendored file changed: re-pin at ${change.upstream.slice(0, 7)} with \`gf spec-watch --upstream <clone> --write\` to move the pin forward.`,
  });
  return actions.sort((a, b) => RANKS.indexOf(a.rank) - RANKS.indexOf(b.rank));
}

// ---- diff --------------------------------------------------------------------------------------------------
/**
 * Compare the vendored spec at `vendorDir` with `ref` (default HEAD) of `upstreamClone`. When the pinned commit is
 * not in the clone's history (force push, shallow clone), the vendored files are compared against upstream
 * directly and `commits` is empty.
 */
export function diffSpec(vendorDir: string, upstreamClone: string, ref = 'HEAD', opts: DiffOptions = {}): SpecChange {
  const pin = readPin(vendorDir);
  const upstream = resolveCommit(upstreamClone, ref);
  const pinnedFound = inHistory(upstreamClone, pin.commit, upstream);
  const commits = pinnedFound ? commitsBetween(upstreamClone, pin.commit, upstream) : [];

  const oldFiles = new Map(listFiles(vendorDir).filter((f) => f !== PIN_FILE).map((f) => [f, fs.readFileSync(path.join(vendorDir, f))]));
  const newFiles = readUpstreamFiles(upstreamClone, upstream);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-spec-watch-'));
  try {
    for (const [name, bytes] of newFiles) {
      const dest = vendorPath(tmp, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
    }

    const all = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort(byFileOrder);
    const files: SpecChange['files'] = [];
    const sections = new Map<string, SpecChange['sections'][number]>();
    const section = (heading: string) => sections.get(heading) ?? sections.set(heading, { heading, added: [], removed: [] }).get(heading)!;
    const addedLines: Array<{ file: string; line: number; text: string }> = [];
    const up: Upstream = { dir: tmp, files: newFiles, lines: new Map(), schemas: new Map(), maps: new Map(), oldLines: new Map(), oldSchemas: new Map() };
    for (const [name, bytes] of newFiles) {
      if (isMarkdown(name)) up.lines.set(name, linesOf(bytes).map((l) => l.trim()));
      if (isSchema(name)) up.schemas.set(name, parseJson(bytes));
    }
    for (const [name, bytes] of oldFiles) {
      if (isMarkdown(name)) up.oldLines.set(name, linesOf(bytes).map((l) => l.trim()));
      if (isSchema(name)) up.oldSchemas.set(name, parseJson(bytes));
    }
    const schemaChanges: Array<JsonChange & { file: string }> = [];

    for (const file of all) {
      const a = oldFiles.get(file);
      const b = newFiles.get(file);
      if (a && b && a.equals(b)) continue;
      files.push({ path: file, change: !a ? 'added' : !b ? 'deleted' : 'modified' });
      if ((a && isBinary(a)) || (b && isBinary(b))) continue;
      const oldJson = isSchema(file) ? parseJson(a) : undefined;
      const newJson = isSchema(file) ? parseJson(b) : undefined;
      if (isSchema(file) && (a === undefined || oldJson !== undefined) && (b === undefined || newJson !== undefined)) {
        const diffs: JsonChange[] = [];
        jsonDiff(oldJson, newJson, '', diffs);
        for (const d of diffs) {
          const s = section(`${file}#${d.pointer}`);
          if (d.before !== undefined) s.removed.push(JSON.stringify(d.before));
          if (d.after !== undefined) s.added.push(JSON.stringify(d.after));
          schemaChanges.push({ ...d, file });
        }
        continue;
      }
      const al = a ? linesOf(a) : [];
      const bl = b ? linesOf(b) : [];
      const ops = lineDiff(al, bl);
      up.maps.set(file, lineMap(ops));
      const ha = headingsOf(file, al);
      const hb = headingsOf(file, bl);
      // A removed line whose trimmed text reappears among the added lines moved: pair them, k-th with k-th.
      const dels = new Map<string, number[]>();
      for (const op of ops) if (op.kind === 'del' && al[op.a]!.trim()) dels.set(al[op.a]!.trim(), [...(dels.get(al[op.a]!.trim()) ?? []), op.a]);
      const movedFrom = new Map<number, number>(); // new line → old line
      const movedOld = new Set<number>();
      for (const op of ops) {
        const queue = op.kind === 'add' ? dels.get(bl[op.b]!.trim()) : undefined;
        if (op.kind === 'add' && queue?.length) {
          const old = queue.shift()!;
          movedFrom.set(op.b, old);
          movedOld.add(old);
        }
      }
      for (const op of ops) {
        if (op.kind === 'add' && movedFrom.has(op.b)) {
          const s = section(hb[op.b]!);
          (s.moved ??= []).push(`${file}:${movedFrom.get(op.b)! + 1} → ${file}:${op.b + 1}: ${bl[op.b]!.trim()}`);
          continue;
        }
        if (op.kind === 'del' && movedOld.has(op.a)) continue;
        if (op.kind === 'del' && al[op.a]!.trim()) section(ha[op.a]!).removed.push(al[op.a]!.trimEnd());
        if (op.kind === 'add' && bl[op.b]!.trim()) {
          section(hb[op.b]!).added.push(bl[op.b]!.trimEnd());
          if (isMarkdown(file)) addedLines.push({ file, line: op.b + 1, text: bl[op.b]!.trim() });
        }
      }
    }

    const statements = loadStatements(opts.statementsFile ?? STATEMENTS_FILE);
    const classified = classifyStatements(vendorDir, up, statements);

    const newNormative: SpecChange['newNormative'] = [];
    for (const l of addedLines) {
      if (NORMATIVE.test(l.text) && !classified.covered.has(`${l.file}:${l.line}`)) newNormative.push({ source: `${l.file}:${l.line}`, text: l.text });
    }
    for (const [file, doc] of up.schemas) {
      const oldDoc = parseJson(oldFiles.get(file));
      const coveredUnder = (ptr: string) => [...classified.covered].some((c) => c === `${file}#${ptr}` || c.startsWith(`${file}#${ptr}/`));
      for (const [ptr, required] of walk(doc, (n) => (Array.isArray(n.required) ? n.required.filter((x): x is string => typeof x === 'string') : undefined))) {
        const before = resolvePointer(oldDoc, `${ptr}/required`);
        for (const r of required) {
          if (Array.isArray(before) && before.includes(r)) continue;
          if (classified.covered.has(`${file}#${ptr}/required`) || coveredUnder(`${ptr}/properties/${esc(r)}`)) continue;
          newNormative.push({ source: `${file}#${ptr}/required`, text: `required: "${r}"` });
        }
      }
      for (const [ptr, desc] of walk(doc, (n) => (typeof n.description === 'string' ? n.description.trim() : undefined))) {
        const before = resolvePointer(oldDoc, ptr);
        if (isObj(before) && typeof before.description === 'string' && before.description.trim() === desc) continue;
        if (NORMATIVE.test(desc) && !classified.covered.has(`${file}#${ptr}`)) newNormative.push({ source: `${file}#${ptr}`, text: desc });
      }
    }

    const readVersion = (bytes: Buffer | undefined, fallback: string) => {
      try { return bytes ? parseSchemaVersion(bytes.toString('utf8')) : fallback; } catch { return fallback; }
    };
    const partial: Omit<SpecChange, 'actions'> = {
      pinned: pin.commit,
      upstream,
      pinnedFound,
      schemaVersion: { from: pin.schemaVersion, to: readVersion(newFiles.get('SPEC.md'), '(none)') },
      commits,
      files,
      sections: [...sections.values()],
      statements: classified.statements,
      newNormative,
      treeImpact: treeImpact(opts.fixtures === false ? (opts.trees ?? []) : withPassFixtures(opts.trees), path.join(vendorDir, 'schemas'), path.join(tmp, 'schemas')),
      newUpstreamPaths: newTopLevel(upstreamClone, upstream, pinnedFound ? pin.commit : undefined),
      vendoredMismatch: vendoredMismatch(vendorDir, upstreamClone, pin.commit) ?? [],
    };
    return { ...partial, actions: buildActions(partial, statements, opts.deviationsFile ?? DEVIATIONS_FILE, schemaChanges) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- CLI ---------------------------------------------------------------------------------------------------
export interface WatchIo {
  vendorDir?: string;
  /** Where reports are written; defaults to conformance/spec-changes. */
  outDir?: string;
  now?: () => Date;
}

export const SPEC_WATCH_HELP = `usage: gf spec-watch --upstream <clone> [--ref <ref>] [--write [--force]] [--trees <dir>...]

Compares the vendored spec with <ref> (default HEAD) of an upstream clone. When upstream is at the pin it
prints "spec is current", unless a vendored file differs from upstream at the pinned commit (breaking, exit 3). Otherwise it writes conformance/spec-changes/<UTC date>-<short sha>.md; --write also
re-vendors at upstream. --write refuses when the pinned commit is not in upstream history (a stale, shallow or
rewritten clone could move the pin backwards) unless --force is given. It never pushes.

exit codes:
  0  spec is current, or a report was written with no breaking action
  1  error, or --write refused
  2  usage
  3  a report was written and at least one action is breaking, or upstream is at the pin and the vendored
     copy differs from the pinned commit (no report)
`;

/** `gf spec-watch`. Exit codes as in SPEC_WATCH_HELP. */
export async function runSpecWatch(args: string[], io: WatchIo = {}): Promise<number> {
  let values: { upstream?: string; ref?: string; write?: boolean; force?: boolean; trees?: string[]; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        upstream: { type: 'string' }, ref: { type: 'string', default: 'HEAD' }, write: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false }, trees: { type: 'string', multiple: true }, help: { type: 'boolean', default: false },
      },
    }));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n${SPEC_WATCH_HELP}`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(SPEC_WATCH_HELP);
    return 0;
  }
  if (!values.upstream) {
    process.stderr.write(SPEC_WATCH_HELP);
    return 2;
  }
  try {
    const vendorDir = io.vendorDir ?? VENDOR_DIR;
    const outDir = io.outDir ?? SPEC_CHANGES;
    const pin = readPin(vendorDir);
    const head = resolveCommit(values.upstream, values.ref!);
    if (head === pin.commit) {
      // Upstream has not moved, but the vendored bytes must still be the pinned commit's.
      const mismatch = vendoredMismatch(vendorDir, values.upstream, pin.commit) ?? [];
      if (mismatch.length) {
        process.stderr.write(`breaking: vendored copy differs from the pinned commit ${pin.commit}: ${mismatch.join(', ')}. Restore it with gf spec-pin --upstream <clone> --commit ${pin.commit}.\n`);
        return 3;
      }
      process.stdout.write('spec is current\n');
      return 0;
    }
    const trees = withPassFixtures([...(values.trees ?? []), ...positionals]);
    const change = diffSpec(vendorDir, values.upstream, head, { trees });
    const date = (io.now ?? (() => new Date()))().toISOString().slice(0, 10);
    const file = path.join(outDir, `${date}-${head.slice(0, 7)}.md`);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(file, renderReport(change));
    const count = (r: Rank) => change.actions.filter((a) => a.rank === r).length;
    process.stdout.write(`wrote ${treeLabel(file)}: ${count('breaking')} breaking, ${count('new-feature')} new, ${count('wording')} wording\n`);
    if (!change.pinnedFound) process.stdout.write(`note: the pinned commit ${pin.commit} is not in upstream history\n`);
    if (values.write) {
      if (!change.pinnedFound && !values.force) {
        process.stderr.write(`refusing to re-vendor: the pinned commit ${pin.commit} is not in the history of ${head}, so the clone may be stale, shallow or rewritten. Check it, then pass --force to re-vendor anyway.\n`);
        return 1;
      }
      const next = writePin(vendorDir, values.upstream, head);
      process.stdout.write(`re-vendored at ${next.commit} (schemaVersion ${next.schemaVersion})\n`);
    }
    return count('breaking') ? 3 : 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
