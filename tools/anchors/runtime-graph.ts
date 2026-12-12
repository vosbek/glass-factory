// The runtime graph: the structure of our own code, built from each module's TypeScript syntax tree (no type
// checker, one file at a time, so it is fast and deterministic), and linked to the spec graph by statement and
// deviation ids only.
//   packages  rt:package:<dir> for each packages/<dir>/src, rt:package:tools for tools/ and rt:package:infra for the CDK app
//   modules   every .ts file under the roots, except *.test.ts, *.d.ts and anything under a fixtures/ directory
//   imports   relative import / export … from specifiers, and @glass-factory/<pkg> imports (to the package)
//   symbols   exported function, class, interface, type alias and const declarations; an exported interface that
//             an exported class implements is a port, and the class an adapter
//   sources   every node names its file only, never a line, so an edit that moves a declaration does not
//             change the committed graph (gf anchors show and the page name the file)
//   tags      `// @anchor support: <reason>` or `// @anchor deviation D-1 D-2: <reason>` in a module's leading
//             comment block; a deviation tag adds realizes edges to spec:deviation:<id>
//   carriers  each statement's carrier id, as a carries edge to spec:statement:<id>; ids that resolve to no
//             module or to more than one, and a carrier that is not a non-empty string, are returned in
//             `unresolved`, never stored on the graph
//   tests     each statement's test ids, as proves edges: rt:test:<path> for <path>::<name> (a `\` read as `/`),
//             else rt:check:<id>; an id with an empty path (`::name`) is returned in `unresolvedTests`
//   aws       the resources of a synthesized cloud assembly, when the caller passes them (`aws`): rt:aws:<stack>/<logicalId>,
//             kind aws, data { type, anchor }, contained by rt:package:infra, with a carries edge for each statement and
//             a realizes edge for each deviation its `glass-factory:anchor` metadata names. `gf anchors build` and
//             `check` synthesize the example deployment into ANCHORS_CDK_OUT for it (synth.ts), never infra/cdk.out;
//             other callers pass the committed graph's resources (`awsFromGraph`) or none. Only the stack, the logical
//             id, the type and the anchor are read, never a property (asset hashes, the commit), so the graph is the
//             same on every machine.
// @anchor support: builds the runtime graph from the syntax trees of our code
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadStatements } from '../conformance/statements.ts';
import { sortGraph } from './graph.ts';
import type { EdgeKind, Graph, GraphEdge, GraphNode, NodeKind } from './graph.ts';

export const DEFAULT_ROOTS = ['packages/*/src', 'tools', 'infra/bin', 'infra/lib'];
/** A repo with this file has a CDK app whose resources join the runtime graph. */
export const CDK_APP = 'infra/cdk.json';
/**
 * Where `gf anchors build` and `check` synthesize the example deployment (git-ignored). Never `infra/cdk.out`, which a
 * real deploy rewrites with its own prefix and tree names: those must never reach the committed graph.
 */
export const ANCHORS_CDK_OUT = '.glass/anchors-cdk.out';
/** The metadata key `infra/lib/anchors.ts` writes on every resource. */
export const AWS_ANCHOR = 'glass-factory:anchor';
/** One id of a CDK anchor: a statement (S-…) or a DEVIATIONS.md entry (D-n, L-n). */
export const AWS_ANCHOR_ID = /^(?:S-[A-Za-z0-9]+|[DL]-\d+)$/;
/** The npm scope of our workspace packages: `@glass-factory/<dir>` is the package in packages/<dir>. */
const SCOPE = '@glass-factory/';

