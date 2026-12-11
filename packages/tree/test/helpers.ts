// Shared setup for the resolver, cross-file and conformance tests: the conformance fixtures, and a way to
// copy one of them and overwrite some of its files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';

export const CONF = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'conformance');
export const FIXTURES = path.join(CONF, 'fixtures');
export const TINY = path.join(FIXTURES, 'pass', 'tiny');

const temps: string[] = [];
afterAll(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

/** Copy the tree at `from` to a temp dir, overwrite (or add) the given files, return the new root. */
export function copyWith(from: string, files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-tree-'));
  temps.push(dir);
  fs.cpSync(from, dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}
