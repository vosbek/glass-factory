import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkIntegrity } from './integrity.ts';
import { listFiles, readPin, writePin } from './pin.ts';
import { renderReport } from './report.ts';
import { diffSpec, linesOf, runSpecWatch } from './watch.ts';
import type { SpecChange } from './watch.ts';

const REAL_VENDOR = join(__dirname, '..', '..', 'vendor', 'open-factory-spec');
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8' }).trim();

let root: string;
let upstream: string; // commit A = the vendored spec; commit B = the "0.2" edit
let commitA: string;
let commitB: string;
let commitWording: string; // from A: one non-normative docs sentence, nothing else
let vendor: string; // pinned at A
let n = 0;

const NEW_LINE = 'A webhook MUST declare a timeout.';
const REWORDED_FROM = /* SPEC.md:159, S-120 */ '- Every slug in `suite.yaml`\'s `tasks` list MUST have a matching';
const MOVED = 'Skills follow the standard `SKILL.md` directory convention.';

/** A fresh vendor dir pinned at `commit`. */
function pinnedVendor(commit: string): string {
  const dir = join(root, `vendor-${n++}`);
  writePin(dir, upstream, commit);
  return dir;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gf-watch-'));
  upstream = join(root, 'upstream');
  mkdirSync(upstream);
  for (const f of listFiles(REAL_VENDOR).filter((x) => x !== 'PINNED.yaml')) {
    mkdirSync(join(upstream, f, '..'), { recursive: true });
    cpSync(join(REAL_VENDOR, f), join(upstream, f));
  }
  writeFileSync(join(upstream, 'README.md'), 'not vendored\n');
  git(upstream, 'init', '-q');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'A: v0.1');
  commitA = git(upstream, 'rev-parse', 'HEAD');

  // B: reword one quoted line, move one quoted paragraph down three lines, add a §5.6 rule, bump schemaVersion.
  const lines = readFileSync(join(upstream, 'SPEC.md'), 'utf8').split('\n');
  const reworded = lines.findIndex((l) => l.startsWith(REWORDED_FROM));
  lines[reworded] = lines[reworded]!.replace('MUST have a matching', 'MUST have exactly one matching');
  const moved = lines.findIndex((l) => l.startsWith(MOVED));
  const [para] = lines.splice(moved, 1);
  lines.splice(moved + 3, 0, para!);
  const webhooks = lines.findIndex((l) => l.startsWith('### 5.6 Webhooks'));
  const scorers = lines.findIndex((l) => l.startsWith('### 5.7 Scorers'));
  lines.splice(scorers - 1, 0, NEW_LINE); // last line of §5.6, before its blank line
  expect(webhooks).toBeGreaterThan(0);
  const v = lines.findIndex((l) => l.includes('MUST declare `schemaVersion: "0.1"`'));
  lines[v] = lines[v]!.replace('"0.1"', '"0.2"');
  writeFileSync(join(upstream, 'SPEC.md'), lines.join('\n'));
  const schema = join(upstream, 'schemas', 'factory.schema.json');
  writeFileSync(schema, readFileSync(schema, 'utf8').replace('"const": "0.1"', '"const": "0.2"'));
  mkdirSync(join(upstream, 'examples'));
  writeFileSync(join(upstream, 'examples', 'x.md'), 'an example\n');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'B: v0.2 with webhook timeouts');
  commitB = git(upstream, 'rev-parse', 'HEAD');
  const branch = git(upstream, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(upstream, 'checkout', '-q', '-b', 'wording', commitA);
  writeFileSync(join(upstream, 'docs', 'runners.md'), `${readFileSync(join(upstream, 'docs', 'runners.md'), 'utf8')}\nThis page has one more plain sentence.\n`);
  git(upstream, 'commit', '-q', '-am', 'wording only');
  commitWording = git(upstream, 'rev-parse', 'HEAD');
  git(upstream, 'checkout', '-q', branch);

  vendor = pinnedVendor(commitA);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** 1-based line of the first line starting with `prefix` in upstream SPEC.md at HEAD. */
const upstreamLine = (prefix: string) => readFileSync(join(upstream, 'SPEC.md'), 'utf8').split('\n').findIndex((l) => l.startsWith(prefix)) + 1;
const stmt = (c: SpecChange, id: string) => c.statements.find((s) => s.id === id)!;

describe('diffSpec: the 0.1 → 0.2 fixture', () => {
  let change: SpecChange;
  beforeAll(() => {
    change = diffSpec(vendor, upstream);
  });

  it('reads both pins and the commit list', () => {
    expect(change.pinned).toBe(commitA);
    expect(change.upstream).toBe(commitB);
    expect(change.pinnedFound).toBe(true);
    expect(change.schemaVersion).toEqual({ from: '0.1', to: '0.2' });
    expect(change.commits).toEqual([{ sha: commitB, date: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), subject: 'B: v0.2 with webhook timeouts' }]);
    expect(change.files).toEqual([
      { path: 'SPEC.md', change: 'modified' },
      { path: 'schemas/factory.schema.json', change: 'modified' },
    ]);
  });

  it('marks the reworded statement changed and the moved one moved, with its new line', () => {
    expect(stmt(change, 'S-120')).toMatchObject({ state: 'changed', newSource: 'SPEC.md:160' }); // SPEC.md:159, reworded
    for (const id of ['S-032', 'S-033']) { // SPEC.md:89
      expect(stmt(change, id)).toMatchObject({ state: 'moved', newSource: `SPEC.md:${upstreamLine(MOVED)}` });
    }
    expect(upstreamLine(MOVED)).toBe(92);
    expect(stmt(change, 'S-001').state).toBe('changed'); // the schemaVersion line
    expect(stmt(change, 'S-004').state).toBe('unchanged');
    // §5.7 and §5.8 lines shifted down by the new §5.6 line: found verbatim one line lower
    expect(stmt(change, 'S-119')).toMatchObject({ state: 'moved', newSource: 'SPEC.md:159' });
  });

  it('a multi-line range statement left in place is unchanged', () => {
    expect(stmt(change, 'S-006').state).toBe('unchanged'); // SPEC.md:21-31
  });

  it('finds the new rule as new normative, and only it in SPEC.md', () => {
    const at = upstreamLine(NEW_LINE);
    expect(change.newNormative).toContainEqual({ source: `SPEC.md:${at}`, text: NEW_LINE });
    expect(change.newNormative.filter((x) => x.source.startsWith('SPEC.md:'))).toHaveLength(1);
  });

  it('groups line changes under the nearest heading and schema changes by pointer', () => {
    const webhooks = change.sections.find((s) => s.heading.includes('5.6 Webhooks'))!;
    expect(webhooks).toMatchObject({ added: [NEW_LINE], removed: [] });
    const benchmarks = change.sections.find((s) => s.heading.includes('5.8 Benchmarks'))!;
    expect(benchmarks.removed[0]).toContain('MUST have a matching');
    expect(benchmarks.added[0]).toContain('MUST have exactly one matching');
    expect(change.sections.find((s) => s.heading.includes('Skills Precedence'))).toEqual({
      heading: 'SPEC.md § Skills Precedence', added: [], removed: [], moved: [expect.stringMatching(/^SPEC\.md:89 → SPEC\.md:92: Skills follow/)],
    });
    expect(change.sections).toContainEqual({ heading: 'schemas/factory.schema.json#/properties/schemaVersion/const', removed: ['"0.1"'], added: ['"0.2"'] });
  });

  it('every pass fixture fails against the 0.2 schemas', () => {
    const fixtures = readdirSync(join(__dirname, '..', '..', 'conformance', 'fixtures', 'pass'));
    expect(change.treeImpact.map((t) => t.tree)).toEqual(fixtures.map((f) => `conformance/fixtures/pass/${f}`));
    for (const t of change.treeImpact) {
      expect(t.findings.some((f) => f.level === 'error' && f.file === 'factory.yaml'), t.tree).toBe(true);
    }
  });

  it('with extra trees, tree impact still covers the pass fixtures and a fixture-only break ranks breaking', () => {
    const extra = join(root, 'extra-tree');
    mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, 'factory.yaml'), 'schemaVersion: "0.2"\nname: extra\nrepositories:\n  - owner: o\n    name: r\nworkerDefaults:\n  model: m\n');
    const fixtureDir = join(__dirname, '..', '..', 'conformance', 'fixtures', 'pass', 'tiny');
    const c = diffSpec(vendor, upstream, 'HEAD', { trees: [extra, fixtureDir] });
    const names = c.treeImpact.map((t) => t.tree);
    expect(names).toContain('conformance/fixtures/pass/tiny');
    expect(names.filter((n) => n === 'conformance/fixtures/pass/tiny')).toHaveLength(1); // de-duplicated
    expect(names).toHaveLength(readdirSync(join(__dirname, '..', '..', 'conformance', 'fixtures', 'pass')).length + 1);
    expect(c.actions.some((a) => a.rank === 'breaking' && a.text.includes('conformance/fixtures/pass/tiny'))).toBe(true);
  });

  it('ranks the actions: breaking and new-feature present, breaking first', () => {
    const ranks = change.actions.map((a) => a.rank);
    expect(ranks).toContain('breaking');
    expect(ranks).toContain('new-feature');
    expect(ranks).toEqual([...ranks].sort((a, b) => ['breaking', 'new-feature', 'wording'].indexOf(a) - ['breaking', 'new-feature', 'wording'].indexOf(b)));
    const breaking = change.actions.filter((a) => a.rank === 'breaking').map((a) => a.text).join('\n');
    expect(breaking).toContain('schemaVersion');
    expect(breaking).toContain('S-120');
    expect(breaking).toContain('conformance/fixtures/pass/tiny');
    expect(change.actions.some((a) => a.rank === 'new-feature' && a.text.includes(NEW_LINE))).toBe(true);
    expect(breaking).toContain('schemas/factory.schema.json#/properties/schemaVersion/const');
  });

  it('lists a new top-level upstream path that is not vendored, as a new-feature action', () => {
    expect(change.newUpstreamPaths).toEqual(['examples']);
    expect(change.files.map((f) => f.path)).not.toContain('examples/x.md');
    expect(change.actions.filter((a) => a.rank === 'new-feature' && a.text.includes('`examples`'))).toHaveLength(1);
    expect(renderReport(change)).toContain('New upstream files, not vendored: `examples`');
  });

  it('renders the report: five-line summary, then the sections in order', () => {
    const md = renderReport(change);
    const lines = md.split('\n');
    expect(lines[0]).toMatch(/^# Spec change report: /);
    expect(lines.slice(2, 7)).toEqual([
      expect.stringContaining('0.1 → 0.2'),
      expect.stringContaining('1 upstream commit'),
      expect.stringMatching(/^- \*\*Breaking:\*\* \d+/),
      expect.stringMatching(/^- \*\*New features:\*\* \d+/),
      expect.stringMatching(/^- \*\*Wording:\*\* \d+/),
    ]);
    const order = ['## What changed', '## Statements affected', '## New normative statements', '## Impact on trees and fixtures', '## What we must do', '## Commits'];
    const at = order.map((h) => lines.indexOf(h));
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(md).toContain(NEW_LINE);
    expect(md).not.toContain('not in upstream history');
  });

  it('reads nothing from the clone working tree: only git objects', () => {
    writeFileSync(join(upstream, 'SPEC.md'), 'scribble');
    try {
      expect(diffSpec(vendor, upstream).newNormative).toEqual(change.newNormative);
    } finally {
      git(upstream, 'checkout', '--', 'SPEC.md');
    }
  });
});

