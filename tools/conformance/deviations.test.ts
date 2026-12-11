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
  signatureSchemes: [],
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

describe('the repository', () => {
  const statements = loadStatements();
  const devs = loadDeviations();

  it('DEVIATIONS.md has no error against statements.yaml, and every proposed entry is a warning', () => {
    const f = lintDeviations(devs, statements, [], loadVocabulary(), { strict: false });
    expect(errors(f)).toEqual([]);
    const proposed = devs.filter((d) => d.status === 'proposed').map((d) => d.id);
    expect(f.map((x) => x.path)).toEqual(proposed);
  });

  it('logs D-1 to D-4 approved, D-5 to D-10 proposed, and one L- entry per limit statement', () => {
    const byId = new Map(devs.map((d) => [d.id, d]));
    for (const id of ['D-1', 'D-2', 'D-3', 'D-4']) expect(byId.get(id)).toMatchObject({ status: 'approved', approvedBy: 'owner, 2026-12-11, design review' });
    for (const id of ['D-5', 'D-6', 'D-7', 'D-8', 'D-9', 'D-10']) expect(byId.get(id)?.status, id).toBe('proposed');
    const limits = statements.filter((s) => s.status === 'limit');
    expect(devs.filter((d) => d.id.startsWith('L-')).map((d) => d.statements)).toEqual(limits.map((s) => [s.id]));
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
