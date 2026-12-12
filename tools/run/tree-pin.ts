// The plan-2 pin rule: what a tree's commit is, and which of its files count. `gf run`, `gf answer` and `gf resume`
// pin local runs with it, and `gf publish-tree` names and fills a published snapshot with it, so a snapshot holds
// exactly the files its commit covers.
// @anchor support: the tree pin rule (treeCommit) and the SPEC.md §2 layout files it covers, shared by local runs and tree publishing
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** `git -C <dir> <args…>`'s output, or null when git fails or is missing. */
export const git = (dir: string, ...args: string[]): string | null => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

/** The tree layout of SPEC.md §2: only these paths are a tree's content. Anything else in its folder (a state dir) is not. */
export const LAYOUT: readonly string[] = ['factory.yaml', 'stages', 'workers', 'skills', 'automations', 'runners', 'webhooks', 'scorers', 'benchmarks'];

/**
 * The tree's layout files: every regular file under the SPEC.md §2 layout paths (symlinks are not followed), by its
 * tree-relative path with `/`, sorted.
 */
export function layoutFiles(dir: string): string[] {
  const files: string[] = [];
  for (const top of LAYOUT) {
    const p = path.join(dir, top);
    let isDir: boolean;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) files.push(top);
    else
      for (const e of readdirSync(p, { recursive: true, withFileTypes: true }))
        if (e.isFile()) files.push(path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
  }
  return files.sort();
}

/** The first 12 hex digits of a SHA-256 over the layout files' tree-relative paths and contents, in path order. */
function layoutHash(dir: string): string {
  const h = createHash('sha256');
  for (const f of layoutFiles(dir)) h.update(`${f}\0`).update(readFileSync(path.join(dir, f))).update('\0');
  return h.digest('hex').slice(0, 12);
}

/**
 * What a run is pinned to. A tree in git: the git tree object of its folder at HEAD (so a commit elsewhere in the repo
 * does not move it), with `-dirty-<layout hash>` appended when the layout has uncommitted or untracked changes. A tree
 * outside git (or not yet committed): `local-<layout hash>`. Only the SPEC.md §2 layout counts, so a state dir inside
 * the tree folder does not. `gf run` records it; `gf answer` and `gf resume` compute it again and the engine refuses
 * the run when it differs (run.tree-changed).
 */
export function treeCommitOf(dir: string): string {
  const prefix = git(dir, 'rev-parse', '--show-prefix')?.trim().replace(/\/$/, '');
  const object = prefix === undefined ? null : git(dir, 'rev-parse', prefix === '' ? 'HEAD^{tree}' : `HEAD:${prefix}`)?.trim() ?? null;
  if (object === null || !/^[0-9a-f]{40}$/.test(object)) return `local-${layoutHash(dir)}`;
  const status = git(dir, 'status', '--porcelain', '--untracked-files=all', '--', ...LAYOUT);
  return status === null || status.trim() !== '' ? `${object}-dirty-${layoutHash(dir)}` : object;
}
