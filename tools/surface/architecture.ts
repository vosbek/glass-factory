// The Architecture tab's data, computed once when the server starts: both committed graphs, the anchors view of them
// (rows, links and hash keys), each statement's section as the register records it (for `correspondence`), the
// conformance scorecard, the deviation log, the runtime modules behind each event component, and the build commits
// the server runs on (the same values `gf run` stamps on events, so a run's events can be told from this build's).
// @anchor support: the Architecture tab's graphs, anchors view, scorecard, deviations and build commits, read once at start
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { COMPONENT_NODES } from '@glass-factory/surface';
import YAML from 'yaml';
import type { Graph } from '../anchors/graph.ts';
import { anchorsView, STATUSES } from '../anchors/html.ts';
import type { AnchorsView } from '../anchors/html.ts';
import { localGit, PIN_PATH, RUNTIME_GRAPH, SPEC_GRAPH } from './versions.ts';
import type { Git } from './versions.ts';

export type Status = (typeof STATUSES)[number];

export interface ArchitectureData {
  view: AnchorsView;
  spec: Graph;
  runtime: Graph;
  /** Statement id (`S-079`) to its section as `conformance/statements.yaml` records it (`5.3`). */
  sections: Record<string, string>;
  scorecard: Record<Status, number>;
  deviations: { id: string; label: string; class: string[]; status: string }[];
  componentNodes: Record<string, string[]>;
  commits: { runtime: string; spec: string };
}

const readJson = <T>(repo: string, file: string): T => JSON.parse(readFileSync(path.join(repo, file), 'utf8')) as T;
const natural = (a: string, b: string): number => {
  const [, pa = a, na = '0'] = /^(.*?)(\d+)$/.exec(a) ?? [];
  const [, pb = b, nb = '0'] = /^(.*?)(\d+)$/.exec(b) ?? [];
  return pa < pb ? -1 : pa > pb ? 1 : Number(na) - Number(nb);
};

/** HEAD of `repo`, or `local` outside git; and the pinned spec commit, or `unknown`. As `gf run` stamps them. */
export function buildCommits(repo: string, git: Git = localGit(repo)): { runtime: string; spec: string } {
  let runtime = 'local';
  try {
    const head = git('rev-parse', 'HEAD').trim();
    if (/^[0-9a-f]{40}$/.test(head)) runtime = head;
  } catch {
    runtime = 'local';
  }
  let spec = 'unknown';
  try {
    const pin: unknown = YAML.parse(readFileSync(path.join(repo, PIN_PATH), 'utf8'));
    const c = pin !== null && typeof pin === 'object' ? (pin as Record<string, unknown>).commit : undefined;
    if (typeof c === 'string') spec = c;
  } catch {
    spec = 'unknown';
  }
  return { runtime, spec };
}

/** The Architecture tab's data for `repo`. Reads the committed graphs and the register; throws when they are missing. */
export function architectureData(repo: string, git?: Git): ArchitectureData {
  const spec = readJson<Graph>(repo, SPEC_GRAPH);
  const runtime = readJson<Graph>(repo, RUNTIME_GRAPH);
  const register: unknown = YAML.parse(readFileSync(path.join(repo, 'conformance', 'statements.yaml'), 'utf8'));
  const sections: Record<string, string> = {};
  for (const s of Array.isArray(register) ? register : []) {
    const r = s as { id?: unknown; section?: unknown };
    if (typeof r.id === 'string' && r.section !== undefined && r.section !== null) sections[r.id] = String(r.section);
  }
  const scorecard = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const n of spec.nodes) {
    const status = n.kind === 'statement' ? n.data?.status : undefined;
    if (typeof status === 'string' && Object.hasOwn(scorecard, status)) scorecard[status as Status]++;
  }
  const deviations = spec.nodes
    .filter((n) => n.kind === 'deviation')
    .map((n) => {
      const cls = n.data?.class;
      return {
        id: n.id.split(':').pop()!,
        label: n.label,
        class: Array.isArray(cls) ? cls.filter((c): c is string => typeof c === 'string') : [],
        status: typeof n.data?.status === 'string' ? n.data.status : '',
      };
    })
    .sort((a, b) => natural(a.id, b.id));
  return {
    view: anchorsView(spec, runtime),
    spec,
    runtime,
    sections,
    scorecard,
    deviations,
    componentNodes: structuredClone(COMPONENT_NODES),
    commits: buildCommits(repo, git),
  };
}
