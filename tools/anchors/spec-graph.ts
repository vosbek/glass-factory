// The spec graph: the vendored spec's structure, built from its syntax tree rather than from regexes over lines.
//   sections    every heading of SPEC.md and docs/*.md (mdast), nested by depth
//   schemas     every schemas/*.schema.json: a resource, its fields and $defs, and its $refs as edges
//   statements  every entry of conformance/statements.yaml, placed in a section or on a field
//   deviations  every DEVIATIONS.md entry, with an edge to each statement that names it
//   links       architecture/spec-links.yaml: relationships SPEC.md states between resources, each checked
// A source or link that points at nothing throws an Error whose message starts with its rule id
// (`anchors.source: …`, `anchors.link: …`); the anchors check reports those as findings.
// @anchor support: builds the spec graph from the vendored spec's syntax tree, schemas, statements and deviations
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromMarkdown } from 'mdast-util-from-markdown';
import YAML from 'yaml';
import { loadDeviations } from '../conformance/deviations.ts';
import { LINE_SOURCE, loadStatements, SCHEMA_SOURCE } from '../conformance/statements.ts';
import { sortGraph } from './graph.ts';
import type { EdgeKind, Graph, GraphEdge, GraphNode } from './graph.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const LINKS_FILE = path.join(REPO, 'architecture', 'spec-links.yaml');

export interface SpecGraphOptions {
  vendorDir: string;
  statementsFile: string;
  deviationsFile: string;
  linksFile: string;
}

/** Text with any byte order mark dropped and every line ending made LF, so CRLF and BOM input build the same. */
const readText = (file: string): string => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const escapePointer = (key: string): string => key.replace(/~/g, '~0').replace(/\//g, '~1');

// ---- slugs ---------------------------------------------------------------------------------------------------
/** GitHub style: lowercase; drop all but letters, digits, underscores, spaces and hyphens; each space becomes a hyphen. */
export function slug(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/ /g, '-');
}

// ---- sections ------------------------------------------------------------------------------------------------
interface MdNode {
  type: string;
  value?: string;
  depth?: number;
  children?: MdNode[];
  position?: { start: { line: number } };
}
interface Section {
  id: string;
  line: number;
  depth: number;
}

const textOf = (n: MdNode): string => (typeof n.value === 'string' ? n.value : (n.children ?? []).map(textOf).join(''));

function headingsOf(n: MdNode, out: MdNode[] = []): MdNode[] {
  if (n.type === 'heading') out.push(n);
  else for (const c of n.children ?? []) headingsOf(c, out);
  return out;
}

/** Add a section node per heading of `file` (spec-relative), nested by depth under `containerId`. */
function addSections(b: Builder, file: string, text: string, containerId: string): Section[] {
  const used = new Set<string>();
  const sections: Section[] = [];
  const stack: Section[] = [];
  for (const h of headingsOf(fromMarkdown(text) as MdNode)) {
    const label = textOf(h).trim();
    const base = slug(label);
    let s = base;
    for (let i = 1; used.has(s); i++) s = `${base}-${i}`;
    used.add(s);
    const section: Section = { id: `spec:section:${file}#${s}`, line: h.position!.start.line, depth: h.depth! };
    b.node({ id: section.id, kind: 'section', label, source: { file, line: section.line }, data: { depth: section.depth } });
    while (stack.length && stack.at(-1)!.depth >= section.depth) stack.pop();
    b.edge(stack.at(-1)?.id ?? containerId, section.id, 'contains');
    stack.push(section);
    sections.push(section);
  }
  return sections;
}

// ---- schemas -------------------------------------------------------------------------------------------------
interface Ref {
  from: string;
  ref: string;
  base: string;
  where: string;
}

/**
 * Walk one schema object: its properties, its patternProperties other than `^x-`, and its `items` and
 * `additionalProperties` objects become field nodes contained by `ownerId`. The members of allOf, anyOf and
 * oneOf are walked as part of their owner (their pointers keep the member index). A `$ref` is recorded as an
 * edge to resolve later, never followed, so a cycle of refs cannot loop.
 */
