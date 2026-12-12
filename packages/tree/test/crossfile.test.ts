import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { RULE_IDS, checkCrossFile, checkTree, loadTree, loadVocabulary } from '../src/index.ts';
import type { Finding } from '../src/index.ts';
import { TINY, copyWith } from './helpers.ts';

const VOCAB = loadVocabulary();
const rules = (fs: Finding[]) => fs.map((f) => f.rule);
const tiny = (files: Record<string, string> = {}) => copyWith(TINY, files);

describe('RULE_IDS', () => {
  it('lists every SPEC.md §5 rule and the runtime rules, once each', () => {
    for (const id of [
      'factory.codeforge-required', 'workers.one-foreman', 'blueprint.end-reachable', 'automations.schedule-cron',
      'runners.platform-mix', 'webhooks.delivery-header', 'scorers.labels', 'benchmarks.repo-ref-sha',
      'runtime.harness-unsupported', 'runtime.runner-missing', 'runtime.benchmark-target-missing', 'runtime.webhook-missing',
    ]) expect(RULE_IDS, id).toContain(id);
    expect(new Set(RULE_IDS).size).toBe(RULE_IDS.length);
  });

  it('has no rule of the removed script harness', () => {
    expect(RULE_IDS.filter((r) => r.startsWith('runtime.skill-'))).toEqual([]);
  });
});

