// The graph model shared by the anchors: the spec graph (the vendored spec's sections, schemas, statements and
// deviations) and the runtime graph (our packages, modules, ports and tests). Both are generated, committed and
// checked in CI, so serialize() must give the same bytes for the same graph on every machine.
// @anchor support: the graph model and the deterministic serialization both anchor graphs share

export type NodeKind =
  | 'spec' | 'section' | 'doc' | 'resource' | 'def' | 'field' | 'statement' | 'deviation' // spec graph
  | 'package' | 'module' | 'symbol' | 'port' | 'adapter' | 'test' | 'check' | 'aws'; // runtime graph
export type EdgeKind =
  | 'contains' | 'in' | 'constrains' | 'refers' | 'links' | 'deviates' // spec graph
  | 'imports' | 'implements' | 'carries' | 'proves' | 'realizes'; // runtime graph

export interface GraphNode {
  /** Namespaced: `spec:…` or `rt:…`. */
  id: string;
  kind: NodeKind;
  label: string;
  /** Spec nodes may give a line; runtime nodes give the file only, so moving code does not change the graph. */
  source?: { file: string; line?: number; pointer?: string };
  data?: Record<string, unknown>;
}
export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
}
export interface Graph {
  schemaVersion: 1;
  name: 'spec' | 'runtime';
  pin?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Code-unit order: the same on every machine and locale, unlike localeCompare. */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Each object is rebuilt with its keys in a fixed order, so the bytes do not depend on how it was made.
const tidyNode = (n: GraphNode): GraphNode => ({
  id: n.id,
  kind: n.kind,
  label: n.label,
  ...(n.source && { source: { file: n.source.file, ...(n.source.line !== undefined && { line: n.source.line }), ...(n.source.pointer !== undefined && { pointer: n.source.pointer }) } }),
  ...(n.data && { data: n.data }),
});
const tidyEdge = (e: GraphEdge): GraphEdge => ({ from: e.from, to: e.to, kind: e.kind, ...(e.label !== undefined && { label: e.label }) });

/** Nodes by id; edges by from, kind, to (then label), with identical edges kept once. */
export function sortGraph(g: Graph): Graph {
  const nodes = g.nodes.map(tidyNode).sort((a, b) => cmp(a.id, b.id));
  const seen = new Set<string>();
  const edges = g.edges
    .map(tidyEdge)
    .filter((e) => {
      const key = JSON.stringify([e.from, e.kind, e.to, e.label ?? null]);
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .sort((a, b) => cmp(a.from, b.from) || cmp(a.kind, b.kind) || cmp(a.to, b.to) || cmp(a.label ?? '', b.label ?? ''));
  return { schemaVersion: g.schemaVersion, name: g.name, ...(g.pin !== undefined && { pin: g.pin }), nodes, edges };
}

/** The committed form: sorted, 2-space JSON, one trailing newline. */
export function serialize(g: Graph): string {
  return `${JSON.stringify(sortGraph(g), null, 2)}\n`;
}
