// Read an Open Factory Spec tree from disk into a typed Tree.
// Reading never validates: a file that will not parse becomes a `parse` finding in
// tree.parseErrors and the tree still loads. Only a missing factory.yaml throws.
// Symlinks are never followed (SPEC.md §2); each one becomes a `tree.symlink` warning. A file or directory the
// loader skips under workers/, automations/, scorers/, runners/, webhooks/ or benchmarks/ is a `tree.ignored` warning.
// @anchor support: reads a tree from disk into a typed Tree without following symlinks (its statements name the tree package as carrier)
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { Doc, Finding, Skill, Tree } from './types.ts';

const SPEC_FILES = 'SPEC.md §3';
const SPEC_LAYOUT = 'SPEC.md §2';

type Mapping = Record<string, unknown>;

const isMapping = (v: unknown): v is Mapping => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Strip a leading BOM and normalize CRLF / CR to LF (SPEC.md §3). */
const normalize = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/** Parse YAML, rejecting duplicate keys (SPEC.md §3). Throws an Error naming the file. */
function parseYaml(text: string, file: string): unknown {
  try {
    return YAML.parse(text, { uniqueKeys: true });
  } catch (e) {
    const first = (e instanceof Error ? e.message : String(e)).split('\n')[0]!.replace(/:\s*$/, '');
    throw new Error(`${file}: ${first}`);
  }
}

/**
 * Split "---\nyaml\n---\nbody" into {meta, body}. Line endings are normalized and a BOM is dropped.
 * No opening fence means no frontmatter, unless `required` (worker.md, automation.md, scorer.md), which throws.
 * Throws an Error naming the file when the YAML is bad, is not a mapping, or the fence never closes.
 */
export function parseFrontmatter(text: string, file: string, opts: { required?: boolean } = {}): Doc {
  const src = normalize(text);
  const lines = src.split('\n');
  if (lines[0]!.trimEnd() !== '---') {
    if (opts.required) throw new Error(`${file}: must begin with a --- frontmatter fence`);
    return { meta: {}, body: src };
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end < 0) throw new Error(`${file}: frontmatter opens with --- but never closes`);
  const meta = parseYaml(lines.slice(1, end).join('\n'), file) ?? {};
  if (!isMapping(meta)) throw new Error(`${file}: frontmatter must be a mapping`);
  return { meta, body: lines.slice(end + 1).join('\n') };
}

