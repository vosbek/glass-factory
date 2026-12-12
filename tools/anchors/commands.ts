// `gf anchors`: build the two graphs, check them, look one node up, and list what later plans must carry.
//   gf anchors build                    write architecture/spec.graph.json and architecture/runtime.graph.json
//   gf anchors check [--strict]         every anchors rule (check.ts); --strict fails on warnings too
// build and check synthesize the example deployment into .glass/anchors-cdk.out for the AWS resources (synth.ts);
// show, gaps and html take them from the committed runtime graph.
//   gf anchors show <id>                a node and its edges; S-013, D-5 or a repo path stand for their node ids
//   gf anchors gaps [--milestone <n>]   planned statements by milestone (or one), then every logged difference
//   gf anchors html --out <file>        the side-by-side page of the spec and our architecture, from the committed graphs
// @anchor support: the gf command over the anchors graphs, run in CI and by each plan's author
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Finding } from '@glass-factory/tree';
import { register } from '../gf.ts';
import { loadStatements } from '../conformance/statements.ts';
import { buildGraphs, checkAnchors, GRAPH_FILES, specSourcePath, STATEMENTS } from './check.ts';
import { serialize } from './graph.ts';
import type { Graph, GraphNode } from './graph.ts';
import { renderAnchorsHtml } from './html.ts';
import type { PageTag } from './html.ts';
import { readAnchorTags } from './runtime-graph.ts';
import { cdkSynth } from './synth.ts';
import type { Synth } from './synth.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const USAGE = 'usage: gf anchors build | check [--strict] | show <id> | gaps [--milestone <n>] | html --out <file>\n';
const DIFFERENCES = ['limit', 'gap-fill', 'extension', 'deviation'] as const;

export interface AnchorsIo {
  repo?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The synth build and check run (default: the CDK app with the example config, `cdkSynth`). */
  synth?: Synth;
}

class UsageError extends Error {}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const formatFinding = (f: Finding): string => `${f.level} ${f.rule} ${f.file}${f.path !== undefined ? `[${f.path}]` : ''}: ${f.message}\n`;

/** Run `gf anchors <sub> ...`; resolves to the exit code. */
export async function runAnchors(args: string[], io: AnchorsIo = {}): Promise<number> {
  const repo = io.repo ?? REPO;
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  const err = io.err ?? ((s: string) => void process.stderr.write(s));
  const [sub, ...rest] = args;
  try {
    switch (sub) {
      case 'build':
        parseArgs({ args: rest, options: {} });
        return build(repo, io.synth ?? cdkSynth, out);
      case 'check': {
        const { values } = parseArgs({ args: rest, options: { strict: { type: 'boolean', default: false } } });
        return check(repo, io.synth ?? cdkSynth, values.strict ?? false, out);
      }
      case 'show': {
        const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
        if (positionals.length !== 1) throw new UsageError('show takes one id');
        return show(repo, positionals[0]!, out, err);
      }
      case 'gaps': {
        const { values } = parseArgs({ args: rest, options: { milestone: { type: 'string' } } });
        const m = values.milestone;
        if (m !== undefined && !/^[1-9]$/.test(m)) throw new UsageError(`--milestone takes a milestone from 1 to 9, not ${m}`);
        return gaps(repo, m === undefined ? undefined : Number(m), out, err);
      }
      case 'html': {
        const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } } });
        if (values.out === undefined || values.out === '') throw new UsageError('html takes --out <file>');
        return html(repo, values.out, out, err);
      }
      default:
        throw new UsageError(sub === undefined ? 'no subcommand' : `unknown subcommand: ${sub}`);
    }
  } catch (e) {
    if (!(e instanceof UsageError) && !(e instanceof TypeError && 'code' in e && String(e.code).startsWith('ERR_PARSE_ARGS'))) throw e;
    err(`${e.message}\n${USAGE}`);
    return 2;
  }
}

function build(repo: string, synth: Synth, out: (s: string) => void): number {
  const { spec, runtime, findings } = buildGraphs(repo, { synth });
  if (!spec || !runtime) {
    for (const f of findings) out(formatFinding(f));
    out('no graph written\n');
    return 1;
  }
  for (const [graph, file] of [[spec, GRAPH_FILES.spec], [runtime.graph, GRAPH_FILES.runtime]] as const) {
    const p = path.join(repo, ...file.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, serialize(graph));
    out(`wrote ${file} (${graph.nodes.length} nodes, ${graph.edges.length} edges)\n`);
  }
  return 0;
}

function check(repo: string, synth: Synth, strict: boolean, out: (s: string) => void): number {
  const findings = checkAnchors({ repo, synth });
  for (const f of findings) out(formatFinding(f));
  const errors = findings.filter((f) => f.level === 'error').length;
  const warnings = findings.length - errors;
  out(`${errors} errors, ${warnings} warnings${strict ? ' (strict)' : ''}\n`);
  return errors || (strict && warnings) ? 1 : 0;
}

/** Both graphs, or the findings that kept one from building. */
function graphs(repo: string, err: (s: string) => void): Graph[] | undefined {
  const { spec, runtime, findings } = buildGraphs(repo);
  if (spec && runtime) return [spec, runtime.graph];
  for (const f of findings) err(formatFinding(f));
  return undefined;
}

