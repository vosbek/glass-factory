import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { loadTree, loadVocabulary } from '@glass-factory/tree';
import type { Tree, Vocabulary } from '@glass-factory/tree';
import { main } from '../gf.ts';
import '../commands.ts';
import { deviationStatuses, lintDeviations, loadDeviations, runDeviations } from './deviations.ts';
import type { Deviation } from './deviations.ts';
import { loadStatements } from './statements.ts';
import type { Statement } from './statements.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const PASS = path.join(REPO, 'conformance', 'fixtures', 'pass');
const TINY = path.join(PASS, 'tiny');

const temps: string[] = [];
const tmpDir = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

/** Write `text` to a temp DEVIATIONS.md and load it. */
const parse = (text: string): Deviation[] => {
  const f = path.join(tmpDir('gf-dev-'), 'DEVIATIONS.md');
  fs.writeFileSync(f, text);
  return loadDeviations(f);
};

/** A copy of the tiny pass fixture with the given files added or overwritten, loaded. */
const tree = (files: Record<string, string> = {}): Tree => {
  const dir = tmpDir('gf-dev-tree-');
  fs.cpSync(TINY, dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return loadTree(dir);
};
const automation = (front: string) => ({ 'automations/go/automation.md': `---\nworker: doer\n${front}---\nGo.\n` });

const VOCAB: Vocabulary = {
  harnessTypes: ['claude-code'],
  providers: {
    github: { events: ['issues_opened'], filterKeys: ['repository', 'label'] },
    schedule: { events: ['cron_fired'], filterKeys: [] },
  },
  signatureSchemes: ['github-sha256'],
  models: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
  extensions: { 'x-glass-factory': ['limits', 'fences'] },
};

const entry = (id: string, o: { cls?: string; stmts?: string; status?: string; approved?: string | null; title?: string; omit?: string[] } = {}) => {
  const status = o.status ?? 'approved';
  const approved = o.approved === undefined ? (status === 'approved' ? 'owner, 2026-12-11, design review' : null) : o.approved;
  const bullets: Array<[string, string]> = [
    ['Class', o.cls ?? (id.startsWith('L-') ? 'limit' : 'gap-fill')],
    ['What differs', 'Something small.'],
    ['Why', 'A good reason.'],
    ['Statements', o.stmts ?? 'S-001'],
    ['Status', status],
  ];
  if (approved !== null) bullets.push(['Approved by', approved]);
  return [`## ${id} · ${o.title ?? 'A title'}`, ...bullets.filter(([k]) => !o.omit?.includes(k)).map(([k, v]) => `- **${k}:** ${v}`), ''].join('\n');
};
const doc = (...entries: string[]) => `# Deviations\n\nPreface paragraph.\n\n${entries.join('\n')}`;

const stmt = (s: Partial<Statement> = {}): Statement => ({
  id: 'S-001',
  section: '4',
  sources: ['SPEC.md:70'],
  quote: 'q',
  summary: 's',
  kind: 'silent',
  status: 'gap-fill',
  deviation: 'D-1',
  ...s,
});

const lint = (devs: Deviation[], o: { statements?: Statement[]; trees?: Tree[]; strict?: boolean; vocabulary?: Vocabulary } = {}) =>
  lintDeviations(devs, o.statements ?? [stmt()], o.trees ?? [], o.vocabulary ?? VOCAB, { strict: o.strict ?? false });
const rules = (fs: { rule: string }[]) => fs.map((f) => f.rule);
const errors = <T extends { level: string }>(fs: T[]): T[] => fs.filter((f) => f.level === 'error');

describe('loadDeviations', () => {
  it('reads each entry: id, title, class list, what differs, why, statements, status and approver', () => {
    const [d, l] = parse(doc(entry('D-1', { cls: 'extension, gap-fill', stmts: 'S-001, S-002' }), entry('L-1', { status: 'proposed' })));
    expect(d).toMatchObject({
      id: 'D-1',
      title: 'A title',
      class: ['extension', 'gap-fill'],
      whatDiffers: 'Something small.',
      why: 'A good reason.',
      statements: ['S-001', 'S-002'],
      status: 'approved',
      approvedBy: 'owner, 2026-12-11, design review',
    });
    expect(l).toMatchObject({ id: 'L-1', class: ['limit'], status: 'proposed' });
    expect(l!.approvedBy).toBeUndefined();
  });

  it('a missing file is an empty log', () => expect(loadDeviations(path.join(tmpDir('gf-dev-'), 'none.md'))).toEqual([]));

  it('reads CRLF line endings and a byte order mark like LF', () => {
    const text = doc(entry('D-1'));
    expect(parse(`${String.fromCharCode(0xfeff)}${text.replace(/\n/g, '\r\n')}`)).toEqual(parse(text));
  });

  it('deviationStatuses maps each id to its status', () => {
    const f = path.join(tmpDir('gf-dev-'), 'DEVIATIONS.md');
    fs.writeFileSync(f, doc(entry('D-1'), entry('L-1', { status: 'proposed' })));
    expect([...deviationStatuses(f)]).toEqual([['D-1', 'approved'], ['L-1', 'proposed']]);
  });
});

describe('lintDeviations: deviations.format', () => {
  it('a leading BOM does not hide the first entry', () => {
    expect(parse(`\uFEFF${doc(entry('D-1'))}`).map((d) => d.id)).toEqual(['D-1']);
  });

  it('a well-formed approved entry gives nothing', () => expect(lint(parse(doc(entry('D-1'))))).toEqual([]));

  it('an entry missing Why gives deviations.format naming the entry and the bullet', () => {
    const f = lint(parse(doc(entry('D-1', { omit: ['Why'] }))));
    expect(rules(f)).toEqual(['deviations.format']);
    expect(f[0]!.level).toBe('error');
    expect(f[0]!.message).toMatch(/D-1.*Why/);
    expect(f[0]!.file).toBe('DEVIATIONS.md');
  });

  it('every required bullet is checked', () => {
    for (const b of ['Class', 'What differs', 'Statements', 'Status']) {
      expect(rules(lint(parse(doc(entry('D-1', { omit: [b] }))))), b).toContain('deviations.format');
    }
  });

  it('an approved entry needs Approved by as "<name>, <YYYY-MM-DD>, <where>"; a proposed one must not have it', () => {
    expect(rules(lint(parse(doc(entry('D-1', { approved: null })))))).toEqual(['deviations.format']);
    expect(rules(lint(parse(doc(entry('D-1', { approved: 'owner' })))))).toEqual(['deviations.format']);
    expect(rules(lint(parse(doc(entry('D-1', { approved: 'owner, 11 Dec, review' })))))).toEqual(['deviations.format']);
    expect(rules(errors(lint(parse(doc(entry('D-1', { status: 'proposed', approved: 'owner, 2026-12-11, review' }))))))).toEqual(['deviations.format']);
  });

  it('a malformed heading, an unknown or repeated bullet, bullets out of order or a stray line give deviations.format', () => {
    expect(rules(lint(parse(doc(entry('D-1').replace('## D-1 · A title', '## D-1 A title')))))).toEqual(['deviations.format']);
    expect(rules(lint(parse(doc(entry('D-1').replace('## D-1 · A title', '## X-1 · A title')))))).toContain('deviations.format');
    expect(rules(lint(parse(doc(entry('D-1').replace('- **Why:**', '- **Because:**')))))).toContain('deviations.format');
    expect(rules(lint(parse(doc(`${entry('D-1').trimEnd()}\n- **Why:** Again.\n`))))).toEqual(['deviations.format']);
    expect(rules(lint(parse(doc(entry('D-1').replace(/(- \*\*What differs:\*\*.*)\n(- \*\*Why:\*\*.*)/, '$2\n$1')))))).toEqual(['deviations.format']);
    expect(rules(lint(parse(doc(entry('D-1').replace('- **Why:** A good reason.', '- **Why:** A good reason.\ncontinued on a second line')))))).toEqual(['deviations.format']);
  });

  it('a repeated id gives deviations.format', () => {
    expect(rules(lint(parse(doc(entry('D-1'), entry('D-1')))))).toEqual(['deviations.format']);
  });

  it('class must be limit, gap-fill, extension or deviation; an L- entry is a limit and a D- entry is not', () => {
    expect(rules(lint(parse(doc(entry('D-1', { cls: 'whim' })))))).toContain('deviations.format');
    expect(rules(lint(parse(doc(entry('L-1', { cls: 'gap-fill' })))))).toContain('deviations.format');
    expect(rules(lint(parse(doc(entry('D-1', { cls: 'limit' })))))).toContain('deviations.format');
  });

  it('statements must be S- ids from statements.yaml, or "none"', () => {
    expect(rules(lint(parse(doc(entry('D-1', { stmts: 'S-001, S-999' })))))).toEqual(['deviations.format']);
    expect(rules(lint(parse(doc(entry('D-1', { stmts: 'the chains' })))))).toContain('deviations.format');
    expect(lint(parse(doc(entry('D-1'), entry('D-2', { cls: 'deviation', stmts: 'none' }))))).toEqual([]);
  });
});

describe('lintDeviations: deviations.unlogged', () => {
  it('a statement pointing at a D-n that does not exist gives deviations.unlogged', () => {
    const f = lint(parse(doc(entry('D-1'))), { statements: [stmt(), stmt({ id: 'S-002', deviation: 'D-7' })] });
    expect(rules(f)).toEqual(['deviations.unlogged']);
    expect(f[0]!.level).toBe('error');
    expect(f[0]!.message).toMatch(/S-002.*D-7/);
  });

  it('a limit, gap-fill, extension or deviation statement without a deviation id gives deviations.unlogged', () => {
    for (const status of ['limit', 'gap-fill', 'extension', 'deviation'] as const) {
      expect(rules(lint(parse(doc(entry('D-1'))), { statements: [stmt(), stmt({ id: 'S-002', status, deviation: undefined })] })), status).toEqual(['deviations.unlogged']);
    }
    expect(lint(parse(doc(entry('D-1'))), { statements: [stmt(), stmt({ id: 'S-002', status: 'carried', deviation: undefined })] })).toEqual([]);
  });

  it('the entry must list the statement that cites it, and its class must cover the statement\'s status', () => {
    const devs = parse(doc(entry('D-1', { stmts: 'S-001' })));
    expect(rules(lint(devs, { statements: [stmt(), stmt({ id: 'S-002' })] }))).toEqual(['deviations.unlogged']);
    expect(rules(lint(devs, { statements: [stmt({ status: 'extension' })] }))).toEqual(['deviations.unlogged']);
  });

  it('a proposed entry is a warning, and an error with strict', () => {
    const devs = parse(doc(entry('L-1', { status: 'proposed' })));
    const statements = [stmt({ status: 'limit', deviation: 'L-1' })];
    const loose = lint(devs, { statements });
    expect(rules(loose)).toEqual(['deviations.unlogged']);
    expect(loose[0]!.level).toBe('warning');
    expect(loose[0]!.message).toMatch(/L-1.*proposed/);
    const strict = lint(devs, { statements, strict: true });
    expect(rules(strict)).toEqual(['deviations.unlogged']);
    expect(strict[0]!.level).toBe('error');
  });
});

describe('lintDeviations: deviations.vocabulary', () => {
  const vocab = (t: Tree) => lint(parse(doc(entry('D-1'))), { trees: [t] });

  it('the tiny fixture uses nothing outside the vocabulary', () => expect(vocab(tree())).toEqual([]));

  it('a tree using x-other: {} gives deviations.vocabulary at the file and path', () => {
    const t = tree({ 'factory.yaml': `${fs.readFileSync(path.join(TINY, 'factory.yaml'), 'utf8')}x-other: {}\n` });
    const f = vocab(t);
    expect(rules(f)).toEqual(['deviations.vocabulary']);
    expect(f[0]).toMatchObject({ file: 'factory.yaml', path: 'x-other', level: 'error' });
    expect(f[0]!.message).toContain('x-other');
  });

  it('an x- key nested in a worker, runner or trigger is found too', () => {
    const t = tree({
      'runners/box.yaml': 'platform:\n  os: linux\n  linux:\n    dockerImage: node:22\n  x-other: 1\n',
      ...automation('triggers:\n  - provider: github\n    event: issues_opened\n    x-weird: true\n'),
    });
    const f = vocab(t);
    expect(rules(f)).toEqual(['deviations.vocabulary', 'deviations.vocabulary']);
    expect(f.map((x) => `${x.file}#${x.path}`).sort()).toEqual(['automations/go/automation.md#triggers[0].x-weird', 'runners/box.yaml#platform.x-other']);
  });

  it('x-glass-factory with a sub-key outside the vocabulary gives deviations.vocabulary; known sub-keys pass', () => {
    const base = fs.readFileSync(path.join(TINY, 'factory.yaml'), 'utf8');
    expect(vocab(tree({ 'factory.yaml': `${base}x-glass-factory:\n  limits: {maxTurns: 40}\n  fences: []\n` }))).toEqual([]);
    const f = vocab(tree({ 'factory.yaml': `${base}x-glass-factory:\n  limits: {}\n  turbo: true\n` }));
    expect(rules(f)).toEqual(['deviations.vocabulary']);
    expect(f[0]).toMatchObject({ file: 'factory.yaml', path: 'x-glass-factory.turbo' });
    expect(rules(vocab(tree({ 'factory.yaml': `${base}x-glass-factory: on\n` })))).toEqual(['deviations.vocabulary']);
  });

  it('a name that merely starts with x- inside a name-keyed map is not an extension key', () => {
    const t = tree({ 'workers/doer/worker.md': '---\nmcpServers:\n  x-ray:\n    url: https://example.com/mcp\n---\nDo it.\n' });
    expect(vocab(t)).toEqual([]);
  });

  it('an automation trigger with a provider outside the vocabulary gives deviations.vocabulary', () => {
    const f = vocab(tree(automation('triggers:\n  - provider: gitlab\n    event: issues_opened\n')));
    expect(rules(f)).toEqual(['deviations.vocabulary']);
    expect(f[0]).toMatchObject({ file: 'automations/go/automation.md', path: 'triggers[0].provider' });
    expect(f[0]!.message).toContain('gitlab');
  });

  it('an automation trigger with an event outside its provider\'s vocabulary gives deviations.vocabulary', () => {
    const f = vocab(tree(automation('triggers:\n  - provider: github\n    event: cron_fired\n')));
    expect(rules(f)).toEqual(['deviations.vocabulary']);
    expect(f[0]).toMatchObject({ path: 'triggers[0].event' });
    expect(f[0]!.message).toMatch(/cron_fired.*github/);
  });

  it('an automation trigger with a filter key outside its provider\'s vocabulary gives deviations.vocabulary', () => {
    const ok = automation('triggers:\n  - provider: github\n    event: issues_opened\n    filter:\n      repository: tiny\n      label: bug\n');
    expect(vocab(tree(ok))).toEqual([]);
    const f = vocab(tree(automation('triggers:\n  - provider: github\n    event: issues_opened\n    filter:\n      author: me\n')));
    expect(rules(f)).toEqual(['deviations.vocabulary']);
    expect(f[0]).toMatchObject({ path: 'triggers[0].filter.author' });
  });
});

describe('lintDeviations: deviations.vocabulary on models', () => {
  const vocab = (t: Tree) => lint(parse(doc(entry('D-1'))), { trees: [t] });
  const base = () => fs.readFileSync(path.join(TINY, 'factory.yaml'), 'utf8');
  const ARN = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/x';

  it('a logical model name from the vocabulary passes everywhere a model is set', () => {
    const t = tree({
      'workers/doer/worker.md': '---\nharness:\n  type: claude-code\n  model: claude-sonnet-5-5\n---\nDo it.\n',
      ...automation('model: claude-haiku-5-5\n'),
    });
    expect(vocab(t)).toEqual([]);
  });

  it('an ARN or an unknown name in model or harness.model is an error that never echoes the value', () => {
    const t = tree({
      'factory.yaml': base().replace('model: claude-haiku-5-5', `model: ${ARN}`) + `scorerDefaults:\n  model: gpt-x\n`,
      'workers/doer/worker.md': `---\nharness:\n  type: claude-code\n  model: "${ARN}"\n---\nDo it.\n`,
      ...automation('model: claude-unknown\n'),
      'scorers/q/scorer.md': `---\nname: Q\nmodel: ${ARN}\n---\nScore it.\n`,
    });
    const f = vocab(t);
    expect(rules(f).every((r) => r === 'deviations.vocabulary')).toBe(true);
    expect(f.map((x) => `${x.file}#${x.path}`).sort()).toEqual([
      'automations/go/automation.md#model',
      'factory.yaml#scorerDefaults.model',
      'factory.yaml#workerDefaults.model',
      'scorers/q/scorer.md#model',
      'workers/doer/worker.md#harness.model',
    ]);
    const text = JSON.stringify(f);
    expect(text).not.toContain('123456789012');
    expect(text).not.toContain('gpt-x');
    expect(text).not.toContain('claude-unknown');
  });

  it('benchmark configuration models and the correctness scorer model are checked', () => {
    const t = tree({
      'benchmarks/b/suite.yaml': `name: B\nworker: doer\ntasks: [t1]\ncorrectnessScorer:\n  model: ${ARN}\nconfigurations:\n  - name: c1\n    workers:\n      - worker: doer\n        model: claude-haiku-5-5\n      - worker: doer\n        harness: {type: claude-code, model: ${ARN}}\n`,
      'benchmarks/b/tasks/t1.yaml': 'title: T1\nprompt: Do it.\n',
    });
    const f = vocab(t);
    expect(f.map((x) => `${x.file}#${x.path}`).sort()).toEqual([
      'benchmarks/b/suite.yaml#configurations[0].workers[1].harness.model',
      'benchmarks/b/suite.yaml#correctnessScorer.model',
    ]);
    expect(JSON.stringify(f)).not.toContain('123456789012');
  });

  it('null and "" are not model names and pass (inherit; the harness default)', () => {
    const t = tree({
      'workers/doer/worker.md': '---\nharness:\n  type: claude-code\n  model: ""\n---\nDo it.\n',
      ...automation('model: null\n'),
    });
    expect(vocab(t)).toEqual([]);
  });
});

describe('lintDeviations: deviations.vocabulary on webhook signature schemes', () => {
  const vocab = (t: Tree) => lint(parse(doc(entry('D-1'))), { trees: [t] });

  it('a signatureScheme in the vocabulary passes; any other is an error', () => {
    expect(vocab(tree({ 'webhooks/hook.yaml': 'authMode: signature\nsignatureScheme: github-sha256\nsecretName: HOOK_SECRET\n' }))).toEqual([]);
    const f = vocab(tree({ 'webhooks/hook.yaml': 'authMode: signature\nsignatureScheme: stripe\nsecretName: HOOK_SECRET\n' }));
    expect(rules(f)).toEqual(['deviations.vocabulary']);
    expect(f[0]).toMatchObject({ file: 'webhooks/hook.yaml', path: 'signatureScheme' });
    expect(f[0]!.message).toContain('stripe');
  });
});

describe('the repository', () => {
  const statements = loadStatements();
  const devs = loadDeviations();

  it('DEVIATIONS.md has no finding against statements.yaml, even with --strict', () => {
    expect(lintDeviations(devs, statements, [], loadVocabulary(), { strict: true })).toEqual([]);
  });

  it('logs D-1 to D-22, D-24 to D-32, L-1 to L-17, L-19 to L-23, one L- entry per limit statement, every entry approved under the owner\'s delegation', () => {
    const byId = new Map(devs.map((d) => [d.id, d]));
    for (let n = 1; n <= 22; n++) expect(byId.get(`D-${n}`)?.status, `D-${n}`).toBe('approved');
    // D-31: run files (plan 5).
    for (const n of [24, 25, 26, 27, 28, 29, 30, 31, 32]) expect(byId.get(`D-${n}`)?.status, `D-${n}`).toBe('approved');
    for (let n = 1; n <= 17; n++) expect(byId.get(`L-${n}`)?.status, `L-${n}`).toBe('approved');
    // L-19: AgentCore's 8-hour session lifetime (final review I-1); L-20: a session's tools hold the runner role (I-2).
    expect(byId.get('L-19')?.status).toBe('approved');
    expect(byId.get('L-20')?.status).toBe('approved');
    // L-21 to L-23: the surface (plan 3), logged and approved on 2026-12-14.
    const surface = ['L-21', 'L-22', 'L-23'];
    for (const id of surface) expect(byId.get(id)?.status, id).toBe('approved');
    // L-18 (AWS role federation not offered) was removed when S-046 was wired: its id is not reused.
    expect(byId.has('L-18')).toBe(false);
    // D-23 (reservations sized by model) is part of D-1: its id is not reused.
    expect(byId.has('D-23')).toBe(false);
    expect(devs).toHaveLength(53);
    for (const d of devs) {
      expect(d.status, d.id).toBe('approved');
      // Plan 3's surface entries were approved on 2026-12-14, plan 5's run files (D-31) and child briefs (D-32) on 2026-12-15.
      const day = surface.includes(d.id) ? '2026-12-14' : d.id === 'D-31' || d.id === 'D-32' ? '2026-12-15' : '2026-12-11';
      expect(d.approvedBy, d.id).toBe(`owner, ${day}, owner instruction: solo training tool, agents may approve and merge`);
    }
    const limits = statements.filter((s) => s.status === 'limit');
    const isLimit = (id: string) => limits.some((s) => s.id === id);
    // Each limit statement has its own L- entry, listing that statement alone.
    const ids = (xs: string[][]) => xs.map((x) => x.join(',')).sort();
    expect(ids(devs.filter((d) => d.id.startsWith('L-') && d.statements.some(isLimit)).map((d) => d.statements))).toEqual(ids(limits.map((s) => [s.id])));
    // The runtime's own limits (plans 2 and 4) are logged without marking any statement as a limit.
    expect(['L-9', 'L-10', 'L-11', 'L-12', 'L-15', 'L-16', 'L-17', 'L-19', 'L-20', ...surface].flatMap((id) => byId.get(id)!.statements).filter(isLimit)).toEqual([]);
  });

  it('no tracked file outside vendor/ holds a literal U+FEFF (write \\uFEFF instead; an editor can strip the literal)', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: REPO }).toString().split('\0').filter((f) => f !== '' && !f.startsWith('vendor/'));
    const bom = String.fromCharCode(0xfeff);
    expect(files.filter((f) => fs.existsSync(path.join(REPO, f)) && fs.readFileSync(path.join(REPO, f), 'utf8').includes(bom))).toEqual([]);
  });

  it('the pass fixtures use nothing outside the published vocabulary', () => {
    const trees = fs.readdirSync(PASS).map((n) => loadTree(path.join(PASS, n)));
    expect(lintDeviations([], [], trees, loadVocabulary(), { strict: true })).toEqual([]);
  });
});