function walkSchema(b: Builder, refs: Ref[], base: string, node: Record<string, unknown>, pointer: string, ownerId: string): void {
  const file = `schemas/${base}.schema.json`;
  if (typeof node.$ref === 'string') refs.push({ from: ownerId, ref: node.$ref, base, where: `${file}#${pointer}` });
  const required = Array.isArray(node.required) ? node.required : [];
  const field = (sub: unknown, childPointer: string, label: string, isRequired: boolean) => {
    if (!isObject(sub)) return;
    const id = `spec:field:${base}#${childPointer}`;
    const data: Record<string, unknown> = { required: isRequired };
    if (typeof sub.description === 'string') data.description = sub.description;
    b.node({ id, kind: 'field', label, source: { file, pointer: childPointer }, data });
    b.edge(ownerId, id, 'contains');
    walkSchema(b, refs, base, sub, childPointer, id);
  };
  if (isObject(node.properties)) {
    for (const [k, v] of Object.entries(node.properties)) field(v, `${pointer}/properties/${escapePointer(k)}`, k, required.includes(k));
  }
  if (isObject(node.patternProperties)) {
    for (const [k, v] of Object.entries(node.patternProperties)) {
      if (!k.startsWith('^x-')) field(v, `${pointer}/patternProperties/${escapePointer(k)}`, k, false);
    }
  }
  // A boolean items or additionalProperties (true: anything, false: nothing) declares no fields, so it adds none.
  // Tuple items (an array of schemas) would, and the vendored spec has none: fail loudly rather than drop them.
  if (Array.isArray(node.items)) throw new Error(`anchors.schema: tuple items not supported at ${file}#${pointer}/items`);
  field(node.items, `${pointer}/items`, 'items', false);
  field(node.additionalProperties, `${pointer}/additionalProperties`, 'additionalProperties', false);
  for (const kw of ['allOf', 'anyOf', 'oneOf']) {
    const members = node[kw];
    if (Array.isArray(members)) members.forEach((m, i) => isObject(m) && walkSchema(b, refs, base, m, `${pointer}/${kw}/${i}`, ownerId));
  }
}

function addSchemas(b: Builder, schemasDir: string): void {
  const refs: Ref[] = [];
  const names = fs.existsSync(schemasDir) ? fs.readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json')).sort() : [];
  for (const name of names) {
    const base = name.slice(0, -'.schema.json'.length);
    const file = `schemas/${name}`;
    const schema: unknown = JSON.parse(readText(path.join(schemasDir, name)));
    if (!isObject(schema)) throw new Error(`anchors.source: ${file} is not a JSON object`);
    const resourceId = `spec:resource:${base}`;
    b.node({ id: resourceId, kind: 'resource', label: typeof schema.title === 'string' ? schema.title : base, source: { file } });
    b.edge('spec:root', resourceId, 'contains');
    walkSchema(b, refs, base, schema, '', resourceId);
    if (isObject(schema.$defs)) {
      for (const [k, v] of Object.entries(schema.$defs)) {
        if (!isObject(v)) continue;
        const pointer = `/$defs/${escapePointer(k)}`;
        const id = `spec:def:${base}#${pointer}`;
        b.node({ id, kind: 'def', label: k, source: { file, pointer }, ...(typeof v.description === 'string' && { data: { description: v.description } }) });
        b.edge(resourceId, id, 'contains');
        walkSchema(b, refs, base, v, pointer, id);
      }
    }
  }
  for (const r of refs) {
    const m = /^(?:([\w-]+)\.schema\.json)?#(\/\$defs\/[^/]+)$/.exec(r.ref);
    const to = m ? `spec:def:${m[1] ?? r.base}#${m[2]}` : '';
    if (!b.has(to)) throw new Error(`anchors.source: ${r.where}: $ref ${r.ref} names no $defs entry`);
    b.edge(r.from, to, 'refers');
  }
}

// ---- links ---------------------------------------------------------------------------------------------------
interface Link {
  from: string;
  to: string;
  label: string;
  source: string;
}

/**
 * The node a link names, tried in order: a schema basename (`worker`); the last segment of a hyphenated one
 * (`suite` for benchmark-suite); a `$defs` key (`blueprint`); the last camelCase word of a `$defs` key (`stage`
 * for blueprintStage). The first kind that matches must match exactly one node.
 */
