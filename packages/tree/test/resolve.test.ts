// SPEC.md §4 inheritance, one test per rule sentence. Each builds a tree from the `tiny` conformance fixture.
import { describe, expect, it } from 'vitest';
import { DEFAULT_HARNESS, loadTree, resolveScorer, resolveWorker } from '../src/index.ts';
import type { Tree } from '../src/index.ts';
import { TINY, copyWith } from './helpers.ts';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

/** A tree whose factory.yaml, doer worker.md and optional automation / scorer frontmatter are the given text. */
function tree(o: { factory?: string; doer?: string; automation?: string; scorer?: string } = {}): Tree {
  const files: Record<string, string> = { 'factory.yaml': o.factory ?? `schemaVersion: "0.1"\nname: tiny\nworkerDefaults:\n  model: ${HAIKU}\n` };
  if (o.doer !== undefined) files['workers/doer/worker.md'] = `---\n${o.doer}\n---\nbody\n`;
  if (o.automation !== undefined) files['automations/nightly/automation.md'] = `---\n${o.automation}\n---\nbody\n`;
  if (o.scorer !== undefined) files['scorers/judge/scorer.md'] = `---\n${o.scorer}\n---\nbody\n`;
  return loadTree(copyWith(TINY, files));
}

/** A factory.yaml whose workerDefaults selects an explicit harness, plus `extra` lines under workerDefaults. */
const WD = (extra = '') =>
  `schemaVersion: "0.1"\nname: tiny\nworkerDefaults:\n  harness:\n    type: claude-code\n    model: ${OPUS}\n    reasoningLevel: high\n    auth:\n      source: env\n${extra}`;

