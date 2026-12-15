import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fingerprint, RevisionWatch } from './revision.ts';
import type { Git } from './versions.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function repo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'gf-revision-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'tree'), { recursive: true });
  writeFileSync(path.join(root, 'tree', 'factory.yaml'), 'schemaVersion: "0.1"\n');
  writeFileSync(path.join(root, 'DEVIATIONS.md'), '# Deviations\n');
  return root;
}
/** A git that answers `rev-parse HEAD` with `head` and counts the calls. */
function headGit(head = 'a'.repeat(40)): Git & { calls: string[][] } {
  const calls: string[][] = [];
  const git = (...args: string[]): string => {
    calls.push(args);
    if (args.join(' ') !== 'rev-parse HEAD') throw new Error(`unexpected git ${args.join(' ')}`);
    return `${head}\n`;
  };
  return Object.assign(git, { calls });
}

describe('revision', () => {
  it('fingerprint changes when a watched file changes', () => {
    const root = repo();
    const watched = ['tree/factory.yaml', 'DEVIATIONS.md'];
    const before = fingerprint(headGit(), root, watched);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint(headGit(), root, watched)).toBe(before);
    writeFileSync(path.join(root, 'tree', 'factory.yaml'), 'schemaVersion: "0.1"\n# edited while a gate waits\n');
    const after = fingerprint(headGit(), root, watched);
    expect(after).not.toBe(before);
    // A new commit changes it too, with the files as they were.
    expect(fingerprint(headGit('b'.repeat(40)), root, watched)).not.toBe(after);
  });

  it('a missing file hashes as missing, not an error', () => {
    const root = repo();
    const watched = ['tree/factory.yaml', 'tree/gone.md'];
    const missing = fingerprint(headGit(), root, watched);
    expect(fingerprint(headGit(), root, watched)).toBe(missing);
    writeFileSync(path.join(root, 'tree', 'gone.md'), 'missing');
    // A file whose bytes are the word itself is not mistaken for a missing one.
    expect(fingerprint(headGit(), root, watched)).not.toBe(missing);
  });

  it('checks are spaced by the interval', () => {
    const root = repo();
    let now = 1_000_000;
    const git = headGit();
    const watch = new RevisionWatch(git, root, ['tree/factory.yaml'], { clock: () => now });
    const hashes = (): number => git.calls.length;
    expect(hashes()).toBe(1);
    const first = watch.check();
    expect(first.stale).toBe(false);
    expect(first.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes()).toBe(1);
    writeFileSync(path.join(root, 'tree', 'factory.yaml'), 'edited\n');
    now += 5_000;
    expect(watch.check()).toEqual({ signature: first.signature, stale: false });
    expect(hashes()).toBe(1);
    now += 5_000;
    expect(watch.check()).toEqual({ signature: first.signature, stale: true });
    expect(watch.check()).toEqual({ signature: first.signature, stale: true });
    expect(hashes()).toBe(2);
    now += 10_000;
    watch.check();
    expect(hashes()).toBe(3);
  });

  it('an interval can be set, and an error while hashing counts as stale', () => {
    const root = repo();
    let now = 0;
    let fail = false;
    const git: Git = () => {
      if (fail) throw new Error('git is gone');
      return 'a'.repeat(40);
    };
    const watch = new RevisionWatch(git, root, ['tree/factory.yaml'], { minIntervalMs: 100, clock: () => now });
    now = 100;
    expect(watch.check().stale).toBe(false);
    fail = true;
    now = 200;
    expect(watch.check().stale).toBe(true);
  });
});
