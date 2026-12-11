// conformance/statements.yaml: every normative statement of the vendored spec, with its verbatim quote, its
// status, the component that carries it and the tests that prove it. This file loads it and lints it:
//   statements.fields     a field is missing, malformed or not allowed for the status
//   statements.quote      a quote no longer matches its source (the spec moved or changed under it)
//   statements.tests      a carried statement has no test, or a test id does not exist
//   statements.deviation  a limit / gap-fill / extension / deviation lacks an approved DEVIATIONS.md entry
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import YAML from 'yaml';
import { RULE_IDS } from '@glass-factory/tree';
import type { Finding, Level } from '@glass-factory/tree';

export const KINDS = ['format', 'cross-file', 'execution', 'prose-judged', 'silent'] as const;
export const STATUSES = ['carried', 'planned', 'limit', 'gap-fill', 'extension', 'deviation'] as const;
export const SECTIONS = ['1-3', '4', '5.1', '5.2', '5.3', '5.4', '5.5', '5.6', '5.7', '5.8'] as const;
/** Statuses that are a difference from the spec and so need a DEVIATIONS.md entry. */
const NEEDS_DEVIATION = new Set<string>(['limit', 'gap-fill', 'extension', 'deviation']);

export interface Statement {
  id: string;
  section: string;
  sources: string[];
  quote: string;
  summary: string;
  kind: (typeof KINDS)[number];
  status: (typeof STATUSES)[number];
  milestone?: number;
  carrier?: string;
  tests?: string[];
  deviation?: string;
}

const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const STATEMENTS_FILE = path.join(REPO, 'conformance', 'statements.yaml');
export const DEVIATIONS_FILE = path.join(REPO, 'DEVIATIONS.md');
export const VENDOR_DIR = path.join(REPO, 'vendor', 'open-factory-spec');
const FILE = 'conformance/statements.yaml';
const SPEC = 'conformance';

// ---- sources -----------------------------------------------------------------------------------------------
const LINE_SOURCE = /^(SPEC\.md|docs\/[\w.-]+\.md):(\d+)(?:-(\d+))?$/;
const SCHEMA_SOURCE = /^schemas\/([\w-]+)\.schema\.json#((?:\/[^/]*)*)$/;

/** True when `s` has one of the source forms (it may still point at nothing). */
export function isSourceForm(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = LINE_SOURCE.exec(s);
  if (m) return Number(m[2]) >= 1 && (m[3] === undefined || Number(m[3]) > Number(m[2]));
  return SCHEMA_SOURCE.test(s);
}

const BOM = /^\uFEFF/;
// Read on every call, never cached: the spec watch re-vendors the files in-process.
const linesOf = (file: string): string[] => fs.readFileSync(file, 'utf8').replace(BOM, '').split(/\r\n|\r|\n/);

/**
 * The verbatim text a source points at: the line (or each line of a range, joined with "\n"), trimmed; or the
 * `description` at a schema's JSON pointer. Throws, saying why, when the source is malformed or points at nothing.
 */
export function sourceText(vendorDir: string, source: string): string {
  if (!isSourceForm(source)) throw new Error(`${source} is not a valid source`);
  const line = LINE_SOURCE.exec(source);
  if (line) {
    const lines = linesOf(path.join(vendorDir, line[1]!));
    const from = Number(line[2]);
    const to = line[3] === undefined ? from : Number(line[3]);
    if (to > lines.length) throw new Error(`${line[1]} has no line ${to}`);
    return lines.slice(from - 1, to).map((l) => l.trim()).join('\n');
  }
  const [, name, pointer] = SCHEMA_SOURCE.exec(source)!;
  let node: unknown = JSON.parse(fs.readFileSync(path.join(vendorDir, 'schemas', `${name}.schema.json`), 'utf8'));
  for (const raw of pointer!.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    node = node !== null && typeof node === 'object' && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
  }
  const d = node !== null && typeof node === 'object' ? (node as Record<string, unknown>).description : undefined;
  if (typeof d !== 'string') throw new Error(`${source}: no description at that pointer`);
  return d.trim();
}

