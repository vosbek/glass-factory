// What one event teaches: the spec references it cites, a related rule and method the surface suggests (kept apart,
// never mixed in), where it sits in the tree, and the runtime component that wrote it. The event's own references
// come first; anything the surface adds is labelled as related. An event without a tree reference is located from its
// stage, gate or edge in factory.yaml, and says it was derived (ledger ruling T1-5).
// @anchor support: resolves an event's spec references, related rule, tree location and component through the committed graphs
import fs from 'node:fs';
import path from 'node:path';
import type { RunEvent } from '@glass-factory/runtime';
import type { Tree } from '@glass-factory/tree';
import { lineAt, locateIn, stagePath } from './factory.ts';
import { PRIVATE_CLASSES, RELATED } from './guide.ts';

/** A node of a committed graph, as far as the surface reads it. */
export interface GraphNode {
  id: string;
  kind: string;
  label: string;
  source?: { file?: string; line?: number; pointer?: string };
  data?: Record<string, unknown>;
}
export interface GraphEdge {
  from: string;
  to: string;
  kind: string;
}
/** The shape of `architecture/spec.graph.json` and `architecture/runtime.graph.json` the surface depends on. */
export interface GraphLike {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

const byIds = new WeakMap<GraphLike, Map<string, GraphNode>>();
const nodeMap = (g: GraphLike): Map<string, GraphNode> => {
  let m = byIds.get(g);
  if (!m) {
    m = new Map(g.nodes.map((n) => [n.id, n]));
    byIds.set(g, m);
  }
  return m;
};

/**
 * The spec graph node an event's reference names: `SPEC.md §5.3` is the SPEC.md section numbered 5.3, `DEVIATIONS.md
 * D-1` the deviation D-1, `docs/<file>.md#<slug>` that guide section. Null for anything else.
 */
export function resolveSpecRef(ref: string, spec: GraphLike): { node: string; label: string } | null {
  const section = /^SPEC\.md §([\d.]+)$/.exec(ref);
  if (section) {
    const n = spec.nodes.find((s) => s.kind === 'section' && s.source?.file === 'SPEC.md' && s.label.split(' ')[0]!.replace(/\.$/, '') === section[1]);
    return n ? { node: n.id, label: n.label } : null;
  }
  const deviation = /^DEVIATIONS\.md ([DL]-\d+)$/.exec(ref);
  const id = deviation ? `spec:deviation:${deviation[1]}` : /^docs\/[\w.-]+\.md#[\w-]+$/.test(ref) ? `spec:section:${ref}` : null;
  const n = id === null ? undefined : nodeMap(spec).get(id);
  return n ? { node: n.id, label: n.label } : null;
}

/** The runtime graph modules behind every `component` value the runtime writes on an event. */
export const COMPONENT_NODES: Record<string, string[]> = {
  engine: ['rt:module:packages/runtime/src/engine.ts'],
  carrier: ['rt:module:packages/runtime/src/carrier/carrier.ts'],
  gates: ['rt:module:packages/runtime/src/engine.ts', 'rt:module:packages/runtime/src/carrier/carrier.ts'],
  harness: ['rt:module:packages/runtime/src/harness/port.ts', 'rt:module:packages/runtime/src/harness/scripted.ts', 'rt:module:packages/runtime/src/harness/remote.ts'],
  'hooks.tap': ['rt:module:packages/runtime/src/hooks.ts'],
  'hooks.egress': ['rt:module:packages/runtime/src/hooks.ts'],
  'foreman-tools': ['rt:module:packages/runtime/src/foreman-tools.ts'],
  'harness-claude': ['rt:module:packages/harness-claude/src/driver.ts'],
  'agent-host': ['rt:module:packages/agent-host/src/worker.ts'],
};

/**
 * The runtime graph node of a curated symbol (`startRun`, `Carrier.validateGateOpen`): the `rt:symbol:` node of the
 * declaration, or of the class for a member. A member of a class the graph cannot name (it is not exported) resolves
 * to its module through `PRIVATE_CLASSES` (ledger ruling T5-1). The label always names the method and its file, as
 * `Run.call in engine.ts`. Null when the name is unknown or the graph holds it more than once.
 */
export function resolveSymbol(symbol: string, runtime: GraphLike): { node: string; label: string } | null {
  const head = symbol.split('.')[0]!;
  const nodes = nodeMap(runtime);
  const privateModule = Object.hasOwn(PRIVATE_CLASSES, head) ? PRIVATE_CLASSES[head]! : undefined;
  const hits = privateModule !== undefined
    ? [nodes.get(privateModule)].filter((n): n is GraphNode => n !== undefined)
    : runtime.nodes.filter((n) => n.id.startsWith('rt:symbol:') && n.id.endsWith(`#${head}`));
  if (hits.length !== 1) return null;
  const file = hits[0]!.source?.file ?? hits[0]!.id;
  return { node: hits[0]!.id, label: `${symbol} in ${path.posix.basename(file)}` };
}

/** factory.yaml of a tree, parsed for positions once per tree object. Never read through a symlink. */
const factories = new WeakMap<Tree, ReturnType<typeof locateIn>>();
function factoryOf(tree: Tree): ReturnType<typeof locateIn> {
  if (factories.has(tree)) return factories.get(tree)!;
  const file = path.join(tree.root, 'factory.yaml');
  const y = fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? locateIn(fs.readFileSync(file, 'utf8')) : null;
  factories.set(tree, y);
  return y;
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

export interface Teaching {
  /** The references the event itself carries, and only those. */
  cited: { ref: string; node: string | null; label: string }[];
  /** What the surface suggests beside them (curated in guide.ts), or null for a kind with no entry. */
  related: { statement: { id: string; label: string } | null; symbol: { node: string; label: string } | null } | null;
  tree: { file: string; lines?: [number, number]; located: 'event' | 'derived'; from?: string } | null;
  component: { name: string; nodes: { id: string; label: string }[] };
}

/** Where an event without a tree reference sits in the tree: its gate, edge, stage or automation. */
function derive(e: RunEvent, tree: Tree): Teaching['tree'] {
  const p = e.payload;
  const stage = text(p.stage) ?? e.stage ?? undefined;
  const at = stage !== undefined ? stagePath(tree.factory.blueprint, stage) : null;
  if (at) {
    const y = factoryOf(tree);
    const found = (line: number | null, from: string): Teaching['tree'] =>
      line === null ? null : { file: 'factory.yaml', lines: [line, line], located: 'derived', from };
    const gate = text(p.gate);
    if (gate !== undefined && e.kind.startsWith('gate.')) {
      return found(lineAt(y, [...at, 'gates', gate, 'prompt'], 'value') ?? lineAt(y, [...at, 'gates', gate], 'key'), 'gate key');
    }
    if (e.kind.startsWith('transition.') && typeof p.choice === 'number') {
      // A string `to` is one edge; a list holds one per choice.
      const node = at.reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), tree.factory);
      const edges = (node as Record<string, unknown> | undefined)?.to;
      const line = typeof edges === 'string' ? (p.choice === 0 ? lineAt(y, [...at, 'to'], 'value') : null) : lineAt(y, [...at, 'to', p.choice], 'value');
      if (line !== null) return found(line, 'edge');
    }
    return found(lineAt(y, at, 'key'), 'stage key');
  }
  const automation = text(p.automation);
  if (automation !== undefined && Object.hasOwn(tree.automations, automation)) {
    return { file: `automations/${automation}/automation.md`, located: 'derived', from: 'automation name' };
  }
  return null;
}