describe('checkCrossFile', () => {
  it('the tiny tree has no cross-file finding', () => expect(checkCrossFile(loadTree(TINY), VOCAB)).toEqual([]));

  const BP = `schemaVersion: "0.1"
name: t
repositories: [{owner: example, name: t}]
workerDefaults: {model: claude-haiku-5-5}
blueprint:
  worker: foreman
  start: {to: draw}
  stages:
    draw: {worker: foreman, prompt: Draw it., to: reserach}
    research: {worker: foreman, prompt: Look it up., to: end}
`;
  it('a misspelled edge target names the stage, the field and the scope', () => {
    const f = checkCrossFile(loadTree(tiny({ 'factory.yaml': BP })), VOCAB).filter((x) => x.rule === 'blueprint.edge-target');
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toBe('stage "reserach" in blueprint.stages.draw.to does not exist in this scope');
    expect([f[0]!.file, f[0]!.spec, f[0]!.level, f[0]!.path]).toEqual(['factory.yaml', 'SPEC.md §5.3', 'error', 'blueprint.stages.draw.to']);
  });

  it('every finding has rule, file, message, spec and level', () => {
    for (const f of checkCrossFile(loadTree(tiny({ 'factory.yaml': BP })), VOCAB)) {
      expect(f.rule && f.file && f.message && f.spec && ['error', 'warning'].includes(f.level), JSON.stringify(f)).toBeTruthy();
    }
  });

  // ---- robustness
  it('a worker file that failed to parse does not crash the rules or add noise', () => {
    const t = loadTree(tiny({ 'workers/doer/worker.md': 'no fence here' }));
    expect(rules(t.parseErrors)).toEqual(['parse']);
    expect(checkCrossFile(t, VOCAB)).toEqual([]);
  });

  it('a symlink warning does not make its file count as broken; a parse error does', () => {
    const t = loadTree(tiny({ 'workers/doer/worker.md': '---\nrunner: ghost\n---\nx' }));
    expect(rules(checkCrossFile(t, VOCAB))).toEqual(['workers.runner-missing']);
    t.parseErrors.push({ rule: 'tree.symlink', file: 'workers/doer/worker.md', message: 'x', spec: 'SPEC.md §2', level: 'warning' });
    expect(rules(checkCrossFile(t, VOCAB))).toEqual(['workers.runner-missing']);
    // a broken file is left out of the rules: its parse finding already stands
    t.parseErrors.push({ rule: 'parse', file: 'workers/doer/worker.md', message: 'x', spec: 'SPEC.md §3', level: 'error' });
    expect(checkCrossFile(t, VOCAB)).toEqual([]);
  });

  it('a symlink warning on factory.yaml does not silence the rules; a parse error does', () => {
    const t = loadTree(tiny({ 'workers/foreman/worker.md': '---\ndescription: d\n---\nx' }));
    expect(rules(checkCrossFile(t, VOCAB))).toEqual(['workers.one-foreman']);
    t.parseErrors.push({ rule: 'tree.symlink', file: 'factory.yaml', message: 'x', spec: 'SPEC.md §2', level: 'warning' });
    expect(rules(checkCrossFile(t, VOCAB))).toEqual(['workers.one-foreman']);
    t.parseErrors.push({ rule: 'parse', file: 'factory.yaml', message: 'x', spec: 'SPEC.md §3', level: 'error' });
    expect(checkCrossFile(t, VOCAB)).toEqual([]);
  });

  // ---- prototype-safe lookups
  it('a runner with os: constructor gives findings and does not throw', () => {
    for (const os of ['constructor', 'toString', '__proto__']) {
      const t = loadTree(tiny({ 'runners/box.yaml': `platform: {os: ${os}}\n` }));
      expect(() => checkCrossFile(t, VOCAB)).not.toThrow();
    }
    const root = tiny({ 'runners/box.yaml': 'platform: {os: constructor}\n' });
    expect(checkTree(root, VOCAB).findings.some((f) => f.file === 'runners/box.yaml')).toBe(true);
  });

  it('a worker with runner: constructor reports workers.runner-missing', () => {
    const t = loadTree(tiny({ 'workers/doer/worker.md': '---\nrunner: constructor\n---\nx' }));
    expect(rules(checkCrossFile(t, VOCAB))).toEqual(['workers.runner-missing']);
  });

  // ---- looser spec rules the conformance suite must prove
  it('indirect containment (doer contains checker contains doer) is a cycle', () => {
    const root = tiny({ 'workers/checker/worker.md': '---\ndescription: c\n---\nx' });
    fs.writeFileSync(path.join(root, 'factory.yaml'), YAML.stringify({
      schemaVersion: '0.1', name: 't', repositories: [{ owner: 'example', name: 't' }], workerDefaults: { model: 'claude-haiku-5-5' },
      blueprint: { worker: 'foreman', start: { to: 'a' }, stages: { a: { worker: 'doer', to: 'end', start: { to: 'b' }, stages: {
        b: { worker: 'checker', to: 'end', start: { to: 'c' }, stages: { c: { worker: 'doer', to: 'end', start: { to: 'd' }, stages: {
          d: { worker: 'doer', prompt: 'x', to: 'end' } } } } } } } } },
    }));
    const f = checkCrossFile(loadTree(root), VOCAB).filter((x) => x.rule === 'blueprint.containment-acyclic');
    expect(f).toHaveLength(1);
    expect(f[0]!.path).toBe('blueprint.stages.a.stages.b.stages.c');
  });

  const labelsOf = (labels: unknown) => checkCrossFile(loadTree(tiny({
    'scorers/q/scorer.md': `---\nname: q\nworkers: [doer]\nlabels: ${JSON.stringify(labels)}\npassingScore: 0.5\n---\nR\n`,
  })), VOCAB);
  it('scorers.labels: duplicate values', () => {
    const f = labelsOf([{ value: 'a', score: 1 }, { value: 'a', score: 0 }]);
    expect(rules(f)).toEqual(['scorers.labels']);
    expect(f[0]!.message).toMatch(/two labels with the value "a"/);
  });
  it('scorers.labels: no label at or above passingScore', () => {
    const f = labelsOf([{ value: 'a', score: 0.4 }, { value: 'b', score: 0 }]);
    expect(rules(f)).toEqual(['scorers.labels']);
    expect(f[0]!.message).toMatch(/no label that passes/);
  });
  it('scorers.labels: no label below passingScore', () => {
    expect(labelsOf([{ value: 'a', score: 1 }, { value: 'b', score: 0.5 }])[0]!.message).toMatch(/no label that fails/);
  });

  // ---- clauses of carried statements that the fail fixtures do not reach
  it('SPEC.md:99 a requiredRepos entry for an owner/name on several forges must say codeForge', () => {
    const factory = 'schemaVersion: "0.1"\nname: t\ncodeForges: [github, gitlab]\nrepositories:\n  - {owner: example, name: t, codeForge: github}\n  - {owner: example, name: t, codeForge: gitlab}\nworkerDefaults: {model: claude-haiku-5-5}\n';
    const worker = (entry: string) => `---\ndescription: d\nrequiredRepos:\n  - ${entry}\n---\nx`;
    const without = checkCrossFile(loadTree(tiny({ 'factory.yaml': factory, 'workers/doer/worker.md': worker('{owner: example, name: t}') })), VOCAB);
    expect(rules(without)).toEqual(['factory.required-repos-match']);
    expect(without[0]!.message).toMatch(/several code forges \(github, gitlab\).*codeForge/);
    expect(checkCrossFile(loadTree(tiny({ 'factory.yaml': factory, 'workers/doer/worker.md': worker('{owner: example, name: t, codeForge: gitlab}') })), VOCAB)).toEqual([]);
  });

  it('SPEC.md:117 a prompt file that escapes the factory root is blueprint.prompt-file-missing, even when the file exists', () => {
    const root = tiny({ 'stages/draft.md': 'Draft it.\n' });
    const factory = (file: string) => `schemaVersion: "0.1"\nname: t\nrepositories: [{owner: example, name: t}]\nworkerDefaults: {model: claude-haiku-5-5}\nblueprint:\n  worker: foreman\n  start: {to: draft}\n  stages:\n    draft: {worker: foreman, prompt: {file: ${JSON.stringify(file)}}, to: end}\n`;
    fs.writeFileSync(path.join(root, '..', `outside-${path.basename(root)}.md`), 'outside\n');
    for (const file of [`../outside-${path.basename(root)}.md`, 'stages/../../x.md', '/etc/passwd', 'C:/Windows/win.ini']) {
      fs.writeFileSync(path.join(root, 'factory.yaml'), factory(file));
      const f = checkCrossFile(loadTree(root), VOCAB);
      expect(rules(f), file).toEqual(['blueprint.prompt-file-missing']);
      expect(f[0]!.message, file).toMatch(/outside the factory root/);
    }
    fs.rmSync(path.join(root, '..', `outside-${path.basename(root)}.md`));
    fs.writeFileSync(path.join(root, 'factory.yaml'), factory('stages/../stages/draft.md'));
    expect(checkCrossFile(loadTree(root), VOCAB)).toEqual([]);
  });

  it('SPEC.md:141 a linux runner (os given or defaulted) must not declare platform.mac', () => {
    for (const os of ['os: linux\n  ', '']) {
      const f = checkCrossFile(loadTree(tiny({ 'runners/box.yaml': `platform:\n  ${os}linux: {dockerImage: "node:22"}\n  mac: {}\n` })), VOCAB);
      expect(rules(f), os).toEqual(['runners.platform-mix']);
      expect(f[0]).toMatchObject({ file: 'runners/box.yaml', path: 'platform.mac' });
    }
  });

  it('SPEC.md:142 a windows runner must declare neither platform.linux nor platform.mac', () => {
    const f = checkCrossFile(loadTree(tiny({ 'runners/box.yaml': 'platform:\n  os: windows\n  linux: {dockerImage: "node:22"}\n  mac: {}\n' })), VOCAB);
    expect(f.map((x) => `${x.rule} ${x.path}`)).toEqual(['runners.platform-mix platform.linux', 'runners.platform-mix platform.mac']);
    expect(checkCrossFile(loadTree(tiny({ 'runners/box.yaml': 'platform:\n  os: windows\n' })), VOCAB)).toEqual([]);
  });
});