// ---- loading -----------------------------------------------------------------------------------------------
/** Read statements.yaml (by default this checkout's). Throws on a YAML error, a duplicate key or a non-list. */
export function loadStatements(file: string = STATEMENTS_FILE): Statement[] {
  const doc: unknown = YAML.parse(fs.readFileSync(file, 'utf8').replace(BOM, ''), { uniqueKeys: true });
  if (!Array.isArray(doc)) throw new Error(`${file}: must be a YAML list of statements`);
  return doc as Statement[];
}

/**
 * Deviation ids and their status from DEVIATIONS.md (`## <id> · <title>` headings, each followed by a
 * `- **Status:** approved | proposed` bullet). A missing file is an empty map: every deviation is then unlogged.
 */
export function loadDeviationMap(file: string = DEVIATIONS_FILE): Map<string, 'approved' | 'proposed'> {
  const map = new Map<string, 'approved' | 'proposed'>();
  if (!fs.existsSync(file)) return map;
  let current: string | null = null;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const h = /^##\s+([DL]-\d+)\b/.exec(line);
    if (h) {
      current = h[1]!;
      map.set(current, 'proposed');
      continue;
    }
    const s = /^-\s+\*\*Status:\*\*\s*(approved|proposed)\b/.exec(line);
    if (s && current) map.set(current, s[1] as 'approved' | 'proposed');
  }
  return map;
}

