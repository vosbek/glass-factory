// Forbidden names: the owner's employer must never be named in these public repos. The list is private (the
// environment variable GF_FORBIDDEN_NAMES or the git-ignored file .forbidden-names), so a finding names neither
// the matched text nor the name: CI logs of a public repo must never print one.
//   names.forbidden   a tracked path (reported by position, never printed), a line of a tracked text file, a
//                     tracked binary file, or a commit's message or author/committer identity (reported as
//                     commit-<n>, never by sha or subject) contains a forbidden name as a whole word
// @anchor support: keeps the private forbidden names out of tracked files, commits and CI logs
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

/**
 * The text of a file that starts with a UTF-16 BOM (Windows PowerShell 5.1 `Out-File` writes UTF-16LE), else
 * undefined. Such a file has NUL bytes, so without this it would be taken for binary.
 */
function utf16Text(buf: Buffer): string | undefined {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
    return body.swap16().toString('utf16le');
  }
  return undefined;
}

/** A binary file holds a name when it appears as latin1 (one byte per char) or as UTF-16LE at either byte offset. */
function binaryHit(buf: Buffer, res: RegExp[]): boolean {
  const views = [buf.toString('latin1'), buf.toString('utf16le'), buf.subarray(1).toString('utf16le')];
  return res.some((re) => views.some((v) => re.test(v)));
}

const matchers = (names: string[]): RegExp[] => names.map((n) => n.trim()).filter((n) => n !== '').map(wholeWord);

/** `git ls-files -z` at `root`: every tracked path, in output order, unfiltered (positions index into this). */
function lsFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8');
  return out.split('\0').filter((p) => p !== '');
}

/**
 * Scan every tracked path and every tracked file under `root` for `names`, except `vendor/`. A text file (or a
 * file with a UTF-16 BOM, decoded) is searched line by line and a hit is reported as `file:line`; any other binary
 * file (a NUL in the first 8 KiB) is searched whole, as latin1 and as UTF-16LE, and a hit is reported as `file`.
 * A path hit, and the content hits of a file whose path hits, are reported as `tracked-path-<n>` (:line), n =
 * 1-based position in `git ls-files` output.
 */
export function findForbidden(root: string, names: string[]): Finding[] {
  const res = matchers(names);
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
    const text = utf16Text(buf) ?? (isBinary(buf) ? undefined : buf.toString('utf8'));
    if (text === undefined) {
      if (binaryHit(buf, res)) hit(label, 'forbidden name found in a binary file');
      return;
    }
    text.split(/\r\n|\r|\n/).forEach((line, i) => {
      if (res.some((re) => re.test(line))) hit(`${label}:${i + 1}`, 'forbidden name found');
    });
  });
  return findings;
}

/** The commits not on origin/main: the default range of `--commits`. */
export const DEFAULT_COMMIT_RANGE = ['HEAD', '--not', 'origin/main'];

/**
 * Scan the commits `git rev-list <range>` lists at `root` (newest first): each commit's message, and its author
 * and committer names and emails. A hit is reported as `commit-<n>`, n = 1-based position in that list; the sha,
 * subject and matched text are never printed. Throws when git cannot list the range.
 */
export function findForbiddenInCommits(root: string, names: string[], range: string[] = DEFAULT_COMMIT_RANGE): Finding[] {
  const res = matchers(names);
  const out = execFileSync('git', ['-c', 'i18n.logOutputEncoding=UTF-8', 'log', '--no-show-signature', '--format=%x1e%an%x1f%ae%x1f%cn%x1f%ce%x1f%B', ...range, '--'], {
    cwd: root,
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString('utf8');
  const findings: Finding[] = [];
  out.split('\x1e').slice(1).forEach((record, i) => {
    const [an = '', ae = '', cn = '', ce = '', ...body] = record.split('\x1f');
    const add = (message: string) => findings.push({ rule: 'names.forbidden', file: `commit-${i + 1}`, message, spec: SPEC, level: 'error' });
    if (res.some((re) => [an, ae, cn, ce].some((v) => re.test(v)))) add('forbidden name found in the author or committer name or email');
    if (res.some((re) => body.join('\x1f').split(/\r\n|\r|\n/).some((l) => re.test(l)))) add('forbidden name found in the commit message');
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

/**
 * `gf forbidden-names [--root <dir>] [--file <names file>] [--commits [<range>...]]`. Without --commits, scans
 * the tracked files; with it, scans the commits of <range> (default: commits not on origin/main). Exit 2 when no
 * names are configured or git fails, 1 on findings.
 */
export async function runForbiddenNames(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { root: { type: 'string' }, file: { type: 'string' }, commits: { type: 'boolean', default: false } },
  });
  if (positionals.length > 0 && !values.commits) {
    process.stderr.write('usage: gf forbidden-names [--root <dir>] [--file <names file>] [--commits [<range>]]\n');
    return 2;
  }
  if (positionals.some((p) => p.startsWith('-'))) {
    process.stderr.write('forbidden-names: a commit range must not start with "-"\n');
    return 2;
  }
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
  if (values.commits) {
    const range = positionals.length > 0 ? positionals : DEFAULT_COMMIT_RANGE;
    try {
      findings = findForbiddenInCommits(root, names, range);
    } catch {
      process.stderr.write(`forbidden-names: could not list the commits of ${range.join(' ')} (is --root a git repository, with that range fetched?)\n`);
      return 2;
    }
  } else {
    try {
      findings = findForbidden(root, names);
    } catch {
      process.stderr.write('forbidden-names: could not list tracked files (is --root a git repository?)\n');
      return 2;
    }
  }
  for (const f of findings) process.stdout.write(`error ${f.rule} ${f.file}: ${f.message}\n`);
  process.stdout.write(`${findings.length} forbidden-name findings${values.commits ? ' in commits' : ''}\n`);
  return findings.length > 0 ? 1 : 0;
}