export interface RuntimeGraphOptions {
  /** The repository root; every path in the graph is relative to it, with `/` separators. */
  repo: string;
  statementsFile: string;
  /** Directories to scan, relative to `repo`; a `*` segment matches any directory. */
  roots?: string[];
  /** The CDK resources to add (`readAwsResources`, `awsFromGraph`). Default: none. */
  aws?: AwsResource[];
}
export interface ModuleTag {
  module: string;
  kind: 'support' | 'deviation';
  ids: string[];
  reason: string;
  line: number;
}
export interface UnresolvedCarrier {
  id: string;
  statement: string;
  reason: 'missing' | 'ambiguous';
  matches: string[];
}
/** A statement test id that names no test file and no check, such as `::name` with an empty path. */
export interface UnresolvedTest {
  id: string;
  statement: string;
}
/** One resource of a synthesized CDK template, as the anchors check lints it. */
export interface AwsResource {
  stack: string;
  logicalId: string;
  type: string;
  /** The `glass-factory:anchor` metadata as written; undefined when the resource has none (or not a string). */
  anchor: string | undefined;
  /** The template, relative to the repo. */
  file: string;
}
export interface RuntimeGraph {
  graph: Graph;
  tags: ModuleTag[];
  unresolved: UnresolvedCarrier[];
  unresolvedTests: UnresolvedTest[];
  /** The CDK resources the graph holds, by stack then logical id (`opts.aws`). */
  aws: AwsResource[];
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const readText = (file: string): string => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');

// ---- anchor tags ---------------------------------------------------------------------------------------------
const ANCHOR = /^@anchor(?=\s|:|$)/;
const TAG = /^@anchor\s+(support|deviation)((?:\s+[DL]-\d+)*)\s*:\s*(\S(?:.*\S)?)\s*$/;

/**
 * The `// @anchor` lines in a module's leading comment block (the comments before its first statement). A line
 * that starts `// @anchor` but is not a well-formed tag is returned in `malformed`: a support tag takes no ids, a
 * deviation tag takes one or more (D-n or L-n), and both need a reason after the colon.
 */
export function readAnchorTags(text: string): { tags: Omit<ModuleTag, 'module'>[]; malformed: { line: number; text: string }[] } {
  const src = text.replace(/^\uFEFF/, '');
  const tags: Omit<ModuleTag, 'module'>[] = [];
  const malformed: { line: number; text: string }[] = [];
  for (const c of ts.getLeadingCommentRanges(src, 0) ?? []) {
    const raw = src.slice(c.pos, c.end).trimEnd();
    const line = src.slice(0, c.pos).split('\n').length;
    // A tag the author meant but wrote in a block or `///` comment is reported, not silently dropped.
    if (c.kind !== ts.SyntaxKind.SingleLineCommentTrivia || raw.startsWith('///')) {
      raw.split('\n').forEach((text, i) => {
        const body = text.replace(/^\s*(?:\/\*+|\/\/\/|\*)?\s*/, '');
        if (ANCHOR.test(body)) malformed.push({ line: line + i, text: text.replace(/\r$/, '').trimEnd() });
      });
      continue;
    }
    const body = raw.slice(2).trim();
    if (!ANCHOR.test(body)) continue;
    const m = TAG.exec(body);
    const kind = m?.[1] as ModuleTag['kind'] | undefined;
    const ids = m?.[2]?.trim().split(/\s+/).filter(Boolean) ?? [];
    if (!m || !kind || (kind === 'support') !== (ids.length === 0)) malformed.push({ line, text: raw });
    else tags.push({ kind, ids, reason: m[3]!, line });
  }
  return { tags, malformed };
}

// ---- reading one module --------------------------------------------------------------------------------------
type DeclKind = 'function' | 'class' | 'interface' | 'type' | 'const';
interface ModuleInfo {
  path: string;
  pkg: string;
  /** Every `import … from` / `export … from` specifier, in source order. */
  specifiers: string[];
  /** Local name → the specifier and the name it is imported as. */
  imported: Map<string, { spec: string; name: string }>;
  /** Exported declarations, by name (the first declaration of an overloaded or merged name). */
  declared: Map<string, { kind: DeclKind }>;
  /** `export { a as b } from` (b → a), `export * from` (name null), and `export { a as b }` of a local name. */
  reexports: { spec: string | null; names: Map<string, string> | null }[];
  /** Exported classes and the names in their `implements` clauses. */
  classes: { name: string; implements: string[] }[];
  tags: Omit<ModuleTag, 'module'>[];
}

const isExported = (n: ts.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

function readModule(repo: string, rel: string, pkg: string): ModuleInfo {
  const text = readText(path.join(repo, rel));
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const info: ModuleInfo = { path: rel, pkg, specifiers: [], imported: new Map(), declared: new Map(), reexports: [], classes: [], tags: readAnchorTags(text).tags };
  const declare = (name: string, kind: DeclKind) => {
    if (!info.declared.has(name)) info.declared.set(name, { kind });
  };

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      info.specifiers.push(spec);
      const bindings = st.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) info.imported.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
      }
    } else if (ts.isExportDeclaration(st)) {
      const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (spec !== null) info.specifiers.push(spec);
      const clause = st.exportClause;
      if (!clause) info.reexports.push({ spec, names: null });
      else if (ts.isNamedExports(clause)) {
        info.reexports.push({ spec, names: new Map(clause.elements.map((el) => [el.name.text, (el.propertyName ?? el.name).text])) });
      }
    } else if (!isExported(st)) continue;
    else if (ts.isFunctionDeclaration(st) && st.name) declare(st.name.text, 'function');
    else if (ts.isInterfaceDeclaration(st)) declare(st.name.text, 'interface');
    else if (ts.isTypeAliasDeclaration(st)) declare(st.name.text, 'type');
    else if (ts.isClassDeclaration(st) && st.name) {
      declare(st.name.text, 'class');
      const names = (st.heritageClauses ?? [])
        .filter((h) => h.token === ts.SyntaxKind.ImplementsKeyword)
        .flatMap((h) => h.types.map((t) => t.expression))
        .filter(ts.isIdentifier)
        .map((id) => id.text);
      info.classes.push({ name: st.name.text, implements: names });
    } else if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) declare(d.name.text, 'const');
    }
  }
  return info;
}

