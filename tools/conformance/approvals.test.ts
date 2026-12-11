import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../gf.ts';
import '../commands.ts';
import { checkApprovals, codeOwnersFor, parseCodeowners } from './approvals.ts';
import { loadDeviations } from './deviations.ts';

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-approvals-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(repo, { recursive: true, force: true });
});

const entry = (id: string, status: 'approved' | 'proposed') =>
  [`## ${id} · A title`, '- **Class:** gap-fill', '- **What differs:** x.', '- **Why:** y.', '- **Statements:** none', `- **Status:** ${status}`,
    ...(status === 'approved' ? ['- **Approved by:** owner, 2026-12-11, approval commit'] : []), ''].join('\n');
const doc = (...entries: string[]) => `# Deviations\n\nPreface.\n\n${entries.join('\n')}`;
const FILE = () => path.join(repo, 'DEVIATIONS.md');

/** Write DEVIATIONS.md and commit it as `author` (a display name; the fake lookup maps it to a login). */
function commitAs(author: string, text: string, extra: Record<string, string> = {}): string {
  fs.writeFileSync(FILE(), text);
  for (const [rel, t] of Object.entries(extra)) fs.writeFileSync(path.join(repo, rel), t);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', `user.name=${author}`, '-c', `user.email=${author}@example.com`, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `by ${author}`], { cwd: repo });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
}
/** The fake GitHub lookup: the login is the commit's author name. */
const lookup = (sha: string): string | null => execFileSync('git', ['show', '-s', '--format=%an', sha], { cwd: repo }).toString().trim() || null;
const owners = ['owner'];

describe('parseCodeowners and codeOwnersFor', () => {
  it('reads @logins, skips comments and teams, and the last matching rule wins', () => {
    const rules = parseCodeowners('# comment\n* @Owner @acme/team\n/docs/ @writer\nDEVIATIONS.md @owner @second\n');
    expect(codeOwnersFor(rules, 'DEVIATIONS.md')).toEqual(['owner', 'second']);
    expect(codeOwnersFor(rules, 'docs/x.md')).toEqual(['writer']);
    expect(codeOwnersFor(rules, 'README.md')).toEqual(['owner']);
    expect(codeOwnersFor(parseCodeowners('*.md @md\n'), 'DEVIATIONS.md')).toEqual(['md']);
  });
});

