// The anchors check: rebuilds both graphs from the current sources and reports what keeps them from being true.
//   anchors.drift              a regenerated graph differs from the committed file (or the file is missing)
//   anchors.carrier-missing    a statement's carrier id resolves to no module or package
//   anchors.carrier-ambiguous  a carrier id matches more than one module
//   anchors.untagged           a module under packages/*/src, tools/ or infra/ that carries no statement itself has no tag
//   anchors.tag                a malformed `@anchor` line, a tag without a reason, or an unknown deviation id
//   anchors.source             a statement source points at nothing, or a spec node's source file is missing
//   anchors.test               a statement's test id names a test file that does not exist, or no file at all
//   anchors.carried-untested   (warning) a carried statement has no proves edge
//   anchors.aws-untagged       a resource of a synthesized CDK template has no `glass-factory:anchor` metadata (or a blank one)
//   anchors.aws-not-carried    (warning) a CDK anchor names a statement that is not carried (name its deviation instead)
//   anchors.cdk-out            the repo has a CDK app but its synth (synth.ts) failed or left no readable cloud assembly
// The AWS resources come from a fresh synth of the example deployment into .glass/anchors-cdk.out when the caller
// passes one (`gf anchors build` and `check` do), and otherwise from the committed runtime graph, so tests and the
// other subcommands need no synth.
// A CDK anchor that is malformed or names an id statements.yaml or DEVIATIONS.md lacks is anchors.tag, like a module's.
// Anything a builder throws becomes a finding under the rule its message starts with (`anchors.link: …`), so a
// broken source never crashes the command; a graph that cannot be rebuilt is not compared for drift.
// @anchor support: the CI drift check that keeps the committed graphs true to the spec and the code
import fs from 'node:fs';
import path from 'node:path';
import type { Finding } from '@glass-factory/tree';
import { loadDeviations } from '../conformance/deviations.ts';
import { loadStatements } from '../conformance/statements.ts';
import { serialize } from './graph.ts';
import type { Graph } from './graph.ts';
import { ANCHORS_CDK_OUT, AWS_ANCHOR, awsAnchorIds, awsFromGraph, buildRuntimeGraph, CDK_APP, readAnchorTags, readAwsResources } from './runtime-graph.ts';
import type { AwsResource, RuntimeGraph } from './runtime-graph.ts';
import { buildSpecGraph } from './spec-graph.ts';
import { synthesizeForAnchors } from './synth.ts';
import type { Synth } from './synth.ts';

export const ARCH_DIR = 'architecture';
/** The vendored spec, relative to the repo. Spec graph `source.file` values are relative to it. */
export const SPEC_DIR = 'vendor/open-factory-spec';
export const STATEMENTS = 'conformance/statements.yaml';
export const DEVIATIONS = 'DEVIATIONS.md';
export const LINKS = `${ARCH_DIR}/spec-links.yaml`;
export const GRAPH_FILES = { spec: `${ARCH_DIR}/spec.graph.json`, runtime: `${ARCH_DIR}/runtime.graph.json` } as const;
export const REMEDY = 'run `npm run gf -- anchors build` and commit the result';
const SPEC = 'design §8.2';

const abs = (repo: string, rel: string): string => path.join(repo, ...rel.split('/'));
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const finding = (rule: string, file: string, message: string, extra: { path?: string; level?: Finding['level'] } = {}): Finding => ({
  rule,
  file,
  ...(extra.path !== undefined && { path: extra.path }),
  message,
  spec: SPEC,
  level: extra.level ?? 'error',
});

/** The file a spec graph node's source names, relative to the repo: deviations live in the repo, the rest in the spec. */
export function specSourcePath(node: { kind: string; source?: { file: string } }): string | undefined {
  if (!node.source) return undefined;
  return node.kind === 'deviation' ? node.source.file : `${SPEC_DIR}/${node.source.file}`;
}

/** An error a builder threw, as a finding under the rule its message names (`anchors.build` when it names none). */
function builderFinding(e: unknown, fallbackFile: string): Finding {
  const text = e instanceof Error ? e.message : String(e);
  const m = /^(anchors\.[\w-]+): ([\s\S]*)$/.exec(text);
  const rule = m?.[1] ?? 'anchors.build';
  const file = rule === 'anchors.link' ? LINKS : rule === 'anchors.schema' ? `${SPEC_DIR}/schemas` : rule === 'anchors.cdk-out' ? ANCHORS_CDK_OUT : fallbackFile;
  return finding(rule, file, m?.[2] ?? text);
}

export interface BuiltGraphs {
  /** Undefined when the spec graph could not be built; `findings` then says why. */
  spec?: Graph;
  runtime?: RuntimeGraph;
  findings: Finding[];
}

