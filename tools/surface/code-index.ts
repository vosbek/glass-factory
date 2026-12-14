// The class detail behind the Architecture tab: for each module the runtime graph lists, its classes, interfaces and
// functions, with their members, what each member calls and what calls it, and what each class extends or implements.
// It is built once, on first use, by the TypeScript checker in a worker thread (so the server stays responsive), from
// the start snapshot's text; only the requested module's detail goes back to the browser. The worker runs this same
// file with Node's own type stripping, so this file keeps to erasable syntax and imports `typescript` only there.
// @anchor support: classes, members, calls and callers of the runtime graph's modules, indexed once in a worker thread
import path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { GraphLike } from '@glass-factory/surface';
import type TS from 'typescript';
import type { SourceSnapshot } from './sources.ts';

/**
 * A place in the indexed code. In a member's `calls` and `calledBy`, `line` is the call site: in the inspected file
 * for `calls`, in `file` for `calledBy`. In `heritage`, it is the line where the target is declared. `member` is absent
 * when the reference is to a function or to a class or interface as a whole.
 */
export interface CodeRef {
  file: string;
  definition: string;
  member?: string;
  line: number;
}
export interface CodeMember {
  /** The member's name, prefixed `static `, `getter ` or `setter ` where that applies; a function's own name. */
  key: string;
  line: number;
  signature: string;
  calls: CodeRef[];
  calledBy: CodeRef[];
}
export interface CodeDefinition {
  key: string;
  kind: 'class' | 'interface' | 'function';
  line: number;
  /** The first paragraph of its doc comment, on one line; `''` when it has none. */
  doc: string;
  /** Only targets declared in an indexed module are listed. */
  heritage: { relation: 'extends' | 'implements'; to: CodeRef }[];
  /** A class's or interface's members; a function has one, itself, which holds its calls and callers. */
  members: CodeMember[];
}
export interface CodeDetail {
  file: string;
  definitions: CodeDefinition[];
}

/** The index: the detail of one graph module, or null for any other file. */
export interface CodeIndex {
  (file: string): Promise<CodeDetail | null>;
  /** How many times the worker has been started: 1 after any number of requests, unless a build failed. */
  readonly builds: number;
  /** Stop the worker if it is still building. */
  close(): Promise<void>;
}

const MARK = 'glass-factory:code-index';
interface WorkerInput {
  mark: typeof MARK;
  repo: string;
  sources: [string, string][];
}

/** The code index over the runtime graph's TypeScript modules, read from `snapshot`. Nothing is built until asked. */
export function createCodeIndex(repo: string, runtime: GraphLike, snapshot: SourceSnapshot): CodeIndex {
  const files = new Set(runtime.nodes.flatMap((n) => (n.kind === 'module' && n.source?.file?.endsWith('.ts') && snapshot.has(n.source.file) ? [n.source.file] : [])));
  let index: Promise<Map<string, CodeDetail>> | undefined;
  let worker: Worker | undefined;
  let builds = 0;

  function build(): Promise<Map<string, CodeDetail>> {
    builds += 1;
    const input: WorkerInput = { mark: MARK, repo, sources: [...files].map((f) => [f, snapshot.text(f)!]) };
    // Node strips the types of this file in the worker; before 22.18 that needs the flag.
    const strips = Boolean((process.features as { typescript?: unknown }).typescript);
    return new Promise<Map<string, CodeDetail>>((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: input, execArgv: strips ? [] : ['--experimental-strip-types'] });
      worker = w;
      w.once('message', (m: Map<string, CodeDetail>) => resolve(m));
      w.once('error', reject);
      w.once('exit', (code) => {
        if (worker === w) worker = undefined;
        reject(new Error(`the code index worker stopped (exit code ${code}) before it finished`));
      });
    }).catch((e: unknown) => {
      index = undefined;
      throw e;
    });
  }

  const lookup = async (file: string): Promise<CodeDetail | null> => {
    if (typeof file !== 'string' || !files.has(file)) return null;
    index ??= build();
    return (await index).get(file) ?? null;
  };
  return Object.defineProperties(lookup, {
    builds: { get: () => builds, enumerable: true },
    close: {
      value: async (): Promise<void> => {
        const w = worker;
        worker = undefined;
        if (w) await w.terminate();
      },
    },
  }) as CodeIndex;
}

