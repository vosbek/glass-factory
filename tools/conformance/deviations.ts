// DEVIATIONS.md: every way this runtime differs from the pinned spec, each with what differs, why, the statements
// it touches and an owner approval. This file reads the log and lints it, and lints trees against the published
// vocabulary (a name the runtime does not publish would be a difference nobody logged):
//   deviations.format      an entry is malformed: heading, bullets, class, statement ids, status or approver
//   deviations.unlogged    a statement's difference has no matching entry, or an entry is only proposed
//   deviations.vocabulary  a tree uses an x- key, x- sub-key, trigger provider, event, filter key, webhook
//                          signature scheme or model name outside conformance/vocabulary.yaml
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTree, loadVocabulary } from '@glass-factory/tree';
import type { Finding, Level, Tree, Vocabulary } from '@glass-factory/tree';
import { loadStatements } from './statements.ts';
import type { Statement } from './statements.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const DEVIATIONS_FILE = path.join(REPO, 'DEVIATIONS.md');
const FILE = 'DEVIATIONS.md';
const SPEC = 'conformance';

export const CLASSES = ['limit', 'gap-fill', 'extension', 'deviation'] as const;
/** The bullets of an entry, in the order they must be written. `Approved by` is required only when approved. */
const BULLETS = ['Class', 'What differs', 'Why', 'Statements', 'Status', 'Approved by'] as const;
const REQUIRED = BULLETS.slice(0, 5);
const HEADING = /^## ([DL]-[1-9]\d*) · (\S.*)$/;
const BULLET = /^- \*\*([^*]+):\*\*(.*)$/;
const STATEMENT_ID = /^S-\d{3,}$/;
const APPROVER = /^[^,]+, \d{4}-\d{2}-\d{2}, \S.*$/;

export interface Deviation {
  /** `D-n` or `L-n` as written in the heading (best effort when the heading is malformed). */
  id: string;
  title: string;
  /** 1-based line of the heading. */
  line: number;
  /** True when the heading has the form `## <D-n|L-n> · <title>`. */
  headingOk: boolean;
  class: string[];
  whatDiffers?: string;
  why?: string;
  /** Statement ids listed; empty for `none`. */
  statements: string[];
  status?: string;
  approvedBy?: string;
  /** Every bullet as written, in order: [label, value, 1-based line]. */
  bullets: Array<[label: string, value: string, line: number]>;
  /** Line numbers inside the entry that are neither blank nor a bullet. */
  stray: number[];
}

const list = (v: string | undefined): string[] => (v === undefined ? [] : v.split(',').map((x) => x.trim()).filter((x) => x !== ''));

/**
 * Read DEVIATIONS.md (by default this checkout's). Text before the first `## ` heading is the preface. Each
 * `## ` heading starts an entry; reading never validates, so a malformed entry is still returned for the lint.
 * A missing file is an empty log.
 */
export function loadDeviations(file: string = DEVIATIONS_FILE): Deviation[] {
  if (!fs.existsSync(file)) return [];
  const out: Deviation[] = [];
  let d: Deviation | null = null;
  fs.readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .forEach((text, i) => {
      const line = i + 1;
      if (/^##(?!#)/.test(text)) {
        const h = HEADING.exec(text);
        const id = h?.[1] ?? /^##\s*([DL]-\d+|\S+)/.exec(text)?.[1] ?? '';
        d = { id, title: h?.[2] ?? '', line, headingOk: h !== null, class: [], statements: [], bullets: [], stray: [] };
        out.push(d);
        return;
      }
      if (!d || text.trim() === '') return;
      const b = BULLET.exec(text);
      if (!b) return void d.stray.push(line);
      const label = b[1]!.trim();
      const value = b[2]!.trim();
      d.bullets.push([label, value, line]);
      if (d.bullets.filter(([l]) => l === label).length > 1) return; // the first one counts; the lint reports the repeat
      if (label === 'Class') d.class = list(value);
      else if (label === 'What differs') d.whatDiffers = value;
      else if (label === 'Why') d.why = value;
      else if (label === 'Statements') d.statements = value === 'none' ? [] : list(value);
      else if (label === 'Status') d.status = value;
      else if (label === 'Approved by') d.approvedBy = value;
    });
  return out;
}

/** Each entry's id and status: `approved`, or `proposed` for anything else. `gf statements` reads this. */
export function deviationStatuses(file: string = DEVIATIONS_FILE): Map<string, 'approved' | 'proposed'> {
  return new Map(loadDeviations(file).map((d) => [d.id, d.status === 'approved' ? 'approved' : 'proposed'] as const));
}

// ---- lint --------------------------------------------------------------------------------------------------
const NEEDS_ENTRY = new Set<string>(['limit', 'gap-fill', 'extension', 'deviation']);

