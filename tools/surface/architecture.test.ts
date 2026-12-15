import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import type { Graph } from '../anchors/graph.ts';
import { architectureData } from './architecture.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (file: string): Graph => JSON.parse(readFileSync(path.join(ROOT, 'architecture', file), 'utf8')) as Graph;
const data = architectureData(ROOT);
const statements = load('spec.graph.json').nodes.filter((n) => n.kind === 'statement');

describe('architectureData', () => {
  it('scorecard counts equal the statement nodes by status', () => {
    const counts: Record<string, number> = { carried: 0, planned: 0, limit: 0, 'gap-fill': 0, extension: 0, deviation: 0 };
    for (const n of statements) counts[String(n.data?.status)] = (counts[String(n.data?.status)] ?? 0) + 1;
    expect(data.scorecard).toEqual(counts);
    expect(Object.values(data.scorecard).reduce((a, b) => a + b, 0)).toBe(statements.length);
  });

  it('every componentNodes id exists in the runtime graph', () => {
    const ids = new Set(data.runtime.nodes.map((n) => n.id));
    const all = Object.values(data.componentNodes).flat();
    expect(all.length).toBeGreaterThan(0);
    for (const id of all) expect(ids, id).toContain(id);
  });

  it('sections has an entry for every statement node, as the register records it', () => {
    const register = YAML.parse(readFileSync(path.join(ROOT, 'conformance', 'statements.yaml'), 'utf8')) as { id: string; section: unknown }[];
    for (const n of statements) {
      const id = n.id.split(':').pop()!;
      expect(data.sections[id], id).toBe(String(register.find((s) => s.id === id)!.section));
    }
  });

  it('lists every deviation with its class and status, and the build commits', () => {
    const devs = load('spec.graph.json').nodes.filter((n) => n.kind === 'deviation');
    expect(data.deviations).toHaveLength(devs.length);
    expect(data.deviations.find((d) => d.id === 'D-1')).toEqual({ id: 'D-1', label: devs.find((d) => d.id === 'spec:deviation:D-1')!.label, class: ['extension', 'gap-fill'], status: 'approved' });
    expect(data.commits.spec).toBe(load('spec.graph.json').pin);
    expect(data.commits.runtime).toMatch(/^[0-9a-f]{40}$/);
    expect(data.view.keys['spec:statement:S-013']).toBe('S-013');
  });
});
