// SPEC.md §4 inheritance: turn a tree into the settings a worker (or scorer) actually runs with, and say which
// level each setting came from. Reading is tolerant: a field of the wrong type is treated as absent, so a tree
// that fails validation still resolves (the validators report the bad field; this file never throws on one).
//
// Chains (SPEC.md §4):  workerDefaults -> worker -> automation -> (benchmark override, runtime addition, R6)
//                       scorerDefaults -> scorer              (scorers do not inherit model from workerDefaults)
// Both chains have a root level above them: factory.yaml's top-level secrets, mcpServers and networkPolicy
// (see applyFactoryRoot).
// @anchor deviation D-9 D-10 D-13: factory-level settings root both inheritance chains, null on harness.model inherits, and the model shorthand clears the inherited reasoningLevel and auth
import type { Tree } from './types.ts';
import { has, isObj, obj, str } from './values.ts';
import type { Obj } from './values.ts';

/** The runtime's "default agent harness" (SPEC.md §4 leaves the choice to the runtime). */
export const DEFAULT_HARNESS = 'claude-code';

export interface Resolved {
  harness: { type: string | null; model: string | null; reasoningLevel: string | null; auth: unknown | null };
  runner: string | null;
  secrets: string[];
  mcpServers: Record<string, unknown>;
  networkPolicy: unknown | null;
  requiredRepos: Array<{ owner: string; name: string; codeForge?: string }>;
  /** Setting -> the level it came from (`default`, `factory`, `workerDefaults`, `worker`, `automation`, `override`, `scorerDefaults`, `scorer`). */
  sources: Record<string, string>;
}

const HARNESS_FIELDS = ['type', 'model', 'reasoningLevel', 'auth'] as const;
type HarnessField = (typeof HARNESS_FIELDS)[number];

function start(): Resolved {
  const keys = [...HARNESS_FIELDS.map((f) => `harness.${f}`), 'runner', 'secrets', 'mcpServers', 'networkPolicy', 'requiredRepos'];
  return {
    harness: { type: null, model: null, reasoningLevel: null, auth: null },
    runner: null,
    secrets: [],
    mcpServers: {},
    networkPolicy: null,
    requiredRepos: [],
    sources: Object.fromEntries(keys.map((k) => [k, 'default'])),
  };
}

/**
 * Apply one level's config `raw` to the running state `s`; `level` names it in `s.sources`.
 * `lists: false` skips secrets and mcpServers (a benchmark override carries only model or harness).
 */
function applyLevel(s: Resolved, raw: unknown, level: string, { lists = true } = {}): void {
  const cfg = obj(raw);
  const h = s.harness;
  const set = <F extends HarnessField>(field: F, value: Resolved['harness'][F]) => {
    h[field] = value;
    s.sources[`harness.${field}`] = level;
  };

  if (isObj(cfg.harness)) {
    // §4 "`harness` selects an explicit harness (`type`, `model`, optional `reasoningLevel` and `auth`)."
    // Read as a sparse override (schema harnessOverride): only named fields change.
    // §4 "`model` and `harness` are mutually exclusive wherever both appear": if both are present the harness
    // wins and `model` is ignored; the schema and crossfile report the conflict, this file does not decide it.
    const c = cfg.harness;
    if (str(c.type)) set('type', c.type); // null / absent: inherits
    if (typeof c.model === 'string') set('model', c.model); // "" is kept: the harness's own default; null: inherits
    if (has(c, 'reasoningLevel') && (c.reasoningLevel === null || typeof c.reasoningLevel === 'string')) {
      set('reasoningLevel', str(c.reasoningLevel) ? c.reasoningLevel : null); // null or "" clears
    }
    if (has(c, 'auth') && (c.auth === null || isObj(c.auth))) set('auth', c.auth); // null clears; an object replaces (no merge)
  } else if (str(cfg.model)) {
    // §4 "`model: <id>` is shorthand for selecting `<id>` on the runtime's default agent harness."
    // So it selects {type: DEFAULT_HARNESS, model: <id>} and replaces the inherited harness: reasoningLevel and
    // auth of the inherited harness belong to that harness, not to the default one, so they clear.
    set('type', DEFAULT_HARNESS);
    set('model', cfg.model);
    set('reasoningLevel', null);
    set('auth', null);
  } // model: null (or absent): inherits
  // The spec disagrees with its own schema here. SPEC.md §4 (line 77) says null on `model` and `harness.type` inherits;
  // schemas/common.schema.json `clearableString` (used by harness.model) says null clears. This resolver follows §4:
  // null inherits.

  if (str(cfg.runner)) {
    s.runner = cfg.runner;
    s.sources.runner = level;
  }
  if (lists) applyLists(s, cfg, level);
}

