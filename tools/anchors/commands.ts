// `gf anchors`: build the two graphs, check them, look one node up, and list what later plans must carry.
//   gf anchors build                    write architecture/spec.graph.json and architecture/runtime.graph.json
//   gf anchors check [--strict]         every anchors rule (check.ts); --strict fails on warnings too
//   gf anchors show <id>                a node and its edges; S-013, D-5 or a repo path stand for their node ids
//   gf anchors gaps [--milestone <n>]   planned statements by milestone, then the logged differences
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

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const USAGE = 'usage: gf anchors build | check [--strict] | show <id> | gaps [--milestone <n>]\n';
const DIFFERENCES = ['limit', 'gap-fill', 'extension', 'deviation'] as const;

export interface AnchorsIo {
  repo?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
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
        return build(repo, out);
      case 'check': {
        const { values } = parseArgs({ args: rest, options: { strict: { type: 'boolean', default: false } } });
        return check(repo, values.strict ?? false, out);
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
        return gaps(repo, m === undefined ? undefined : Number(m), out);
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

function build(repo: string, out: (s: string) => void): number {
  const { spec, runtime, findings } = buildGraphs(repo);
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

function check(repo: string, strict: boolean, out: (s: string) => void): number {
  const findings = checkAnchors({ repo });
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

function gaps(repo: string, milestone: number | undefined, out: (s: string) => void): number {
  const statements = loadStatements(path.join(repo, ...STATEMENTS.split('/')));
  const spec = buildGraphs(repo).spec;
  const nodes = new Map((spec?.nodes ?? []).map((n) => [n.id, n] as const));
  /** The section a statement sits in, or the schema field or def it constrains. */
  const where = (id: string, section: string): string => {
    const edges = (spec?.edges ?? []).filter((e) => e.from === `spec:statement:${id}`);
    const inSection = edges.find((e) => e.kind === 'in');
    if (inSection) return nodes.get(inSection.to)?.label ?? inSection.to;
    const field = edges.find((e) => e.kind === 'constrains');
    return field ? field.to.replace(/^spec:/, '') : `§${section}`;
  };
  const line = (s: (typeof statements)[number]) => `${where(s.id, String(s.section))}  ${String(s.quote ?? '').split('\n')[0]}`;

  const planned = statements.filter((s) => s.status === 'planned' && (milestone === undefined || s.milestone === milestone));
  const byMilestone = new Map<number, typeof planned>();
  for (const s of planned) byMilestone.set(s.milestone ?? 0, [...(byMilestone.get(s.milestone ?? 0) ?? []), s]);
  out(milestone === undefined ? 'planned statements by milestone\n' : `planned statements for milestone ${milestone}\n`);
  for (const m of [...byMilestone.keys()].sort((a, b) => a - b)) {
    const list = byMilestone.get(m)!;
    out(`milestone ${m} (${list.length})\n`);
    for (const s of list) out(`  ${s.id}  ${line(s)}\n`);
  }
  if (planned.length === 0) out('  (none)\n');

  const differences = statements.filter(
    (s) => (DIFFERENCES as readonly string[]).includes(s.status) && (milestone === undefined || s.milestone === milestone),
  );
  out(`\nlimits, gap-fills, extensions and deviations${milestone === undefined ? '' : ` for milestone ${milestone}`} (${differences.length})\n`);
  for (const s of differences) out(`  ${s.id}  ${s.status}  ${s.deviation ?? '-'}  ${line(s)}\n`);
  if (differences.length === 0) out('  (none)\n');

  const count = (status: string) => statements.filter((s) => s.status === status && (milestone === undefined || s.milestone === milestone)).length;
  out(`\n${['planned', ...DIFFERENCES].map((st) => `${count(st)} ${st}`).join(', ')}\n`);
  return 0;
}

register('anchors', (args) => runAnchors(args));
