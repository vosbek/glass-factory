// The upstream spec watch: compare the vendored spec (vendor/open-factory-spec, pinned in PINNED.yaml) with an
// upstream clone, and say what changed, which mapped statements it touches, which normative lines are new, which
// trees break against the new schemas, and what we must do. Reads the clone's git objects only, never its working
// tree; without --write it changes nothing under vendor/.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTree, validateSchemas } from '@glass-factory/tree';
import type { Finding, Tree } from '@glass-factory/tree';
import { DEVIATIONS_FILE, loadDeviations } from '../conformance/deviations.ts';
import { STATEMENTS_FILE, loadStatements, sourceText } from '../conformance/statements.ts';
import type { Statement } from '../conformance/statements.ts';
import { PIN_FILE, git, listFiles, parseSchemaVersion, readPin, readUpstreamFiles, resolveCommit, vendorPath, writePin } from './pin.ts';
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
}

export interface DiffOptions {
  /** statements.yaml to classify; defaults to this checkout's. */
  statementsFile?: string;
  /** DEVIATIONS.md to cite in actions; defaults to this checkout's. */
  deviationsFile?: string;
  /** Tree dirs to check against the upstream schemas; defaults to every conformance/fixtures/pass/* fixture. */
  trees?: string[];
}

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const VENDOR_DIR = path.join(REPO, 'vendor', 'open-factory-spec');
const PASS_FIXTURES = path.join(REPO, 'conformance', 'fixtures', 'pass');
const SPEC_CHANGES = path.join(REPO, 'conformance', 'spec-changes');
const RANKS: Rank[] = ['breaking', 'new-feature', 'wording'];
/** A normative line (brief): MUST, MUST NOT, SHOULD, SHOULD NOT or `required`. */
const NORMATIVE = /\b(?:MUST|SHOULD)\b|\brequired\b/;
const LINE_SOURCE = /^(SPEC\.md|docs\/[\w.-]+\.md):(\d+)(?:-(\d+))?$/;
const SCHEMA_SOURCE = /^(schemas\/[\w-]+\.schema\.json)#((?:\/[^/]*)*)$/;

/** Every pass fixture directory, sorted. */
export function passFixtures(): string[] {
  return fs.readdirSync(PASS_FIXTURES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(PASS_FIXTURES, e.name)).sort();
}

// ---- text helpers ------------------------------------------------------------------------------------------
const linesOf = (bytes: Buffer): string[] => bytes.toString('utf8').replace(/^﻿/, '').split(/\r\n|\r|\n/);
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

/** Each pointer whose value differs: removed (old JSON) and added (new JSON). Objects and equal-length arrays recurse. */
function jsonDiff(a: unknown, b: unknown, ptr: string, out: Array<{ pointer: string; removed?: string; added?: string }>): void {
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const p = `${ptr}/${esc(k)}`;
      if (!Object.hasOwn(b, k)) out.push({ pointer: p, removed: JSON.stringify(a[k]) });
      else if (!Object.hasOwn(a, k)) out.push({ pointer: p, added: JSON.stringify(b[k]) });
      else jsonDiff(a[k], b[k], p, out);
    }
  } else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.some((x) => x !== null && typeof x === 'object')) {
    a.forEach((x, k) => jsonDiff(x, b[k], `${ptr}/${k}`, out));
  } else if (JSON.stringify(a) !== JSON.stringify(b)) {
    out.push({ pointer: ptr, removed: JSON.stringify(a), added: JSON.stringify(b) });
  }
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

/** True when `commit` exists in the clone and is an ancestor of (or equal to) `head`. */
function inHistory(clone: string, commit: string, head: string): boolean {
  return /^[0-9a-f]{4,64}$/i.test(commit) && gitOk(clone, ['cat-file', '-e', `${commit}^{commit}`]) && gitOk(clone, ['merge-base', '--is-ancestor', commit, head]);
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
}

/** Where `text` (lines joined with "\n", each trimmed) sits upstream: same file first, nearest to `near`; then other files. */
function findLines(up: Upstream, text: string, file: string, near: number): string | undefined {
  const want = text.split('\n');
  if (want.every((l) => l === '')) return undefined;
  const files = [file, ...[...up.lines.keys()].filter((f) => f !== file).sort(byFileOrder)];
  for (const f of files) {
    const lines = up.lines.get(f);
    if (!lines) continue;
    let best: number | undefined;
    for (let i = 0; i + want.length <= lines.length; i++) {
      if (want.every((w, k) => lines[i + k] === w) && (best === undefined || Math.abs(i - near) < Math.abs(best - near))) best = i;
    }
    if (best !== undefined) return lineSource(f, best + 1, best + want.length);
  }
  return undefined;
}