function lintEntry(d: Deviation, statementIds: Set<string>, opts: { strict: boolean }, out: Finding[]): void {
  const add = (rule: string, message: string, level: Level = 'error') =>
    out.push({ rule, file: FILE, path: d.id, message: `${d.id}: ${message}`, spec: SPEC, level });
  const fmt = (message: string) => add('deviations.format', message);

  if (!d.headingOk) fmt(`line ${d.line}: the heading must be "## <D-n or L-n> · <title>"`);
  for (const n of d.stray) fmt(`line ${n}: an entry holds only "- **<Bullet>:** <text>" lines; keep each bullet on one line`);

  const labels = d.bullets.map(([l]) => l);
  for (const l of new Set(labels)) {
    if (!(BULLETS as readonly string[]).includes(l)) fmt(`unknown bullet "${l}" (the bullets are ${BULLETS.join(', ')})`);
    else if (labels.filter((x) => x === l).length > 1) fmt(`"${l}" is given more than once`);
  }
  for (const l of REQUIRED) if (!labels.includes(l)) fmt(`missing "- **${l}:**"`);
  const known = [...new Set(labels)].filter((l) => (BULLETS as readonly string[]).includes(l));
  const order = known.map((l) => (BULLETS as readonly string[]).indexOf(l));
  if (order.some((n, i) => i > 0 && n < order[i - 1]!)) fmt(`bullets must come in the order ${BULLETS.join(', ')}`);
  for (const [l, v] of d.bullets) if (v === '' && (BULLETS as readonly string[]).includes(l)) fmt(`"${l}" is empty`);

  // class: one or more of CLASSES; an L- entry is exactly a limit, a D- entry never is
  const bad = d.class.filter((c) => !(CLASSES as readonly string[]).includes(c));
  if (bad.length) fmt(`class ${bad.map((c) => `"${c}"`).join(', ')} is not one of ${CLASSES.join(', ')}`);
  if (d.id.startsWith('L-') && labels.includes('Class') && !(d.class.length === 1 && d.class[0] === 'limit')) fmt('an L- entry is class limit, and only limit');
  if (d.id.startsWith('D-') && d.class.includes('limit')) fmt('a limit is logged as an L- entry, not a D- entry');

  // statements: S- ids that exist, or "none"
  const raw = d.bullets.find(([l]) => l === 'Statements')?.[1];
  if (raw !== undefined && raw !== '' && raw !== 'none') {
    const malformed = d.statements.filter((s) => !STATEMENT_ID.test(s));
    if (malformed.length) fmt(`Statements must be S- ids separated by commas, or "none"; not ${malformed.map((s) => `"${s}"`).join(', ')}`);
    const unknown = d.statements.filter((s) => STATEMENT_ID.test(s) && !statementIds.has(s));
    if (unknown.length) fmt(`lists ${unknown.join(', ')}, not in conformance/statements.yaml`);
  }

  // status and approver
  if (d.status !== undefined && d.status !== '' && d.status !== 'approved' && d.status !== 'proposed') fmt(`status must be approved or proposed, not "${d.status}"`);
  if (d.status === 'approved') {
    if (d.approvedBy === undefined) fmt('an approved entry needs "- **Approved by:** <name>, <YYYY-MM-DD>, <where>"');
    else if (d.approvedBy !== '' && !APPROVER.test(d.approvedBy)) fmt(`Approved by must be "<name>, <YYYY-MM-DD>, <where>", not "${d.approvedBy}"`);
  } else if (d.approvedBy !== undefined) fmt('a proposed entry has no "Approved by"; add it when the entry is approved');
  if (d.status === 'proposed') {
    out.push({ rule: 'deviations.unlogged', file: FILE, path: d.id, message: `${d.id} is proposed, not approved`, spec: SPEC, level: opts.strict ? 'error' : 'warning' });
  }
}

/** Every statement whose status is a difference has an entry that lists it under a class covering that status. */
function lintCitations(deviations: Deviation[], statements: Statement[], out: Finding[]): void {
  const byId = new Map<string, Deviation>();
  for (const d of deviations) if (!byId.has(d.id)) byId.set(d.id, d);
  for (const s of statements) {
    if (!NEEDS_ENTRY.has(s.status)) continue;
    const add = (message: string) =>
      out.push({ rule: 'deviations.unlogged', file: 'conformance/statements.yaml', path: s.id, message: `${s.id}: ${message}`, spec: SPEC, level: 'error' });
    if (typeof s.deviation !== 'string' || s.deviation === '') {
      add(`a ${s.status} statement needs a deviation id and an entry in DEVIATIONS.md`);
      continue;
    }
    const d = byId.get(s.deviation);
    if (!d) add(`cites ${s.deviation}, which is not in DEVIATIONS.md`);
    else {
      if (!d.statements.includes(s.id)) add(`cites ${s.deviation}, but ${s.deviation} does not list ${s.id} under Statements`);
      if (d.class.length && !d.class.includes(s.status)) add(`is ${s.status}, but ${s.deviation} is class ${d.class.join(', ')}`);
    }
  }
}