export interface GraphOptions {
  /**
   * Where the runtime graph's AWS resources come from: a fresh synth (`gf anchors build` and `check`), or, without
   * one, the committed runtime graph's own (none when it is missing or unreadable). A repo without a CDK app has none.
   */
  synth?: Synth;
}

/** The AWS resources of the committed runtime graph, or none. */
function committedAws(repo: string): AwsResource[] {
  try {
    return awsFromGraph(JSON.parse(fs.readFileSync(abs(repo, GRAPH_FILES.runtime), 'utf8').replace(/^\uFEFF/, '')) as Graph);
  } catch {
    return [];
  }
}

/** Build both graphs from the repo's sources, turning anything a builder throws into a finding. */
export function buildGraphs(repo: string, opts: GraphOptions = {}): BuiltGraphs {
  const findings: Finding[] = [];
  let spec: Graph | undefined;
  let runtime: RuntimeGraph | undefined;
  try {
    spec = buildSpecGraph({
      vendorDir: abs(repo, SPEC_DIR),
      statementsFile: abs(repo, STATEMENTS),
      deviationsFile: abs(repo, DEVIATIONS),
      linksFile: abs(repo, LINKS),
    });
  } catch (e) {
    findings.push(builderFinding(e, STATEMENTS));
  }
  try {
    let aws: AwsResource[] = [];
    if (fs.existsSync(abs(repo, CDK_APP))) {
      aws = opts.synth === undefined ? committedAws(repo) : readAwsResources(synthesizeForAnchors(repo, opts.synth), ANCHORS_CDK_OUT);
    }
    runtime = buildRuntimeGraph({ repo, statementsFile: abs(repo, STATEMENTS), aws });
  } catch (e) {
    findings.push(builderFinding(e, STATEMENTS));
  }
  return { ...(spec && { spec }), ...(runtime && { runtime }), findings };
}