describe('resolveWorker', () => {
  it('DEFAULT_HARNESS is claude-code', () => expect(DEFAULT_HARNESS).toBe('claude-code'));

  it('model shorthand selects the default harness', () => {
    expect(resolveWorker(tree({ doer: `model: ${HAIKU}` }), 'doer').harness).toEqual({ type: 'claude-code', model: HAIKU, reasoningLevel: null, auth: null });
  });

  it('omitted inherits (§4 "Omitted field: Inherits from the parent level")', () => {
    const r = resolveWorker(tree({ factory: WD('  runner: r1\n  secrets: [A, B]\n  mcpServers:\n    m: {url: "https://x.example/mcp"}\n'), doer: 'description: d' }), 'doer');
    expect(r.harness).toEqual({ type: 'claude-code', model: OPUS, reasoningLevel: 'high', auth: { source: 'env' } });
    expect(r.runner).toBe('r1');
    expect(r.secrets).toEqual(['A', 'B']);
    expect(Object.keys(r.mcpServers)).toEqual(['m']);
    expect(r.sources['harness.type']).toBe('workerDefaults');
    expect(r.sources.runner).toBe('workerDefaults');
  });

  it('null on model, runner, networkPolicy and harness.type inherits', () => {
    const r = resolveWorker(tree({ factory: WD('  runner: r1\n'), doer: 'runner: null\nnetworkPolicy: null\nharness:\n  type: null\n  model: null\n  reasoningLevel: low' }), 'doer');
    expect(r.harness.type).toBe('claude-code');
    expect(r.harness.model).toBe(OPUS);
    expect(r.runner).toBe('r1');
    expect(r.networkPolicy).toBeNull();
    expect(r.harness.reasoningLevel).toBe('low');
    expect(r.sources['harness.type']).toBe('workerDefaults');
    expect(r.sources['harness.reasoningLevel']).toBe('worker');
    expect(r.sources.runner).toBe('workerDefaults');
    // model: null at worker level inherits the whole inherited harness
    expect(resolveWorker(tree({ factory: WD(), doer: 'model: null' }), 'doer').harness.type).toBe('claude-code');
  });

  it('null on reasoningLevel and auth clears the inherited value', () => {
    const r = resolveWorker(tree({ factory: WD(), doer: 'harness:\n  reasoningLevel: null\n  auth: null' }), 'doer');
    expect(r.harness.reasoningLevel).toBeNull();
    expect(r.harness.auth).toBeNull();
    expect(r.sources['harness.reasoningLevel']).toBe('worker');
    expect(r.sources['harness.auth']).toBe('worker');
    expect(r.harness.model).toBe(OPUS);
    // an empty string clears too (clearableString: "Null or an empty string explicitly clears")
    expect(resolveWorker(tree({ factory: WD(), doer: 'harness:\n  reasoningLevel: ""' }), 'doer').harness.reasoningLevel).toBeNull();
  });

  it('harness model "" keeps "" (the harness default)', () => {
    const r = resolveWorker(tree({ factory: WD(), doer: 'harness:\n  model: ""' }), 'doer');
    expect(r.harness.model).toBe('');
    expect(r.sources['harness.model']).toBe('worker');
  });

  it('a sparse harness override changes only the fields it names', () => {
    const r = resolveWorker(tree({ factory: WD(), doer: 'harness:\n  type: pi' }), 'doer');
    expect(r.harness).toEqual({ type: 'pi', model: OPUS, reasoningLevel: 'high', auth: { source: 'env' } });
    expect(r.sources['harness.type']).toBe('worker');
    expect(r.sources['harness.model']).toBe('workerDefaults');
  });

  it('model: <id> replaces an inherited harness wholesale, clearing reasoningLevel and auth', () => {
    const r = resolveWorker(tree({ factory: WD(), doer: `model: ${HAIKU}` }), 'doer');
    expect(r.harness).toEqual({ type: DEFAULT_HARNESS, model: HAIKU, reasoningLevel: null, auth: null });
    for (const f of ['type', 'model', 'reasoningLevel', 'auth']) expect(r.sources[`harness.${f}`], f).toBe('worker');
  });

  it('mcpServers declared lower replaces, {} clears; secrets likewise, [] clears', () => {
    const f = WD('  secrets: [A, B]\n  mcpServers:\n    m1: {url: "https://a.example"}\n    m2: {url: "https://b.example"}\n');
    const rep = resolveWorker(tree({ factory: f, doer: 'secrets: [C]\nmcpServers:\n  m3: {url: "https://c.example"}' }), 'doer');
    expect(rep.secrets).toEqual(['C']);
    expect(Object.keys(rep.mcpServers)).toEqual(['m3']);
    expect(rep.sources.secrets).toBe('worker');
    expect(rep.sources.mcpServers).toBe('worker');
    const clr = resolveWorker(tree({ factory: f, doer: 'secrets: []\nmcpServers: {}' }), 'doer');
    expect(clr.secrets).toEqual([]);
    expect(clr.mcpServers).toEqual({});
    expect(clr.sources.secrets).toBe('worker');
    // the automation replaces the worker's, not merges
    const au = resolveWorker(tree({ factory: f, doer: 'secrets: [C]', automation: 'worker: doer\nsecrets: [D]' }), 'doer', 'nightly');
    expect(au.secrets).toEqual(['D']);
    expect(au.sources.secrets).toBe('automation');
  });

  it("automation requiredRepos add to the worker's, deduped by owner/name/codeForge", () => {
    const t = tree({
      doer: 'requiredRepos:\n  - {owner: a, name: x}\n  - {owner: a, name: y, codeForge: github}',
      automation: 'worker: doer\nrequiredRepos:\n  - {owner: a, name: x}\n  - {owner: b, name: z}\n  - {owner: a, name: y, codeForge: gitlab}',
    });
    expect(resolveWorker(t, 'doer').requiredRepos.map((r) => `${r.owner}/${r.name}`)).toEqual(['a/x', 'a/y']);
    const r = resolveWorker(t, 'doer', 'nightly');
    expect(r.requiredRepos.map((x) => `${x.owner}/${x.name}/${x.codeForge ?? ''}`)).toEqual(['a/x/', 'a/y/github', 'b/z/', 'a/y/gitlab']);
    expect(r.sources.requiredRepos).toBe('automation');
    expect(resolveWorker(t, 'doer').sources.requiredRepos).toBe('worker');
  });

  it('automation level overrides the worker; model and harness are exclusive per level', () => {
    const r = resolveWorker(tree({ factory: WD(), doer: `model: ${SONNET}`, automation: 'worker: doer\nharness:\n  reasoningLevel: low' }), 'doer', 'nightly');
    expect(r.harness).toEqual({ type: DEFAULT_HARNESS, model: SONNET, reasoningLevel: 'low', auth: null });
    expect(r.sources['harness.model']).toBe('worker');
    expect(r.sources['harness.reasoningLevel']).toBe('automation');
  });

  it('benchmark overrides apply last with the same model-vs-harness rules (R6)', () => {
    const t = tree({ factory: WD(), doer: 'harness:\n  reasoningLevel: low', automation: `worker: doer\nmodel: ${SONNET}` });
    const m = resolveWorker(t, 'doer', 'nightly', { doer: { model: HAIKU } });
    expect(m.harness).toEqual({ type: DEFAULT_HARNESS, model: HAIKU, reasoningLevel: null, auth: null });
    expect(m.sources['harness.model']).toBe('override');
    const h = resolveWorker(t, 'doer', undefined, { doer: { harness: { type: 'pi', model: SONNET } } });
    expect(h.harness).toEqual({ type: 'pi', model: SONNET, reasoningLevel: 'low', auth: { source: 'env' } });
    expect(h.sources['harness.type']).toBe('override');
    expect(h.sources['harness.reasoningLevel']).toBe('worker');
    // another worker's override does not apply
    expect(resolveWorker(t, 'doer', undefined, { foreman: { model: HAIKU } }).harness.model).toBe(OPUS);
  });

  it('nothing declared resolves to explicit nulls with source default', () => {
    const r = resolveWorker(tree({ factory: 'schemaVersion: "0.1"\nname: tiny\n' }), 'doer');
    expect(r.harness).toEqual({ type: null, model: null, reasoningLevel: null, auth: null });
    expect(r.runner).toBeNull();
    expect(r.networkPolicy).toBeNull();
    expect(r.secrets).toEqual([]);
    expect(r.mcpServers).toEqual({});
    expect(r.requiredRepos).toEqual([]);
    expect(r.sources['harness.type']).toBe('default');
    expect(r.sources.runner).toBe('default');
    expect(r.sources.networkPolicy).toBe('default');
  });

  it('garbage meta is treated as absent, never throws', () => {
    const r = resolveWorker(tree({ factory: WD(), doer: 'model: 7\nharness: [1]\nrunner: 3\nsecrets: nope\nmcpServers: [1]\nrequiredRepos: {}\nnetworkPolicy: 5' }), 'doer');
    expect(r.harness.type).toBe('claude-code');
    expect(r.runner).toBeNull();
    expect(r.secrets).toEqual([]);
    expect(r.requiredRepos).toEqual([]);
    expect(r.networkPolicy).toBeNull();
    const t2 = tree({ factory: 'schemaVersion: "0.1"\nname: tiny\nworkerDefaults: 5\nnetworkPolicy: [1]\n', doer: 'harness: {type: 4, model: 5, auth: 6}' });
    expect(resolveWorker(t2, 'doer').harness.type).toBeNull();
    expect(resolveWorker(t2, 'doer').networkPolicy).toBeNull();
  });

  it('unknown worker or automation throws', () => {
    const t = tree();
    expect(() => resolveWorker(t, 'ghost')).toThrow(/unknown worker ghost/);
    expect(() => resolveWorker(t, 'constructor')).toThrow(/unknown worker constructor/);
    expect(() => resolveWorker(t, 'doer', 'ghost')).toThrow(/unknown automation ghost/);
  });
});

