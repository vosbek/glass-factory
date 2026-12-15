// One selection traced through both committed graphs, ported from the reference client's `correspondence.js`. A
// spec node traces to the code that carries, proves or realizes it, and a code node back to its statements. Only
// `carries`, `proves` and `realizes` edges count as links, and none is ever invented: a package or a section rolls up
// the links of what it contains, and a symbol with no link of its own inherits its module's and says so. Only types
// are imported, so the browser imports this too.
// @anchor support: traces a spec or code selection to its counterparts through the committed graphs' link edges
import type { GraphEdge, GraphLike, GraphNode } from './teaching.ts';

/** One traced selection. `links` keep their real endpoints, so a roll-up can always be inspected edge by edge. */
export interface Trace {
  selection: GraphNode;
  fromSpec: boolean;
  links: GraphEdge[];
  counterparts: GraphNode[];
  /** The node the links were collected under: the selection, or its module when `inherited`. */
  base: GraphNode;
  module: GraphNode | null;
  /** The selection has no link of its own, and shows its module's. */
  inherited: boolean;
}

const LINKS = new Set(['carries', 'proves', 'realizes']);

/**
 * `sections` maps a statement id to its SPEC.md section number (`S-079` to `5.3`), as the register records it: a
 * statement is placed under that section when the spec graph does not already place it there.
 */
export function correspondence(spec: GraphLike, runtime: GraphLike, sections: Record<string, string>): {
  nodes: Map<string, GraphNode>;
  children: Map<string, string[]>;
  parents: Map<string, string[]>;
  trace(id: string): Trace | null;
} {
  const nodes = new Map<string, GraphNode>([...spec.nodes, ...runtime.nodes].map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  const append = (map: Map<string, string[]>, key: string, value: string): void => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  const owns = (parent: string, child: string): void => {
    append(children, parent, child);
    append(parents, child, parent);
  };
  for (const e of [...spec.edges, ...runtime.edges]) {
    if (e.kind === 'contains') owns(e.from, e.to);
    if (e.kind === 'in' || e.kind === 'constrains') owns(e.to, e.from);
  }
  // A chapter holds its statements by the register. This adds structure only, never a link edge.
  const chapters = new Map(
    spec.nodes
      .filter((n) => n.kind === 'section' && n.source?.file === 'SPEC.md')
      .map((n) => [n.label.split(' ')[0]!.replace(/\.$/, ''), n.id] as const),
  );
  for (const [key, section] of Object.entries(sections)) {
    const id = `spec:statement:${key}`;
    const chapter = chapters.get(String(section));
    if (!chapter || !nodes.has(id)) continue;
    if (!parents.get(id)?.includes(chapter)) owns(chapter, id);
  }
  const edges = runtime.edges.filter((e) => LINKS.has(e.kind));
  const moduleOf = (n: GraphNode): GraphNode | null =>
    n.kind === 'module' ? n : (parents.get(n.id) ?? []).map((id) => nodes.get(id)).find((p): p is GraphNode => p?.kind === 'module') ?? null;

  function trace(id: string): Trace | null {
    const selection = nodes.get(id);
    if (!selection) return null;
    const fromSpec = id.startsWith('spec:');
    const own = edges.filter((e) => (fromSpec ? e.to : e.from) === id);
    const module = moduleOf(selection);
    const inherited = !fromSpec && module !== null && module.id !== id && own.length === 0;
    const base = inherited ? module : selection;
    const scope = new Set<string>();
    const visit = (key: string): void => {
      if (scope.has(key)) return;
      scope.add(key);
      for (const child of children.get(key) ?? []) visit(child);
    };
    visit(base.id);
    const links = edges.filter((e) => scope.has(fromSpec ? e.to : e.from));
    const counterparts = [...new Set(links.map((e) => (fromSpec ? e.from : e.to)))]
      .map((key) => nodes.get(key))
      .filter((n): n is GraphNode => n !== undefined);
    return { selection, fromSpec, links, counterparts, base, module, inherited };
  }

  return { nodes, children, parents, trace };
}