// ---- finding the modules -------------------------------------------------------------------------------------
/** The directories a root names, relative to `repo`, in sorted order; `*` matches any directory. */
function expandRoot(repo: string, root: string): string[] {
  let dirs = [''];
  for (const seg of root.split(/[\\/]/).filter(Boolean)) {
    dirs = dirs.flatMap((d) => {
      const abs = path.join(repo, d);
      if (seg !== '*') return fs.existsSync(path.join(abs, seg)) && fs.statSync(path.join(abs, seg)).isDirectory() ? [d ? `${d}/${seg}` : seg] : [];
      if (!fs.existsSync(abs)) return [];
      return fs
        .readdirSync(abs, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => (d ? `${d}/${e.name}` : e.name))
        .sort(cmp);
    });
  }
  return dirs.filter(Boolean);
}

/** `packages/<dir>/…` belongs to package <dir>; anything else to its top directory (so tools/… is `tools`). */
const packageOf = (dir: string): string => {
  const s = dir.split('/');
  return s[0] === 'packages' && s[1] ? s[1] : s[0]!;
};

function walk(repo: string, dir: string, out: string[]): void {
  const entries = fs.readdirSync(path.join(repo, dir), { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name));
  for (const e of entries) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== 'fixtures' && e.name !== 'node_modules') walk(repo, rel, out);
    } else if (e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) out.push(rel);
  }
}

// ---- synthesized CDK templates -------------------------------------------------------------------------------
/**
 * The resources of every stack the cloud assembly at `dir` lists (its manifest.json), sorted by stack and logical id. A
 * template the manifest does not list is not read. `label` is the assembly's repo-relative path, for each resource's
 * `file`. Throws `anchors.cdk-out` when the assembly is missing or broken.
 */