/** Load the tree rooted at `dir`. Throws only when `dir/factory.yaml` is missing or is a symlink (not followed). */
export function loadTree(dir: string): Tree {
  const root = path.resolve(dir);
  // lstat, not stat: symlinks are not followed (SPEC.md §2), so a linked factory.yaml counts as missing.
  const factoryStat = fs.lstatSync(path.join(root, 'factory.yaml'), { throwIfNoEntry: false });
  if (!factoryStat?.isFile()) throw new Error(`no factory.yaml in ${root}`);

  const parseErrors: Finding[] = [];
  const fail = (file: string, e: unknown) =>
    parseErrors.push({ rule: 'parse', file, message: e instanceof Error ? e.message : String(e), spec: SPEC_FILES, level: 'error' });
  const abs = (rel: string) => path.join(root, ...rel.split('/'));

  // One walk over the tree; every later lookup uses these sets, so a symlink is never read through.
  const files: string[] = [];
  const dirs = new Set<string>();
  (function walk(rel: string) {
    const entries = fs.readdirSync(rel ? abs(rel) : root, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        parseErrors.push({
          rule: 'tree.symlink',
          file: r,
          message: `${r}: symlink not followed; a Factory tree is read without following symlinks`,
          spec: SPEC_LAYOUT,
          level: 'warning',
        });
      } else if (e.isDirectory()) {
        dirs.add(r);
        walk(r);
      } else if (e.isFile()) {
        files.push(r);
      }
    }
  })('');
  files.sort();
  const fileSet = new Set(files);
  const hasFile = (rel: string) => fileSet.has(rel);
  /** Direct subdirectory names of `rel`, sorted. */
  const subdirs = (rel: string) =>
    [...dirs].filter((d) => d.startsWith(`${rel}/`) && !d.slice(rel.length + 1).includes('/')).map((d) => d.slice(rel.length + 1)).sort();
  const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8');

  const readYaml = (rel: string): Mapping => {
    try {
      const v = parseYaml(normalize(read(rel)), rel) ?? {};
      if (!isMapping(v)) throw new Error(`${rel}: must be a single YAML mapping`);
      return v;
    } catch (e) {
      fail(rel, e);
      return {};
    }
  };
  const readMd = (rel: string, required: boolean): Doc => {
    try {
      return parseFrontmatter(read(rel), rel, { required });
    } catch (e) {
      fail(rel, e);
      return { meta: {}, body: '' };
    }
  };

  const factory = readYaml('factory.yaml');

  // Every directory under `base` (any depth) that holds a SKILL.md is a skill, sorted by directory.
  const loadSkills = (base: string): Skill[] =>
    files
      .filter((f) => f.startsWith(`${base}/`) && f.endsWith('/SKILL.md'))
      .map((f) => {
        const skillDir = f.slice(0, -'/SKILL.md'.length);
        const { meta, body } = readMd(f, false);
        const scriptsDir = `${skillDir}/scripts/`;
        const scripts = files
          .filter((s) => s.startsWith(scriptsDir) && !s.slice(scriptsDir.length).includes('/'))
          .map((s) => s.slice(scriptsDir.length));
        return { name: typeof meta.name === 'string' ? meta.name : path.posix.basename(skillDir), dir: skillDir, meta, body, scripts };
      });

  const workers: Tree['workers'] = {};
  for (const w of subdirs('workers')) {
    const dirRel = `workers/${w}`;
    if (!hasFile(`${dirRel}/worker.md`)) continue;
    workers[w] = { ...readMd(`${dirRel}/worker.md`, true), dir: dirRel, skills: loadSkills(`${dirRel}/skills`) };
  }

  /** `<base>/<name>/<file>` for every subdirectory that holds `<file>`, keyed by `<name>`. */
  const mdDir = (base: string, file: string): Record<string, Doc> => {
    const out: Record<string, Doc> = {};
    for (const n of subdirs(base)) if (hasFile(`${base}/${n}/${file}`)) out[n] = readMd(`${base}/${n}/${file}`, true);
    return out;
  };

  /** `<base>/<name>.yaml` directly under `base`, keyed by `<name>`. */
  const yamlDir = (base: string): Record<string, Mapping> => {
    const out: Record<string, Mapping> = {};
    for (const f of files) {
      const rest = f.startsWith(`${base}/`) ? f.slice(base.length + 1) : '';
      if (rest.endsWith('.yaml') && !rest.includes('/')) out[rest.slice(0, -'.yaml'.length)] = readYaml(f);
    }
    return out;
  };

  const benchmarks: Tree['benchmarks'] = {};
  for (const s of subdirs('benchmarks')) {
    if (!hasFile(`benchmarks/${s}/suite.yaml`)) continue;
    benchmarks[s] = { suite: readYaml(`benchmarks/${s}/suite.yaml`), tasks: yamlDir(`benchmarks/${s}/tasks`) };
  }

  // Files and directories the loader skips under the resource directories: each is a tree.ignored warning, so a
  // misnamed file (webhooks/x.yml) or a directory missing its main file does not just disappear.
  const ignored: Array<[rel: string, why: string]> = [];
  const looseFiles = (base: string) => files.filter((f) => f.startsWith(`${base}/`) && !f.slice(base.length + 1).includes('/'));
  for (const [base, main, noun] of [['workers', 'worker.md', 'worker'], ['automations', 'automation.md', 'automation'], ['scorers', 'scorer.md', 'scorer'], ['benchmarks', 'suite.yaml', 'benchmark suite']] as const) {
    for (const n of subdirs(base)) if (!hasFile(`${base}/${n}/${main}`)) ignored.push([`${base}/${n}`, `no ${main} in it, so it is not read as a ${noun}`]);
    for (const f of looseFiles(base)) ignored.push([f, `${base}/ holds <name>/${main} directories; a file directly inside it is not read`]);
  }
  for (const base of ['runners', 'webhooks', ...Object.keys(benchmarks).map((s) => `benchmarks/${s}/tasks`)]) {
    for (const f of looseFiles(base)) if (!f.endsWith('.yaml')) ignored.push([f, `only <name>.yaml files are read in ${base}/ (not .yml or any other extension)`]);
    for (const d of subdirs(base)) ignored.push([`${base}/${d}`, `only <name>.yaml files directly inside ${base}/ are read; a subdirectory is not`]);
  }
  ignored.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [rel, why] of ignored) parseErrors.push({ rule: 'tree.ignored', file: rel, message: `${rel}: ignored: ${why}`, spec: SPEC_LAYOUT, level: 'warning' });

  return {
    name: typeof factory.name === 'string' ? factory.name : path.basename(root),
    root,
    factory,
    workers,
    skills: loadSkills('skills'),
    automations: mdDir('automations', 'automation.md'),
    runners: yamlDir('runners'),
    scorers: mdDir('scorers', 'scorer.md'),
    benchmarks,
    webhooks: yamlDir('webhooks'),
    files,
    parseErrors,
  };
}