/** Where a schema description equal to `text` sits upstream: same file first, then other schemas. */
function findDescription(up: Upstream, text: string, file: string): string | undefined {
  for (const f of [file, ...[...up.schemas.keys()].filter((x) => x !== file).sort()]) {
    const hit = walk(up.schemas.get(f), (n) => (typeof n.description === 'string' && n.description.trim() === text ? true : undefined))[0];
    if (hit) return `${f}#${hit[0]}`;
  }
  return undefined;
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
  if (!schema) return { state: 'removed', covers: [] };
  const [, file, pointer] = schema;
  const doc = up.schemas.get(file!);
  const node = doc === undefined ? undefined : resolvePointer(doc, pointer!);
  const desc = isObj(node) && typeof node.description === 'string' ? node.description.trim() : undefined;
  if (desc === old) return { state: 'unchanged', at: source, covers: [source] };
  const found = findDescription(up, old, file!);
  if (found) return { state: 'moved', at: found, covers: [found] };
  if (node === undefined) return { state: 'removed', covers: [] };
  return { state: 'changed', at: source, covers: [source] };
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
function buildActions(change: Omit<SpecChange, 'actions'>, statements: Statement[], deviationsFile: string): SpecChange['actions'] {
  const actions: SpecChange['actions'] = [];
  const byId = new Map(statements.map((s) => [String(s.id), s]));
  const devs = new Map<string, string[]>();
  for (const d of loadDeviations(deviationsFile)) for (const id of d.statements) devs.set(id, [...(devs.get(id) ?? []), d.id]);
  const revisit = (id: string) => {
    const ids = [...new Set([...(devs.get(id) ?? []), ...(byId.get(id)?.deviation ? [byId.get(id)!.deviation!] : [])])];
    return ids.length ? ` Revisit ${ids.join(', ')} in DEVIATIONS.md.` : '';
  };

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
    } else {
      actions.push({ rank: 'wording', text: `${s.id} (${s.status}) ${where}: update the statement in conformance/statements.yaml.${revisit(s.id)}` });
    }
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
    const up: Upstream = { dir: tmp, files: newFiles, lines: new Map(), schemas: new Map(), maps: new Map() };
    for (const [name, bytes] of newFiles) {
      if (isMarkdown(name)) up.lines.set(name, linesOf(bytes).map((l) => l.trim()));
      if (isSchema(name)) up.schemas.set(name, parseJson(bytes));
    }

    for (const file of all) {
      const a = oldFiles.get(file);
      const b = newFiles.get(file);
      if (a && b && a.equals(b)) continue;
      files.push({ path: file, change: !a ? 'added' : !b ? 'deleted' : 'modified' });
      if ((a && isBinary(a)) || (b && isBinary(b))) continue;
      const oldJson = isSchema(file) ? parseJson(a) : undefined;
      const newJson = isSchema(file) ? parseJson(b) : undefined;
      if (isSchema(file) && (a === undefined || oldJson !== undefined) && (b === undefined || newJson !== undefined)) {
        const diffs: Array<{ pointer: string; removed?: string; added?: string }> = [];
        jsonDiff(oldJson, newJson, '', diffs);
        for (const d of diffs) {
          const s = section(`${file}#${d.pointer}`);
          if (d.removed !== undefined) s.removed.push(d.removed);
          if (d.added !== undefined) s.added.push(d.added);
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
      treeImpact: treeImpact(opts.trees ?? passFixtures(), path.join(vendorDir, 'schemas'), path.join(tmp, 'schemas')),
    };
    return { ...partial, actions: buildActions(partial, statements, opts.deviationsFile ?? DEVIATIONS_FILE) };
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

const USAGE = 'usage: gf spec-watch --upstream <clone> [--ref <ref>] [--write] [--trees <dir>...]\n';

/**
 * `gf spec-watch`: prints "spec is current" when upstream equals the pin; otherwise writes
 * `<outDir>/<YYYY-MM-DD UTC>-<short sha>.md` and, with --write, re-vendors at upstream. Never pushes.
 */
export async function runSpecWatch(args: string[], io: WatchIo = {}): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { upstream: { type: 'string' }, ref: { type: 'string', default: 'HEAD' }, write: { type: 'boolean', default: false }, trees: { type: 'string', multiple: true } },
  });
  if (!values.upstream) {
    process.stderr.write(USAGE);
    return 2;
  }
  const vendorDir = io.vendorDir ?? VENDOR_DIR;
  const outDir = io.outDir ?? SPEC_CHANGES;
  const pin = readPin(vendorDir);
  const head = resolveCommit(values.upstream, values.ref!);
  if (head === pin.commit) {
    process.stdout.write('spec is current\n');
    return 0;
  }
  const trees = [...passFixtures(), ...(values.trees ?? []), ...positionals];
  const change = diffSpec(vendorDir, values.upstream, head, { trees });
  const date = (io.now ?? (() => new Date()))().toISOString().slice(0, 10);
  const file = path.join(outDir, `${date}-${head.slice(0, 7)}.md`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, renderReport(change));
  const count = (r: Rank) => change.actions.filter((a) => a.rank === r).length;
  process.stdout.write(`wrote ${treeLabel(file)}: ${count('breaking')} breaking, ${count('new-feature')} new, ${count('wording')} wording\n`);
  if (!change.pinnedFound) process.stdout.write(`note: the pinned commit ${pin.commit} is not in upstream history\n`);
  if (values.write) {
    const next = writePin(vendorDir, values.upstream, head);
    process.stdout.write(`re-vendored at ${next.commit} (schemaVersion ${next.schemaVersion})\n`);
  }
  return 0;
}
