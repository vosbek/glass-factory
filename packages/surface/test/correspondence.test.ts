import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { correspondence } from '../src/index.ts';
import type { GraphLike } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..');
const spec = JSON.parse(readFileSync(path.join(ROOT, 'architecture', 'spec.graph.json'), 'utf8')) as GraphLike;
const runtime = JSON.parse(readFileSync(path.join(ROOT, 'architecture', 'runtime.graph.json'), 'utf8')) as GraphLike;
const register = YAML.parse(readFileSync(path.join(ROOT, 'conformance', 'statements.yaml'), 'utf8')) as { id: string; section: string | number }[];
const sections = Object.fromEntries(register.map((s) => [s.id, String(s.section)]));
const graph = correspondence(spec, runtime, sections);
const CARRIER = 'rt:module:packages/runtime/src/carrier/carrier.ts';
const ids = (ns: { id: string }[] | undefined) => (ns ?? []).map((n) => n.id);

describe('correspondence', () => {
  it('a statement traces to the module that carries it and the tests that prove it', () => {
    const t = graph.trace('spec:statement:S-079')!;
    expect(t.fromSpec).toBe(true);
    expect(t.inherited).toBe(false);
    expect(ids(t.counterparts)).toEqual(expect.arrayContaining([CARRIER, 'rt:test:packages/runtime/test/carrier.test.ts']));
    expect(t.links).toContainEqual({ from: CARRIER, to: 'spec:statement:S-079', kind: 'carries' });
    // Only carries, proves and realizes edges are followed, and every link is a committed edge.
    const committed = new Set(runtime.edges.map((e) => `${e.from} ${e.kind} ${e.to}`));
    for (const e of t.links) {
      expect(['carries', 'proves', 'realizes']).toContain(e.kind);
      expect(committed.has(`${e.from} ${e.kind} ${e.to}`)).toBe(true);
    }
    // A section holds its statements, so tracing §5.3 reaches the same module.
    expect(ids(graph.trace('spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint')!.counterparts)).toContain(CARRIER);
  });

  it('a module traces back to its statements', () => {
    const t = graph.trace(CARRIER)!;
    expect(t.fromSpec).toBe(false);
    expect(t.inherited).toBe(false);
    expect(t.module?.id).toBe(CARRIER);
    expect(ids(t.counterparts)).toEqual(expect.arrayContaining(['spec:statement:S-079', 'spec:statement:S-078', 'spec:deviation:D-15']));
    // A package rolls up its modules' links and keeps the real endpoints.
    const pkg = graph.trace('rt:package:runtime')!;
    expect(pkg.links.some((e) => e.from === CARRIER)).toBe(true);
  });

  it('a symbol with no edge of its own inherits its module and says so', () => {
    const t = graph.trace('rt:symbol:packages/runtime/src/carrier/carrier.ts#Carrier')!;
    expect(t.inherited).toBe(true);
    expect(t.base.id).toBe(CARRIER);
    expect(t.module?.id).toBe(CARRIER);
    expect(ids(t.counterparts)).toContain('spec:statement:S-079');
    expect(graph.parents.get('rt:symbol:packages/runtime/src/carrier/carrier.ts#Carrier')).toContain(CARRIER);
    expect(graph.children.get(CARRIER)).toContain('rt:symbol:packages/runtime/src/carrier/carrier.ts#Carrier');
  });

  it('a node with no link gives no counterpart', () => {
    const t = graph.trace('spec:field:factory#/properties/name')!;
    expect(t.counterparts).toEqual([]);
    expect(t.links).toEqual([]);
    expect(graph.trace('spec:statement:S-999')).toBeNull();
  });

  it('browser entry imports no node module', () => {
    const builtins = new Set(builtinModules);
    const bad: string[] = [];
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
      for (const s of src.statements) {
        let spec: string | null = null;
        let typeOnly = false;
        if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)) {
          spec = s.moduleSpecifier.text;
          const c = s.importClause;
          typeOnly = !!c && (c.isTypeOnly || (!c.name && !!c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((e) => e.isTypeOnly)));
        } else if (ts.isExportDeclaration(s) && s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier)) {
          spec = s.moduleSpecifier.text;
          typeOnly = s.isTypeOnly || (!!s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.every((e) => e.isTypeOnly));
        }
        if (spec === null || typeOnly) continue;
        const where = path.relative(ROOT, file).split(path.sep).join('/');
        if (spec.startsWith('node:') || builtins.has(spec)) bad.push(`${where}: ${spec}`);
        else if (spec.startsWith('@glass-factory/')) bad.push(`${where}: value import of ${spec}`);
        else if (spec.startsWith('.')) visit(path.resolve(path.dirname(file), spec));
      }
    };
    visit(path.join(here, '..', 'src', 'browser.ts'));
    expect(seen.size).toBeGreaterThan(2);
    expect(bad).toEqual([]);
  });
});