/** §4 "Lists & maps (`secrets`, `mcpServers`)": declaring one replaces the inherited value; `[]` / `{}` clear it. */
function applyLists(s: Resolved, cfg: Obj, level: string): void {
  if (Array.isArray(cfg.secrets)) {
    s.secrets = cfg.secrets.filter((x): x is string => typeof x === 'string');
    s.sources.secrets = level;
  }
  if (isObj(cfg.mcpServers)) {
    s.mcpServers = cfg.mcpServers;
    s.sources.mcpServers = level;
  }
}

/**
 * §4 lists `networkPolicy` among the nullable overrides: an object replaces the inherited policy (no merge; `{}`
 * denies all egress, §5.1), `null` or absence inherits.
 */
function applyNetworkPolicy(s: Resolved, holder: unknown, level: string): void {
  const p = obj(holder).networkPolicy;
  if (isObj(p)) {
    s.networkPolicy = p;
    s.sources.networkPolicy = level;
  }
}

/**
 * The root level of BOTH chains: factory.yaml's top-level `secrets`, `mcpServers` and `networkPolicy`, with source
 * `factory`. This is this runtime's reading of a point the spec leaves unstated: SPEC.md §4 starts the chains at
 * workerDefaults / scorerDefaults, but factory.schema.json (and §5.1) also give factory.yaml these three fields at
 * its top level and say nothing of who inherits them. Reading them as the parent of both chains means a factory
 * `networkPolicy: {}` (deny all) also holds for scorers instead of failing open. The §4 rules apply unchanged.
 */
function applyFactoryRoot(s: Resolved, factory: Obj): void {
  applyLists(s, factory, 'factory');
  applyNetworkPolicy(s, factory, 'factory');
}

type Repo = Resolved['requiredRepos'][number];
const repoKey = (r: Repo) => JSON.stringify([r.owner, r.name, r.codeForge ?? null]);
const reposOf = (v: unknown): Repo[] =>
  (Array.isArray(v) ? v : []).filter((r): r is Obj & Repo => isObj(r) && str(r.owner) && str(r.name));

/**
 * The settings worker `name` runs with, optionally under automation `automation` and benchmark `overrides`
 * (keyed by worker name: `{model}` or `{harness}`, SPEC.md §5.8 configurations). Throws on an unknown name.
 */
export function resolveWorker(tree: Tree, name: string, automation?: string | null, overrides?: Record<string, unknown>): Resolved {
  if (!has(tree.workers, name)) throw new Error(`unknown worker ${name}`);
  const worker = obj(tree.workers[name]!.meta);
  let auto: Obj | null = null;
  if (automation !== undefined && automation !== null) {
    if (!has(tree.automations, automation)) throw new Error(`unknown automation ${automation}`);
    auto = obj(tree.automations[automation]!.meta);
  }
  const factory = obj(tree.factory);
  const s = start();
  applyFactoryRoot(s, factory);
  // The schema has no networkPolicy on workerDefaults or automations; a workerDefaults one is still read
  // (tolerant reading), an automation one is not.
  applyLevel(s, factory.workerDefaults, 'workerDefaults');
  applyNetworkPolicy(s, factory.workerDefaults, 'workerDefaults');
  applyLevel(s, worker, 'worker');
  applyNetworkPolicy(s, worker, 'worker');
  if (auto) applyLevel(s, auto, 'automation');
  // R6: benchmark configuration overrides (SPEC.md §5.8 workerOverride) apply last, under the same model-vs-harness rules.
  if (overrides && has(overrides, name)) applyLevel(s, overrides[name], 'override', { lists: false });

  // §4 "An automation's `requiredRepos` are prepared **in addition to** the target worker's `requiredRepos`."
  const seen = new Set<string>();
  const repos: Repo[] = [];
  for (const r of [...reposOf(worker.requiredRepos), ...reposOf(auto?.requiredRepos)]) {
    if (seen.has(repoKey(r))) continue;
    seen.add(repoKey(r));
    repos.push(r);
  }
  s.requiredRepos = repos;
  if (reposOf(auto?.requiredRepos).length) s.sources.requiredRepos = 'automation';
  else if (repos.length) s.sources.requiredRepos = 'worker';
  return s;
}

/** The settings scorer `slug` runs with. Throws on an unknown slug. */
export function resolveScorer(tree: Tree, slug: string): Resolved {
  if (!has(tree.scorers, slug)) throw new Error(`unknown scorer ${slug}`);
  // §4 "scorers do **not** inherit `model` from `workerDefaults`": below the factory root the chain is
  // scorerDefaults -> scorer. requiredRepos belong to the worker chain; a scorer keeps them at the default.
  const factory = obj(tree.factory);
  const scorer = tree.scorers[slug]!.meta;
  const s = start();
  applyFactoryRoot(s, factory);
  applyLevel(s, factory.scorerDefaults, 'scorerDefaults');
  applyNetworkPolicy(s, factory.scorerDefaults, 'scorerDefaults');
  applyLevel(s, scorer, 'scorer');
  applyNetworkPolicy(s, scorer, 'scorer');
  return s;
}
