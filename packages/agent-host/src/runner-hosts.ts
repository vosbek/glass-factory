// The runner's hosts: one per tree commit, built from the tree a step's run is pinned to. A tree the deployment cannot
// serve (`refuse` throws: gcp, L-3; a roleArn that is not a role ARN) gets no host, so none of its steps runs here, even
// for a tree published after deploy. The AWS wiring is main.ts's; this module holds the order of the checks.
// @anchor deviation L-3: the runner's worker host per tree commit, refusing a tree whose cloudProviders it cannot serve
import type { StepRequest } from '@glass-factory/runtime';
import type { Tree } from '@glass-factory/tree';

export interface RunnerHostsOptions<H> {
  /** The tree and commit a run is pinned to, or null when the run is not stored. */
  runOf: (run: string) => Promise<{ tree: string; treeCommit: string } | null>;
  /** The tree at that commit, and the folder it is checked out in. */
  load: (tree: string, commit: string) => Promise<{ tree: Tree; dir: string }>;
  /** Throws when the deployment cannot serve the tree (packages/aws `refuseUnserved`). */
  refuse: (tree: Tree) => void;
  make: (tree: Tree, dir: string) => H;
}

/**
 * The host of a step: its run's pin is read once per run; the host of a tree commit is built once, after `refuse`
 * passed. A failed build (a refusal, a failed load) is not kept, so the next step of that commit checks again.
 */
export function runnerHosts<H>(o: RunnerHostsOptions<H>): (req: StepRequest) => Promise<H> {
  const hosts = new Map<string, Promise<H>>();
  /** The tree a run is pinned to never changes: read once per run, not at every step. */
  const pins = new Map<string, { tree: string; treeCommit: string }>();
  return async (req) => {
    let run = pins.get(req.run);
    if (run === undefined) {
      const st = await o.runOf(req.run);
      if (st === null) throw new Error(`step.no-run: run "${req.run}" is not stored`);
      run = { tree: st.tree, treeCommit: st.treeCommit };
      pins.set(req.run, run);
    }
    const pin = run;
    const key = `${pin.tree}@${pin.treeCommit}`;
    let h = hosts.get(key);
    if (h === undefined) {
      h = (async () => {
        const { tree, dir } = await o.load(pin.tree, pin.treeCommit);
        o.refuse(tree);
        return o.make(tree, dir);
      })();
      h.catch(() => hosts.delete(key));
      hosts.set(key, h);
    }
    return h;
  };
}
