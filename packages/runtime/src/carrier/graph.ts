// The blueprint as a graph (SPEC.md §5.3): every scope and stage, at any depth, with ordered edges and gates.
// @anchor support: the blueprint compiled into the scopes, stages, edges and gates the carrier checks moves against
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasNested, walkBlueprint, type Tree } from '@glass-factory/tree';
import { isMap, isScalar, parseDocument } from 'yaml';

/** One transition. A string `to` is a single unconditional edge `{to, when: null}`. */
export interface Edge {
  to: string;
  when: string | null;
}

/** A human gate (SPEC.md §5.3). Gates are kept in declared order. */
export interface Gate {
  name: string;
  prompt: string;
  outputs: string;
  when: string | null;
}

export interface StageNode {
  name: string;
  /** Key of the scope this stage sits in (`ROOT_SCOPE` for the root). */
  scope: string;
  worker: string;
  prompt: { text: string } | { file: string } | null;
  inputs: string | null;
  outputs: string | null;
  gates: Gate[];
  to: Edge[];
  /** Key of the scope this stage opens, when it is a nested scope; else null. */
  childScope: string | null;
}

export interface ScopeNode {
  /** Map key: `ROOT_SCOPE` for the root, else the name of the stage that opens it. */
  key: string;
  /** Display name: `root` for the root scope, else the stage name. */
  name: string;
  worker: string;
  start: Edge[];
  stages: string[];
}

export interface Graph {
  scopes: Map<string, ScopeNode>;
  stages: Map<string, StageNode>;
}

/** A graph that can be read but not changed. */
export interface ReadonlyGraph {
  readonly scopes: ReadonlyMap<string, ScopeNode>;
  readonly stages: ReadonlyMap<string, StageNode>;
}

/**
 * Key of the root scope. Stage names are non-empty (SPEC.md §5.3), so a nested scope — keyed by its stage name — can
 * never collide with it, even when a stage is literally named `root`.
 */
export const ROOT_SCOPE = '';

/** How a scope is named in messages. */
export const scopeLabel = (key: string): string => (key === ROOT_SCOPE ? 'the root scope' : `scope "${key}"`);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function edges(to: unknown): Edge[] {
  if (typeof to === 'string') return [{ to, when: null }];
  if (!Array.isArray(to)) return [];
  return to.filter(isObj).map((e) => ({ to: String(e.stage ?? ''), when: text(e.when) }));
}

function prompt(p: unknown): StageNode['prompt'] {
  if (typeof p === 'string') return { text: p };
  if (isObj(p) && typeof p.file === 'string') return { file: p.file };
  return null;
}

/**
 * Each stage's gate names in source order, read from the YAML document of `factory.yaml`. Needed because the loaded
 * tree holds plain objects, and JavaScript lists integer-like keys (`"1"`) first in numeric order, which would break
 * ordered pause points (SPEC.md §5.3). Empty when the document cannot be read; callers then fall back to object order.
 */
function declaredGateOrder(root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  try {
    const doc = parseDocument(readFileSync(join(root, 'factory.yaml'), 'utf8'));
    const keyOf = (k: unknown): string => String(isScalar(k) ? k.value : k);
    const visit = (scope: unknown): void => {
      if (!isMap(scope)) return;
      const stages = scope.get('stages');
      if (!isMap(stages)) return;
      for (const pair of stages.items) {
        if (!isMap(pair.value)) continue;
        const g = pair.value.get('gates');
        if (isMap(g)) out.set(keyOf(pair.key), g.items.map((p) => keyOf(p.key)));
        visit(pair.value);
      }
    };
    visit(doc.get('blueprint'));
  } catch {
    // Unreadable document: keep object order.
  }
  return out;
}

/** Gates in declared order: `order` when it names exactly the gates present, else object order. */
function gates(g: unknown, order: string[] | undefined): Gate[] {
  if (!isObj(g)) return [];
  const names = Object.keys(g);
  const same = order !== undefined && order.length === names.length && order.every((n) => Object.hasOwn(g, n));
  return (same ? order : names).map((name) => {
    const raw = g[name];
    const gate = isObj(raw) ? raw : {};
    return { name, prompt: text(gate.prompt) ?? '', outputs: text(gate.outputs) ?? '', when: text(gate.when) };
  });
}

/**
 * Compile the tree's blueprint into a graph, or `null` when the factory has no blueprint. Expects a tree that passed
 * `checkTree` (stage names globally unique); fields of the wrong type are read as absent rather than thrown on.
 */
export function compileGraph(tree: Tree): Graph | null {
  const bp = tree.factory.blueprint;
  if (!isObj(bp)) return null;
  const { scopes, stages } = walkBlueprint(bp);
  const gateOrder = declaredGateOrder(tree.root);
  // A nested scope is walked at the same path as the stage that opens it.
  const keyByPath = new Map<string, string>([['blueprint', ROOT_SCOPE]]);
  for (const s of stages) if (hasNested(s.stage)) keyByPath.set(s.path, s.name);

  const graph: Graph = { scopes: new Map(), stages: new Map() };
  for (const scope of scopes) {
    const key = keyByPath.get(scope.path) ?? scope.path;
    graph.scopes.set(key, {
      key,
      name: key === ROOT_SCOPE ? 'root' : key,
      worker: text(scope.worker) ?? '',
      start: edges(isObj(scope.node.start) ? scope.node.start.to : undefined),
      stages: [...scope.names],
    });
  }
  for (const s of stages) {
    const key = keyByPath.get(s.scope.path) ?? s.scope.path;
    graph.stages.set(s.name, {
      name: s.name,
      scope: key,
      worker: text(s.stage.worker) ?? '',
      prompt: prompt(s.stage.prompt),
      inputs: text(s.stage.inputs),
      outputs: text(s.stage.outputs),
      gates: gates(s.stage.gates, gateOrder.get(s.name)),
      to: edges(s.stage.to),
      childScope: hasNested(s.stage) ? s.name : null,
    });
  }
  return graph;
}