describe('resolveWorker networkPolicy', () => {
  const policy = (hosts: string) => `networkPolicy:\n  allowedHosts: [${hosts}]`;

  it('worker networkPolicy survives into the automation resolution', () => {
    const t = tree({ doer: policy('a.example'), automation: 'worker: doer' });
    expect(resolveWorker(t, 'doer', 'nightly').networkPolicy).toEqual({ allowedHosts: ['a.example'] });
    expect(resolveWorker(t, 'doer', 'nightly').sources.networkPolicy).toBe('worker');
  });

  it('a workerDefaults networkPolicy reaches a worker that declares none', () => {
    const r = resolveWorker(tree({ factory: WD(`  ${policy('d.example').replaceAll('\n', '\n  ')}\n`), doer: 'description: d' }), 'doer');
    expect(r.networkPolicy).toEqual({ allowedHosts: ['d.example'] });
    expect(r.sources.networkPolicy).toBe('workerDefaults');
  });

  it('the factory-level networkPolicy (where the schema puts it) reaches a worker that declares none', () => {
    const r = resolveWorker(tree({ factory: `${WD()}${policy('f.example')}\n`, doer: 'description: d' }), 'doer');
    expect(r.networkPolicy).toEqual({ allowedHosts: ['f.example'] });
    expect(r.sources.networkPolicy).toBe('factory');
  });

  it("a worker's own policy replaces the inherited one (no merge); {} replaces too (deny all)", () => {
    const factory = `${WD(`  ${policy('d.example').replaceAll('\n', '\n  ')}\n`)}${policy('f.example')}\n`;
    const own = resolveWorker(tree({ factory, doer: 'networkPolicy:\n  deniedHosts: [w.example]' }), 'doer');
    expect(own.networkPolicy).toEqual({ deniedHosts: ['w.example'] });
    expect(own.sources.networkPolicy).toBe('worker');
    const deny = resolveWorker(tree({ factory, doer: 'networkPolicy: {}' }), 'doer');
    expect(deny.networkPolicy).toEqual({});
    expect(deny.sources.networkPolicy).toBe('worker');
    const inherit = resolveWorker(tree({ factory, doer: 'networkPolicy: null' }), 'doer');
    expect(inherit.networkPolicy).toEqual({ allowedHosts: ['d.example'] });
    expect(inherit.sources.networkPolicy).toBe('workerDefaults');
  });
});

