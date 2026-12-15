import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadTree } from '@glass-factory/tree';
import type { RunEvent } from '@glass-factory/runtime';
import { COMPONENT_NODES, RELATED, resolveSpecRef, teachingFor } from '../src/index.ts';
import type { GraphLike } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..');
const spec = JSON.parse(readFileSync(path.join(ROOT, 'architecture', 'spec.graph.json'), 'utf8')) as GraphLike;
const runtime = JSON.parse(readFileSync(path.join(ROOT, 'architecture', 'runtime.graph.json'), 'utf8')) as GraphLike;
const events: RunEvent[] = readFileSync(path.join(here, 'fixtures', 'gate-demo.events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l) as RunEvent);
const tree = loadTree(path.join(ROOT, 'examples', 'trees', 'gate-demo'));
const opened = events.find((e) => e.kind === 'gate.opened')!;

/** Every non-test .ts file under packages/<pkg>/src, with its text. */
function sources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) {
        out.push({ file: path.relative(ROOT, p).split(path.sep).join('/'), text: readFileSync(p, 'utf8') });
      }
    }
  };
  for (const pkg of readdirSync(path.join(ROOT, 'packages'))) {
    const src = path.join(ROOT, 'packages', pkg, 'src');
    try {
      walk(src);
    } catch {
      // A package without src/.
    }
  }
  return out;
}

