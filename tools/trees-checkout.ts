// Where the tests that compare this repo with the trees repo find a tree of it. The trees repo is a second checkout:
// CI puts it at ./trees after `npm test` has run, and a person keeps it at ../glass-factory-trees. With GF_TREES_DIR
// set (CI's step after that checkout sets it), the tree must be there: a test that needs it fails rather than skips.
// Without it, a missing tree is skipped, so `npm test` passes with no trees repo at all.
// @anchor support: finds the trees repo's checkout for the drift tests, and says when it must be there
import { existsSync } from 'node:fs';
import path from 'node:path';

/** The trees repo's checkout, relative to this repo's root or absolute. Set, every tree the tests ask for must exist. */
export const TREES_ENV = 'GF_TREES_DIR';

export interface TreeLookup {
  /** The tree's directory, when a checkout holds it. */
  dir: string | undefined;
  /** True when GF_TREES_DIR is set: a missing tree is a failure, not a skip. */
  required: boolean;
  /** Where it was looked for, to say so when it is missing. */
  looked: string[];
}

/** The trees repo's `name` tree: in GF_TREES_DIR when set, else in ./trees or ../glass-factory-trees. */
export function treeIn(root: string, name: string, env: NodeJS.ProcessEnv = process.env): TreeLookup {
  const set = env[TREES_ENV]?.trim();
  const looked = set
    ? [path.resolve(root, set, name)]
    : [path.join(root, 'trees', name), path.resolve(root, '..', 'glass-factory-trees', name)];
  return { dir: looked.find((p) => existsSync(p)), required: !!set, looked };
}

/** Why a tree is missing, for a skip notice or a failure. */
export const missing = (name: string, l: TreeLookup): string =>
  `${name} is not checked out (looked in ${l.looked.join(', ')})${l.required ? `, and ${TREES_ENV} is set, so it must be` : ''}`;
