import { describe, expect, it } from 'vitest';
import { makeGit } from './tree-pin.ts';

/** A git that fails with `stderr` (exit 128) the first `fails` times, then prints `out`. */
const flaky = (fails: number, stderr: string, out = 'ok\n') => {
  let calls = 0;
  const exec = (() => {
    calls += 1;
    if (calls <= fails) throw Object.assign(new Error('Command failed'), { status: 128, stderr });
    return out;
  }) as never;
  return { exec, calls: () => calls };
};

describe('tree-pin git (final review M-1: no silent pin drift)', () => {
  it('git missing, or a folder that is not a repo or not yet committed, is null: the tree is pinned by its content', () => {
    const missing = makeGit((() => {
      throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    }) as never);
    expect(missing('/x', 'rev-parse', '--show-prefix')).toBeNull();
    for (const stderr of [
      'fatal: not a git repository (or any of the parent directories): .git',
      "fatal: path 'trees/x' does not exist in 'HEAD'",
      "fatal: path 'trees/x' exists on disk, but not in 'HEAD'",
      "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.",
      "fatal: invalid object name 'HEAD'.",
    ]) {
      const g = flaky(5, stderr);
      expect(makeGit(g.exec)('/x', 'rev-parse', 'HEAD'), stderr).toBeNull();
      expect(g.calls(), stderr).toBe(1);
    }
  });

  it('any other git failure (an index.lock race) is tried once more, then thrown, never read as "no git"', () => {
    const lock = "fatal: Unable to create '/repo/.git/index.lock': File exists.";
    const once = flaky(1, lock, 'abc\n');
    expect(makeGit(once.exec)('/repo', 'status', '--porcelain')).toBe('abc\n');
    expect(once.calls()).toBe(2);
    const twice = flaky(2, lock);
    expect(() => makeGit(twice.exec)('/repo', 'status', '--porcelain')).toThrow(/^tree-pin\.git-failed: git status --porcelain failed twice in \/repo: fatal: Unable to create/);
    expect(twice.calls()).toBe(2);
  });
});