describe('runtime rules', () => {
  const CODEX = `schemaVersion: "0.1"
name: t
repositories: [{owner: example, name: t}]
workerDefaults: {harness: {type: codex, model: ""}}
`;
  it('are skipped when no vocabulary is given', () => {
    expect(checkCrossFile(loadTree(tiny({ 'factory.yaml': CODEX })))).toEqual([]);
    expect(checkCrossFile(loadTree(tiny({ 'scorers/q/scorer.md': '---\nname: q\nworkers: [doer]\nrunner: ghost\nlabels: [{value: a, score: 1}, {value: b, score: 0}]\npassingScore: 0.5\n---\nR\n' })))).toEqual([]);
  });

  it('runtime.harness-unsupported: a declared harness type missing from vocabulary.harnessTypes', () => {
    const f = checkCrossFile(loadTree(tiny({ 'factory.yaml': CODEX })), VOCAB);
    expect(rules(f)).toEqual(['runtime.harness-unsupported']);
    expect(f[0]).toMatchObject({ file: 'factory.yaml', path: 'workerDefaults', spec: 'runtime', level: 'error' });
    expect(f[0]!.message).toMatch(/harness "codex".*supports claude-code, pi/);
    expect(checkCrossFile(loadTree(tiny({ 'factory.yaml': CODEX })), { ...VOCAB, harnessTypes: ['codex'] })).toEqual([]);
  });

  it('runtime.harness-unsupported: model: shorthand means the default harness, claude-code', () => {
    const f = checkCrossFile(loadTree(TINY), { ...VOCAB, harnessTypes: ['pi'] });
    expect(rules(f)).toEqual(['runtime.harness-unsupported']);
    expect(f[0]!.message).toMatch(/"claude-code" \(the default for model: shorthand\)/);
  });

  it('runtime.harness-unsupported reads workers, automations, scorers and benchmark configurations', () => {
    const root = tiny({
      'workers/doer/worker.md': '---\nharness: {type: codex}\n---\nx',
      'automations/a/automation.md': '---\nworker: doer\ntriggers: [{provider: chat, event: command}]\nharness: {type: gemini}\n---\nx',
      'benchmarks/s/suite.yaml': 'name: s\nworker: doer\ntasks: [t]\nconfigurations:\n  - name: c\n    workers: [{worker: doer, harness: {type: oz, model: m}}]\n',
      'benchmarks/s/tasks/t.yaml': 'title: t\nprompt: p\nsuccessCriteria: c\n',
    });
    const f = checkCrossFile(loadTree(root), VOCAB).filter((x) => x.rule === 'runtime.harness-unsupported');
    expect(f.map((x) => [x.file, x.path])).toEqual([
      ['workers/doer/worker.md', 'harness'],
      ['automations/a/automation.md', 'harness'],
      ['benchmarks/s/suite.yaml', 'configurations[0].workers[0]'],
    ]);
  });

  it('a scorer runner that does not exist is runtime.runner-missing, not workers.runner-missing', () => {
    const root = tiny({ 'scorers/q/scorer.md': '---\nname: q\nworkers: [doer]\nrunner: ghost\nlabels: [{value: a, score: 1}, {value: b, score: 0}]\npassingScore: 0.5\n---\nRubric.\n' });
    const f = checkCrossFile(loadTree(root), VOCAB);
    expect(rules(f)).toEqual(['runtime.runner-missing']);
    expect(f[0]!.spec).toBe('runtime');
    expect(f[0]!.message).toMatch(/runtime's rule/);
  });

  it('a benchmark target that does not exist is runtime.benchmark-target-missing, not benchmarks.target-one', () => {
    const root = tiny({
      'benchmarks/s/suite.yaml': 'name: s\nworker: ghost\ntasks: [t]\n',
      'benchmarks/s/tasks/t.yaml': 'title: t\nprompt: p\nsuccessCriteria: c\n',
    });
    const f = checkCrossFile(loadTree(root), VOCAB);
    expect(rules(f)).toEqual(['runtime.benchmark-target-missing']);
    expect(f[0]!.spec).toBe('runtime');
  });
});

describe('webhook triggers (runtime.webhook-missing)', () => {
  const hook = (filter: string) => ({
    'webhooks/alerts.yaml': 'secretName: ALERTS_TOKEN\n',
    'automations/a/automation.md': `---\ntriggers:\n  - provider: webhook\n    event: delivery\n${filter}---\nAct.\n`,
  });

  it('a filter.webhook that names no webhook of the tree is runtime.webhook-missing, at the trigger\'s filter', () => {
    const f = checkCrossFile(loadTree(tiny(hook('    filter:\n      webhook: alert\n'))), VOCAB);
    expect(rules(f)).toEqual(['runtime.webhook-missing']);
    expect([f[0]!.file, f[0]!.path, f[0]!.spec, f[0]!.level]).toEqual(['automations/a/automation.md', 'triggers[0].filter.webhook', 'runtime', 'error']);
    expect(f[0]!.message).toContain('"alert"');
    expect(f[0]!.message).toContain('webhooks/alert.yaml');
  });

  it('checks each name of a list, and a name like an object property', () => {
    const f = checkCrossFile(loadTree(tiny(hook('    filter:\n      webhook: [alerts, constructor]\n'))), VOCAB);
    expect(f.map((x) => x.message.match(/webhook "(\w+)"/)?.[1])).toEqual(['constructor']);
  });

  it('a filter.webhook naming a webhook of the tree, or no filter at all, is fine; other providers are not checked', () => {
    expect(checkCrossFile(loadTree(tiny(hook('    filter:\n      webhook: alerts\n'))), VOCAB)).toEqual([]);
    expect(checkCrossFile(loadTree(tiny(hook(''))), VOCAB)).toEqual([]);
    const chat = { 'automations/c/automation.md': '---\ntriggers:\n  - provider: chat\n    event: command\n    filter:\n      webhook: ghost\n---\nAct.\n' };
    expect(rules(checkCrossFile(loadTree(tiny(chat)), VOCAB))).toEqual([]);
  });

  it('is a runtime rule: skipped without a vocabulary', () => {
    expect(checkCrossFile(loadTree(tiny(hook('    filter:\n      webhook: alert\n'))))).toEqual([]);
  });
});

describe('benchmark targets (SPEC.md §5.8)', () => {
  const suite = (target: string) => ({
    'benchmarks/s/suite.yaml': `name: s\n${target}\ntasks: [t]\n`,
    'benchmarks/s/tasks/t.yaml': 'title: t\nprompt: p\nsuccessCriteria: c\n',
  });
  const BLUEPRINT = 'schemaVersion: "0.1"\nname: t\nrepositories: [{owner: example, name: t}]\nworkerDefaults: {model: claude-haiku-5-5}\n'
    + 'blueprint:\n  worker: foreman\n  start: {to: draft}\n  stages:\n    draft: {worker: foreman, prompt: Do it., to: end}\n';

  it('a stage target without a blueprint is benchmarks.target-one, a spec rule that runs without a vocabulary', () => {
    const t = loadTree(tiny(suite('stage: draft')));
    for (const f of [checkCrossFile(t), checkCrossFile(t, VOCAB)]) {
      expect(rules(f)).toEqual(['benchmarks.target-one']);
      expect(f[0]).toMatchObject({ file: 'benchmarks/s/suite.yaml', path: 'stage', spec: 'SPEC.md §5.8', level: 'error' });
      expect(f[0]!.message).not.toMatch(/runtime/);
    }
    expect(checkTree(t.root).ok).toBe(false);
  });

  it('a stage target that is not a stage of the blueprint is runtime.benchmark-target-missing', () => {
    const t = loadTree(tiny({ 'factory.yaml': BLUEPRINT, ...suite('stage: ghost') }));
    expect(rules(checkCrossFile(t, VOCAB))).toEqual(['runtime.benchmark-target-missing']);
    expect(checkCrossFile(t)).toEqual([]);
    expect(checkCrossFile(loadTree(tiny({ 'factory.yaml': BLUEPRINT, ...suite('stage: draft') })), VOCAB)).toEqual([]);
  });
});

describe('checkTree', () => {
  it('ok is true when no finding is an error', () => {
    const r = checkTree(TINY, VOCAB);
    expect(r.ok).toBe(true);
    expect(r.findings).toEqual([]);
    expect(r.tree.name).toBe('tiny');
  });

  it('an unparseable factory.yaml yields only the parse finding', () => {
    const r = checkTree(tiny({ 'factory.yaml': 'name: [unclosed\n' }), VOCAB);
    expect(rules(r.findings)).toEqual(['parse']);
    expect(r.ok).toBe(false);
  });

  it('combines schema and cross-file findings', () => {
    const root = tiny({ 'workers/doer/worker.md': '---\nbogus: 1\nrunner: ghost\n---\nx' });
    const r = checkTree(root, VOCAB);
    expect(rules(r.findings).sort()).toEqual(['schema', 'workers.runner-missing']);
    expect(r.ok).toBe(false);
  });

  it('a symlink warning alone keeps ok', () => {
    const root = tiny();
    const target = path.join(root, 'stages');
    fs.mkdirSync(target);
    // A directory link: a junction needs no privilege on Windows and is a symlink to the loader.
    fs.symlinkSync(target, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const r = checkTree(root, VOCAB);
    expect(rules(r.findings)).toEqual(['tree.symlink']);
    expect(r.ok).toBe(true);
  });
});