export function readAwsResources(dir: string, label: string): AwsResource[] {
  const fail = (why: string): never => {
    throw new Error(`anchors.cdk-out: ${why}; synthesize again (gf anchors build does)`);
  };
  if (!fs.existsSync(dir)) fail(`${label} is missing`);
  let manifest: unknown;
  try {
    manifest = JSON.parse(readText(path.join(dir, 'manifest.json')));
  } catch {
    fail(`${label} has no readable manifest.json`);
  }
  const artifacts = (manifest as { artifacts?: unknown } | null)?.artifacts;
  const templates = Object.values(artifacts !== null && typeof artifacts === 'object' ? (artifacts as Record<string, unknown>) : {})
    .map((a) => (a as { type?: unknown; properties?: { templateFile?: unknown } } | null))
    .filter((a) => a?.type === 'aws:cloudformation:stack' && typeof a.properties?.templateFile === 'string')
    .map((a) => String(a!.properties!.templateFile).replace(/\\/g, '/'))
    .sort(cmp);
  if (templates.length === 0) fail(`${label} lists no stack in manifest.json`);
  const out: AwsResource[] = [];
  for (const t of templates) {
    const file = `${label}/${t}`;
    const p = path.join(dir, ...t.split('/'));
    if (!fs.existsSync(p)) fail(`${file} is missing`);
    let tpl: unknown;
    try {
      tpl = JSON.parse(readText(p));
    } catch {
      fail(`${file} is not JSON`);
    }
    const resources = (tpl as { Resources?: unknown } | null)?.Resources;
    if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) continue;
    const stack = path.posix.basename(t).replace(/\.template\.json$/, '');
    for (const logicalId of Object.keys(resources).sort(cmp)) {
      const r = (resources as Record<string, unknown>)[logicalId] as { Type?: unknown; Metadata?: Record<string, unknown> } | null;
      const type = typeof r?.Type === 'string' ? r.Type : '';
      const a = r?.Metadata?.[AWS_ANCHOR];
      out.push({ stack, logicalId, type, anchor: typeof a === 'string' ? a : undefined, file });
    }
  }
  return out.sort((a, b) => cmp(a.stack, b.stack) || cmp(a.logicalId, b.logicalId));
}

/** The AWS resources a (committed) runtime graph holds, as `readAwsResources` gave them when it was built. */
export function awsFromGraph(graph: Graph): AwsResource[] {
  return graph.nodes
    .filter((n) => n.kind === 'aws')
    .map((n) => {
      const at = n.label.indexOf('/');
      const anchor = n.data?.anchor;
      return {
        stack: n.label.slice(0, at), logicalId: n.label.slice(at + 1), type: String(n.data?.type ?? ''),
        anchor: typeof anchor === 'string' ? anchor : undefined, file: n.source?.file ?? '',
      };
    })
    .sort((a, b) => cmp(a.stack, b.stack) || cmp(a.logicalId, b.logicalId));
}

/** The ids of a well-formed CDK anchor (`[]` for `support`), or null when it is missing, blank or malformed. */
export function awsAnchorIds(anchor: string | undefined): string[] | null {
  const ids = (anchor ?? '').trim().split(/\s+/).filter(Boolean);
  if (ids.length === 1 && ids[0] === 'support') return [];
  return ids.length > 0 && ids.every((id) => AWS_ANCHOR_ID.test(id)) ? ids : null;
}