function resolveLinkName(b: Builder, name: string, entry: string): string {
  const resources = b.ids('spec:resource:').map((id) => ({ id, key: id.slice('spec:resource:'.length) }));
  const defs = b.ids('spec:def:').map((id) => ({ id, key: id.slice(id.indexOf('#/$defs/') + '#/$defs/'.length) }));
  const cap = name.charAt(0).toUpperCase() + name.slice(1);
  const tiers = [
    resources.filter((r) => r.key === name),
    resources.filter((r) => r.key.endsWith(`-${name}`)),
    defs.filter((d) => d.key === name),
    defs.filter((d) => d.key.endsWith(cap) && /[a-z0-9]$/.test(d.key.slice(0, -cap.length))),
  ];
  for (const tier of tiers) {
    if (tier.length === 1) return tier[0]!.id;
    if (tier.length > 1) throw new Error(`anchors.link: ${entry} name ${name} is ambiguous: ${tier.map((t) => t.id).join(', ')}`);
  }
  throw new Error(`anchors.link: ${entry} names no resource or def ${name}`);
}

/** The longest range a link source may span, unless it starts at its section's heading. */
const MAX_LINK_LINES = 6;
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** True when `text` holds `name` as a whole word (a plural `s` allowed); a hyphen or underscore joins words. */
const mentions = (text: string, name: string): boolean => new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(name)}s?(?![\\p{L}\\p{N}_-])`, 'iu').test(text);

/**
 * Each link's source is a line of SPEC.md or a doc, or a range inside one section: from the section's heading to
 * any line before the next heading, or else at most MAX_LINK_LINES lines. It must mention both ends.
 * `headingLines` gives each file's heading lines, to keep a range inside one section.
 */
function addLinks(b: Builder, linksFile: string, lineOf: (file: string) => string[] | undefined, headingLines: (file: string) => number[]): void {
  const doc: unknown = fs.existsSync(linksFile) ? YAML.parse(readText(linksFile), { uniqueKeys: true }) : [];
  if (doc !== null && !Array.isArray(doc)) throw new Error(`anchors.link: ${path.basename(linksFile)} must be a YAML list of links`);
  ((doc ?? []) as unknown[]).forEach((raw, i) => {
    const l = raw as Partial<Link>;
    if (!isObject(raw) || ![l.from, l.to, l.label, l.source].every((v) => typeof v === 'string' && v.trim() !== '')) {
      throw new Error(`anchors.link: link #${i + 1} needs from, to, label and source`);
    }
    const link = l as Link;
    const entry = `${link.from} → ${link.to} (${link.source})`;
    const m = LINE_SOURCE.exec(link.source);
    const lines = m ? lineOf(m[1]!) : undefined;
    if (!m || !lines) throw new Error(`anchors.link: ${entry} source must be SPEC.md:<line> or docs/<file>.md:<line>`);
    const from = Number(m[2]);
    const to = m[3] === undefined ? from : Number(m[3]);
    if (from < 1 || to < from || to > lines.length) throw new Error(`anchors.link: ${entry} source has no line ${to}`);
    const headings = headingLines(m[1]!);
    if (!headings.includes(from) && to - from + 1 > MAX_LINK_LINES) throw new Error(`anchors.link: ${entry} source is longer than ${MAX_LINK_LINES} lines`);
    if (headings.some((h) => h > from && h <= to)) throw new Error(`anchors.link: ${entry} source spans more than one section`);
    const text = lines.slice(from - 1, to).join('\n');
    for (const name of [link.from, link.to]) {
      if (!mentions(text, name)) throw new Error(`anchors.link: ${entry} source line does not mention ${name}`);
    }
    b.edge(resolveLinkName(b, link.from, entry), resolveLinkName(b, link.to, entry), 'links', link.label);
  });
}

// ---- builder -------------------------------------------------------------------------------------------------
class Builder {
  private readonly nodes = new Map<string, GraphNode>();
  private readonly edges: GraphEdge[] = [];
  node(n: GraphNode): void {
    if (this.nodes.has(n.id)) throw new Error(`anchors.source: two nodes have the id ${n.id}`);
    this.nodes.set(n.id, n);
  }
  edge(from: string, to: string, kind: EdgeKind, label?: string): void {
    this.edges.push({ from, to, kind, ...(label !== undefined && { label }) });
  }
  has(id: string): boolean {
    return this.nodes.has(id);
  }
  ids(prefix: string): string[] {
    return [...this.nodes.keys()].filter((id) => id.startsWith(prefix)).sort();
  }
  graph(pin: string | undefined): Graph {
    return sortGraph({ schemaVersion: 1, name: 'spec', ...(pin !== undefined && { pin }), nodes: [...this.nodes.values()], edges: this.edges });
  }
}