/** Every rule in the table above, over the repo at `opts.repo`. */
export function checkAnchors(opts: { repo: string } & GraphOptions): Finding[] {
  const { repo } = opts;
  const { spec, runtime, findings } = buildGraphs(repo, opts.synth === undefined ? {} : { synth: opts.synth });

  // drift: only a graph that was rebuilt can be compared
  const drift: Finding[] = [];
  for (const [graph, file] of [[spec, GRAPH_FILES.spec], [runtime?.graph, GRAPH_FILES.runtime]] as const) {
    if (!graph) continue;
    const p = abs(repo, file);
    if (!fs.existsSync(p)) drift.push(finding('anchors.drift', file, `${file} is missing; ${REMEDY}`));
    else if (fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') !== serialize(graph)) {
      drift.push(finding('anchors.drift', file, `${file} differs from the graph built from the current sources; ${REMEDY}`));
    }
  }
  findings.push(...drift.sort((a, b) => cmp(a.file, b.file)));

  // spec node sources resolve against the vendored spec (deviations against the repo)
  for (const n of spec?.nodes ?? []) {
    const file = specSourcePath(n);
    if (file !== undefined && !fs.existsSync(abs(repo, file))) findings.push(finding('anchors.source', file, `${n.id} names source ${file}, which does not exist`));
  }

  if (runtime) {
    const { graph, tags, unresolved, unresolvedTests } = runtime;
    for (const u of unresolved) {
      findings.push(
        u.reason === 'ambiguous'
          ? finding('anchors.carrier-ambiguous', STATEMENTS, `${u.statement} carrier "${u.id}" matches more than one module: ${u.matches.join(', ')}`, { path: u.statement })
          : finding('anchors.carrier-missing', STATEMENTS, `${u.statement} carrier "${u.id}" resolves to no module or package`, { path: u.statement }),
      );
    }

    // tests: a named test file must exist, and a test id must name a file or a check
    const proves = graph.edges.filter((e) => e.kind === 'proves');
    for (const n of graph.nodes) {
      if (n.kind !== 'test' || fs.existsSync(abs(repo, n.label))) continue;
      const by = proves.filter((e) => e.from === n.id).map((e) => e.to.replace(/^spec:statement:/, ''));
      findings.push(finding('anchors.test', STATEMENTS, `${by.join(', ')} names test file ${n.label}, which does not exist`, { path: by[0] }));
    }
    for (const t of unresolvedTests) {
      findings.push(finding('anchors.test', STATEMENTS, `${t.statement} test id "${t.id}" names no test file and no check`, { path: t.statement }));
    }

    // tags: every module's @anchor lines are well formed and name deviations the log has
    const deviations = new Set(loadDeviations(abs(repo, DEVIATIONS)).map((d) => d.id));
    const modules = graph.nodes.filter((n) => n.kind === 'module').map((n) => n.label);
    const tagged = new Set(tags.map((t) => t.module));
    for (const m of modules) {
      for (const bad of readAnchorTags(fs.readFileSync(abs(repo, m), 'utf8')).malformed) {
        tagged.add(m);
        const body = bad.text.replace(/^\s*(?:\/\*+|\/\/\/?|\*)?\s*/, '');
        const message = /^\/\*|^\s*\*|^\/\/\//.test(bad.text)
          ? `@anchor tag in a block or /// comment: ${bad.text.trim()}; write it as a // line comment`
          : /^@anchor\s+(?:support|deviation)\b[^:]*:?\s*$/.test(body)
            ? `@anchor tag has no reason: ${bad.text.trim()}`
            : `malformed @anchor tag: ${bad.text.trim()}; write "// @anchor support: <reason>" or "// @anchor deviation D-n: <reason>"`;
        findings.push(finding('anchors.tag', m, message, { path: `line ${bad.line}` }));
      }
    }
    for (const t of tags) {
      const unknown = [...new Set(t.ids)].filter((id) => !deviations.has(id));
      if (unknown.length) findings.push(finding('anchors.tag', t.module, `@anchor tag names ${unknown.join(', ')}, not an entry of ${DEVIATIONS}`, { path: `line ${t.line}` }));
    }

    // untagged: every module (packages/*/src, tools/ and infra/, tests and fixtures aside) that carries no statement itself
    // needs a tag that says why it exists; a package named as a carrier does not exempt its modules
    const carriers = new Set(graph.edges.filter((e) => e.kind === 'carries').map((e) => e.from));
    for (const m of modules) {
      if (carriers.has(`rt:module:${m}`) || tagged.has(m)) continue;
      findings.push(
        finding('anchors.untagged', m, 'no statement names this module as its carrier, and it has no tag; add "// @anchor support: <reason>" or "// @anchor deviation D-n: <reason>" to its leading comment'),
      );
    }

    // carried statements without a proves edge (gf statements already errors on this)
    const proven = new Set(proves.map((e) => e.to));
    let statements: ReturnType<typeof loadStatements> = [];
    try {
      statements = loadStatements(abs(repo, STATEMENTS));
    } catch {
      // the runtime graph read the same file, so this cannot fail here; keep the check total anyway
    }

    // AWS resources: every one anchored, to `support` or to ids the statements and the deviations log have
    const statusOf = new Map(statements.filter((s) => s !== null && typeof s === 'object').map((s) => [String(s.id), String(s.status)] as const));
    for (const r of runtime.aws) {
      const where = `${r.stack}/${r.logicalId} (${r.type})`;
      if (r.anchor === undefined || r.anchor.trim() === '') {
        findings.push(finding('anchors.aws-untagged', r.file, `${where} has no ${AWS_ANCHOR} metadata; call anchor() on it or a scope in infra/lib, then synth again`, { path: r.logicalId }));
        continue;
      }
      const ids = awsAnchorIds(r.anchor);
      if (ids === null) {
        findings.push(finding('anchors.tag', r.file, `${where} has ${AWS_ANCHOR} "${r.anchor}"; write "support" or statement and deviation ids separated by spaces`, { path: r.logicalId }));
        continue;
      }
      const unknown = [...new Set(ids)].filter((id) => (id.startsWith('S-') ? !statusOf.has(id) : !deviations.has(id)));
      if (unknown.length) {
        findings.push(finding('anchors.tag', r.file, `${where} has ${AWS_ANCHOR} naming ${unknown.join(', ')}, not in ${STATEMENTS} or ${DEVIATIONS}`, { path: r.logicalId }));
      }
      // A resource carries only a carried statement; for one this runtime limits or differs on, it names the deviation.
      const uncarried = [...new Set(ids)].filter((id) => id.startsWith('S-') && statusOf.has(id) && statusOf.get(id) !== 'carried');
      if (uncarried.length) {
        const list = uncarried.map((id) => `${id} (${statusOf.get(id)})`).join(', ');
        findings.push(finding('anchors.aws-not-carried', r.file, `${where} has ${AWS_ANCHOR} carrying ${list}, not carried; name its DEVIATIONS.md entry instead`, { path: r.logicalId, level: 'warning' }));
      }
    }
    for (const st of statements) {
      if (st?.status === 'carried' && !proven.has(`spec:statement:${st.id}`)) {
        findings.push(finding('anchors.carried-untested', STATEMENTS, `${st.id} is carried but no test or check proves it`, { path: st.id, level: 'warning' }));
      }
    }
  }
  return findings;
}
