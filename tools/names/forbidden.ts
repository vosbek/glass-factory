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

/** `git ls-files -z` at `root`: every tracked path, in output order, unfiltered (positions index into this). */
function lsFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8');
  return out.split('\0').filter((p) => p !== '');
}

/**
 * Scan every tracked path and every tracked text file under `root` for `names`. Skips binary files (a NUL in the
 * first 8 KiB) and `vendor/`. A content hit is reported as `file:line`; a path hit, and the content hits of a file whose path hits,
 * as `tracked-path-<n>` (:line), n = 1-based position in `git ls-files` output.
 */
export function findForbidden(root: string, names: string[]): Finding[] {
  const res = names.map((n) => n.trim()).filter((n) => n !== '').map(wholeWord);
  const findings: Finding[] = [];
  const hit = (file: string, message: string): void => {
    findings.push({ rule: 'names.forbidden', file, message, spec: SPEC, level: 'error' });
  };
  lsFiles(root).forEach((rel, idx) => {
    if (rel.startsWith('vendor/')) return;
    // Public CI logs must never print a name, and a path can contain one, so a path that hits is never printed:
    // it is the 1-based position in `git ls-files` output (look it up with `git ls-files | sed -n <n>p`).
    const pathHit = res.some((re) => re.test(rel));
    const label = pathHit ? `tracked-path-${idx + 1}` : rel;
    if (pathHit) hit(label, 'forbidden name found in path');
    let buf: Buffer;
    try {
      buf = fs.readFileSync(path.join(root, rel));
    } catch {
      return; // listed but unreadable (deleted in the working tree, a directory-like entry)
    }
    if (isBinary(buf)) return;
    buf.toString('utf8').split(/\r\n|\r|\n/).forEach((text, i) => {
      if (res.some((re) => re.test(text))) hit(`${label}:${i + 1}`, 'forbidden name found');
    });
  });
  return findings;
}

/** Names from `GF_FORBIDDEN_NAMES` (wins) or the file; comma-separated (the file also accepts one per line). */
export function loadForbiddenNames(file: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = env.GF_FORBIDDEN_NAMES;
  // The file may carry `#` comment lines; the environment variable is plain comma-separated names.
  const raw = fromEnv ?? (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r\n|\r|\n/).filter((l) => !l.trim().startsWith('#')).join('\n') : '');
  return raw.split(/[,\r\n]/).map((n) => n.trim()).filter((n) => n !== '');
}

/** `gf forbidden-names [--root <dir>] [--file <names file>]`. Exit 2 when no names are configured, 1 on findings. */
export async function runForbiddenNames(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { root: { type: 'string' }, file: { type: 'string' } } });
  const root = values.root ?? REPO;
  let names: string[];
  try {
    names = loadForbiddenNames(values.file ?? path.join(REPO, '.forbidden-names'));
  } catch {
    process.stderr.write('forbidden-names: could not read the names file\n');
    return 2;
  }
  if (names.length === 0) {
    process.stderr.write('no forbidden names configured\n');
    return 2;
  }
  let findings: Finding[];
  try {
    findings = findForbidden(root, names);
  } catch {
    process.stderr.write('forbidden-names: could not list tracked files (is --root a git repository?)\n');
    return 2;
  }
  for (const f of findings) process.stdout.write(`error ${f.rule} ${f.file}: ${f.message}\n`);
  process.stdout.write(`${findings.length} forbidden-name findings\n`);
  return findings.length > 0 ? 1 : 0;
}