describe('resolveScorer', () => {
  it('scorers do not inherit model from workerDefaults', () => {
    const s = resolveScorer(tree({ factory: WD(), scorer: 'description: d' }), 'judge');
    expect(s.harness).toEqual({ type: null, model: null, reasoningLevel: null, auth: null });
    expect(s.sources['harness.model']).toBe('default');
  });

  it('scorer inherits model, runner, secrets, mcpServers from scorerDefaults; scorer level replaces', () => {
    const f = `schemaVersion: "0.1"\nname: tiny\nworkerDefaults:\n  model: ${HAIKU}\nscorerDefaults:\n  model: ${SONNET}\n  runner: sr\n  secrets: [S]\n  mcpServers:\n    m: {url: "https://s.example"}\nnetworkPolicy:\n  allowedHosts: [f.example]\n`;
    const a = resolveScorer(tree({ factory: f, scorer: 'description: d' }), 'judge');
    expect(a.harness).toEqual({ type: DEFAULT_HARNESS, model: SONNET, reasoningLevel: null, auth: null });
    expect(a.runner).toBe('sr');
    expect(a.secrets).toEqual(['S']);
    expect(a.sources.mcpServers).toBe('scorerDefaults');
    // the factory-level networkPolicy is the root of the scorer chain too; requiredRepos belong to workers only
    expect(a.networkPolicy).toEqual({ allowedHosts: ['f.example'] });
    expect(a.sources.networkPolicy).toBe('factory');
    expect(a.requiredRepos).toEqual([]);
    const b = resolveScorer(tree({ factory: f, scorer: `model: ${OPUS}\nsecrets: []\nrunner: null` }), 'judge');
    expect(b.harness.model).toBe(OPUS);
    expect(b.sources['harness.model']).toBe('scorer');
    expect(b.secrets).toEqual([]);
    expect(b.runner).toBe('sr');
    expect(() => resolveScorer(tree(), 'ghost')).toThrow(/unknown scorer ghost/);
  });
});