/**
 * What one event teaches. `cited` is exactly the event's own `spec` list, resolved against the spec graph; `related`
 * is the curated suggestion for its kind (`kind#rule` first for a refusal), shown apart; `tree` is the event's own
 * reference, or one derived from the loaded tree; `component` names the modules that wrote it.
 */
export function teachingFor(e: RunEvent, ctx: { spec: GraphLike; runtime: GraphLike; tree?: Tree }): Teaching {
  const cited = e.spec.map((ref) => {
    const r = resolveSpecRef(ref, ctx.spec);
    return { ref, node: r?.node ?? null, label: r?.label ?? ref };
  });
  const rule = text(e.payload.rule);
  const entry = (rule !== undefined ? RELATED[`${e.kind}#${rule}`] : undefined) ?? (Object.hasOwn(RELATED, e.kind) ? RELATED[e.kind] : undefined);
  const statement = entry ? nodeMap(ctx.spec).get(`spec:statement:${entry.statement}`) : undefined;
  const related = entry
    ? {
      statement: statement ? { id: entry.statement, label: statement.label } : null,
      symbol: entry.symbol !== undefined ? resolveSymbol(entry.symbol, ctx.runtime) : null,
    }
    : null;
  const tree: Teaching['tree'] = e.treeRef
    ? { file: e.treeRef.file, ...(e.treeRef.lines ? { lines: e.treeRef.lines } : {}), located: 'event' }
    : ctx.tree ? derive(e, ctx.tree) : null;
  const nodes = nodeMap(ctx.runtime);
  const component = {
    name: e.component,
    nodes: (COMPONENT_NODES[e.component] ?? []).flatMap((id) => {
      const n = nodes.get(id);
      return n ? [{ id, label: n.label }] : [];
    }),
  };
  return { cited, related, tree, component };
}