// ---- The worker --------------------------------------------------------------------------------------------------

if (!isMainThread && parentPort && (workerData as Partial<WorkerInput> | null)?.mark === MARK) {
  const input = workerData as WorkerInput;
  const ts = (await import('typescript')).default;
  parentPort.postMessage(indexModules(ts, input.repo, input.sources));
}

function compilerOptions(ts: typeof TS, repo: string): TS.CompilerOptions {
  const base = path.join(repo, 'tsconfig.base.json');
  const read = ts.readConfigFile(base, ts.sys.readFile);
  const options: TS.CompilerOptions = read.error
    ? { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true }
    : ts.parseJsonConfigFileContent(read.config, ts.sys, repo).options;
  return { ...options, noEmit: true, composite: false, declaration: false, incremental: false, allowImportingTsExtensions: true, skipLibCheck: true };
}

interface Entry {
  /** The item that collects calls and callers: a member, or a function's own member. */
  item: CodeMember | null;
  ref: Omit<CodeRef, 'line'>;
  line: number;
}

/** Index `sources` (repository-relative path and text); every other file the program needs is read from disk. */
function indexModules(ts: typeof TS, repo: string, sources: [string, string][]): Map<string, CodeDetail> {
  const options = compilerOptions(ts, repo);
  const host = ts.createCompilerHost(options);
  const readDisk = host.readFile.bind(host);
  const absolute = (file: string): string => path.resolve(repo, file).split(path.sep).join('/');
  const key = (file: string): string => host.getCanonicalFileName(absolute(file));
  const text = new Map(sources.map(([file, t]) => [key(file), t]));
  host.readFile = (file) => text.get(key(file)) ?? readDisk(file);
  const program = ts.createProgram(
    sources.map(([file]) => absolute(file)),
    options,
    host,
  );
  const checker = program.getTypeChecker();

  const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const textOf = (n: TS.Node | undefined): string => (n ? squash(n.getText()) : '');
  const lineAt = (n: TS.Node, pos = n.getStart()): number => n.getSourceFile().getLineAndCharacterOfPosition(pos).line + 1;
  const docOf = (n: TS.Node): string => {
    const docs = ts.getJSDocCommentsAndTags(n).filter(ts.isJSDoc);
    const comment = ts.getTextOfJSDocComment(docs.at(-1)?.comment);
    return comment ? squash(comment.split(/\n\s*\n/)[0]!) : '';
  };
  const modifiers = (n: TS.Node): string[] => (ts.canHaveModifiers(n) ? (ts.getModifiers(n) ?? []).map((m) => m.getText()) : []);
  const signatureOf = (n: TS.Node, name: string): string => {
    const typed = n as { type?: TS.TypeNode; parameters?: TS.NodeArray<TS.ParameterDeclaration> };
    const type = typed.type ? `: ${textOf(typed.type)}` : '';
    const params = typed.parameters;
    return params === undefined ? `${name}${type}` : `${name}(${params.map((p) => textOf(p)).join(', ')})${type}`;
  };
  const member = (n: TS.Node, name: string, k: string): CodeMember => ({ key: k, line: lineAt(n), signature: signatureOf(n, name), calls: [], calledBy: [] });

  const details = new Map<string, CodeDetail>();
  const entries = new Map<TS.Node, Entry>();
  const bodies: { body: TS.Node; node: TS.Node }[] = [];
  const heritage: { list: CodeDefinition['heritage']; relation: 'extends' | 'implements'; expression: TS.Expression }[] = [];

  for (const [file] of sources) {
    const definitions: CodeDefinition[] = [];
    details.set(file, { file, definitions });
    const sf = program.getSourceFile(absolute(file));
    if (!sf) continue;
    const addFunction = (node: TS.FunctionLikeDeclaration, name: string, docNode: TS.Node): void => {
      const self = member(node, name, name);
      const def: CodeDefinition = { key: name, kind: 'function', line: lineAt(docNode), doc: docOf(docNode), heritage: [], members: [self] };
      entries.set(node, { item: self, ref: { file, definition: name }, line: def.line });
      if (node.body) bodies.push({ body: node.body, node });
      // Overloads: one definition per name, the implementation's when there is one.
      const at = definitions.findIndex((d) => d.key === name);
      if (at < 0) definitions.push(def);
      else if (node.body) definitions[at] = def;
    };
    for (const statement of sf.statements) {
      if ((ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) && statement.name) {
        const name = textOf(statement.name);
        const def: CodeDefinition = { key: name, kind: ts.isClassDeclaration(statement) ? 'class' : 'interface', line: lineAt(statement), doc: docOf(statement), heritage: [], members: [] };
        entries.set(statement, { item: null, ref: { file, definition: name }, line: def.line });
        for (const clause of statement.heritageClauses ?? []) {
          for (const type of clause.types) {
            heritage.push({ list: def.heritage, relation: clause.token === ts.SyntaxKind.ExtendsKeyword ? 'extends' : 'implements', expression: type.expression });
          }
        }
        const add = (node: TS.Node, memberName: string, memberKey: string, body?: TS.Node): void => {
          const m = member(node, memberName, memberKey);
          entries.set(node, { item: m, ref: { file, definition: name, member: memberKey }, line: m.line });
          if (body) bodies.push({ body, node });
          // Overloads: one member per key, the implementation's when there is one.
          const at = def.members.findIndex((x) => x.key === memberKey);
          if (at < 0) def.members.push(m);
          else if (body) def.members[at] = m;
        };
        for (const m of statement.members as TS.NodeArray<TS.ClassElement | TS.TypeElement>) {
          if (ts.isConstructorDeclaration(m)) {
            add(m, 'constructor', 'constructor', m.body);
            for (const p of m.parameters) if (ts.isParameterPropertyDeclaration(p, m)) add(p, textOf(p.name), textOf(p.name));
            continue;
          }
          if (!m.name) continue;
          const memberName = textOf(m.name);
          const accessor = ts.isGetAccessorDeclaration(m) ? 'getter ' : ts.isSetAccessorDeclaration(m) ? 'setter ' : '';
          const memberKey = (modifiers(m).includes('static') ? 'static ' : '') + accessor + memberName;
          const body = ts.isFunctionLike(m) ? (m as TS.FunctionLikeDeclaration).body : ts.isPropertyDeclaration(m) ? m.initializer : undefined;
          add(m, memberName, memberKey, body);
        }
        definitions.push(def);
      } else if (ts.isFunctionDeclaration(statement) && statement.name) {
        addFunction(statement, textOf(statement.name), statement);
      } else if (ts.isVariableStatement(statement)) {
        for (const d of statement.declarationList.declarations) {
          if (!d.initializer || !ts.isIdentifier(d.name)) continue;
          if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) addFunction(d.initializer, textOf(d.name), statement);
        }
      }
    }
  }

  // Overload declarations hand their callers to the member shown for that key.
  for (const entry of entries.values()) {
    if (!entry.item) continue;
    const def = details.get(entry.ref.file)!.definitions.find((d) => d.key === entry.ref.definition);
    const shown = def?.members.find((m) => m.key === (entry.ref.member ?? entry.ref.definition));
    if (shown) entry.item = shown;
  }

  for (const { list, relation, expression } of heritage) {
    let symbol = checker.getSymbolAtLocation(expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const target = symbol?.declarations?.map((d) => entries.get(d)).find((e) => e && !e.ref.member && e.item === null);
    if (target) list.push({ relation, to: { ...target.ref, line: target.line } });
  }

  for (const { body, node } of bodies) {
    const caller = entries.get(node)!;
    const seen = new Set<string>();
    const visit = (n: TS.Node): void => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const declaration = checker.getResolvedSignature(n)?.declaration;
        const target = declaration ? entries.get(declaration) : undefined;
        if (target?.item && caller.item) {
          const callee = n.expression;
          const line = lineAt(n, ts.isPropertyAccessExpression(callee) ? callee.name.getStart() : n.getStart());
          const id = `${target.ref.file}\0${target.ref.definition}\0${target.ref.member ?? ''}\0${line}`;
          if (!seen.has(id)) {
            seen.add(id);
            caller.item.calls.push({ ...target.ref, line });
            target.item.calledBy.push({ ...caller.ref, line });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
  }
  return details;
}