// ---- the builder ---------------------------------------------------------------------------------------------
export function buildRuntimeGraph(opts: RuntimeGraphOptions): RuntimeGraph {
  const { repo } = opts;
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const addNode = (n: GraphNode) => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
  };
  const edge = (from: string, to: string, kind: EdgeKind) => edges.push({ from, to, kind });

  // packages and modules: a file under two roots belongs to the first
  const modules = new Map<string, ModuleInfo>();
  const packageRoots = new Map<string, string>();
  for (const root of opts.roots ?? DEFAULT_ROOTS) {
    for (const dir of expandRoot(repo, root)) {
      const pkg = packageOf(dir);
      if (!packageRoots.has(pkg)) packageRoots.set(pkg, dir);
      addNode({ id: `rt:package:${pkg}`, kind: 'package', label: pkg, source: { file: packageRoots.get(pkg)! } });
      const files: string[] = [];
      walk(repo, dir, files);
      for (const f of files) if (!modules.has(f)) modules.set(f, readModule(repo, f, pkg));
    }
  }

  /** The module a relative specifier names, trying `.js` → `.ts`, then `<spec>.ts` and `<spec>/index.ts`. */
  const resolveRelative = (from: string, spec: string): string | undefined => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    return [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`].find((c) => modules.has(c));
  };
  const workspacePackage = (spec: string): string | undefined => {
    if (!spec.startsWith(SCOPE)) return undefined;
    const pkg = spec.slice(SCOPE.length).split('/')[0]!;
    return packageRoots.has(pkg) ? pkg : undefined;
  };
  /** The module a specifier names, for following names: a workspace package's entry is its src index.ts. */
  const targetModule = (from: string, spec: string): string | undefined => {
    if (spec.startsWith('.')) return resolveRelative(from, spec);
    const pkg = workspacePackage(spec);
    const entry = pkg === undefined ? undefined : `${packageRoots.get(pkg)}/index.ts`;
    return entry !== undefined && modules.has(entry) ? entry : undefined;
  };

  // an exported interface by name: declared in the module, or re-exported from another
  const findExport = (mod: string | undefined, name: string, seen: Set<string>): string | undefined => {
    const info = mod === undefined ? undefined : modules.get(mod);
    if (!info || seen.has(`${mod}#${name}`)) return undefined;
    seen.add(`${mod}#${name}`);
    if (info.declared.get(name)?.kind === 'interface') return `${info.path}#${name}`;
    for (const r of info.reexports) {
      if (r.names === null) {
        const hit = r.spec === null ? undefined : findExport(targetModule(info.path, r.spec), name, seen);
        if (hit) return hit;
        continue;
      }
      const orig = r.names.get(name);
      if (orig === undefined) continue;
      const hit = r.spec === null ? findLocal(info, orig, seen) : findExport(targetModule(info.path, r.spec), orig, seen);
      if (hit) return hit;
    }
    return undefined;
  };
  // a name as a module uses it: through its import of that name, else its own exported declaration
  const findLocal = (info: ModuleInfo, name: string, seen: Set<string>): string | undefined => {
    const imp = info.imported.get(name);
    if (imp) return findExport(targetModule(info.path, imp.spec), imp.name, seen);
    return info.declared.get(name)?.kind === 'interface' ? `${info.path}#${name}` : undefined;
  };

  const ports = new Set<string>();
  const adapters = new Set<string>();
  const tags: ModuleTag[] = [];
  for (const info of modules.values()) {
    const mid = `rt:module:${info.path}`;
    addNode({ id: mid, kind: 'module', label: info.path, source: { file: info.path } });
    edge(`rt:package:${info.pkg}`, mid, 'contains');
    for (const spec of info.specifiers) {
      const rel = spec.startsWith('.') ? resolveRelative(info.path, spec) : undefined;
      const pkg = workspacePackage(spec);
      if (rel !== undefined) edge(mid, `rt:module:${rel}`, 'imports');
      else if (pkg !== undefined) edge(mid, `rt:package:${pkg}`, 'imports');
    }
    for (const c of info.classes) {
      for (const name of c.implements) {
        const port = findLocal(info, name, new Set());
        if (port === undefined) continue;
        ports.add(port);
        adapters.add(`${info.path}#${c.name}`);
        edge(`rt:symbol:${info.path}#${c.name}`, `rt:symbol:${port}`, 'implements');
      }
    }
    for (const t of info.tags) {
      tags.push({ module: info.path, ...t });
      for (const id of t.ids) edge(mid, `spec:deviation:${id}`, 'realizes');
    }
  }
  for (const info of modules.values()) {
    for (const name of info.declared.keys()) {
      const key = `${info.path}#${name}`;
      const kind: NodeKind = ports.has(key) ? 'port' : adapters.has(key) ? 'adapter' : 'symbol';
      addNode({ id: `rt:symbol:${key}`, kind, label: name, source: { file: info.path } });
      edge(`rt:module:${info.path}`, `rt:symbol:${key}`, 'contains');
    }
  }

  // carriers and tests
  const unresolved: UnresolvedCarrier[] = [];
  const unresolvedTests: UnresolvedTest[] = [];
  for (const s of loadStatements(opts.statementsFile)) {
    if (s === null || typeof s !== 'object' || typeof s.id !== 'string') continue;
    const stmt = `spec:statement:${s.id}`;
    if (typeof s.carrier === 'string' && s.carrier !== '') {
      const dot = s.carrier.indexOf('.');
      if (dot < 0) {
        if (packageRoots.has(s.carrier)) edge(`rt:package:${s.carrier}`, stmt, 'carries');
        else unresolved.push({ id: s.carrier, statement: s.id, reason: 'missing', matches: [] });
      } else {
        const pkg = s.carrier.slice(0, dot);
        const file = `${s.carrier.slice(dot + 1)}.ts`;
        const matches = [...modules.keys()]
          .filter((m) => (m.startsWith(`packages/${pkg}/src/`) || m.startsWith(`tools/${pkg}/`)) && path.posix.basename(m) === file)
          .sort(cmp);
        if (matches.length === 1) edge(`rt:module:${matches[0]}`, stmt, 'carries');
        else unresolved.push({ id: s.carrier, statement: s.id, reason: matches.length ? 'ambiguous' : 'missing', matches });
      }
    } else if (Object.hasOwn(s, 'carrier')) {
      // present but not a non-empty string (a list, a number, empty or null): it names no carrier
      const c: unknown = s.carrier;
      unresolved.push({ id: typeof c === 'string' ? c : JSON.stringify(c ?? null), statement: s.id, reason: 'missing', matches: [] });
    }
    for (const t of Array.isArray(s.tests) ? s.tests : []) {
      if (typeof t !== 'string' || t === '') continue;
      const sep = t.indexOf('::');
      if (sep === 0 || (sep > 0 && t.slice(0, sep).trim() === '')) {
        unresolvedTests.push({ id: t, statement: s.id });
      } else if (sep > 0) {
        const file = t.slice(0, sep).replace(/\\/g, '/');
        addNode({ id: `rt:test:${file}`, kind: 'test', label: file, source: { file } });
        edge(`rt:test:${file}`, stmt, 'proves');
      } else {
        addNode({ id: `rt:check:${t}`, kind: 'check', label: t });
        edge(`rt:check:${t}`, stmt, 'proves');
      }
    }
  }
  unresolved.sort((a, b) => cmp(a.statement, b.statement) || cmp(a.id, b.id));
  tags.sort((a, b) => cmp(a.module, b.module) || a.line - b.line);

  // AWS resources: in the infra package, linked by their anchor (a malformed one links nothing; the check reports it)
  const aws = [...(opts.aws ?? [])].sort((a, b) => cmp(a.stack, b.stack) || cmp(a.logicalId, b.logicalId));
  if (aws.length > 0 && !nodes.has('rt:package:infra')) addNode({ id: 'rt:package:infra', kind: 'package', label: 'infra', source: { file: 'infra' } });
  for (const r of aws) {
    const id = `rt:aws:${r.stack}/${r.logicalId}`;
    addNode({ id, kind: 'aws', label: `${r.stack}/${r.logicalId}`, source: { file: r.file }, data: { type: r.type, ...(r.anchor !== undefined && { anchor: r.anchor }) } });
    edge('rt:package:infra', id, 'contains');
    for (const a of awsAnchorIds(r.anchor) ?? []) edge(id, a.startsWith('S-') ? `spec:statement:${a}` : `spec:deviation:${a}`, a.startsWith('S-') ? 'carries' : 'realizes');
  }

  const graph = sortGraph({ schemaVersion: 1, name: 'runtime', nodes: [...nodes.values()], edges });
  return { graph, tags, unresolved, unresolvedTests, aws };
}