describe('factory root level (top-level secrets, mcpServers, networkPolicy)', () => {
  const F = (extra: string) => `schemaVersion: "0.1"\nname: tiny\nworkerDefaults:\n  model: ${HAIKU}\n${extra}`;
  const RUBRIC = 'name: judge\nworkers: [doer]';

  it('a scorer under a factory networkPolicy: {} resolves to {} (deny all), not to null', () => {
    const r = resolveScorer(tree({ factory: F('networkPolicy: {}\n'), scorer: RUBRIC }), 'judge');
    expect(r.networkPolicy).toEqual({});
    expect(r.sources.networkPolicy).toBe('factory');
  });

  it('a worker under a factory networkPolicy: {} resolves to {} too', () => {
    const r = resolveWorker(tree({ factory: F('networkPolicy: {}\n'), doer: 'description: d' }), 'doer');
    expect(r.networkPolicy).toEqual({});
    expect(r.sources.networkPolicy).toBe('factory');
  });

  it('factory secrets reach a worker that declares none; the worker\'s own list replaces them', () => {
    const inherit = resolveWorker(tree({ factory: F('secrets: [a]\n'), doer: 'description: d' }), 'doer');
    expect(inherit.secrets).toEqual(['a']);
    expect(inherit.sources.secrets).toBe('factory');
    const own = resolveWorker(tree({ factory: F('secrets: [a]\n'), doer: 'secrets: [b]' }), 'doer');
    expect(own.secrets).toEqual(['b']);
    expect(own.sources.secrets).toBe('worker');
    const cleared = resolveWorker(tree({ factory: F('secrets: [a]\n'), doer: 'secrets: []' }), 'doer');
    expect(cleared.secrets).toEqual([]);
  });

  it('factory secrets reach a scorer that declares none; the scorer\'s own list replaces them', () => {
    const inherit = resolveScorer(tree({ factory: F('secrets: [a]\n'), scorer: RUBRIC }), 'judge');
    expect(inherit.secrets).toEqual(['a']);
    expect(inherit.sources.secrets).toBe('factory');
    const own = resolveScorer(tree({ factory: F('secrets: [a]\n'), scorer: `${RUBRIC}\nsecrets: [b]` }), 'judge');
    expect(own.secrets).toEqual(['b']);
    expect(own.sources.secrets).toBe('scorer');
  });

  it('scorerDefaults and workerDefaults override the factory root', () => {
    const factory = F('  secrets: [w]\n  mcpServers:\n    wm: {url: "https://w.example"}\nscorerDefaults:\n  secrets: [s]\nsecrets: [a]\nmcpServers:\n  fm: {url: "https://f.example"}\n');
    const sc = resolveScorer(tree({ factory, scorer: RUBRIC }), 'judge');
    expect(sc.secrets).toEqual(['s']);
    expect(sc.sources.secrets).toBe('scorerDefaults');
    expect(Object.keys(sc.mcpServers)).toEqual(['fm']);
    expect(sc.sources.mcpServers).toBe('factory');
    const wk = resolveWorker(tree({ factory, doer: 'description: d' }), 'doer');
    expect(wk.secrets).toEqual(['w']);
    expect(wk.sources.secrets).toBe('workerDefaults');
    expect(Object.keys(wk.mcpServers)).toEqual(['wm']);
    expect(wk.sources.mcpServers).toBe('workerDefaults');
  });
});
