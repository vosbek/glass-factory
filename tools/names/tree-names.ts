// Tree names: the runtime stays generic, so no factory tree's worker, stage, skill, scorer or automation name
// may be hard-coded under packages/.
//   names.tree-in-runtime   such a name is a whole string literal, or (compound names only) a word in a string
//                           literal or an identifier in camelCase / snake_case form, in a non-test .ts file (tests:
//                           `test` and `e2e` directories, `*.test.ts` and `*.spec.ts`)
// @anchor support: keeps factory tree names out of the generic runtime
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTree } from '@glass-factory/tree';
import type { Finding, Tree } from '@glass-factory/tree';
import { wholeWord } from './forbidden.ts';

const SPEC = 'docs/names.md';
/** Words the spec itself defines. */
const EXEMPT = new Set(['foreman', 'start', 'end']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Leaf name segments of every stage at any depth. */
function stageNames(node: unknown, out: Set<string>): void {
  if (!isObj(node) || !isObj(node.stages)) return;
  for (const [name, stage] of Object.entries(node.stages)) {
    for (const seg of name.split(/[/.]/)) out.add(seg);
    stageNames(stage, out);
  }
}

/** Every worker, blueprint stage, skill, scorer and automation name of `tree`, minus the spec words. */
export function treeNames(tree: Tree): string[] {
  const names = new Set<string>([...Object.keys(tree.workers), ...tree.skills.map((s) => s.name), ...Object.keys(tree.scorers), ...Object.keys(tree.automations)]);
  for (const w of Object.values(tree.workers)) for (const s of w.skills) names.add(s.name);
  stageNames(tree.factory.blueprint, names);
  return [...names].map((n) => n.trim()).filter((n) => n !== '' && !EXEMPT.has(n.toLowerCase()));
}

interface Token {
  kind: 'string' | 'identifier';
  text: string;
  line: number;
}

/** Identifiers and the contents of string and template literals; comments are skipped. Simple, not a parser. */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  const isIdStart = (c: string) => /[A-Za-z_$]/.test(c);
  const isId = (c: string) => /[A-Za-z0-9_$]/.test(c);
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') { line++; i++; }
    else if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; }
    else if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      const start = line;
      let text = '';
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { text += src[i + 1] ?? ''; if (src[i + 1] === '\n') line++; i += 2; continue; }
        if (src[i] === '\n') { if (c !== '`') break; line++; }
        text += src[i];
        i++;
      }
      i++;
      out.push({ kind: 'string', text, line: start });
    } else if (isIdStart(c)) {
      let j = i + 1;
      while (j < src.length && isId(src[j]!)) j++;
      out.push({ kind: 'identifier', text: src.slice(i, j), line });
      i = j;
    } else i++;
  }
  return out;
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop()!;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || (e.isDirectory() && (e.name === 'test' || e.name === 'e2e'))) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.spec.ts')) out.push(p);
    }
  }
  return out.sort();
}

/**
 * Is `name` hard-coded in `tok`? A string literal whose whole trimmed content equals it; for a compound name
 * (contains `-` or `_`), the name as a whole word inside a string literal, or an identifier spelling it in
 * camelCase, PascalCase or snake_case (`alpha-stage`: `alphaStage`, `AlphaStage`, `alpha_stage`, `ALPHA_STAGE`).
 * A plain single-word name as an identifier does not count (`writer`, `reviewer` are ordinary variable names),
 * and neither does a plain word inside longer prose.
 */
function hardCoded(tok: Token, name: string, re: RegExp): boolean {
  const lower = name.toLowerCase();
  const compound = /[-_]/.test(name);
  if (tok.kind === 'identifier') {
    if (!compound) return false;
    const id = tok.text.toLowerCase();
    return id === lower.replace(/[-_]/g, '') || id === lower.replace(/-/g, '_');
  }
  if (tok.text.trim().toLowerCase() === lower) return true;
  return compound && re.test(tok.text);
}

/** Report every tree name hard-coded in an identifier or string literal of non-test .ts under `codeRoots`. */
export function findTreeNames(codeRoots: string[], trees: Tree[]): Finding[] {
  const matchers = [...new Set(trees.flatMap(treeNames))].map((n) => ({ n, re: wholeWord(n) }));
  const findings: Finding[] = [];
  for (const root of codeRoots) {
    if (!fs.existsSync(root)) continue;
    for (const file of tsFiles(root)) {
      const rel = file.replace(/\\/g, '/');
      for (const tok of tokenize(fs.readFileSync(file, 'utf8'))) {
        for (const m of matchers) {
          if (hardCoded(tok, m.n, m.re)) {
            findings.push({ rule: 'names.tree-in-runtime', file: `${rel}:${tok.line}`, message: `tree name "${m.n}" hard-coded in runtime code`, spec: SPEC, level: 'error' });
          }
        }
      }
    }
  }
  return findings;
}

/** `gf tree-names [--code <dir>] --trees <dir>...`. Code root defaults to `packages`. Exit 1 on findings. */
export async function runTreeNames(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { trees: { type: 'boolean', default: false }, code: { type: 'string' } } });
  if (!values.trees || positionals.length === 0) {
    process.stderr.write('usage: gf tree-names --trees <dir>...\n');
    return 2;
  }
  const trees: Tree[] = [];
  for (const dir of positionals) {
    try {
      trees.push(loadTree(dir));
    } catch (e) {
      process.stderr.write(`tree ${dir}: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }
  const findings = findTreeNames([values.code ?? fileURLToPath(new URL('../../packages', import.meta.url))], trees);
  for (const f of findings) process.stdout.write(`error ${f.rule} ${f.file}: ${f.message}\n`);
  process.stdout.write(`${findings.length} tree-name findings; ${trees.length} trees\n`);
  return findings.length > 0 ? 1 : 0;
}
