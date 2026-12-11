import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadTree, parseFrontmatter } from '../src/index.ts';
import type { Tree } from '../src/index.ts';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const SMALL = path.join(FIX, 'small');

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

/** Copy fixture `small` to a temp dir and overwrite (or add) the given files. */
function copyWith(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-load-'));
  temps.push(dir);
  fs.cpSync(SMALL, dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}

const onlyFinding = (t: Tree, file: string) => {
  expect(t.parseErrors).toHaveLength(1);
  const f = t.parseErrors[0]!;
  expect(f).toMatchObject({ rule: 'parse', file, level: 'error', spec: 'SPEC.md §3' });
  return f;
};

describe('loadTree', () => {
  it('loads a small tree into the Tree shape', () => {
    const t = loadTree(SMALL);
    expect(t.name).toBe('small');
    expect(t.root).toBe(path.resolve(SMALL));
    expect(t.parseErrors).toEqual([]);
    expect(t.factory).toMatchObject({ schemaVersion: '0.1', name: 'small', workerDefaults: { model: 'claude-haiku-5-5' } });

    expect(Object.keys(t.workers).sort()).toEqual(['doer', 'foreman']);
    expect(t.workers.foreman!.meta).toEqual({ workerRole: 'foreman', description: 'Runs the factory.' });
    expect(t.workers.foreman!.body).toBe('You run the factory.\n');
    expect(t.workers.foreman!.dir).toBe('workers/foreman');
    expect(t.workers.foreman!.skills).toEqual([]);

    const doIt = t.workers.doer!.skills[0]!;
    expect(doIt).toEqual({
      name: 'do-it',
      dir: 'workers/doer/skills/do-it',
      meta: { name: 'do-it', description: 'Does it.' },
      body: 'Run the script.\n',
      scripts: ['a.py', 'run.sh'],
    });

    expect(t.automations.nightly!.meta).toMatchObject({ triggers: [{ provider: 'schedule', event: 'cron_fired' }] });
    expect(t.automations.nightly!.body).toBe('Run the nightly sweep.\n');
    expect(t.scorers.quality).toEqual({ meta: { name: 'Quality', target: 'run' }, body: 'Score the run from 0 to 1.\n' });
    expect(t.runners).toEqual({ default: { platform: { os: 'linux' } } });
    expect(t.webhooks).toEqual({ hook: { description: 'An inbound hook.' } });
    expect(t.benchmarks).toEqual({
      core: { suite: { name: 'Core', tasks: ['t1', 't2'] }, tasks: { t1: { title: 'First task' }, t2: { title: 'Second task' } } },
    });
  });

  it('lists every file tree-relative with forward slashes, sorted', () => {
    const t = loadTree(SMALL);
    expect(t.files).toContain('factory.yaml');
    expect(t.files).toContain('stages/plan.md');
    expect(t.files).toContain('workers/doer/skills/do-it/scripts/run.sh');
    expect(t.files.every((f) => !f.includes('\\'))).toBe(true);
    expect(t.files).toEqual([...t.files].sort());
  });

  it('finds skills/ nested at any depth, sorted by directory', () => {
    const t = loadTree(SMALL);
    expect(t.skills.map((s) => s.dir)).toEqual(['skills/alpha/inner', 'skills/shared', 'skills/zeta']);
    expect(t.skills.map((s) => s.name)).toEqual(['inner', 'shared', 'zeta']);
    expect(t.workers.doer!.skills.map((s) => s.dir)).toEqual([
      'workers/doer/skills/do-it',
      'workers/doer/skills/group/deep/nested-skill',
    ]);
    // no `name` in frontmatter: the directory name is the skill name
    expect(t.workers.doer!.skills[1]!.name).toBe('nested-skill');
  });

  it('a CRLF + BOM worker.md loads exactly like its LF twin', () => {
    const lf = '---\ndescription: Does the work.\nrunner: default\n---\nLine one.\n\nLine two.\n';
    const crlfBom = '\uFEFF' + lf.replace(/\n/g, '\r\n');
    const cr = lf.replace(/\n/g, '\r');
    const a = loadTree(copyWith({ 'workers/doer/worker.md': lf }));
    const b = loadTree(copyWith({ 'workers/doer/worker.md': crlfBom }));
    const c = loadTree(copyWith({ 'workers/doer/worker.md': cr }));
    expect(b.parseErrors).toEqual([]);
    expect(c.parseErrors).toEqual([]);
    expect(b.workers.doer!.meta).toEqual(a.workers.doer!.meta);
    expect(b.workers.doer!.body).toBe(a.workers.doer!.body);
    expect(c.workers.doer!.meta).toEqual(a.workers.doer!.meta);
    expect(c.workers.doer!.body).toBe(a.workers.doer!.body);
    expect(a.workers.doer!.body).toBe('Line one.\n\nLine two.\n');
  });

  it('a CRLF + BOM factory.yaml loads like its LF twin', () => {
    const lf = fs.readFileSync(path.join(SMALL, 'factory.yaml'), 'utf8').replace(/\r\n/g, '\n');
    const t = loadTree(copyWith({ 'factory.yaml': '\uFEFF' + lf.replace(/\n/g, '\r\n') }));
    expect(t.parseErrors).toEqual([]);
    expect(t.factory).toEqual(loadTree(SMALL).factory);
  });

  it('a duplicate key in factory.yaml is a parse error citing SPEC.md §3', () => {
    const t = loadTree(copyWith({ 'factory.yaml': 'schemaVersion: "0.1"\nname: small\nname: again\n' }));
    const f = onlyFinding(t, 'factory.yaml');
    expect(f.message).toMatch(/^factory\.yaml: /);
    expect(f.message).toMatch(/unique/i);
    expect(t.factory).toEqual({});
  });

  it('duplicate keys are rejected in every YAML file and in frontmatter', () => {
    for (const rel of [
      'runners/default.yaml',
      'webhooks/hook.yaml',
      'benchmarks/core/suite.yaml',
      'benchmarks/core/tasks/t1.yaml',
      'workers/doer/worker.md',
      'workers/doer/skills/do-it/SKILL.md',
    ]) {
      const dup = rel.endsWith('.md') ? '---\na: 1\na: 2\n---\nbody\n' : 'a: 1\na: 2\n';
      onlyFinding(loadTree(copyWith({ [rel]: dup })), rel);
    }
  });

  it('a YAML file that is not a single mapping is a parse error', () => {
    const t = loadTree(copyWith({ 'runners/default.yaml': '- a\n- b\n' }));
    expect(onlyFinding(t, 'runners/default.yaml').message).toMatch(/mapping/);
    expect(t.runners.default).toEqual({});
  });

  it('a worker.md without an opening --- is a parse error, and the tree still loads', () => {
    const t = loadTree(copyWith({ 'workers/doer/worker.md': 'just a body, no fence\n' }));
    expect(onlyFinding(t, 'workers/doer/worker.md').message).toMatch(/--- frontmatter fence/);
    expect(t.workers.doer).toMatchObject({ meta: {}, body: '', dir: 'workers/doer' });
    expect(t.workers.doer!.skills).toHaveLength(2);
    expect(t.name).toBe('small');
  });

  it('automation.md and scorer.md also require the opening fence; SKILL.md does not', () => {
    for (const rel of ['automations/nightly/automation.md', 'scorers/quality/scorer.md']) {
      onlyFinding(loadTree(copyWith({ [rel]: 'no fence\n' })), rel);
    }
    const t = loadTree(copyWith({ 'workers/doer/skills/do-it/SKILL.md': 'plain text\n' }));
    expect(t.parseErrors).toEqual([]);
    expect(t.workers.doer!.skills[0]).toMatchObject({ name: 'do-it', meta: {}, body: 'plain text\n' });
  });

  it('an unclosed fence and non-mapping frontmatter are parse errors', () => {
    const a = loadTree(copyWith({ 'workers/doer/worker.md': '---\nworkerRole: custom\nnever closes\n' }));
    expect(onlyFinding(a, 'workers/doer/worker.md').message).toMatch(/never closes/);
    const b = loadTree(copyWith({ 'workers/doer/worker.md': '---\n- a\n- b\n---\nbody\n' }));
    expect(onlyFinding(b, 'workers/doer/worker.md').message).toMatch(/mapping/);
  });

  it('skips .git', () => {
    const t = loadTree(copyWith({ '.git/HEAD': 'ref: refs/heads/main\n', '.git/skills/x/SKILL.md': 'x\n' }));
    expect(t.files.some((f) => f.startsWith('.git'))).toBe(false);
  });

  it('the small fixture has no tree.ignored warning', () => {
    expect(loadTree(SMALL).parseErrors).toEqual([]);
  });

  it('a file the loader skips is a tree.ignored warning, and the tree still loads', () => {
    const t = loadTree(copyWith({
      'workers/helper/notes.md': 'no worker.md here\n',
      'workers/README.md': 'loose file\n',
      'automations/later/notes.md': 'no automation.md\n',
      'scorers/draft/rubric.md': 'no scorer.md\n',
      'runners/big.yml': 'platform: {os: linux}\n',
      'runners/nested/x.yaml': 'platform: {os: linux}\n',
      'webhooks/hook2.yml': 'description: x\n',
      'benchmarks/other/tasks/t1.yaml': 'title: x\n',
      'benchmarks/core/tasks/t3.yml': 'title: x\n',
    }));
    const ignored = t.parseErrors.filter((f) => f.rule === 'tree.ignored');
    expect(ignored.every((f) => f.level === 'warning' && f.spec === 'SPEC.md §2')).toBe(true);
    expect(ignored.map((f) => f.file)).toEqual([
      'automations/later',
      'benchmarks/core/tasks/t3.yml',
      'benchmarks/other',
      'runners/big.yml',
      'runners/nested',
      'scorers/draft',
      'webhooks/hook2.yml',
      'workers/README.md',
      'workers/helper',
    ]);
    expect(ignored.find((f) => f.file === 'workers/helper')!.message).toMatch(/no worker\.md/);
    expect(ignored.find((f) => f.file === 'webhooks/hook2.yml')!.message).toMatch(/\.yaml/);
    expect(t.parseErrors.filter((f) => f.rule !== 'tree.ignored')).toEqual([]);
    expect(Object.keys(t.workers).sort()).toEqual(['doer', 'foreman']);
  });

  it('missing factory.yaml throws', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-load-'));
    temps.push(empty);
    expect(() => loadTree(empty)).toThrow(`no factory.yaml in ${path.resolve(empty)}`);
  });
});