function show(repo: string, query: string, out: (s: string) => void, err: (s: string) => void): number {
  const gs = graphs(repo, err);
  if (!gs) return 1;
  const nodes = new Map<string, GraphNode>(gs.flatMap((g) => g.nodes.map((n) => [n.id, n] as const)));
  const p = query.replace(/\\/g, '/').replace(/^\.\//, '');
  const id = [query, `spec:statement:${query}`, `spec:deviation:${query}`, `rt:module:${p}`, `rt:test:${p}`, `rt:package:${query}`].find((c) => nodes.has(c));
  if (id === undefined) {
    err(`unknown anchor id: ${query} (give a node id, a statement or deviation id such as S-013 or D-5, or a repo path)\n`);
    return 2;
  }
  const n = nodes.get(id)!;
  out(`${n.id} (${n.kind}) ${n.label}\n`);
  if (n.source) {
    const file = n.id.startsWith('spec:') ? specSourcePath(n)! : n.source.file;
    out(`  source: ${file}${n.source.line !== undefined ? `:${n.source.line}` : ''}${n.source.pointer !== undefined ? `#${n.source.pointer}` : ''}\n`);
  }
  if (n.data) out(`  data: ${JSON.stringify(n.data)}\n`);
  const edges = gs.flatMap((g) => g.edges);
  for (const [heading, list, other] of [
    ['out', edges.filter((e) => e.from === id), (e: (typeof edges)[number]) => e.to],
    ['in', edges.filter((e) => e.to === id), (e: (typeof edges)[number]) => e.from],
  ] as const) {
    out(`${heading}:\n`);
    const lines = list
      .map((e) => ({ kind: e.kind, id: other(e), label: e.label ?? nodes.get(other(e))?.label }))
      .sort((a, b) => cmp(a.kind, b.kind) || cmp(a.id, b.id));
    for (const l of lines) out(`  ${l.kind} ${l.id}${l.label !== undefined ? ` (${l.label})` : ''}\n`);
    if (lines.length === 0) out('  (none)\n');
  }
  return 0;
}

function gaps(repo: string, milestone: number | undefined, out: (s: string) => void, err: (s: string) => void): number {
  const statements = loadStatements(path.join(repo, ...STATEMENTS.split('/')));
  // The list names anchor nodes by id, so without the spec graph there is nothing true to print.
  const { spec, findings } = buildGraphs(repo);
  if (!spec) {
    for (const f of findings) err(formatFinding(f));
    err('gaps needs the spec graph; fix the findings above\n');
    return 1;
  }
  const nodes = new Map(spec.nodes.map((n) => [n.id, n] as const));
  /** Every section a statement sits in and every schema field or def it constrains: id, then label. */
  const where = (id: string): string => {
    const places = spec.edges.filter((e) => e.from === `spec:statement:${id}` && (e.kind === 'in' || e.kind === 'constrains'));
    return places.length ? places.map((e) => `${e.to} (${nodes.get(e.to)?.label ?? ''})`).join(', ') : '(no section or field)';
  };
  const line = (s: (typeof statements)[number]) => `${where(s.id)}  ${String(s.quote ?? '').split('\n')[0]}`;

  const planned = statements.filter((s) => s.status === 'planned' && (milestone === undefined || s.milestone === milestone));
  const byMilestone = new Map<number, typeof planned>();
  for (const s of planned) byMilestone.set(s.milestone ?? 0, [...(byMilestone.get(s.milestone ?? 0) ?? []), s]);
  out(milestone === undefined ? 'planned statements by milestone\n' : `planned statements for milestone ${milestone}\n`);
  for (const m of [...byMilestone.keys()].sort((a, b) => a - b)) {
    const list = byMilestone.get(m)!;
    out(`milestone ${m} (${list.length})\n`);
    for (const s of list) out(`  spec:statement:${s.id}  ${line(s)}\n`);
  }
  if (planned.length === 0) out('  (none)\n');

  // The differences have no milestone, so they always print in full.
  const differences = statements.filter((s) => (DIFFERENCES as readonly string[]).includes(s.status));
  out(`\nlimits, gap-fills, extensions and deviations (${differences.length})\n`);
  for (const s of differences) out(`  spec:statement:${s.id}  ${s.status}  ${s.deviation ? `spec:deviation:${s.deviation}` : '-'}  ${line(s)}\n`);
  if (differences.length === 0) out('  (none)\n');

  const count = (status: string) => statements.filter((s) => s.status === status).length;
  out(`\n${planned.length} planned${milestone === undefined ? '' : ` for milestone ${milestone}`}, ${DIFFERENCES.map((st) => `${count(st)} ${st}`).join(', ')}\n`);
  return 0;
}

/** The page from the committed graphs, with each module's `@anchor` tags read from its leading comment. */
function html(repo: string, file: string, out: (s: string) => void, err: (s: string) => void): number {
  const graphs: Graph[] = [];
  for (const rel of [GRAPH_FILES.spec, GRAPH_FILES.runtime]) {
    const p = path.join(repo, ...rel.split('/'));
    if (!fs.existsSync(p)) {
      err(`missing ${rel}: run \`npm run gf -- anchors build\` first\n`);
      return 1;
    }
    graphs.push(JSON.parse(fs.readFileSync(p, 'utf8')) as Graph);
  }
  const [spec, runtime] = graphs as [Graph, Graph];
  const tags: Record<string, PageTag[]> = {};
  for (const m of runtime.nodes.filter((n) => n.kind === 'module')) {
    const p = path.join(repo, ...(m.source?.file ?? m.label).split('/'));
    if (!fs.existsSync(p)) continue;
    const found = readAnchorTags(fs.readFileSync(p, 'utf8')).tags.map((t) => ({ kind: t.kind, ids: t.ids, reason: t.reason }));
    if (found.length > 0) tags[m.label] = found;
  }
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, renderAnchorsHtml(spec, runtime, { tags }));
  const count = (g: Graph, kind: string) => g.nodes.filter((n) => n.kind === kind).length;
  out(`wrote ${file} (${count(spec, 'statement')} statements, ${count(runtime, 'module')} modules)\n`);
  return 0;
}

register('anchors', (args) => runAnchors(args));
