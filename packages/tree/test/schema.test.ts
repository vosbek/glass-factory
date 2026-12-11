import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadTree, validateSchemas } from '../src/index.ts';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const SMALL = path.join(FIX, 'valid');

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

/** Copy fixture `valid` to a temp dir and overwrite (or add) the given files. */
function copyWith(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-schema-'));
  temps.push(dir);
  fs.cpSync(SMALL, dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}

const FACTORY = fs.readFileSync(path.join(SMALL, 'factory.yaml'), 'utf8');

describe('validateSchemas', () => {
  it('gives no findings for a valid tree', () => {
    expect(validateSchemas(loadTree(SMALL))).toEqual([]);
  });

  it('reports an unknown top-level key in factory.yaml with its location', () => {
    const f = validateSchemas(loadTree(copyWith({ 'factory.yaml': `${FACTORY}bogus: 1\n` })));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      rule: 'schema',
      file: 'factory.yaml',
      path: '',
      message: 'unknown field "bogus" at /',
      spec: 'schemas/factory.schema.json',
      level: 'error',
    });
  });

  it('accepts x-glass-factory extension keys', () => {
    const t = loadTree(copyWith({ 'factory.yaml': `${FACTORY}x-glass-factory:\n  anything: [1, 2]\n` }));
    expect(validateSchemas(t)).toEqual([]);
  });

  it('names the field and allowed values for a wrong enum, omitting null', () => {
    const f = validateSchemas(loadTree(copyWith({ 'workers/doer/worker.md': '---\nworkerRole: reviewer\n---\nx' })));
    expect(f[0]).toMatchObject({ file: 'workers/doer/worker.md', path: '/workerRole', spec: 'schemas/worker.schema.json' });
    expect(f[0]!.message).toMatch(/^workerRole must be one of: foreman, .*custom, or null$/);
    expect(f[0]!.message).not.toMatch(/(^|, )null,/);
  });

  it('says "the file" for a root type error', () => {
    // The loader reports a non-mapping file as a parse error, so build the Tree by hand.
    const t = loadTree(SMALL);
    t.runners.r = ['a'];
    const f = validateSchemas(t);
    expect(f.some((x) => x.file === 'runners/r.yaml' && /^the file must be of type object/.test(x.message))).toBe(true);
  });

  it('skips a file that already has a parse finding', () => {
    const t = loadTree(copyWith({ 'factory.yaml': 'name: [unclosed\n', 'runners/r.yaml': 'a: [unclosed\n' }));
    for (const rel of ['factory.yaml', 'runners/r.yaml']) {
      expect(t.parseErrors.some((x) => x.file === rel && x.rule === 'parse')).toBe(true);
      expect(validateSchemas(t).filter((x) => x.file === rel)).toEqual([]);
    }
  });

  it('does not let a tree.symlink warning suppress validation of that file', () => {
    const t = loadTree(copyWith({ 'factory.yaml': `${FACTORY}bogus: 1\n` }));
    t.parseErrors.push({ rule: 'tree.symlink', file: 'factory.yaml', message: 'x', spec: 'SPEC.md §2', level: 'warning' });
    expect(validateSchemas(t).some((x) => x.file === 'factory.yaml' && x.rule === 'schema')).toBe(true);
  });

  it('maps every resource kind to its schema', () => {
    const t = loadTree(
      copyWith({
        'runners/r.yaml': 'bogus: 1\n',
        'webhooks/w.yaml': 'bogus: 1\n',
        'scorers/s/scorer.md': '---\nbogus: 1\n---\nx',
        'automations/a/automation.md': '---\nbogus: 1\n---\nx',
        'benchmarks/b/suite.yaml': 'bogus: 1\n',
        'benchmarks/b/tasks/t.yaml': 'bogus: 1\n',
      }),
    );
    const f = validateSchemas(t);
    const spec = (file: string) => [...new Set(f.filter((x) => x.file === file).map((x) => x.spec))];
    expect(spec('runners/r.yaml')).toEqual(['schemas/runner.schema.json']);
    expect(spec('webhooks/w.yaml')).toEqual(['schemas/webhook.schema.json']);
    expect(spec('scorers/s/scorer.md')).toEqual(['schemas/scorer.schema.json']);
    expect(spec('automations/a/automation.md')).toEqual(['schemas/automation.schema.json']);
    expect(spec('benchmarks/b/suite.yaml')).toEqual(['schemas/benchmark-suite.schema.json']);
    expect(spec('benchmarks/b/tasks/t.yaml')).toEqual(['schemas/benchmark-task.schema.json']);
  });

  it('uses the schemas of another schemaDir', () => {
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'vendor', 'open-factory-spec', 'schemas');
    const alt = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-schemas-'));
    temps.push(alt);
    fs.cpSync(src, alt, { recursive: true });
    const fp = path.join(alt, 'factory.schema.json');
    const schema = JSON.parse(fs.readFileSync(fp, 'utf8'));
    schema.properties.name.minLength = 50;
    fs.writeFileSync(fp, JSON.stringify(schema));
    const t = loadTree(SMALL);
    expect(validateSchemas(t)).toEqual([]);
    const f = validateSchemas(t, alt);
    expect(f.some((x) => x.file === 'factory.yaml' && x.path === '/name' && /shorter than 50/.test(x.message))).toBe(true);
  });
});