// ---- lint --------------------------------------------------------------------------------------------------
export interface LintOptions {
  strict: boolean;
  testIds: Set<string>;
  deviationIds: Map<string, 'approved' | 'proposed'>;
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

export function lintStatements(statements: Statement[], vendorDir: string, opts: LintOptions): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  statements.forEach((s, i) => {
    const id = nonEmpty(s?.id) ? s.id : `#${i + 1}`;
    const add = (rule: string, message: string, level: Level = 'error') =>
      out.push({ rule, file: FILE, path: id, message: `${id}: ${message}`, spec: SPEC, level });
    const field = (message: string) => add('statements.fields', message);

    if (s === null || typeof s !== 'object') return field('must be a mapping');
    if (!/^S-\d{3,}$/.test(String(s.id))) field(`id must look like S-001, not ${JSON.stringify(s.id)}`);
    else if (seen.has(s.id)) field('id is used by an earlier statement');
    seen.add(String(s.id));
    if (!(SECTIONS as readonly string[]).includes(s.section)) field(`section must be one of ${SECTIONS.join(', ')}`);
    if (!(KINDS as readonly string[]).includes(s.kind)) field(`kind must be one of ${KINDS.join(', ')}`);
    const statusOk = (STATUSES as readonly string[]).includes(s.status);
    if (!statusOk) field(`status must be one of ${STATUSES.join(', ')}`);
    if (!nonEmpty(s.summary)) field('summary is required');
    if (typeof s.quote !== 'string') field('quote is required');
    if (s.status === 'planned' && !(Number.isInteger(s.milestone) && s.milestone! >= 1 && s.milestone! <= 9)) field('a planned statement needs a milestone from 1 to 9');
    else if (s.milestone !== undefined && !(Number.isInteger(s.milestone) && s.milestone >= 1 && s.milestone <= 9)) field('milestone must be from 1 to 9');
    if (s.status === 'carried' && !nonEmpty(s.carrier)) field('a carried statement needs a carrier');
    if (s.deviation !== undefined && !/^[DL]-\d+$/.test(String(s.deviation))) field(`deviation must look like D-1 or L-1, not ${JSON.stringify(s.deviation)}`);
    if (s.tests !== undefined && !(Array.isArray(s.tests) && s.tests.every(nonEmpty))) field('tests must be a list of test ids');

    // sources and quote
    const sources = Array.isArray(s.sources) ? s.sources : [];
    const bad = sources.filter((x) => !isSourceForm(x));
    if (!sources.length) field('sources must list at least one source');
    else if (bad.length) field(`not a valid source: ${bad.map((x) => JSON.stringify(x)).join(', ')} (use SPEC.md:<line>, SPEC.md:<from>-<to>, docs/<file>.md:<line>, schemas/<file>.schema.json#<pointer>)`);
    else if (typeof s.quote === 'string') {
      const texts: string[] = [];
      for (const src of sources) {
        try {
          texts.push(sourceText(vendorDir, src));
        } catch (e) {
          add('statements.quote', `cannot read ${src}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (texts.length === sources.length && s.quote !== texts.join('\n')) {
        const missing = sources.filter((_, k) => !s.quote.includes(texts[k]!));
        add('statements.quote', `quote does not match ${(missing.length ? missing : sources).join(', ')}`);
      }
    }

    // tests
    const tests = Array.isArray(s.tests) ? s.tests.filter(nonEmpty) : [];
    if (s.status === 'carried' && !tests.length) add('statements.tests', 'a carried statement needs at least one test');
    // A schema: id exists whenever the schema file does, so it can never fail for a reason tied to the statement.
    else if (s.status === 'carried' && tests.every((t) => t.startsWith('schema:'))) {
      add('statements.tests', 'a carried statement needs a test that can fail: schema: ids alone prove nothing; cite a test that breaks the rule');
    }
    const unknown = tests.filter((t) => !opts.testIds.has(t));
    if (unknown.length) add('statements.tests', `unknown test id${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);

    // deviation
    if (statusOk && NEEDS_DEVIATION.has(s.status)) {
      if (!nonEmpty(s.deviation)) add('statements.deviation', `a ${s.status} statement needs a deviation id (D-n or L-n)`);
      else if (/^[DL]-\d+$/.test(s.deviation)) {
        const state = opts.deviationIds.get(s.deviation);
        const level: Level = opts.strict ? 'error' : 'warning';
        if (state === undefined) add('statements.deviation', `${s.deviation} is not in DEVIATIONS.md`, level);
        else if (state === 'proposed') add('statements.deviation', `${s.deviation} is proposed, not approved`, level);
      }
    }
  });
  return out;
}

/** `carried 41 · planned 73 · limit 8`: the count of each status present, in STATUSES order. */
export function totals(statements: Statement[]): string {
  return STATUSES.map((st) => [st, statements.filter((s) => s.status === st).length] as const)
    .filter(([, n]) => n > 0)
    .map(([st, n]) => `${st} ${n}`)
    .join(' · ');
}

// ---- test ids ----------------------------------------------------------------------------------------------
/** `schema:<name>` for every vendored schema file. */
export function schemaTestIds(vendorDir: string = VENDOR_DIR): string[] {
  return fs.readdirSync(path.join(vendorDir, 'schemas')).filter((f) => f.endsWith('.schema.json')).map((f) => `schema:${f.replace(/\.schema\.json$/, '')}`);
}

/** `<file>::<full test name>` for every test vitest collects in this checkout (`vitest list --json`). */
export function vitestTestIds(root: string = REPO): string[] {
  const bin = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
  const r = spawnSync(process.execPath, [bin, 'list', '--json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`vitest list failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ')}`);
  const list = JSON.parse(r.stdout) as Array<{ name: string; file: string }>;
  return list.map((t) => `${path.relative(root, t.file).split(path.sep).join('/')}::${t.name}`);
}

/** Every test id a statement may cite: cross-file rules, schemas and vitest tests. */
export async function collectTestIds(): Promise<Set<string>> {
  return new Set([...RULE_IDS.map((r) => `crossfile:${r}`), ...schemaTestIds(), ...vitestTestIds()]);
}

// ---- CLI ---------------------------------------------------------------------------------------------------
export interface StatementsIo {
  vendorDir?: string;
  testIds?: () => Promise<Set<string>>;
}

/** `gf statements [--strict] [--file <statements.yaml>] [--deviations <DEVIATIONS.md>]`. Exit 1 on any error. */
export async function runStatements(args: string[], io: StatementsIo = {}): Promise<number> {
  const { values } = parseArgs({ args, options: { strict: { type: 'boolean', default: false }, file: { type: 'string' }, deviations: { type: 'string' } } });
  const statements = loadStatements(values.file);
  const findings = lintStatements(statements, io.vendorDir ?? VENDOR_DIR, {
    strict: values.strict ?? false,
    testIds: await (io.testIds ?? collectTestIds)(),
    deviationIds: loadDeviationMap(values.deviations),
  });
  for (const f of findings) process.stdout.write(`${f.level} ${f.rule} ${f.file}: ${f.message}\n`);
  const errors = findings.filter((f) => f.level === 'error').length;
  process.stdout.write(`${statements.length} statements: ${totals(statements)}\n`);
  process.stdout.write(`${errors} errors, ${findings.length - errors} warnings${values.strict ? ' (strict)' : ''}\n`);
  return errors ? 1 : 0;
}