/** Build the spec graph from a vendored spec directory, a statements file, a deviations log and a links file. */
export function buildSpecGraph(opts: SpecGraphOptions): Graph {
  const b = new Builder();
  b.node({ id: 'spec:root', kind: 'spec', label: 'Open Factory Spec', source: { file: 'SPEC.md' } });

  // sections: SPEC.md's headings hang off the root; each doc's off its doc node
  const lines = new Map<string, string[]>();
  const sections = new Map<string, Section[]>();
  const docsDir = path.join(opts.vendorDir, 'docs');
  const docs = fs.existsSync(docsDir) ? fs.readdirSync(docsDir).filter((f) => f.endsWith('.md') && fs.statSync(path.join(docsDir, f)).isFile()).sort() : [];
  for (const file of ['SPEC.md', ...docs.map((d) => `docs/${d}`)]) {
    const text = readText(path.join(opts.vendorDir, file));
    lines.set(file, text.split('\n'));
    let container = 'spec:root';
    if (file !== 'SPEC.md') {
      container = `spec:doc:${file}`;
      b.node({ id: container, kind: 'doc', label: file, source: { file } });
      b.edge('spec:root', container, 'contains');
    }
    sections.set(file, addSections(b, file, text, container));
  }

  addSchemas(b, path.join(opts.vendorDir, 'schemas'));

  // deviations (an id written twice keeps its first entry; the deviations lint reports the repeat)
  const deviationsName = path.basename(opts.deviationsFile);
  for (const d of loadDeviations(opts.deviationsFile)) {
    const id = `spec:deviation:${d.id}`;
    if (d.id === '' || b.has(id)) continue;
    const data: Record<string, unknown> = { class: d.class };
    if (d.status !== undefined) data.status = d.status;
    b.node({ id, kind: 'deviation', label: d.title || d.id, source: { file: deviationsName, line: d.line }, data });
  }

  // statements
  for (const s of loadStatements(opts.statementsFile)) {
    const id = `spec:statement:${s.id}`;
    const data: Record<string, unknown> = { status: s.status, kind: s.kind };
    if (s.milestone !== undefined) data.milestone = s.milestone;
    if (s.carrier !== undefined) data.carrier = s.carrier;
    if (s.tests !== undefined) data.tests = s.tests;
    b.node({ id, kind: 'statement', label: s.summary, data });
    for (const src of s.sources ?? []) {
      const line = LINE_SOURCE.exec(src);
      if (line) {
        const n = Number(line[2]);
        const fileLines = lines.get(line[1]!);
        if (!fileLines || n > fileLines.length) throw new Error(`anchors.source: ${s.id} source ${src} points at no line`);
        // the deepest section holding line n is the last heading at or before it
        const section = (sections.get(line[1]!) ?? []).filter((x) => x.line <= n).at(-1);
        if (!section) throw new Error(`anchors.source: ${s.id} source ${src} is in no section`);
        b.edge(id, section.id, 'in');
        continue;
      }
      const schema = SCHEMA_SOURCE.exec(src);
      const [, base, pointer] = schema ?? [];
      const target = !schema ? undefined : pointer === '' ? `spec:resource:${base}` : [`spec:field:${base}#${pointer}`, `spec:def:${base}#${pointer}`].find((t) => b.has(t));
      if (!target || !b.has(target)) throw new Error(`anchors.source: ${s.id} source ${src} points at no field or def`);
      b.edge(id, target, 'constrains');
    }
    if (s.deviation !== undefined) {
      const from = `spec:deviation:${s.deviation}`;
      if (!b.has(from)) throw new Error(`anchors.source: ${s.id} deviation ${s.deviation} is not in ${deviationsName}`);
      b.edge(from, id, 'deviates');
    }
  }

  addLinks(b, opts.linksFile, (file) => lines.get(file), (file) => (sections.get(file) ?? []).map((s) => s.line));

  const pinFile = path.join(opts.vendorDir, 'PINNED.yaml');
  const pinned: unknown = fs.existsSync(pinFile) ? YAML.parse(readText(pinFile)) : undefined;
  return b.graph(isObject(pinned) && typeof pinned.commit === 'string' ? pinned.commit : undefined);
}
