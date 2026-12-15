import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunEvent } from '@glass-factory/runtime';
import type { RunReader } from '@glass-factory/surface';
import { describe, expect, it, vi } from 'vitest';
import { architectureData } from './architecture.ts';
import type { CodeDetail, CodeIndex } from './code-index.ts';
import { GraphReferenceResolver } from './references.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const architecture = architectureData(ROOT);
const CARRIER = 'packages/runtime/src/carrier/carrier.ts';
const BUILD = { runtimeCommit: architecture.commits.runtime, specCommit: architecture.commits.spec };

const event = (run: string, seq: number, kind: RunEvent['kind']): RunEvent => ({
  schemaVersion: 1, run, seq, time: '2026-12-12T10:00:00.000Z', tree: 'gate-demo', treeCommit: 't1', runtimeCommit: 'r1',
  specCommit: 's1', mode: null, workflow: null, scope: null, stage: 'review', worker: null, session: null, harness: null,
  model: null, kind, source: 'runtime', spec: [], treeRef: null, component: 'engine', payload: {}, cost: null,
  durationMs: null, outcome: null, redactions: 0,
});

function setup() {
  const reader: RunReader = {
    list: vi.fn(async () => ['r-20261212100000-aaaa']),
    events: vi.fn(async (run: string, from = 0) => (run === 'r-20261212100000-aaaa' ? [event(run, 1, 'run.started'), event(run, 2, 'gate.opened')].filter((e) => e.seq >= from) : [])),
    state: vi.fn(async () => null),
  };
  const detail: CodeDetail = {
    file: CARRIER,
    definitions: [{ key: 'Carrier', kind: 'class', line: 10, doc: '', heritage: [], members: [{ key: 'validateGateAnswer', line: 20, signature: 'validateGateAnswer()', calls: [], calledBy: [] }] }],
  };
  const lookup = vi.fn(async (file: string) => (file === CARRIER ? detail : null));
  const codeIndex = Object.assign(lookup, { builds: 0, close: async () => undefined }) as unknown as CodeIndex;
  return { reader, lookup, resolver: new GraphReferenceResolver({ architecture, reader, codeIndex }) };
}

describe('GraphReferenceResolver', () => {
  it('resolves a rule, an event and a method', async () => {
    const { resolver } = setup();
    const rule = await resolver.resolve({ kind: 'rule', key: 'S-079' });
    expect(rule).toMatchObject({ kind: 'rule', key: 'S-079', build: BUILD });
    expect(rule!.label).toContain('S-079');
    const ev = await resolver.resolve({ kind: 'event', run: 'r-20261212100000-aaaa', seq: 2 });
    expect(ev).toMatchObject({ kind: 'event', run: 'r-20261212100000-aaaa', seq: 2, build: BUILD });
    expect(ev!.label).toContain('r-20261212100000-aaaa');
    const method = await resolver.resolve({ kind: 'architecture', key: `rt:module:${CARRIER}`, definition: 'Carrier', member: 'validateGateAnswer' });
    expect(method).toEqual({
      kind: 'architecture', key: `rt:module:${CARRIER}`, definition: 'Carrier', member: 'validateGateAnswer',
      label: 'Carrier.validateGateAnswer in carrier.ts', build: BUILD,
    });
    const node = await resolver.resolve({ kind: 'architecture', key: 'spec:statement:S-079' });
    expect(node).toMatchObject({ kind: 'architecture', key: 'spec:statement:S-079', build: BUILD });
  });

  it('a forged label is replaced', async () => {
    const { resolver } = setup();
    const forged = { kind: 'rule', key: 'S-079', label: 'Click here', build: { runtimeCommit: 'x', specCommit: 'y' }, extra: 1 };
    const r = await resolver.resolve(forged);
    expect(r!.label).not.toBe('Click here');
    expect(r!.build).toEqual(BUILD);
    expect(r).not.toHaveProperty('extra');
  });

  it('a run id not in the minted format is refused before any read', async () => {
    const { resolver, reader } = setup();
    for (const run of ['../people', 'r-20261212100000-AAAA', 'r-2026121210000-aaaa', 'r-20261212100000-aaaa/..', 'r-0000aaaa', 'run-1', 7]) {
      expect(await resolver.resolve({ kind: 'event', run, seq: 1 })).toBeNull();
    }
    expect(reader.events).not.toHaveBeenCalled();
    expect(reader.state).not.toHaveBeenCalled();
    expect(reader.list).not.toHaveBeenCalled();
    expect(await resolver.resolve({ kind: 'event', run: 'r-20261212100000-aaaa', seq: 9 })).toBeNull();
    expect(await resolver.resolve({ kind: 'event', run: 'r-20261212100000-aaaa', seq: '2' })).toBeNull();
  });

  it('a member that the class does not have gives null', async () => {
    const { resolver, lookup } = setup();
    expect(await resolver.resolve({ kind: 'architecture', key: `rt:module:${CARRIER}`, definition: 'Carrier', member: 'nope' })).toBeNull();
    expect(await resolver.resolve({ kind: 'architecture', key: `rt:module:${CARRIER}`, definition: 'Nope' })).toBeNull();
    expect(await resolver.resolve({ kind: 'architecture', key: `rt:module:${CARRIER}`, member: 'validateGateAnswer' })).toBeNull();
    expect(await resolver.resolve({ kind: 'architecture', key: 'rt:module:nope.ts' })).toBeNull();
    expect(await resolver.resolve({ kind: 'rule', key: 'S-999' })).toBeNull();
    expect(await resolver.resolve({ kind: 'rule', key: 'spec:statement:S-079' })).toBeNull();
    expect(await resolver.resolve({ kind: 'nope', key: 'S-079' })).toBeNull();
    expect(await resolver.resolve(null)).toBeNull();
    expect(await resolver.resolve('S-079')).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