/** Make a directory link: a symlink if allowed, else a junction (Windows without symlink privilege). */
function linkDir(target: string, link: string): 'dir' | 'junction' | null {
  try {
    fs.symlinkSync(target, link, 'dir');
    return 'dir';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
  }
  try {
    fs.symlinkSync(path.resolve(target), link, 'junction');
    return 'junction';
  } catch {
    return null;
  }
}

const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-link-probe-'));
temps.push(probe);
fs.mkdirSync(path.join(probe, 'target'));
const LINK_KIND = linkDir(path.join(probe, 'target'), path.join(probe, 'link'));

describe('symlinks', () => {
  it.skipIf(LINK_KIND === null)('a symlink in the tree is a tree.symlink warning and is not followed', () => {
    // A skill outside the tree, linked into skills/: following the link would load it.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-outside-'));
    temps.push(outside);
    fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: smuggled\n---\nfrom outside\n');
    const dir = copyWith();
    expect(linkDir(outside, path.join(dir, 'skills', 'linked'))).not.toBeNull();

    const t = loadTree(dir);
    expect(t.parseErrors).toHaveLength(1);
    expect(t.parseErrors[0]).toMatchObject({ rule: 'tree.symlink', level: 'warning', file: 'skills/linked', spec: 'SPEC.md §2' });
    expect(t.parseErrors[0]!.message).toContain('skills/linked');
    expect(t.skills.map((s) => s.name)).not.toContain('smuggled');
    expect(t.files.some((f) => f.startsWith('skills/linked'))).toBe(false);
  });

  it.skipIf(LINK_KIND === null)('a linked factory.yaml is not followed, so the tree has no factory.yaml and loading throws', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-outside-'));
    temps.push(real);
    fs.copyFileSync(path.join(SMALL, 'factory.yaml'), path.join(real, 'factory.yaml'));
    const dir = copyWith();
    const link = path.join(dir, 'factory.yaml');
    fs.rmSync(link);
    // A file symlink when allowed; otherwise (Windows without the privilege) a junction named factory.yaml.
    try {
      fs.symlinkSync(path.join(real, 'factory.yaml'), link, 'file');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
      expect(linkDir(real, link)).not.toBeNull();
    }
    expect(fs.existsSync(link)).toBe(true); // the link resolves; only the no-follow rule makes it missing
    expect(() => loadTree(dir)).toThrow(`no factory.yaml in ${path.resolve(dir)}`);
  });
});

describe('parseFrontmatter', () => {
  it('splits meta and body; empty frontmatter is {}', () => {
    expect(parseFrontmatter('---\na: 1\n---\nbody\n', 'x.md')).toEqual({ meta: { a: 1 }, body: 'body\n' });
    expect(parseFrontmatter('---\n---\nbody', 'x.md')).toEqual({ meta: {}, body: 'body' });
  });

  it('without an opening fence: lenient by default, throws naming the file when required', () => {
    expect(parseFrontmatter('plain', 'x.md')).toEqual({ meta: {}, body: 'plain' });
    expect(() => parseFrontmatter('plain', 'dir/worker.md', { required: true })).toThrow(/^dir\/worker\.md: /);
  });

  it('bad YAML throws an Error naming the file', () => {
    expect(() => parseFrontmatter('---\na: [\n---\n', 'w.md')).toThrow(/^w\.md: /);
  });
});