describe('checkApprovals', () => {
  it('an approval committed by a code owner passes; proposed entries are not checked', () => {
    commitAs('mallory', doc(entry('D-1', 'proposed'), entry('D-2', 'proposed')));
    commitAs('owner', doc(entry('D-1', 'approved'), entry('D-2', 'proposed')));
    expect(checkApprovals(FILE(), owners, lookup)).toEqual([]);
  });

  it('an approval committed by someone who is not a code owner is an error', () => {
    commitAs('owner', doc(entry('D-1', 'proposed')));
    commitAs('mallory', doc(entry('D-1', 'approved')));
    const f = checkApprovals(FILE(), owners, lookup);
    expect(f.map((x) => [x.rule, x.level, x.path])).toEqual([['deviations.approval', 'error', 'D-1']]);
    expect(f[0]!.message).toMatch(/"mallory", who is not a code owner of DEVIATIONS\.md \(owner\)/);
  });

  it('a code owner\'s Status line with an Approved by line added later by someone else is an error', () => {
    const approvedNoBy = doc(entry('D-1', 'approved')).replace(/- \*\*Approved by:\*\*.*\n/, '- **Approved by:** owner, 2026-12-11, x\n');
    commitAs('owner', approvedNoBy);
    commitAs('mallory', doc(entry('D-1', 'approved')));
    const f = checkApprovals(FILE(), owners, lookup);
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toMatch(/Approved by line.*mallory/);
  });

  it('an uncommitted approval is an error', () => {
    commitAs('owner', doc(entry('D-1', 'proposed')));
    fs.writeFileSync(FILE(), doc(entry('D-1', 'approved')));
    const f = checkApprovals(FILE(), owners, lookup);
    expect(f.map((x) => x.level)).toEqual(['error']);
    expect(f[0]!.message).toMatch(/not committed/);
  });

  it('an author GitHub cannot map to a login is an error', () => {
    commitAs('owner', doc(entry('D-1', 'approved')));
    expect(checkApprovals(FILE(), owners, () => null)[0]!.message).toMatch(/not linked to a GitHub account/);
  });

  it('a failed lookup is an error, not a crash', () => {
    commitAs('owner', doc(entry('D-1', 'approved')));
    const f = checkApprovals(FILE(), owners, () => { throw new Error('HTTP 502'); });
    expect(f.map((x) => x.level)).toEqual(['error']);
    expect(f[0]!.message).toMatch(/could not look up/);
  });

  it('finds an approved status written with two spaces or none, as `deviations --strict` reads it', () => {
    for (const spelling of ['- **Status:**  approved', '- **Status:**approved']) {
      commitAs('owner', doc(entry('D-1', 'proposed')));
      commitAs('mallory', doc(entry('D-1', 'approved')).replace('- **Status:** approved', spelling));
      expect(loadDeviations(FILE())[0]!.status, spelling).toBe('approved');
      const f = checkApprovals(FILE(), owners, lookup);
      expect(f.map((x) => [x.rule, x.level, x.path]), spelling).toEqual([['deviations.approval', 'error', 'D-1']]);
      expect(f[0]!.message, spelling).toMatch(/Status and Approved by lines were last changed by commit \w+, authored by "mallory"/);
    }
  });

  it('without a lookup (no GitHub token) each approval is a warning', () => {
    commitAs('owner', doc(entry('D-1', 'approved'), entry('D-2', 'approved')));
    const f = checkApprovals(FILE(), owners, undefined);
    expect(f.map((x) => [x.level, x.path])).toEqual([['warning', 'D-1'], ['warning', 'D-2']]);
    expect(f[0]!.message).toContain('approval author not verified (no GitHub token)');
  });
});

describe('gf deviations-approvals', () => {
  it('is registered, and without a token warns and exits 0', async () => {
    commitAs('owner', doc(entry('D-1', 'approved')), { CODEOWNERS: '* @owner\n' });
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GITHUB_ACTIONS', '');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['deviations-approvals', '--file', FILE(), '--codeowners', path.join(repo, 'CODEOWNERS')])).toBe(0);
    const text = out.mock.calls.map((c) => String(c[0])).join('');
    expect(text).toContain('warning deviations.approval DEVIATIONS.md[D-1]: D-1: approval author not verified (no GitHub token)');
    expect(text).toContain('1 approved entries: 0 verified');
  });

  it('in CI (GITHUB_ACTIONS=true) a missing token is an error, exit 2', async () => {
    commitAs('owner', doc(entry('D-1', 'approved')), { CODEOWNERS: '* @owner\n' });
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['deviations-approvals', '--file', FILE(), '--codeowners', path.join(repo, 'CODEOWNERS')])).toBe(2);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/no GitHub token in CI/);
  });

  it('in a pull request reads CODEOWNERS from the base branch, else from the working copy', async () => {
    commitAs('owner', doc(entry('D-1', 'proposed')), { CODEOWNERS: '* @owner\n' });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo });
    commitAs('mallory', doc(entry('D-1', 'approved')), { CODEOWNERS: '* @mallory\n' });
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GITHUB_ACTIONS', '');
    const run = async (base: string) => {
      vi.stubEnv('GITHUB_BASE_REF', base);
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await main(['deviations-approvals', '--file', FILE()]);
      const text = out.mock.calls.map((c) => String(c[0])).join('');
      vi.restoreAllMocks();
      return text;
    };
    expect(await run('main')).toContain('code owners: owner\n');
    expect(await run('')).toContain('code owners: mallory\n');
    expect(await run('no-such-branch')).toContain('code owners: mallory\n');
  });

  it('exits 2 when CODEOWNERS names no owner for DEVIATIONS.md', async () => {
    commitAs('owner', doc(entry('D-1', 'approved')), { CODEOWNERS: '# nobody\n' });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['deviations-approvals', '--file', FILE(), '--codeowners', path.join(repo, 'CODEOWNERS')])).toBe(2);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/no code owner/);
  });
});