// ---- vocabulary --------------------------------------------------------------------------------------------
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Maps whose keys are names chosen by the tree (an MCP server, a stage, a gate) or free text, not schema keys. */
const NAME_MAPS = new Set(['mcpServers', 'stages', 'gates', 'env', 'headers']);

/** Every document of a tree, as [tree-relative file, parsed value]. Skills are Agent Skills files, not OFS objects. */
function documents(tree: Tree): Array<[string, unknown]> {
  return [
    ['factory.yaml', tree.factory],
    ...Object.values(tree.workers).map((w): [string, unknown] => [`${w.dir}/worker.md`, w.meta]),
    ...Object.entries(tree.automations).map(([n, a]): [string, unknown] => [`automations/${n}/automation.md`, a.meta]),
    ...Object.entries(tree.runners).map(([n, r]): [string, unknown] => [`runners/${n}.yaml`, r]),
    ...Object.entries(tree.scorers).map(([n, s]): [string, unknown] => [`scorers/${n}/scorer.md`, s.meta]),
    ...Object.entries(tree.benchmarks).flatMap(([n, b]): Array<[string, unknown]> => [
      [`benchmarks/${n}/suite.yaml`, b.suite],
      ...Object.entries(b.tasks).map(([t, v]): [string, unknown] => [`benchmarks/${n}/tasks/${t}.yaml`, v]),
    ]),
    ...Object.entries(tree.webhooks).map(([n, w]): [string, unknown] => [`webhooks/${n}.yaml`, w]),
  ];
}

/**
 * Where a document names a model: `model` or `harness.model` at its top level (worker, automation, scorer), under
 * workerDefaults or scorerDefaults (factory.yaml), under a benchmark configuration's worker override, or under a
 * suite's correctnessScorer.
 */
const MODEL_PATH = /^(?:(?:workerDefaults|scorerDefaults|correctnessScorer|configurations\[\d+\]\.workers\[\d+\])\.)?(?:harness\.)?model$/;

