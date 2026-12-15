import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GraphLike } from '@glass-factory/surface';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createCodeIndex } from './code-index.ts';
import { sourceSnapshot } from './sources.ts';

// The index type-checks every graph module once; under a full parallel run that takes a while.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (file: string): GraphLike => JSON.parse(readFileSync(path.join(ROOT, 'architecture', file), 'utf8')) as GraphLike;
const graphs = { spec: load('spec.graph.json'), runtime: load('runtime.graph.json') };
const snapshot = sourceSnapshot(ROOT, graphs, []);
const index = createCodeIndex(ROOT, graphs.runtime, snapshot);
afterAll(() => index.close());

const CARRIER = 'packages/runtime/src/carrier/carrier.ts';
const STORE = 'packages/runtime/src/store.ts';
/** The 1-based line of the first line of `file` that contains `needle`, at or after line `from`. */
const lineOf = (file: string, needle: string, from = 1): number => {
  const lines = snapshot.text(file)!.split('\n');
  return lines.findIndex((l, i) => i + 1 >= from && l.includes(needle)) + 1;
};

describe('createCodeIndex', () => {
  it('the index is built once', async () => {
    expect(index.builds).toBe(0);
    const [a, b] = await Promise.all([index(CARRIER), index(STORE)]);
    expect(a?.file).toBe(CARRIER);
    expect(b?.file).toBe(STORE);
    await index(CARRIER);
    expect(index.builds).toBe(1);
  });

  it('Carrier lists validateGateAnswer with its call to gateAlternatives', async () => {
    const detail = (await index(CARRIER))!;
    const carrier = detail.definitions.find((d) => d.key === 'Carrier')!;
    expect(carrier).toMatchObject({ kind: 'class', line: lineOf(CARRIER, 'export class Carrier') });
    const member = carrier.members.find((m) => m.key === 'validateGateAnswer')!;
    const at = lineOf(CARRIER, '  validateGateAnswer(');
    expect(member.line).toBe(at);
    expect(member.signature).toBe('validateGateAnswer(stage: string, gate: string, answer: string): Decision');
    expect(member.calls).toContainEqual({ file: CARRIER, definition: 'gateAlternatives', line: lineOf(CARRIER, 'gateAlternatives(', at) });
  });

  it('gateAlternatives is called by validateGateAnswer', async () => {
    const detail = (await index(CARRIER))!;
    const fn = detail.definitions.find((d) => d.key === 'gateAlternatives')!;
    expect(fn).toMatchObject({ kind: 'function', line: lineOf(CARRIER, 'export function gateAlternatives'), heritage: [] });
    expect(fn.doc).not.toBe('');
    // A function is its own single member, so its calls and callers sit where a method's do.
    expect(fn.members).toHaveLength(1);
    const self = fn.members[0]!;
    expect(self).toMatchObject({ key: 'gateAlternatives', signature: 'gateAlternatives(outputs: string): string[]' });
    const site = lineOf(CARRIER, 'gateAlternatives(', lineOf(CARRIER, '  validateGateAnswer('));
    expect(self.calledBy).toContainEqual({ file: CARRIER, definition: 'Carrier', member: 'validateGateAnswer', line: site });
  });

  it('MemoryRunStore implements RunStore', async () => {
    const detail = (await index(STORE))!;
    const memory = detail.definitions.find((d) => d.key === 'MemoryRunStore')!;
    expect(memory.kind).toBe('class');
    expect(memory.heritage).toEqual([{ relation: 'implements', to: { file: STORE, definition: 'RunStore', line: lineOf(STORE, 'export interface RunStore') } }]);
    const store = detail.definitions.find((d) => d.key === 'RunStore')!;
    expect(store.kind).toBe('interface');
    expect(store.members.map((m) => m.key)).toContain('save');
  });

  it('a file outside the graph returns null', async () => {
    for (const file of ['package.json', 'tools/surface/code-index.test.ts', '../x.ts', 'packages/runtime/test/carrier.test.ts', 'DEVIATIONS.md']) {
      expect(await index(file)).toBeNull();
    }
    expect(index.builds).toBeLessThanOrEqual(1);
  });
});