describe('teaching resolver', () => {
  it('resolves every spec reference the runtime emits', () => {
    const REF = /^(SPEC\.md §[\d.]+|DEVIATIONS\.md [DL]-\d+|docs\/[\w.-]+\.md#[\w-]+)$/;
    const found = new Map<string, string>();
    for (const { file, text } of sources()) {
      for (const m of text.matchAll(/(['"`])((?:(?!\1)[^\\\n])*)\1/g)) if (REF.test(m[2]!)) found.set(m[2]!, file);
    }
    expect(found.size).toBeGreaterThan(5);
    const unresolved = [...found].filter(([ref]) => resolveSpecRef(ref, spec) === null).map(([ref, file]) => `${ref} (${file})`);
    expect(unresolved, `unresolved spec references: ${unresolved.join(', ')}`).toEqual([]);
    expect(resolveSpecRef('SPEC.md §5.3', spec)).toEqual({ node: 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint', label: '5.3 Blueprint (factory.yaml → blueprint)' });
    expect(resolveSpecRef('SPEC.md §2', spec)?.node).toBe('spec:section:SPEC.md#2-directory-layout--identity');
    expect(resolveSpecRef('DEVIATIONS.md D-1', spec)?.node).toBe('spec:deviation:D-1');
    expect(resolveSpecRef('docs/blueprints.md#overview', spec)?.node).toBe('spec:section:docs/blueprints.md#overview');
    expect(resolveSpecRef('SPEC.md §9.9', spec)).toBeNull();
    expect(resolveSpecRef('DEVIATIONS.md D-999', spec)).toBeNull();
    expect(resolveSpecRef('somewhere else', spec)).toBeNull();
  });

  it('maps every component the runtime emits', () => {
    const names = new Map<string, string>();
    for (const { file, text } of sources()) {
      for (const m of text.matchAll(/component: '([^']+)'/g)) if (m[1] !== 'x') names.set(m[1]!, file);
      // foreman-tools.ts passes the component to its event helper: event('<kind>', '<component>', …).
      for (const m of text.matchAll(/\bevent\('[\w.]+', '([\w.-]+)'/g)) names.set(m[1]!, file);
    }
    expect([...names.keys()]).toEqual(expect.arrayContaining(['engine', 'carrier', 'gates', 'harness', 'hooks.tap', 'foreman-tools']));
    const missing = [...names].filter(([n]) => !COMPONENT_NODES[n]).map(([n, f]) => `${n} (${f})`);
    expect(missing, `components without COMPONENT_NODES: ${missing.join(', ')}`).toEqual([]);
    const ids = new Set(runtime.nodes.map((n) => n.id));
    const rotten = Object.entries(COMPONENT_NODES).flatMap(([n, nodes]) => nodes.filter((id) => !ids.has(id)).map((id) => `${n}: ${id}`));
    expect(rotten, `component nodes missing from the runtime graph: ${rotten.join(', ')}`).toEqual([]);
    for (const nodes of Object.values(COMPONENT_NODES)) expect(nodes.length).toBeGreaterThan(0);
  });

  it('teachingFor gives spec, tree and component for a gate.opened event', () => {
    const t = teachingFor(opened, { spec, runtime, tree });
    expect(t.cited).toEqual([{ ref: 'SPEC.md §5.3', node: 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint', label: '5.3 Blueprint (factory.yaml → blueprint)' }]);
    expect(t.related?.statement?.id).toBe('S-078');
    expect(t.related?.symbol).toEqual({ node: 'rt:symbol:packages/runtime/src/carrier/carrier.ts#Carrier', label: 'Carrier.validateGateOpen in carrier.ts' });
    expect(t.tree?.file).toBe('factory.yaml');
    expect(t.component).toEqual({ name: 'carrier', nodes: [{ id: 'rt:module:packages/runtime/src/carrier/carrier.ts', label: 'packages/runtime/src/carrier/carrier.ts' }] });
  });

  it('cited holds only what the event carries', () => {
    expect(RELATED['gate.opened']).toBeDefined();
    const t = teachingFor(opened, { spec, runtime });
    expect(t.cited).toHaveLength(1);
    expect(t.cited.map((c) => c.ref)).not.toContain(RELATED['gate.opened']!.statement);
    expect(t.cited.map((c) => c.node)).not.toContain(`spec:statement:${RELATED['gate.opened']!.statement}`);
    // An unresolvable reference is still cited, with no node.
    const odd = teachingFor({ ...opened, spec: ['SPEC.md §9.9'] }, { spec, runtime });
    expect(odd.cited).toEqual([{ ref: 'SPEC.md §9.9', node: null, label: 'SPEC.md §9.9' }]);
    // A kind with no RELATED entry relates to nothing; the tree is null without a tree or a reference.
    const settled = teachingFor(events.find((e) => e.kind === 'cost.settled')!, { spec, runtime });
    expect(settled.related).toBeNull();
    expect(settled.tree).toBeNull();
  });

  it('a refusal by run.not-running relates to S-079 and the method in engine.ts', () => {
    const refused = events.find((e) => e.kind === 'move.rejected' && e.payload.rule === 'run.not-running')!;
    const t = teachingFor(refused, { spec, runtime, tree });
    expect(t.related?.statement?.id).toBe('S-079');
    expect(t.related?.symbol).toEqual({ node: 'rt:module:packages/runtime/src/engine.ts', label: 'Run.call in engine.ts' });
    expect(t.component.name).toBe('engine');
  });

  it('an event without a tree reference is located and says so', () => {
    expect(opened.treeRef).toBeNull();
    const text = readFileSync(path.join(tree.root, 'factory.yaml'), 'utf8').split(/\r?\n/);
    const approval = text.findIndex((l) => l.trim() === 'approval:');
    const promptLine = text.findIndex((l, i) => i > approval && l.trim().startsWith('prompt:')) + 1;
    expect(teachingFor(opened, { spec, runtime, tree }).tree).toEqual({ file: 'factory.yaml', lines: [promptLine, promptLine], located: 'derived', from: 'gate key' });

    const route = events.find((e) => e.kind === 'transition.validated' && e.payload.stage === 'draft')!;
    const edge = text.findIndex((l) => l.trim() === '- stage: ship') + 1;
    expect(teachingFor(route, { spec, runtime, tree }).tree).toEqual({ file: 'factory.yaml', lines: [edge, edge], located: 'derived', from: 'edge' });

    const inline = events.find((e) => e.kind === 'stage.inline' && e.stage === 'ship')!;
    const ship = text.findIndex((l) => l.trim() === 'ship:') + 1;
    expect(teachingFor(inline, { spec, runtime, tree }).tree).toEqual({ file: 'factory.yaml', lines: [ship, ship], located: 'derived', from: 'stage key' });

    // The event's own reference wins, and says so.
    const matched = events.find((e) => e.kind === 'automation.matched')!;
    expect(teachingFor(matched, { spec, runtime, tree }).tree).toEqual({ file: 'automations/review/automation.md', located: 'event' });
    const started = events.find((e) => e.kind === 'run.started')!;
    expect(teachingFor(started, { spec, runtime, tree }).tree).toEqual({ file: 'automations/review/automation.md', located: 'derived', from: 'automation name' });
  });
});