describe('gf deviations', () => {
  async function gf(...argv: string[]): Promise<{ code: number; out: string }> {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await main(argv);
    return { code, out: out.mock.calls.map((c) => String(c[0])).join('') };
  }

  it('is registered', async () => expect((await gf('help')).out).toMatch(/^ {2}deviations$/m));

  it('lints DEVIATIONS.md against statements.yaml; proposed entries fail only with --strict', async () => {
    const dir = tmpDir('gf-dev-cli-');
    const file = path.join(dir, 'DEVIATIONS.md');
    fs.writeFileSync(file, doc(entry('L-1', { status: 'proposed' })));
    const statementsFile = path.join(dir, 'statements.yaml');
    fs.writeFileSync(statementsFile, YAML.stringify([stmt({ status: 'limit', deviation: 'L-1' })]));
    const args = ['--file', file, '--statements', statementsFile];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runDeviations(args)).toBe(0);
    expect(await runDeviations([...args, '--strict'])).toBe(1);
    const text = out.mock.calls.map((c) => String(c[0])).join('');
    expect(text).toContain('warning deviations.unlogged DEVIATIONS.md[L-1]: L-1 is proposed, not approved');
    expect(text).toContain('1 entries: 0 approved, 1 proposed');
  });

  it('with --trees, lints each tree against the vocabulary and fails on a finding', async () => {
    const bad = tree(automation('triggers:\n  - provider: gitlab\n    event: push\n')).root;
    const { code, out } = await gf('deviations', '--trees', TINY, bad);
    expect(code).toBe(1);
    expect(out).toMatch(/error deviations\.vocabulary .*automations\/go\/automation\.md\[triggers\[0\]\.provider\]/);
    expect(out).toContain('2 trees');
  });

  it('--trees needs at least one directory, and a directory needs --trees', async () => {
    expect((await gf('deviations', '--trees')).code).toBe(2);
    expect((await gf('deviations', TINY)).code).toBe(2);
  });

  it('a tree directory without factory.yaml is an error, not a crash', async () => {
    const { code, out } = await gf('deviations', '--trees', tmpDir('gf-dev-empty-'));
    expect(code).toBe(1);
    expect(out).toMatch(/no factory\.yaml/);
  });
});
