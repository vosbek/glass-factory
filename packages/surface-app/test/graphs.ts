// The committed anchor graphs and the /api/architecture payload built from them as tools/surface/architecture.ts
// builds it (the anchors view aside), so the Architecture tab's tests run on the real graphs, read once per worker.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GraphLike } from '@glass-factory/surface/browser';
import { COMPONENT_NODES } from '@glass-factory/surface';
import YAML from 'yaml';
import type { ArchitectureData } from '../src/state.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const json = <T>(file: string): T => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8')) as T;

export const SPEC = json<GraphLike & { pin: string }>('architecture/spec.graph.json');
export const RUNTIME = json<GraphLike>('architecture/runtime.graph.json');
export const GRAPHS = { spec: SPEC, runtime: RUNTIME };

const STATUSES = ['carried', 'planned', 'limit', 'gap-fill', 'extension', 'deviation'] as const;

/** GET /api/architecture, as the server sends it. Each call is a fresh copy. */
export function architecturePayload(): ArchitectureData {
  const register = YAML.parse(readFileSync(path.join(ROOT, 'conformance/statements.yaml'), 'utf8')) as { id: string; section?: unknown }[];
  const sections: Record<string, string> = {};
  for (const s of register) if (s.section !== undefined && s.section !== null) sections[s.id] = String(s.section);
  const scorecard = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<string, number>;
  for (const n of SPEC.nodes) if (n.kind === 'statement' && typeof n.data?.status === 'string') scorecard[n.data.status] = (scorecard[n.data.status] ?? 0) + 1;
  const deviations = SPEC.nodes
    .filter((n) => n.kind === 'deviation')
    .map((n) => ({ id: n.id.split(':').pop()!, label: n.label, class: (n.data?.class as string[]) ?? [], status: String(n.data?.status ?? '') }));
  return structuredClone({
    view: { keys: {} },
    spec: SPEC,
    runtime: RUNTIME,
    sections,
    scorecard,
    deviations,
    componentNodes: COMPONENT_NODES,
    commits: { runtime: 'f'.repeat(40), spec: SPEC.pin },
    testLines: { 'S-079': { 'packages/runtime/test/engine.test.ts': 412 } },
  }) as unknown as ArchitectureData;
}