// One tree per statement that rests on a schema rule (conformance/statements.yaml cites these by name). Each breaks
// exactly that rule and must yield exactly the expected `schema` finding.
describe('validateSchemas rejects what a spec statement forbids', () => {
  const only = (files: Record<string, string>) => validateSchemas(loadTree(copyWith(files)));
  const finding = (file: string, p: string, message: string, schema: string) =>
    ({ rule: 'schema', file, path: p, message, spec: `schemas/${schema}.schema.json`, level: 'error' });
  const LABELS = 'labels: [{value: good, score: 1}, {value: bad, score: 0}]\npassingScore: 0.5';

  it('SPEC.md:11 a schemaVersion other than "0.1"', () => {
    expect(only({ 'factory.yaml': FACTORY.replace('schemaVersion: "0.1"', 'schemaVersion: "0.2"') }))
      .toEqual([finding('factory.yaml', '/schemaVersion', 'schemaVersion must be "0.1"', 'factory')]);
  });

  it('SPEC.md:96 a factory.yaml without schemaVersion, name, repositories or workerDefaults', () => {
    for (const key of ['schemaVersion', 'name', 'repositories', 'workerDefaults']) {
      const without = FACTORY.replace(new RegExp(`^${key}:.*\\n(?:  .*\\n)*`, 'm'), '');
      expect(without).not.toMatch(new RegExp(`^${key}:`, 'm'));
      expect(only({ 'factory.yaml': without })).toEqual([finding('factory.yaml', '', `"${key}" is required at /`, 'factory')]);
    }
  });

  it('SPEC.md:82-83 workerDefaults with both model and harness, or with neither; a worker with both', () => {
    const both = FACTORY.replace('  model: claude-haiku-5-5', '  model: claude-haiku-5-5\n  harness:\n    type: claude-code\n    model: claude-haiku-5-5');
    expect(only({ 'factory.yaml': both })).toEqual([finding('factory.yaml', '/workerDefaults', 'workerDefaults must match exactly one schema in oneOf', 'factory')]);
    const neither = only({ 'factory.yaml': FACTORY.replace('  model: claude-haiku-5-5', '  runner: r') });
    expect(neither).toEqual([
      finding('factory.yaml', '/workerDefaults', '"model" is required at /workerDefaults', 'factory'),
      finding('factory.yaml', '/workerDefaults', '"harness" is required at /workerDefaults', 'factory'),
    ]);
    const worker = only({ 'workers/doer/worker.md': '---\nmodel: claude-haiku-5-5\nharness:\n  type: claude-code\n---\nx' });
    expect(worker.length).toBeGreaterThan(0);
    expect(worker.every((f) => f.file === 'workers/doer/worker.md' && f.rule === 'schema')).toBe(true);
  });

  it('SPEC.md:132 an automation with an empty or missing triggers list', () => {
    expect(only({ 'automations/a/automation.md': '---\ntriggers: []\n---\nx' }))
      .toEqual([finding('automations/a/automation.md', '/triggers', 'triggers must have at least 1 items', 'automation')]);
    expect(only({ 'automations/a/automation.md': '---\nworker: doer\n---\nx' }))
      .toEqual([finding('automations/a/automation.md', '', '"triggers" is required at /', 'automation')]);
  });

  it('SPEC.md:146 a webhook without secretName', () => {
    expect(only({ 'webhooks/w.yaml': 'authMode: token\n' })).toEqual([finding('webhooks/w.yaml', '', '"secretName" is required at /', 'webhook')]);
  });

  it('SPEC.md:119 a stage name containing /', () => {
    const f = only({ 'factory.yaml': `${FACTORY}blueprint:\n  worker: foreman\n  start:\n    to: a/b\n  stages:\n    a/b:\n      worker: doer\n      prompt: x\n      to: end\n` });
    expect(f).toContainEqual(finding('factory.yaml', '/blueprint/stages', 'stages must match the pattern ^[^/]*[^\\s/][^/]*$', 'factory'));
    expect(f.every((x) => x.path!.startsWith('/blueprint/'))).toBe(true);
  });

  it('SPEC.md:154 a scorer output other than classification', () => {
    expect(only({ 'scorers/s/scorer.md': `---\nname: s\nworkers: [doer]\noutput: score\n${LABELS}\n---\nrubric` }))
      .toEqual([finding('scorers/s/scorer.md', '/output', 'output must be one of: classification', 'scorer')]);
  });

  it('SPEC.md:71 a scorer that declares a harness', () => {
    expect(only({ 'scorers/s/scorer.md': `---\nname: s\nworkers: [doer]\n${LABELS}\nharness: {type: claude-code, model: m}\n---\nrubric` }))
      .toEqual([finding('scorers/s/scorer.md', '', 'unknown field "harness" at /', 'scorer')]);
  });
});
