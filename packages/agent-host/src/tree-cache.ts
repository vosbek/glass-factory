// Where a host keeps the tree snapshots it fetched. A runner's are under `/var/lib/gf/trees` (`TREES_ROOT`), root-owned:
// out of the world-writable `/tmp`, where the agent's user could plant the path of a snapshot not yet fetched, and the
// root host would write the tree through it (L-20). Each fetch writes into a fresh directory of its own and is renamed
// into place whole; no fetch ever writes through a path that was there before it.
// @anchor deviation L-20: places each fetched tree snapshot under a root-owned dir, by a fresh temporary dir renamed into place, never through a pre-existing path
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** A tree name or commit as one directory name: refused (`tree.snapshot-path`) when it could be a path of its own. */
const segment = (what: string, v: string): string => {
  if (!/^[A-Za-z0-9._-]+$/.test(v) || v === '.' || v === '..') throw new Error(`tree.snapshot-path: the ${what} "${v}" is not a directory name`);
  return v;
};

/** The directory of the snapshot of `name` at `commit` under `root`: `<root>/<name>/<commit>`. */
export const treeDir = (root: string, name: string, commit: string): string => join(root, segment('tree name', name), segment('commit', commit));

/**
 * Fetches the snapshot of `name` at `commit` into `treeDir(root, …)` and returns that dir. `fetch` writes into a fresh
 * temporary directory made beside the final one (mode 0755 once done); whatever was at the final path before (an
 * earlier process's snapshot, or a link) is removed itself, never followed, and the fetched dir is renamed into its
 * place. `root` and `<root>/<name>` must be real directories (a link is refused), made when missing.
 */
export async function placeTree(root: string, name: string, commit: string, fetch: (dir: string) => Promise<unknown>): Promise<string> {
  const final = treeDir(root, name, commit);
  const parent = join(root, name);
  for (const dir of [root, parent]) {
    await mkdir(dir, { recursive: true, mode: 0o755 });
    if (!(await lstat(dir)).isDirectory()) throw new Error(`tree.snapshot-path: "${dir}" is not a directory`);
  }
  const tmp = await mkdtemp(join(parent, '.fetch-'));
  try {
    await fetch(tmp);
    await chmod(tmp, 0o755);
    // rm takes a link away itself, never what it points at.
    await rm(final, { recursive: true, force: true });
    await rename(tmp, final);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
  return final;
}