describe('diffSpec: the vendored copy against the pinned commit', () => {
  it('a vendored file that differs from upstream at the pin is a breaking action, listed first', () => {
    const dir = pinnedVendor(commitA);
    writeFileSync(join(dir, 'LICENSE'), 'changed\n');
    const c = diffSpec(dir, upstream, 'wording', { fixtures: false });
    expect(c.vendoredMismatch).toEqual(['LICENSE']);
    expect(c.actions[0]!.rank).toBe('breaking');
    expect(c.actions[0]!.text).toMatch(/^Vendored copy differs from the pinned commit [0-9a-f]{7}: LICENSE\./);
    expect(renderReport(c)).toContain('Vendored copy differs from the pinned commit');
  });

  it('an untouched vendored copy has no mismatch', () => {
    const c = diffSpec(pinnedVendor(commitA), upstream, 'wording', { fixtures: false });
    expect(c.vendoredMismatch).toEqual([]);
    expect(c.actions.some((a) => a.text.includes('differs from the pinned commit'))).toBe(false);
  });
});

describe('linesOf', () => {
  it('drops a leading BOM and splits on CRLF, CR and LF', () => {
    expect(linesOf(Buffer.from('\uFEFF' + 'a\r\nb\rc\nd', 'utf8'))).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('diffSpec when the pinned commit is not in upstream history', () => {
  const NOTICE = (sha: string) => `The pinned commit ${sha} is not in upstream history; compared against the current upstream only.`;

  it('a shallow clone: compares the vendored files against upstream HEAD, lists no commits', () => {
    const shallow = join(root, 'shallow');
    git(root, 'clone', '-q', '--depth', '1', pathToFileURL(upstream).href, shallow);
    const change = diffSpec(vendor, shallow);
    expect(change.pinnedFound).toBe(false);
    expect(change.commits).toEqual([]);
    expect(change.upstream).toBe(commitB);
    expect(change.schemaVersion).toEqual({ from: '0.1', to: '0.2' });
    expect(stmt(change, 'S-120').state).toBe('changed');
    expect(change.newNormative.map((x) => x.text)).toContain(NEW_LINE);
    expect(renderReport(change).split('\n')[0]).toBe(NOTICE(commitA));
    expect(change.newUpstreamPaths).toEqual(['README.md', 'examples']);
  });

  it('a force-pushed history: the pin names a commit the clone never had', () => {
    const dir = pinnedVendor(commitA);
    const ghost = 'f'.repeat(40);
    const pinFile = join(dir, 'PINNED.yaml');
    writeFileSync(pinFile, readFileSync(pinFile, 'utf8').replace(commitA, ghost));
    const change = diffSpec(dir, upstream);
    expect(change.pinnedFound).toBe(false);
    expect(change.pinned).toBe(ghost);
    expect(change.commits).toEqual([]);
    const md = renderReport(change);
    expect(md.split('\n')[0]).toBe(NOTICE(ghost));
    expect(md).toContain('## Commits');
  });
});

describe('diffSpec on a small spec: moved, changed and removed across lines, ranges and pointers', () => {
  let small: string;
  let smallVendor: string;
  let statementsFile: string;

  beforeAll(() => {
    small = join(root, 'small');
    mkdirSync(join(small, 'schemas'), { recursive: true });
    mkdirSync(join(small, 'docs'));
    // A copy that exists in both versions: a reworded S-003 must not "move" here.
    writeFileSync(join(small, 'docs', 'notes.md'), '# Notes\n\nThird para MUST stay.\n');
    const spec = (intro: string[], third: string, extra: string[] = []) => [
      '# Spec', '', '## 1. Versioning', '', '- Every Factory tree MUST declare `schemaVersion: "0.1"` in `factory.yaml`.', '',
      '## 2. Things', '', ...intro, 'First line of block.', 'Second line of block.', '', third, '',
      '```yaml', '# not a heading', '```', 'Code-fenced tail MUST stay.', ...extra, '',
    ].join('\n');
    const schema = (props: Record<string, unknown>, required?: string[]) => `${JSON.stringify({ type: 'object', ...(required ? { required } : {}), properties: props }, null, 2)}\n`;
    writeFileSync(join(small, 'SPEC.md'), spec([], 'Third para MUST stay.'));
    writeFileSync(join(small, 'schemas', 'x.schema.json'), schema({ a: { description: 'A MUST be set.' }, b: { description: 'B is optional.' }, d: { description: 'D MUST hold.' }, dd: { description: 'D MUST hold.' } }));
    git(small, 'init', '-q');
    git(small, 'add', '-A');
    git(small, 'commit', '-q', '-m', 'A');
    const a = git(small, 'rev-parse', 'HEAD');
    smallVendor = join(root, 'small-vendor');
    writePin(smallVendor, small, a);

    writeFileSync(join(small, 'SPEC.md'), spec(['Intro line.', ''], 'Third para MUST change.', ['Added after the fence.']));
    writeFileSync(join(small, 'schemas', 'x.schema.json'), schema({ aa: { description: 'A MUST be set.' }, c: { description: 'C, new.' }, d: { description: 'D MUST hold, now stricter.' }, dd: { description: 'D MUST hold.' } }, ['c']));
    git(small, 'commit', '-q', '-am', 'B');

    statementsFile = join(root, 'small-statements.yaml');
    const s = (id: string, sources: string[], quote: string, status = 'carried') =>
      `- id: ${id}\n  section: "1-3"\n  sources: [${sources.map((x) => JSON.stringify(x)).join(', ')}]\n  quote: ${JSON.stringify(quote)}\n  summary: x\n  kind: format\n  status: ${status}\n  carrier: tree\n`;
    writeFileSync(statementsFile, [
      s('S-001', ['SPEC.md:5'], '- Every Factory tree MUST declare `schemaVersion: "0.1"` in `factory.yaml`.'),
      s('S-002', ['SPEC.md:9-10'], 'First line of block.\nSecond line of block.'),
      s('S-003', ['SPEC.md:12'], 'Third para MUST stay.', 'planned'),
      s('S-004', ['schemas/x.schema.json#/properties/a'], 'A MUST be set.'),
      s('S-005', ['schemas/x.schema.json#/properties/b'], 'B is optional.'),
      s('S-006', ['SPEC.md:17'], 'Code-fenced tail MUST stay.'),
      s('S-007', ['schemas/x.schema.json#/properties/d'], 'D MUST hold.'),
    ].join(''));
  });

  const run = () => diffSpec(smallVendor, small, 'HEAD', { statementsFile, fixtures: false, deviationsFile: join(root, 'none.md') });

  it('classifies each statement', () => {
    const c = run();
    expect(c.statements.map(({ id, state, newSource }) => ({ id, state, ...(newSource && state === 'moved' ? { newSource } : {}) }))).toEqual([
      { id: 'S-001', state: 'unchanged' },
      { id: 'S-002', state: 'moved', newSource: 'SPEC.md:11-12' },
      { id: 'S-003', state: 'changed' },
      { id: 'S-004', state: 'moved', newSource: 'schemas/x.schema.json#/properties/aa' },
      { id: 'S-005', state: 'removed' },
      { id: 'S-006', state: 'moved', newSource: 'SPEC.md:19' },
      { id: 'S-007', state: 'changed' },
    ]);
  });

  it('a reworded line or description is changed even when an identical copy already existed elsewhere', () => {
    const c = run();
    expect(c.statements.find((x) => x.id === 'S-003')).toMatchObject({ state: 'changed', newSource: 'SPEC.md:14' });
    expect(c.statements.find((x) => x.id === 'S-007')).toMatchObject({ state: 'changed', newSource: 'schemas/x.schema.json#/properties/d' });
    expect(c.actions.find((a) => a.text.includes('S-007'))!.rank).toBe('breaking');
  });

  it('a changed, planned statement is wording; its reworded line is not new normative', () => {
    const c = run();
    expect(c.newNormative.map((x) => x.source)).not.toContain('SPEC.md:14');
    expect(c.actions.find((a) => a.text.includes('S-003'))!.rank).toBe('wording');
    expect(c.actions.find((a) => a.text.includes('S-005'))!.rank).toBe('breaking'); // carried and removed
  });

  it('a changed or removed gap-fill or deviation statement is breaking; a limit or extension is new-feature', () => {
    const text = readFileSync(statementsFile, 'utf8');
    for (const [status, rank] of [['gap-fill', 'breaking'], ['deviation', 'breaking'], ['limit', 'new-feature'], ['extension', 'new-feature'], ['planned', 'wording']] as const) {
      const file = join(root, `small-statements-${status}.yaml`);
      // S-003 changes and S-005 is removed; give both the status under test.
      writeFileSync(file, text.replace(/(- id: S-00[35]\n(?: {2}.*\n)*? {2}status: )\S+/g, `$1${status}`));
      const c = diffSpec(smallVendor, small, 'HEAD', { statementsFile: file, fixtures: false, deviationsFile: join(root, 'none.md') });
      expect(c.actions.find((a) => a.text.includes('S-003'))!.rank, `${status} changed`).toBe(rank);
      expect(c.actions.find((a) => a.text.includes('S-005'))!.rank, `${status} removed`).toBe(rank);
    }
  });

  it('a new schema required entry is new normative; a code-fenced "#" line is not a heading', () => {
    const c = run();
    expect(c.newNormative).toContainEqual({ source: 'schemas/x.schema.json#/required', text: 'required: "c"' });
    expect(c.sections.map((s) => s.heading).filter((h) => h.startsWith('SPEC.md'))).toEqual(['SPEC.md § 2. Things']);
    expect(c.schemaVersion).toEqual({ from: '0.1', to: '0.1' });
    expect(c.actions.some((a) => a.text.includes('schemaVersion moves'))).toBe(false);
  });
});

describe('diffSpec on schema constraint changes', () => {
  let repo: string;
  let pinned: string;
  let statementsFile: string;
  const FILE = 'schemas/x.schema.json';

  beforeAll(() => {
    repo = join(root, 'constraints');
    mkdirSync(join(repo, 'schemas'), { recursive: true });
    writeFileSync(join(repo, 'SPEC.md'), '# Spec\n\n- Every Factory tree MUST declare `schemaVersion: "0.1"` in `factory.yaml`.\n');
    const base = {
      type: 'object',
      additionalProperties: true,
      properties: {
        src: { description: 'The source of the run.', enum: ['a', 'b', 'c'] },
        n: { type: 'integer', minimum: 1 },
        old: { type: 'string' },
      },
    };
    const put = (doc: unknown) => writeFileSync(join(repo, FILE), `${JSON.stringify(doc, null, 2)}\n`);
    put(base);
    git(repo, 'init', '-q');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'A');
    const a = git(repo, 'rev-parse', 'HEAD');
    pinned = join(root, 'constraints-vendor');
    writePin(pinned, repo, a);

    // tight: the reviewer's probe. Only constraints change; the description under the statement stays.
    git(repo, 'checkout', '-q', '-b', 'tight', a);
    put({ ...base, additionalProperties: false, properties: { ...base.properties, src: { ...base.properties.src, enum: ['a'] } } });
    git(repo, 'commit', '-q', '-am', 'tighten');
    // loose: lower a minimum, add a property, drop additionalProperties false? (it was true): add enum value outside statements.
    git(repo, 'checkout', '-q', '-b', 'loose', a);
    put({ ...base, properties: { ...base.properties, n: { type: ['integer', 'string'], minimum: 0 }, extra: { type: 'string' } } });
    git(repo, 'commit', '-q', '-am', 'loosen');
    // removed: drop a property and add a required entry
    git(repo, 'checkout', '-q', '-b', 'removed', a);
    const { old: _old, ...rest } = base.properties;
    put({ ...base, required: ['n'], properties: rest });
    git(repo, 'commit', '-q', '-am', 'remove old, require n');

    statementsFile = join(root, 'constraints-statements.yaml');
    writeFileSync(statementsFile, `- id: S-001\n  section: "1-3"\n  sources: ["${FILE}#/properties/src"]\n  quote: The source of the run.\n  summary: x\n  kind: format\n  status: carried\n  carrier: tree\n`);
  });

  const run = (ref: string) => diffSpec(pinned, repo, ref, { statementsFile, fixtures: false, deviationsFile: join(root, 'none.md') });
  const ranked = (c: SpecChange, rank: string) => c.actions.filter((x) => x.rank === rank).map((x) => x.text);

  it('a narrowed enum under a carried statement and additionalProperties true → false are breaking', () => {
    const c = run('tight');
    expect(c.statements).toEqual([expect.objectContaining({ id: 'S-001', state: 'changed', newSource: `${FILE}#/properties/src` })]);
    const breaking = ranked(c, 'breaking');
    expect(breaking.some((t) => t.startsWith('S-001 (carried'))).toBe(true);
    expect(breaking.some((t) => t.includes(`${FILE}#/additionalProperties`))).toBe(true);
    // the enum change sits under S-001 and is reported once, through the statement
    expect(breaking.some((t) => t.includes(`${FILE}#/properties/src/enum`))).toBe(false);
    expect(ranked(c, 'new-feature')).toEqual([]);
  });

  it('loosening and additions are new-feature, never breaking', () => {
    const c = run('loose');
    expect(c.statements[0]!.state).toBe('unchanged');
    expect(ranked(c, 'breaking')).toEqual([]);
    const features = ranked(c, 'new-feature').join('\n');
    expect(features).toContain(`${FILE}#/properties/n/type`);
    expect(features).toContain(`${FILE}#/properties/n/minimum`);
    expect(features).toContain(`${FILE}#/properties/extra`);
  });

  it('a removed property and a new required entry are breaking', () => {
    const c = run('removed');
    const breaking = ranked(c, 'breaking').join('\n');
    expect(breaking).toContain(`${FILE}#/properties/old`);
    expect(breaking).toContain(`${FILE}#/required`);
  });
});

describe('gf spec-watch', () => {
  const io = (vendorDir: string, outDir: string) => ({ vendorDir, outDir, now: () => new Date('2026-12-11T23:30:00-05:00') });
  const quiet = () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    return out;
  };

  it('prints "spec is current" and writes nothing when upstream equals the pin', async () => {
    const dir = pinnedVendor(commitB);
    const outDir = join(root, `out-${n++}`);
    const out = quiet();
    try {
      expect(await runSpecWatch(['--upstream', upstream], io(dir, outDir))).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
    expect(out.join('')).toBe('spec is current\n');
    expect(existsSync(outDir)).toBe(false);
  });

  it('upstream at the pin but a vendored file differs from the pinned commit: breaking (exit 3), even with matching hashes', async () => {
    const dir = pinnedVendor(commitB);
    const outDir = join(root, `out-${n++}`);
    writeFileSync(join(dir, 'docs', 'runners.md'), `${readFileSync(join(dir, 'docs', 'runners.md'), 'utf8')}\nEdited by hand.\n`);
    rmSync(join(dir, 'docs', 'skills.md'));
    const out = quiet();
    try {
      expect(await runSpecWatch(['--upstream', upstream], io(dir, outDir))).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
    expect(out.join('')).toContain('vendored copy differs from the pinned commit');
    expect(out.join('')).toContain('docs/runners.md, docs/skills.md');
    expect(existsSync(outDir)).toBe(false);
  });

  it('without --write: writes the dated report and leaves the vendored copy untouched', async () => {
    const dir = pinnedVendor(commitA);
    const before = readFileSync(join(dir, 'PINNED.yaml'), 'utf8');
    const outDir = join(root, `out-${n++}`);
    quiet();
    try {
      expect(await runSpecWatch(['--upstream', upstream], io(dir, outDir))).toBe(3); // breaking actions
    } finally {
      vi.restoreAllMocks();
    }
    const name = `2026-12-12-${commitB.slice(0, 7)}.md`; // the date is UTC
    expect(readdirSync(outDir)).toEqual([name]);
    expect(readFileSync(join(outDir, name), 'utf8')).toContain(NEW_LINE);
    expect(readFileSync(join(dir, 'PINNED.yaml'), 'utf8')).toBe(before);
    expect(checkIntegrity(dir)).toEqual([]);
  });

  it('with --write: also re-vendors at upstream HEAD', async () => {
    const dir = pinnedVendor(commitA);
    const outDir = join(root, `out-${n++}`);
    quiet();
    try {
      expect(await runSpecWatch(['--upstream', upstream, '--write', '--trees', join(__dirname, '..', '..', 'conformance', 'fixtures', 'pass', 'tiny')], io(dir, outDir))).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
    expect(readPin(dir)).toMatchObject({ commit: commitB, schemaVersion: '0.2' });
    expect(checkIntegrity(dir)).toEqual([]);
    expect(readdirSync(outDir)).toHaveLength(1);
  });

  it('exit 0 when a report is written with no breaking action', async () => {
    const dir = pinnedVendor(commitA);
    const outDir = join(root, `out-${n++}`);
    quiet();
    try {
      expect(await runSpecWatch(['--upstream', upstream, '--ref', 'wording'], io(dir, outDir))).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
    const md = readFileSync(join(outDir, `2026-12-12-${commitWording.slice(0, 7)}.md`), 'utf8');
    expect(md).toContain('- **Breaking:** 0');
    expect(md).toContain('This page has one more plain sentence.');
  });

  it('--write refuses when the pinned commit is not in upstream history, unless --force', async () => {
    const shallow = join(root, `shallow-${n++}`);
    git(root, 'clone', '-q', '--depth', '1', pathToFileURL(upstream).href, shallow);
    const dir = pinnedVendor(commitA);
    const before = readFileSync(join(dir, 'PINNED.yaml'), 'utf8');
    const outDir = join(root, `out-${n++}`);
    const out = quiet();
    try {
      expect(await runSpecWatch(['--upstream', shallow, '--write'], io(dir, outDir))).toBe(1);
      expect(readFileSync(join(dir, 'PINNED.yaml'), 'utf8')).toBe(before);
      expect(readdirSync(outDir)).toHaveLength(1); // the report is still written
      expect(out.join('')).toContain('--force');
      expect(await runSpecWatch(['--upstream', shallow, '--write', '--force'], io(dir, outDir))).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
    expect(readPin(dir).commit).toBe(commitB);
  });

  it('--help documents the exit codes', async () => {
    const out = quiet();
    try {
      expect(await runSpecWatch(['--help'], io(vendor, join(root, 'never')))).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
    const text = out.join('');
    for (const code of ['0 ', '1 ', '2 ', '3 ']) expect(text).toContain(`  ${code}`);
    expect(text).toContain('breaking');
  });

  it('usage error without --upstream', async () => {
    const out = quiet();
    try {
      expect(await runSpecWatch([], io(vendor, join(root, 'never')))).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
    expect(out.join('')).toContain('usage: gf spec-watch');
  });
});