function lintTree(tree: Tree, vocabulary: Vocabulary, out: Finding[]): void {
  const known = Object.keys(vocabulary.extensions);
  for (const [file, value] of documents(tree)) {
    const add = (p: string, message: string, spec: string) => out.push({ rule: 'deviations.vocabulary', file, path: p, message, spec, level: 'error' });
    const extension = (key: string, v: unknown, p: string) => {
      if (!Object.hasOwn(vocabulary.extensions, key)) {
        return add(p, `x- key "${key}" is not in the published vocabulary (${known.join(', ') || 'none'}); log it in DEVIATIONS.md and add it to conformance/vocabulary.yaml, or remove it`, 'SPEC.md §1');
      }
      const subKeys = vocabulary.extensions[key]!;
      if (!isObj(v)) return add(p, `"${key}" must be a mapping of ${subKeys.join(', ')}`, 'SPEC.md §1');
      for (const k of Object.keys(v)) if (!subKeys.includes(k)) add(`${p}.${k}`, `"${key}.${k}" is not in the published vocabulary (${subKeys.join(', ')})`, 'SPEC.md §1');
    };
    const walk = (v: unknown, p: string): void => {
      if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${p}[${i}]`));
      if (!isObj(v)) return;
      for (const [k, x] of Object.entries(v)) {
        const kp = p ? `${p}.${k}` : k;
        if (k === 'model' && MODEL_PATH.test(kp) && typeof x === 'string' && x !== '' && !vocabulary.models.includes(x)) {
          // Never echo the value: an ARN carries an account number, and CI logs of a public repo are public.
          add(kp, `${kp} is not a logical model name in the published vocabulary (${vocabulary.models.join(', ')}); a tree names a model only by its logical name, never by an ARN or an account number (value not shown)`, 'conformance/vocabulary.yaml');
        }
        if (k.startsWith('x-')) extension(k, x, kp);
        else if (k === 'filter') continue; // filter keys are provider-defined; checked with the trigger below
        else if (NAME_MAPS.has(k) && isObj(x)) for (const [n, y] of Object.entries(x)) walk(y, `${kp}.${n}`);
        else walk(x, kp);
      }
    };
    walk(value, '');

    if (file.startsWith('webhooks/') && isObj(value) && typeof value.signatureScheme === 'string' && !vocabulary.signatureSchemes.includes(value.signatureScheme)) {
      add('signatureScheme', `signature scheme "${value.signatureScheme}" is not in the published vocabulary (${vocabulary.signatureSchemes.join(', ') || 'none'})`, 'SPEC.md §5.6');
    }

    if (!file.startsWith('automations/') || !isObj(value) || !Array.isArray(value.triggers)) continue;
    value.triggers.forEach((t, i) => {
      if (!isObj(t) || typeof t.provider !== 'string') return;
      const p = `triggers[${i}]`;
      const providers = Object.keys(vocabulary.providers);
      if (!Object.hasOwn(vocabulary.providers, t.provider)) return add(`${p}.provider`, `trigger provider "${t.provider}" is not in the published vocabulary (${providers.join(', ')})`, 'SPEC.md §5.4');
      const { events, filterKeys } = vocabulary.providers[t.provider]!;
      if (typeof t.event === 'string' && !events.includes(t.event)) add(`${p}.event`, `event "${t.event}" is not one the ${t.provider} provider emits (${events.join(', ')})`, 'SPEC.md §5.4');
      if (isObj(t.filter)) {
        for (const k of Object.keys(t.filter)) {
          if (!filterKeys.includes(k)) add(`${p}.filter.${k}`, `filter key "${k}" is not one the ${t.provider} provider understands (${filterKeys.join(', ') || 'none'})`, 'SPEC.md §5.4');
        }
      }
    });
  }
}

/**
 * Lint the deviation log against the statements, and each tree against the vocabulary. A proposed entry is a
 * warning, or an error with `strict` (unapproved deviations must not ship).
 */
export function lintDeviations(deviations: Deviation[], statements: Statement[], trees: Tree[], vocabulary: Vocabulary, opts: { strict: boolean }): Finding[] {
  const out: Finding[] = [];
  const statementIds = new Set(statements.map((s) => s.id));
  const seen = new Set<string>();
  for (const d of deviations) {
    if (seen.has(d.id)) out.push({ rule: 'deviations.format', file: FILE, path: d.id, message: `${d.id}: line ${d.line}: the id is used by an earlier entry`, spec: SPEC, level: 'error' });
    else lintEntry(d, statementIds, opts, out);
    seen.add(d.id);
  }
  lintCitations(deviations, statements, out);
  for (const t of trees) lintTree(t, vocabulary, out);
  return out;
}

// ---- CLI ---------------------------------------------------------------------------------------------------
const formatFinding = (f: Finding, file = f.file): string => `${f.level} ${f.rule} ${file}${f.path !== undefined ? `[${f.path}]` : ''}: ${f.message}`;

/**
 * `gf deviations [--strict] [--trees <dir>...] [--file <DEVIATIONS.md>] [--statements <statements.yaml>]
 * [--vocabulary <vocabulary.yaml>]`. Lints the log against the statements; with --trees, also each tree root
 * (a directory holding factory.yaml) against the vocabulary. Exit 1 on any error.
 */
export async function runDeviations(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      strict: { type: 'boolean', default: false },
      trees: { type: 'boolean', default: false },
      file: { type: 'string' },
      statements: { type: 'string' },
      vocabulary: { type: 'string' },
    },
  });
  if (positionals.length > 0 !== (values.trees ?? false)) {
    process.stderr.write('usage: gf deviations [--strict] [--trees <dir>...]\n');
    return 2;
  }
  const strict = values.strict ?? false;
  const deviations = loadDeviations(values.file);
  const vocabulary = loadVocabulary(values.vocabulary);
  const findings = lintDeviations(deviations, loadStatements(values.statements), [], vocabulary, { strict });
  const lines = findings.map((f) => formatFinding(f));
  let errors = findings.filter((f) => f.level === 'error').length;
  let warnings = findings.length - errors;
  for (const dir of positionals) {
    let tree: Tree;
    try {
      tree = loadTree(dir);
    } catch (e) {
      lines.push(`error tree ${dir}: ${e instanceof Error ? e.message : String(e)}`);
      errors++;
      continue;
    }
    for (const f of lintDeviations([], [], [tree], vocabulary, { strict })) {
      lines.push(formatFinding(f, `${dir.replace(/[\\/]+$/, '')}/${f.file}`));
      if (f.level === 'error') errors++;
      else warnings++;
    }
  }
  for (const l of lines) process.stdout.write(`${l}\n`);
  const approved = deviations.filter((d) => d.status === 'approved').length;
  process.stdout.write(`${deviations.length} entries: ${approved} approved, ${deviations.length - approved} proposed; ${positionals.length} trees\n`);
  process.stdout.write(`${errors} errors, ${warnings} warnings${strict ? ' (strict)' : ''}\n`);
  return errors ? 1 : 0;
}
