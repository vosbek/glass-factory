import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkAnchors } from './check.ts';
import { runAnchors } from './commands.ts';
import { ANCHORS_CONFIG, synthArgs } from './synth.ts';
import type { Synth } from './synth.ts';

// A temp repo made from the anchors fixtures: the invented spec of Task 1 (fixtures/spec/vendor and its links) and
// the invented packages, statements and deviations of fixtures/check.
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const REMEDY = 'run `npm run gf -- anchors build` and commit the result';

/** Where a test repo keeps the cloud assembly its synth copies out: no CDK runs in these tests. */
const ASSEMBLY = 'infra/assembly';
const OUT = '.glass/anchors-cdk.out';
const synthed: string[] = [];
/** The test synth: copies the repo's ASSEMBLY into the out dir it is given, and notes that dir. */
const fixtureSynth: Synth = (repo, out) => {
  synthed.push(path.relative(repo, out).replace(/\\/g, '/'));
  if (fs.existsSync(path.join(repo, ASSEMBLY))) fs.cpSync(path.join(repo, ASSEMBLY), out, { recursive: true });
};

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-anchors-check-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function copy(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}
function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(tmp, 'repo-'));
  copy(path.join(FIXTURES, 'spec/vendor'), path.join(repo, 'vendor/open-factory-spec'));
  copy(path.join(FIXTURES, 'spec/spec-links.yaml'), path.join(repo, 'architecture/spec-links.yaml'));
  copy(path.join(FIXTURES, 'check/statements.yaml'), path.join(repo, 'conformance/statements.yaml'));
  copy(path.join(FIXTURES, 'check/DEVIATIONS.md'), path.join(repo, 'DEVIATIONS.md'));
  copy(path.join(FIXTURES, 'check/packages'), path.join(repo, 'packages'));
  copy(path.join(FIXTURES, 'check/tools'), path.join(repo, 'tools'));
  // an invented CDK app (fixtures/aws), and in infra/assembly what the test synth "synthesizes": every resource anchored
  copy(path.join(FIXTURES, 'aws/cdk.json'), path.join(repo, 'infra/cdk.json'));
  copy(path.join(FIXTURES, 'aws/lib'), path.join(repo, 'infra/lib'));
  for (const f of ['manifest.json', 'gf-api.template.json', 'gf-net.template.json']) copy(path.join(FIXTURES, 'aws', f), path.join(repo, ASSEMBLY, f));
  return repo;
}
async function gf(repo: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runAnchors(args, { repo, out: (s) => void (out += s), err: (s) => void (err += s), synth: fixtureSynth });
  return { code, out, err };
}
/** A built fixture repo: both graphs written, so only the edits a test makes can drift. */
async function builtRepo(): Promise<string> {
  const repo = makeRepo();
  expect((await gf(repo, 'build')).code).toBe(0);
  return repo;
}
const write = (repo: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const append = (repo: string, rel: string, text: string) => fs.appendFileSync(path.join(repo, rel), text);
/** Writes a stack into the cloud assembly the repo's synth gives: its template, and its entry in manifest.json. */
const stack = (repo: string, name: string, resources: Record<string, unknown>, dir = ASSEMBLY) => {
  write(repo, `${dir}/${name}.template.json`, JSON.stringify({ Resources: resources }));
  const file = path.join(repo, dir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(file, 'utf8')) as { artifacts: Record<string, unknown> };
  m.artifacts[name] = { type: 'aws:cloudformation:stack', properties: { templateFile: `${name}.template.json` } };
  fs.writeFileSync(file, JSON.stringify(m));
};
const rules = (repo: string, rule: string) => checkAnchors({ repo, synth: fixtureSynth }).filter((f) => f.rule === rule);

describe('gf anchors', () => {
  it('build writes both graphs and a fresh build checks clean', async () => {
    const repo = makeRepo();
    const { code, out } = await gf(repo, 'build');
    expect(code).toBe(0);
    expect(out).toMatch(/^wrote architecture\/spec\.graph\.json \(\d+ nodes, \d+ edges\)$/m);
    expect(out).toMatch(/^wrote architecture\/runtime\.graph\.json \(\d+ nodes, \d+ edges\)$/m);
    expect(fs.existsSync(path.join(repo, 'architecture/spec.graph.json'))).toBe(true);
    expect(checkAnchors({ repo, synth: fixtureSynth })).toEqual([]);
    expect(await gf(repo, 'check', '--strict')).toMatchObject({ code: 0 });
  });

  it('drift is reported', async () => {
    const repo = await builtRepo();
    const spec = path.join(repo, 'vendor/open-factory-spec/SPEC.md');
    fs.writeFileSync(spec, fs.readFileSync(spec, 'utf8').replace('### 5.3 Runners', '### 5.3 Runner hosts'));
    const drift = rules(repo, 'anchors.drift');
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ level: 'error', file: 'architecture/spec.graph.json' });
    expect(drift[0]!.message).toContain('architecture/spec.graph.json');
    expect(drift[0]!.message.endsWith(REMEDY)).toBe(true);
    const { code, out } = await gf(repo, 'check');
    expect(code).toBe(1);
    expect(out).toContain('error anchors.drift architecture/spec.graph.json: ');
    // a changed export drifts the runtime graph; moving a declaration down does not
    expect(rules(repo, 'anchors.drift').map((f) => f.file)).toEqual(['architecture/spec.graph.json']);
    const port = path.join(repo, 'packages/alpha/src/port.ts');
    fs.writeFileSync(port, fs.readFileSync(port, 'utf8').replace('export interface Store', '\n\n// moved down\nexport interface Store'));
    expect(rules(repo, 'anchors.drift').map((f) => f.file)).toEqual(['architecture/spec.graph.json']);
    fs.appendFileSync(port, 'export const added = 1;\n');
    expect(rules(repo, 'anchors.drift').map((f) => f.file)).toEqual(['architecture/runtime.graph.json', 'architecture/spec.graph.json']);
    // a missing graph is drift too
    fs.rmSync(path.join(repo, 'architecture/runtime.graph.json'));
    expect(rules(repo, 'anchors.drift').map((f) => f.file)).toEqual(['architecture/runtime.graph.json', 'architecture/spec.graph.json']);
  });

  it('ambiguous and missing carriers are errors', async () => {
    const repo = await builtRepo();
    append(repo, 'conformance/statements.yaml', [
      '- id: S-T8',
      "  section: '5.2'",
      '  sources:',
      '    - SPEC.md:12',
      "  quote: '- A worker MUST declare a `name`.'",
      '  summary: Two index modules.',
      '  kind: format',
      '  status: carried',
      '  carrier: alpha.index',
      '  tests:',
      '    - schema:worker',
      '- id: S-T9',
      "  section: '5.2'",
      '  sources:',
      '    - SPEC.md:12',
      "  quote: '- A worker MUST declare a `name`.'",
      '  summary: No such module.',
      '  kind: format',
      '  status: carried',
      '  carrier: alpha.nope',
      '  tests:',
      '    - schema:worker',
      '- id: S-T10',
      "  section: '5.2'",
      '  sources:',
      '    - SPEC.md:12',
      "  quote: '- A worker MUST declare a `name`.'",
      '  summary: An empty carrier.',
      '  kind: format',
      '  status: carried',
      "  carrier: ''",
      '  tests:',
      '    - schema:worker',
      '',
    ].join('\n'));
    const [ambiguous, ...more] = rules(repo, 'anchors.carrier-ambiguous');
    expect(more).toEqual([]);
    expect(ambiguous).toMatchObject({ level: 'error', file: 'conformance/statements.yaml' });
    expect(ambiguous!.message).toContain('S-T8');
    expect(ambiguous!.message).toContain('packages/alpha/src/index.ts, packages/alpha/src/util/index.ts');
    const missing = rules(repo, 'anchors.carrier-missing');
    expect(missing).toHaveLength(2);
    expect(missing[0]!.message).toContain('S-T10 carrier ""');
    expect(missing[1]!.message).toContain('S-T9 carrier "alpha.nope"');
  });

  it('an untagged module is an error; a support tag clears it', async () => {
    const repo = await builtRepo();
    write(repo, 'packages/alpha/src/extra.ts', '// Extra widget code.\nexport const extra = 1;\n');
    // a tools module needs a tag too, and so does a module of a package that a statement carries as a whole
    write(repo, 'tools/x/more.ts', 'export const more = 1;\n');
    write(repo, 'packages/beta/src/more.ts', 'export const more = 1;\n');
    const untagged = rules(repo, 'anchors.untagged');
    expect(untagged.map((f) => f.file)).toEqual(['packages/alpha/src/extra.ts', 'packages/beta/src/more.ts', 'tools/x/more.ts']);
    expect(untagged[0]).toMatchObject({ level: 'error' });
    write(repo, 'packages/alpha/src/extra.ts', '// Extra widget code.\n// @anchor support: extra widget helpers\nexport const extra = 1;\n');
    write(repo, 'tools/x/more.ts', '// @anchor support: more widget commands\nexport const more = 1;\n');
    write(repo, 'packages/beta/src/more.ts', '// @anchor support: more beta stores\nexport const more = 1;\n');
    expect(rules(repo, 'anchors.untagged')).toEqual([]);
    // a test file and anything under fixtures/ is not a module
    write(repo, 'tools/x/more.test.ts', 'export const t = 1;\n');
    write(repo, 'tools/x/fixtures/f.ts', 'export const f = 1;\n');
    expect(rules(repo, 'anchors.untagged')).toEqual([]);
  });

  it('a tag naming an unknown deviation is anchors.tag', async () => {
    const repo = await builtRepo();
    write(repo, 'packages/alpha/src/util/index.ts', '// @anchor deviation D-1 D-9 D-9: helpers for green widgets\nexport const helper = (s: string) => s;\n');
    const tag = rules(repo, 'anchors.tag');
    expect(tag).toHaveLength(1);
    expect(tag[0]).toMatchObject({ level: 'error', file: 'packages/alpha/src/util/index.ts' });
    expect(tag[0]!.message).toContain('D-9');
    expect(tag[0]!.message).not.toContain('D-1');
    // a repeated id is named once
    expect(tag[0]!.message.match(/D-9/g)).toHaveLength(1);
    // a malformed line, a tag without a reason and a tag in a block comment are anchors.tag too
    write(repo, 'tools/x/cmd.ts', '// @anchor support:\n/* @anchor support: in a block comment */\n// @anchor widget: x\nexport const run = 1;\n');
    const more = rules(repo, 'anchors.tag').filter((f) => f.file === 'tools/x/cmd.ts');
    expect(more.map((f) => f.path)).toEqual(['line 1', 'line 2', 'line 3']);
    expect(more[0]!.message).toContain('no reason');
  });

  it('a CDK resource without the tag gives anchors.aws-untagged', async () => {
    const repo = await builtRepo();
    stack(repo, 'gf-loose', { Queue4A7E3555: { Type: 'AWS::SQS::Queue' }, Topic: { Type: 'AWS::SNS::Topic', Metadata: { 'glass-factory:anchor': ' ' } } });
    const untagged = rules(repo, 'anchors.aws-untagged');
    expect(untagged).toEqual([
      expect.objectContaining({ level: 'error', file: `${OUT}/gf-loose.template.json`, path: 'Queue4A7E3555' }),
      expect.objectContaining({ level: 'error', file: `${OUT}/gf-loose.template.json`, path: 'Topic' }),
    ]);
    expect(untagged[0]!.message).toContain('gf-loose/Queue4A7E3555 (AWS::SQS::Queue)');
    expect(untagged[0]!.message).toContain('glass-factory:anchor');
    expect((await gf(repo, 'check')).code).toBe(1);
    // anchored, it is clean (the graph drifts until it is rebuilt)
    stack(repo, 'gf-loose', { Queue4A7E3555: { Type: 'AWS::SQS::Queue', Metadata: { 'glass-factory:anchor': 'support' } } });
    expect(rules(repo, 'anchors.aws-untagged')).toEqual([]);
    expect((await gf(repo, 'build')).code).toBe(0);
    expect(checkAnchors({ repo, synth: fixtureSynth })).toEqual([]);
  });

  it('a CDK anchor naming an unknown statement or deviation, or not an id, is anchors.tag', async () => {
    const repo = await builtRepo();
    stack(repo, 'gf-odd', {
      A: { Type: 'AWS::SQS::Queue', Metadata: { 'glass-factory:anchor': 'S-T1 S-T99 D-9' } },
      B: { Type: 'AWS::SQS::Queue', Metadata: { 'glass-factory:anchor': 'support S-T1' } },
      C: { Type: 'AWS::SQS::Queue', Metadata: { 'glass-factory:anchor': 'widgets' } },
    });
    const tag = rules(repo, 'anchors.tag').filter((f) => f.file === `${OUT}/gf-odd.template.json`);
    expect(tag.map((f) => f.path)).toEqual(['A', 'B', 'C']);
    expect(tag[0]!.message).toContain('S-T99, D-9');
    expect(tag[0]!.message).not.toContain('S-T1,');
    expect(tag[1]!.message).toContain('support S-T1');
    expect(tag[2]!.message).toContain('widgets');
  });

  it('a CDK anchor naming a statement that is not carried is a warning: name its deviation instead', async () => {
    const repo = await builtRepo();
    stack(repo, 'gf-odd', { A: { Type: 'AWS::SQS::Queue', Metadata: { 'glass-factory:anchor': 'S-T1 S-T7 S-T2' } } });
    const warn = rules(repo, 'anchors.aws-not-carried');
    expect(warn).toEqual([expect.objectContaining({ level: 'warning', file: `${OUT}/gf-odd.template.json`, path: 'A' })]);
    expect(warn[0]!.message).toContain('S-T7 (limit), S-T2 (planned)');
    expect(warn[0]!.message).not.toContain('S-T1');
  });

  it('build and check synthesize into .glass/anchors-cdk.out, never reading infra/cdk.out: a real deploy\'s names stay out of the graph', async () => {
    const repo = makeRepo();
    // A stray cloud assembly of a real deploy, with its own prefix and tree names, where the CDK CLI writes it.
    write(repo, 'infra/cdk.out/manifest.json', JSON.stringify({ artifacts: {} }));
    stack(repo, 'zz-live-net', { VpcLive0AB12CD3: { Type: 'AWS::EC2::VPC', Metadata: { 'glass-factory:anchor': 'support' } } }, 'infra/cdk.out');
    // A stale file left in the anchors out dir by an earlier synth is cleared before the next.
    write(repo, `${OUT}/zz-stale.template.json`, '{}');
    synthed.length = 0;
    expect((await gf(repo, 'build')).code).toBe(0);
    expect(synthed).toEqual([OUT]);
    expect(fs.existsSync(path.join(repo, OUT, 'zz-stale.template.json'))).toBe(false);
    const text = fs.readFileSync(path.join(repo, 'architecture/runtime.graph.json'), 'utf8');
    expect(text).not.toContain('zz-live');
    expect(text).not.toContain('infra/cdk.out');
    const aws = (JSON.parse(text) as { nodes: Array<{ id: string; kind: string; source?: { file: string } }> }).nodes.filter((n) => n.kind === 'aws');
    expect(aws.map((n) => n.id)).toEqual(['rt:aws:gf-api/Fn9270CBC0', 'rt:aws:gf-net/Bucket83908E77', 'rt:aws:gf-net/RuleGroupF1D33752', 'rt:aws:gf-net/Vpc8378EB38']);
    expect(aws[0]!.source).toEqual({ file: `${OUT}/gf-api.template.json` });
    // check compares against a fresh synth of the same dir.
    synthed.length = 0;
    expect(await gf(repo, 'check', '--strict')).toMatchObject({ code: 0 });
    expect(synthed).toEqual([OUT]);
    // A synth that now gives another resource drifts the committed graph.
    stack(repo, 'gf-extra', { Q: { Type: 'AWS::SQS::Queue', Metadata: { 'glass-factory:anchor': 'support' } } });
    expect(rules(repo, 'anchors.drift').map((f) => f.file)).toEqual(['architecture/runtime.graph.json']);
  });

  it('the real synth runs the CDK app with the example config, whose trees are the in-repo fixtures', () => {
    expect(synthArgs('/abs/out')).toEqual(['bin/app.ts', '--config', 'deploy.config.example.json', '--out', '/abs/out']);
    const config = JSON.parse(fs.readFileSync(path.join(REPO, 'infra', ANCHORS_CONFIG), 'utf8')) as { prefix: string; trees: { dir: string; names: string[] } };
    expect(config.prefix).toBe('gf');
    expect(path.resolve(REPO, 'infra', config.trees.dir)).toBe(path.join(REPO, 'tools/infra/fixtures'));
  });

  it('without a synth (tests, show, gaps, html) the AWS resources are the committed graph\'s: no CDK runs', async () => {
    const repo = await builtRepo();
    fs.rmSync(path.join(repo, ASSEMBLY), { recursive: true });
    fs.rmSync(path.join(repo, OUT), { recursive: true });
    synthed.length = 0;
    expect(checkAnchors({ repo })).toEqual([]);
    expect(synthed).toEqual([]);
    expect((await gf(repo, 'show', 'rt:aws:gf-net/Vpc8378EB38')).out).toContain('carries spec:statement:S-T1');
    expect(synthed).toEqual([]);
  });

  it('a .glass or out dir that is a link (symlink or junction) is refused before anything is deleted', async (ctx) => {
    const link = (target: string, at: string): boolean => {
      try {
        fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EPERM' || (e as NodeJS.ErrnoException).code === 'EACCES') return false;
        throw e;
      }
    };
    // .glass itself links outside the repo
    const repo = makeRepo();
    const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
    write(outside, 'anchors-cdk.out/keep.txt', 'not the repo\'s');
    if (!link(outside, path.join(repo, '.glass'))) ctx.skip();
    synthed.length = 0;
    const { code, out } = await gf(repo, 'build');
    expect(code).toBe(1);
    expect(out).toContain(`error anchors.cdk-out ${OUT}: .glass is a link`);
    expect(out).toContain('no graph written');
    expect(synthed).toEqual([]);
    expect(fs.readFileSync(path.join(outside, 'anchors-cdk.out/keep.txt'), 'utf8')).toBe('not the repo\'s');
    expect(rules(repo, 'anchors.cdk-out')).toHaveLength(1);
    expect(fs.existsSync(path.join(outside, 'anchors-cdk.out/keep.txt'))).toBe(true);

    // the out dir links outside, under a real .glass
    const repo2 = makeRepo();
    const outside2 = fs.mkdtempSync(path.join(tmp, 'outside-'));
    write(outside2, 'keep.txt', 'kept');
    fs.mkdirSync(path.join(repo2, '.glass'));
    expect(link(outside2, path.join(repo2, OUT))).toBe(true);
    const second = await gf(repo2, 'build');
    expect(second.code).toBe(1);
    expect(second.out).toContain(`error anchors.cdk-out ${OUT}: ${OUT} is a link`);
    expect(synthed).toEqual([]);
    expect(fs.readFileSync(path.join(outside2, 'keep.txt'), 'utf8')).toBe('kept');
  });

  it('build refuses when the synth fails or leaves no cloud assembly', async () => {
    const repo = makeRepo();
    fs.rmSync(path.join(repo, ASSEMBLY), { recursive: true });
    const { code, out } = await gf(repo, 'build');
    expect(code).toBe(1);
    expect(out).toContain(`error anchors.cdk-out ${OUT}: ${OUT} has no readable manifest.json`);
    expect(out).toContain('no graph written');
    expect(fs.existsSync(path.join(repo, 'architecture/runtime.graph.json'))).toBe(false);
    expect(rules(repo, 'anchors.cdk-out')).toHaveLength(1);
    const broken: Synth = () => {
      throw new Error('tree "minimal" not found');
    };
    const failed = checkAnchors({ repo, synth: broken }).filter((f) => f.rule === 'anchors.cdk-out');
    expect(failed).toEqual([expect.objectContaining({ file: OUT, message: 'the synth failed: tree "minimal" not found' })]);
  });

  it('builder errors become findings with the rule they name', async () => {
    const repo = await builtRepo();
    const file = path.join(repo, 'conformance/statements.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('docs/widgets.md:6', 'docs/widgets.md:600'));
    const source = rules(repo, 'anchors.source');
    expect(source).toHaveLength(1);
    expect(source[0]).toMatchObject({ level: 'error', file: 'conformance/statements.yaml' });
    expect(source[0]!.message).toContain('S-T5');
    // the spec graph cannot be rebuilt, so it is not compared
    expect(rules(repo, 'anchors.drift')).toEqual([]);
    expect((await gf(repo, 'build')).code).toBe(1);
  });

  it('a carried statement without tests is a warning; --strict makes it fail', async () => {
    const repo = makeRepo();
    const file = path.join(repo, 'conformance/statements.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('  tests:\n    - crossfile:widgets.runner-exists\n', ''));
    await gf(repo, 'build');
    expect(checkAnchors({ repo })).toEqual([expect.objectContaining({ rule: 'anchors.carried-untested', level: 'warning', path: 'S-T6' })]);
    expect((await gf(repo, 'check')).code).toBe(0);
    expect((await gf(repo, 'check', '--strict')).code).toBe(1);
  });

  it('a test id naming a missing file or no file is anchors.test', async () => {
    const repo = makeRepo();
    const file = path.join(repo, 'conformance/statements.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('    - schema:worker\n', '    - packages/alpha/test/gone.test.ts::x\n    - ::no path\n'));
    await gf(repo, 'build');
    const test = rules(repo, 'anchors.test');
    expect(test.map((f) => f.message)).toEqual([
      expect.stringContaining('packages/alpha/test/gone.test.ts'),
      expect.stringContaining('::no path'),
    ]);
  });

  it('gaps groups planned statements by milestone', async () => {
    const repo = makeRepo();
    const all = await gf(repo, 'gaps');
    expect(all.code).toBe(0);
    // every statement and every place is named by its node id, a label only beside it
    expect(all.out).toMatch(
      /milestone 4[^\n]*\n {2}spec:statement:S-T2 +spec:field:worker#\/properties\/harness \([^)\n]*\) +The harness the worker uses\.\n {2}spec:statement:S-T3 +spec:section:SPEC\.md#52-workers-workersnameworkermd \(5\.2 Workers[^\n]*- A worker MAY set a harness\.\n/,
    );
    expect(all.out).toMatch(/milestone 6[^\n]*\n {2}spec:statement:S-T4 +spec:section:SPEC\.md#53-runners \(5\.3 Runners\) +- A runner MUST exist\./);
    expect(all.out).toMatch(/spec:statement:S-T5 +deviation +spec:deviation:D-1 +spec:section:docs\/widgets\.md#colours \(Colours\) /);
    expect(all.out).toMatch(/spec:statement:S-T7 +limit +spec:deviation:L-1 /);
    expect(all.out).not.toMatch(/^ {2}S-T/m);
    const four = await gf(repo, 'gaps', '--milestone', '4');
    expect(four.code).toBe(0);
    expect(four.out).toContain('S-T2');
    expect(four.out).toContain('S-T3');
    expect(four.out).not.toContain('S-T4');
    // the differences have no milestone, so they always print in full
    expect(four.out).toMatch(/spec:statement:S-T5 +deviation +spec:deviation:D-1 /);
    expect(four.out).toMatch(/spec:statement:S-T7 +limit +spec:deviation:L-1 /);
    expect((await gf(repo, 'gaps', '--milestone', 'x')).code).toBe(2);
    // without the spec graph there are no ids to print: gaps says why and fails
    const file = path.join(repo, 'conformance/statements.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('docs/widgets.md:6', 'docs/widgets.md:600'));
    const broken = await gf(repo, 'gaps');
    expect(broken.code).toBe(1);
    expect(broken.err).toContain('error anchors.source conformance/statements.yaml');
    expect(broken.out).toBe('');
  });

  it('show accepts shorthand', async () => {
    const repo = makeRepo();
    const s = await gf(repo, 'show', 'S-T1');
    expect(s.code).toBe(0);
    expect(s.out.split('\n')[0]).toBe('spec:statement:S-T1 (statement) A worker declares a name.');
    expect(s.out).toMatch(/^out:\n {2}in spec:section:SPEC\.md#52-workers-workersnameworkermd \(5\.2 Workers/m);
    expect(s.out).toMatch(/^in:\n(?: {2}.*\n)*? {2}carries rt:module:packages\/alpha\/src\/file-store\.ts /m);
    expect((await gf(repo, 'show', 'D-1')).out).toMatch(/^spec:deviation:D-1 \(deviation\)/);
    expect((await gf(repo, 'show', 'packages\\alpha\\src\\port.ts')).out).toMatch(/^ {2}realizes spec:deviation:D-1 \(Widgets may be green\)$/m);
    const nope = await gf(repo, 'show', 'nope');
    expect(nope.code).toBe(2);
    expect(nope.err).toContain('nope');
    expect((await gf(repo, 'show')).code).toBe(2);
  });

  it('usage errors exit 2', async () => {
    const repo = makeRepo();
    expect((await gf(repo)).code).toBe(2);
    expect((await gf(repo, 'frobnicate')).code).toBe(2);
    expect((await gf(repo, 'check', '--bogus')).code).toBe(2);
  });

  it('the repo is clean', () => {
    const findings = checkAnchors({ repo: REPO });
    expect(findings).toEqual([]);
  });
});
