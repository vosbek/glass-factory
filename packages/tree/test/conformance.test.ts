// The conformance suite: small trees under conformance/fixtures/ that prove each SPEC.md §5 rule.
// pass/<case>/ must load with no error finding. fail/<rule-id>/ is a valid tree with exactly one thing
// broken; expect.json names the rule (or rules) allowed to report it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';
import { RULE_IDS, checkTree, loadVocabulary } from '../src/index.ts';
import { CONF, FIXTURES, copyWith } from './helpers.ts';

const VOCAB = loadVocabulary();
const dirs = (sub: string) =>
  fs.readdirSync(path.join(FIXTURES, sub), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const PASS = dirs('pass');
const FAIL = dirs('fail');
const expected = (dir: string): string[] =>
  [JSON.parse(fs.readFileSync(path.join(FIXTURES, 'fail', dir, 'expect.json'), 'utf8')).rule].flat();
const rulesOf = (dir: string) => checkTree(path.join(FIXTURES, 'fail', dir), VOCAB).findings.map((f) => f.rule);

describe('conformance pass', () => {
  it('has cases', () => expect(PASS.length).toBeGreaterThan(0));
  it.each(PASS)('%s has no error finding', (dir) => {
    expect(checkTree(path.join(FIXTURES, 'pass', dir), VOCAB).findings.filter((f) => f.level === 'error')).toEqual([]);
  });
});

describe('conformance fail', () => {
  it.each(FAIL)('%s is reported by a rule in its expect.json', (dir) => {
    const want = expected(dir);
    const got = rulesOf(dir);
    expect(got.some((r) => want.includes(r)), `${dir}: wanted ${want.join(', ')}, got ${got.join(', ')}`).toBe(true);
  });

  it.each(FAIL)("%s is reported by its own rule's check, not only by the schema", (dir) => {
    expect(rulesOf(dir)).toContain(dir);
  });

  it('every cross-file rule id has a failing case', () => {
    expect(RULE_IDS.filter((r) => !FAIL.includes(r))).toEqual([]);
  });

  it('every failing case is named after a rule that exists', () => {
    const known = new Set([...RULE_IDS, 'parse', 'schema']);
    expect(FAIL.filter((d) => !known.has(d))).toEqual([]);
  });

  it('every expect.json names only known rules', () => {
    const known = new Set([...RULE_IDS, 'parse', 'schema']);
    expect(FAIL.flatMap((d) => expected(d).filter((r) => !known.has(r)).map((r) => `${d}: ${r}`))).toEqual([]);
  });

  it('end must be reachable in a nested scope too', () => {
    const dest = copyWith(path.join(FIXTURES, 'pass', 'blueprint-nested'));
    const fp = path.join(dest, 'factory.yaml');
    const f = YAML.parse(fs.readFileSync(fp, 'utf8'));
    const inner = Object.values(f.blueprint.stages as Record<string, { stages?: Record<string, { to: unknown }> }>).find((s) => s.stages);
    expect(inner, 'blueprint-nested has a nested scope').toBeDefined();
    const first = Object.keys(inner!.stages!)[0];
    for (const s of Object.values(inner!.stages!)) s.to = first; // every inner edge loops: no inner end
    fs.writeFileSync(fp, YAML.stringify(f));
    const hit = checkTree(dest, VOCAB).findings.filter((x) => x.rule === 'blueprint.end-reachable');
    expect(hit).toHaveLength(1);
    expect(hit[0]!.path).toMatch(/^blueprint\.stages\.\w+$/); // points at the nested scope, not the root
  });
});

describe('fixture content', () => {
  const files: string[] = [];
  (function walk(d: string) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|yaml)$/.test(e.name)) files.push(p);
    }
  })(FIXTURES);
  const values = (key: string) =>
    files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(new RegExp(`\\b${key}: *(\\S+)`, 'g'))].map((m) => [path.relative(FIXTURES, f), m[1]!]));

  it('every model is a logical name', () => {
    expect(values('model').filter(([, m]) => !VOCAB.models.includes(m!))).toEqual([]);
  });

  it('every harness type is one this runtime supports, except in the case that proves it is rejected', () => {
    expect(values('type').filter(([f, t]) => !f!.startsWith(`fail${path.sep}runtime.harness-unsupported`) && !VOCAB.harnessTypes.includes(t!))).toEqual([]);
  });
});

describe('loadVocabulary', () => {
  const temps: string[] = [];
  afterAll(() => {
    for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
  });
  const write = (text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-vocab-'));
    temps.push(dir);
    const file = path.join(dir, 'vocabulary.yaml');
    fs.writeFileSync(file, text);
    return file;
  };

  it('reads conformance/vocabulary.yaml by default', () => {
    expect(VOCAB).toEqual({
      harnessTypes: ['claude-code', 'pi'],
      providers: {
        chat: { events: ['command', 'mention'], filterKeys: ['command', 'mode'] },
        schedule: { events: ['cron_fired'], filterKeys: [] },
        github: { events: ['issues_opened', 'issue_comment_created', 'pull_request_opened', 'pull_request_review_submitted'], filterKeys: ['repository', 'label'] },
        webhook: { events: ['delivery'], filterKeys: ['webhook'] },
      },
      signatureSchemes: ['github-sha256'],
      models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2'],
      extensions: { 'x-glass-factory': ['limits', 'fences'] },
    });
    expect(loadVocabulary(path.join(CONF, 'vocabulary.yaml'))).toEqual(VOCAB);
  });

  it('rejects a duplicate key', () => {
    expect(() => loadVocabulary(write('harnessTypes: [pi]\nharnessTypes: [pi]\n'))).toThrow(/vocabulary\.yaml/);
  });

  it('rejects a malformed vocabulary, naming the field', () => {
    const ok = 'providers: {}\nsignatureSchemes: []\nmodels: [m]\nextensions: {}\n';
    expect(() => loadVocabulary(write(`harnessTypes: claude-code\n${ok}`))).toThrow(/harnessTypes/);
    expect(() => loadVocabulary(write('harnessTypes: [pi]\nproviders: {chat: {events: [x]}}\nsignatureSchemes: []\nmodels: [m]\nextensions: {}\n'))).toThrow(/providers\.chat\.filterKeys/);
    expect(() => loadVocabulary(write('harnessTypes: [pi]\nproviders: {}\nsignatureSchemes: []\nmodels: [m]\nextensions: {glass: [a]}\n'))).toThrow(/extensions.*x-/);
    expect(() => loadVocabulary(write('- a\n'))).toThrow(/mapping/);
    expect(() => loadVocabulary(write('harnessTypes: [pi]\nproviders: {}\nsignatureSchemes: []\nextensions: {}\n'))).toThrow(/models/);
  });

  it('strips a leading BOM', () => {
    const v = loadVocabulary(write('\uFEFFharnessTypes: [pi]\nproviders: {}\nsignatureSchemes: []\nmodels: [m]\nextensions: {}\n'));
    expect(v.harnessTypes).toEqual(['pi']);
  });

  it('a missing filterKeys list is not allowed but an empty one is', () => {
    expect(loadVocabulary(write('harnessTypes: [pi]\nproviders: {schedule: {events: [cron_fired], filterKeys: []}}\nsignatureSchemes: []\nmodels: [m]\nextensions: {}\n')).providers.schedule)
      .toEqual({ events: ['cron_fired'], filterKeys: [] });
  });
});
