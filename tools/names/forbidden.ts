// Forbidden names: the owner's employer must never be named in these public repos. The list is private (the
// environment variable GF_FORBIDDEN_NAMES or the git-ignored file .forbidden-names), so a finding names neither
// the matched text nor the name: CI logs of a public repo must never print one.
//   names.forbidden   a tracked path (reported by position, never printed) or a line of a tracked text file contains a forbidden name as a whole word
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Finding } from '@glass-factory/tree';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SPEC = 'docs/names.md';
const BINARY_PROBE = 8192;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole word: not preceded or followed by an ASCII letter or digit (`_` is a boundary). Case-insensitive. */
export function wholeWord(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(name)}(?![A-Za-z0-9])`, 'i');
}

const isBinary = (buf: Buffer): boolean => buf.subarray(0, BINARY_PROBE).includes(0);

/** Tracked paths (`git ls-files -z` at `root`), forward slashes, without `vendor/`. */
function trackedFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28 }).toString('utf8');
  return out.split('\0').filter((p) => p !== '' && !p.startsWith('vendor/'));
}

/**
 * Scan every tracked path and every tracked text file under `root` for `names`. Skips binary files (a NUL in the
 * first 8 KiB) and `vendor/`. A content hit is reported as `file:line`; a path hit as the bare path.
 */
export function findForbidden(root: string, names: string[]): Finding[] {
  const res = names.map((n) => n.trim()).filter((n) => n !== '').map(wholeWord);
  const findings: Finding[] = [];
  const hit = (file: string, message: string): void => {
    findings.push({ rule: 'names.forbidden', file, message, spec: SPEC, level: 'error' });
  };
  trackedFiles(root).forEach((rel, idx) => {
    // Public CI logs must never print a name, and the path contains it, so report the position instead: `git ls-files` order gives its 1-based position.
    if (res.some((re) => re.test(rel))) hit(`tracked-path-${idx + 1}`, 'forbidden name found in path');
    let buf: Buffer;
    try {
      buf = fs.readFileSync(path.join(root, rel));
    } catch {
      return; // listed but unreadable (deleted in the working tree, a directory-like entry)
    }
    if (isBinary(buf)) return;
    buf.toString('utf8').split(/\r\n|\r|\n/).forEach((text, i) => {
      if (res.some((re) => re.test(text))) hit(`${rel}:${i + 1}`, 'forbidden name found');
    });
  });
  return findings;
}

/** Names from `GF_FORBIDDEN_NAMES` (wins) or the file; comma-separated (the file also accepts one per line). */
export function loadForbiddenNames(file: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.GF_FORBIDDEN_NAMES ?? (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return raw.split(/[,\r\n]/).map((n) => n.trim()).filter((n) => n !== '');
}

/** `gf forbidden-names [--root <dir>] [--file <names file>]`. Exit 2 when no names are configured, 1 on findings. */
export async function runForbiddenNames(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { root: { type: 'string' }, file: { type: 'string' } } });
  const root = values.root ?? REPO;
  const names = loadForbiddenNames(values.file ?? path.join(REPO, '.forbidden-names'));
  if (names.length === 0) {
    process.stderr.write('no forbidden names configured\n');
    return 2;
  }
  const findings = findForbidden(root, names);
  for (const f of findings) process.stdout.write(`error ${f.rule} ${f.file}: ${f.message}\n`);
  process.stdout.write(`${findings.length} forbidden-name findings\n`);
  return findings.length > 0 ? 1 : 0;
}
