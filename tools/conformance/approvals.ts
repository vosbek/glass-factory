// Approvals of DEVIATIONS.md entries. GitHub does not let a pull request's author approve it, and the project has
// one maintainer, so the record of an approval is a commit, not a review: the commit authored by a code owner
// (CODEOWNERS) that sets an entry's `- **Status:** approved` and its `- **Approved by:**` line. This file checks
// that record:
//   deviations.approval   an approved entry's Status or Approved by line was last changed by a commit that is not
//                         committed yet, or whose author is not a code owner (looked up through the GitHub API);
//                         without a GitHub token, a warning that the approval author is not verified
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Finding } from '@glass-factory/tree';
import { DEVIATIONS_FILE } from './deviations.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const FILE = 'DEVIATIONS.md';
const SPEC = 'conformance';
const HEADING = /^## ([DL]-[1-9]\d*) · /;
const UNCOMMITTED = /^0+$/;

// ---- CODEOWNERS --------------------------------------------------------------------------------------------
export interface OwnerRule {
  pattern: string;
  /** GitHub logins, lower case, without `@`. Teams and email owners are left out: they cannot be checked here. */
  owners: string[];
}

/** Read CODEOWNERS text: one rule per non-comment line, `<pattern> <owner>...`. */
export function parseCodeowners(text: string): OwnerRule[] {
  return text.split(/\r\n|\r|\n/).map((l) => l.replace(/^﻿/, '').trim()).filter((l) => l !== '' && !l.startsWith('#')).map((l) => {
    const [pattern, ...owners] = l.split(/\s+/);
    return { pattern: pattern!, owners: owners.filter((o) => /^@[^/]+$/.test(o)).map((o) => o.slice(1).toLowerCase()) };
  });
}

const escapeRe = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/** Does a CODEOWNERS (gitignore-style) pattern match the repo-relative `file`? */
function matches(pattern: string, file: string): boolean {
  let p = pattern;
  const dir = p.endsWith('/');
  if (dir) p = p.slice(0, -1);
  const anchored = p.startsWith('/') || p.includes('/');
  p = p.replace(/^\//, '');
  const body = p.split('**').map((part) => part.split('*').map((x) => x.split('?').map(escapeRe).join('[^/]')).join('[^/]*')).join('.*');
  return new RegExp(`${anchored ? '^' : '^(?:.*/)?'}${body}${dir ? '/.*$' : '(?:/.*)?$'}`).test(file);
}

/** The code owners of `file`: the owners of the last rule whose pattern matches it (GitHub's rule). */
export function codeOwnersFor(rules: OwnerRule[], file: string): string[] {
  let owners: string[] = [];
  for (const r of rules) if (matches(r.pattern, file)) owners = r.owners;
  return owners;
}

// ---- the check ---------------------------------------------------------------------------------------------
/** Maps a commit sha to its author's GitHub login (null when GitHub links the commit to no account). */
export type LoginLookup = (sha: string) => string | null;

interface Approval {
  id: string;
  /** label → 1-based line */
  lines: Array<[label: 'Status' | 'Approved by', line: number]>;
}

/** Each approved entry of `file`, with the lines of its Status and Approved by bullets. */
function approvals(file: string): Approval[] {
  const out: Approval[] = [];
  let cur: (Approval & { approved: boolean }) | null = null;
  fs.readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r\n|\r|\n/).forEach((text, i) => {
    if (/^##(?!#)/.test(text)) {
      if (cur?.approved) out.push(cur);
      const id = HEADING.exec(text)?.[1] ?? text.slice(2).trim();
      cur = { id, lines: [], approved: false };
      return;
    }
    if (!cur) return;
    if (/^- \*\*Status:\*\* approved\s*$/.test(text)) {
      cur.approved = true;
      cur.lines.push(['Status', i + 1]);
    } else if (/^- \*\*Approved by:\*\*/.test(text)) cur.lines.push(['Approved by', i + 1]);
  });
  if ((cur as (Approval & { approved: boolean }) | null)?.approved) out.push(cur!);
  return out;
}

/** The commit that last changed line `line` of `file` (git blame); all zeros when the line is not committed. */
function blame(file: string, line: number): string {
  const r = spawnSync('git', ['blame', '--porcelain', '-L', `${line},${line}`, '--', path.basename(file)], { cwd: path.dirname(file), encoding: 'utf8' });
  if (r.status !== 0) return '0'.repeat(40); // untracked file, or no commit yet
  return r.stdout.split(' ')[0]!;
}

