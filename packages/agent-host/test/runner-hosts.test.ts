import type { StepRequest } from '@glass-factory/runtime';
import type { Tree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { runnerHosts } from '../src/runner-hosts.ts';

const req = (run: string) => ({ op: 'session.step', run, worker: 'boss', session: 's-1' }) as unknown as StepRequest;
const tree = (name: string, factory: Record<string, unknown> = {}) => ({ name, factory }) as unknown as Tree;

function rig(o: { refuse?: (t: Tree) => void; trees?: Record<string, Tree> } = {}) {
  const loads: string[] = [];
  const made: string[] = [];
  const refused: string[] = [];
  const trees = o.trees ?? { 'acme@c1': tree('acme'), 'other@c2': tree('other') };
  const hostFor = runnerHosts<{ tree: string }>({
    runOf: async (run) => (run === 'r-1' ? { tree: 'acme', treeCommit: 'c1' } : run === 'r-2' ? { tree: 'other', treeCommit: 'c2' } : null),
    load: async (name, commit) => {
      loads.push(`${name}@${commit}`);
      return { tree: trees[`${name}@${commit}`]!, dir: `/trees/${name}` };
    },
    refuse: (t) => {
      refused.push(t.name);
      o.refuse?.(t);
    },
    make: (t) => {
      made.push(t.name);
      return { tree: t.name };
    },
  });
  return { hostFor, loads, made, refused };
}

describe('runnerHosts', () => {
  it('one host per tree commit, built once, from the tree its run is pinned to', async () => {
    const { hostFor, made } = rig();
    const a = await hostFor(req('r-1'));
    expect(await hostFor(req('r-1'))).toBe(a);
    expect((await hostFor(req('r-2'))).tree).toBe('other');
    expect(made).toEqual(['acme', 'other']);
    await expect(hostFor(req('r-9'))).rejects.toThrow(/^step\.no-run: run "r-9" is not stored/);
  });

  it('refuses a tree the deployment cannot serve before it builds a host: the step fails, and the next step checks again', async () => {
    const { hostFor, made, refused, loads } = rig({
      refuse: (t) => {
        if (t.name === 'acme') throw new Error('run.cloud-provider-unsupported: tree "acme" declares cloudProviders.gcp');
      },
    });
    await expect(hostFor(req('r-1'))).rejects.toThrow(/^run\.cloud-provider-unsupported: /);
    await expect(hostFor(req('r-1'))).rejects.toThrow(/^run\.cloud-provider-unsupported: /);
    expect(refused).toEqual(['acme', 'acme']);
    expect(loads).toEqual(['acme@c1', 'acme@c1']);
    expect(made).toEqual([]);
    // A servable tree is checked too, then built.
    await hostFor(req('r-2'));
    expect(refused).toEqual(['acme', 'acme', 'other']);
    expect(made).toEqual(['other']);
  });
});