/**
 * Check every approved entry of `file`: the commit that last changed its Status line and its Approved by line
 * must be committed and authored by one of `owners`. With no `lookup` (no GitHub token) each approval is a
 * warning that its author is not verified.
 */
export function checkApprovals(file: string, owners: string[], lookup: LoginLookup | undefined): Finding[] {
  const out: Finding[] = [];
  const logins = new Map<string, string | null | Error>();
  for (const a of approvals(file)) {
    const add = (message: string, level: Finding['level'] = 'error') =>
      out.push({ rule: 'deviations.approval', file: FILE, path: a.id, message: `${a.id}: ${message}`, spec: SPEC, level });
    const bySha = new Map<string, string[]>();
    for (const [label, line] of a.lines) {
      const sha = blame(file, line);
      bySha.set(sha, [...(bySha.get(sha) ?? []), label]);
    }
    const uncommitted = [...bySha].filter(([sha]) => UNCOMMITTED.test(sha)).flatMap(([, labels]) => labels);
    if (uncommitted.length) {
      add(`the approval is not committed: its ${uncommitted.join(' and ')} line${uncommitted.length > 1 ? 's are' : ' is'} not in a commit yet`);
      continue;
    }
    if (!lookup) {
      add('approval author not verified (no GitHub token): set GH_TOKEN or GITHUB_TOKEN to check it', 'warning');
      continue;
    }
    for (const [sha, labels] of bySha) {
      if (!logins.has(sha)) {
        try {
          logins.set(sha, lookup(sha));
        } catch (e) {
          logins.set(sha, e instanceof Error ? e : new Error(String(e)));
        }
      }
      const login = logins.get(sha)!;
      const what = `its ${labels.join(' and ')} line${labels.length > 1 ? 's were' : ' was'} last changed by commit ${sha.slice(0, 7)}`;
      if (login instanceof Error) add(`could not look up the author of the approving commit: ${what}`);
      else if (login === null) add(`${what}, whose author is not linked to a GitHub account, so it cannot be a code owner (${owners.join(', ')})`);
      else if (!owners.includes(login.toLowerCase())) add(`${what}, authored by "${login}", who is not a code owner of ${FILE} (${owners.join(', ')})`);
    }
  }
  return out;
}

// ---- CLI ---------------------------------------------------------------------------------------------------
/** `owner/name` of the origin remote of the repository holding `dir`, if it is on GitHub. */
function originSlug(dir: string): string | undefined {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * `gf deviations-approvals [--file <DEVIATIONS.md>] [--codeowners <CODEOWNERS>] [--repo <owner/name>]`.
 * With GH_TOKEN or GITHUB_TOKEN set, looks each approving commit's author up through the GitHub API (`gh api`);
 * without one, warns. Exit 1 on an error finding, 2 when CODEOWNERS names no owner or the repo is unknown.
 */
export async function runDeviationsApprovals(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { file: { type: 'string' }, codeowners: { type: 'string' }, repo: { type: 'string' } } });
  const file = path.resolve(values.file ?? DEVIATIONS_FILE);
  const codeowners = values.codeowners ?? path.join(REPO, 'CODEOWNERS');
  const owners = fs.existsSync(codeowners) ? codeOwnersFor(parseCodeowners(fs.readFileSync(codeowners, 'utf8')), FILE) : [];
  if (owners.length === 0) {
    process.stderr.write(`deviations-approvals: ${codeowners} names no code owner (an @login) for ${FILE}\n`);
    return 2;
  }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  let lookup: LoginLookup | undefined;
  if (token) {
    const slug = values.repo ?? process.env.GITHUB_REPOSITORY ?? originSlug(path.dirname(file));
    if (!slug) {
      process.stderr.write('deviations-approvals: cannot tell the GitHub repository; pass --repo <owner/name>\n');
      return 2;
    }
    lookup = (sha) => {
      const login = execFileSync('gh', ['api', `repos/${slug}/commits/${sha}`, '--jq', '.author.login // ""'], {
        env: { ...process.env, GH_TOKEN: token },
        stdio: ['ignore', 'pipe', 'pipe'],
      }).toString().trim();
      return login === '' ? null : login;
    };
  }
  const findings = checkApprovals(file, owners, lookup);
  for (const f of findings) process.stdout.write(`${f.level} ${f.rule} ${f.file}[${f.path}]: ${f.message}\n`);
  const approved = approvals(file).length;
  const failed = new Set(findings.map((f) => f.path));
  process.stdout.write(`${approved} approved entries: ${lookup ? approved - failed.size : 0} verified; code owners: ${owners.join(', ')}\n`);
  return findings.some((f) => f.level === 'error') ? 1 : 0;
}
