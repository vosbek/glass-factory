// Cross-file rules of SPEC.md §5: the invariants a JSON Schema cannot express, plus the runtime's own rules.
// Every rule is a small function (ctx) => [{file, path?, message}] in the RULES table below; checkCrossFile
// stamps each result with the rule id, its spec section and level 'error' (no §5 rule is a SHOULD).
// Several rules restate something a schema also enforces. That is deliberate: each rule has a conformance
// case named after it, and checkTree reports both findings.
// @anchor deviation D-11 D-12 D-14 D-25: the runtime's own cross-file rules: a scorer's runner, a benchmark suite's target and a webhook trigger's webhook must exist, and deliveryIdHeader must not name a credential-bearing header
import path from 'node:path';
import { endReachable, hasNested, targets, walkBlueprint } from './blueprint.ts';
import type { Scope, Stage } from './blueprint.ts';
import { DEFAULT_HARNESS } from './resolve.ts';
import type { Doc, Finding, Tree } from './types.ts';
import { arr, has, isObj, obj, str } from './values.ts';
import type { Obj } from './values.ts';
import type { Vocabulary } from './vocabulary.ts';

const RESERVED = ['start', 'end', 'foreman'];
const OVERRIDES = ['worker', 'model', 'harness', 'runner', 'secrets', 'mcpServers', 'requiredRepos'];
// Header names that carry credentials. SPEC.md §5.6 gives Authorization and Cookie as examples ("such as"), so
// the rest of this list is this runtime's reading of that phrase.
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|api-?key|auth-?token|secret|password/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/; // RFC 9110 token
// Platform blocks each os must not declare (SPEC.md §5.5).
const CONFLICTS = new Map<unknown, string[]>([['linux', ['mac']], ['macos', ['linux']], ['windows', ['linux', 'mac']]]);

interface Hit {
  file: string;
  path?: string;
  message: string;
}
const q = (s: unknown) => `"${String(s)}"`;
const at = (file: string, p: string | undefined, message: string): Hit => ({ file, path: p, message });
/** The later copies of items whose key repeats. */
const dupes = <T>(items: T[], key: (x: T) => unknown): T[] => items.filter((x, i) => items.findIndex((y) => key(y) === key(x)) !== i);
const isSchedule = (t: unknown) => isObj(t) && t.provider === 'schedule' && t.event === 'cron_fired';

// ---- context -----------------------------------------------------------------------------------------------
// Resources are [name, resource, file] triples. A resource whose own file failed to parse is left out (its parse
// finding already stands), but its name still counts as existing so references to it do not also fail.
type Entry<T> = [name: string, value: T, file: string];
interface Ctx {
  tree: Tree;
  f: Obj;
  bp: Obj | null;
  vocabulary: Vocabulary | undefined;
  /** Files with a `parse` error. A `tree.symlink` warning does not make a file broken. */
  broken: Set<string>;
  scopes: Scope[];
  stages: Stage[];
  workerNames: Set<string>;
  stageNames: Set<string>;
  workers: Entry<Doc>[];
  automations: Entry<Obj>[];
  scorers: Entry<Doc>[];
  runners: Entry<Obj>[];
  webhooks: Entry<Obj>[];
  suites: Entry<{ suite: Obj; tasks: Record<string, unknown> }>[];
}

function context(tree: Tree, vocabulary: Vocabulary | undefined, broken: Set<string>): Ctx {
  const f = obj(tree.factory);
  const bp = isObj(f.blueprint) ? f.blueprint : null;
  const walked = bp ? walkBlueprint(bp) : { scopes: [], stages: [] };
  const list = <R, T>(src: Record<string, R>, file: (n: string, r: R) => string, pick: (r: R) => T): Entry<T>[] =>
    Object.entries(src)
      .map(([n, r]): Entry<T> => [n, pick(r), file(n, r)])
      .filter(([, , fl]) => !broken.has(fl));
  return {
    tree, f, bp, vocabulary, broken, ...walked,
    workerNames: new Set(Object.keys(tree.workers)),
    stageNames: new Set(walked.stages.map((s) => s.name)),
    workers: list(tree.workers, (_, w) => `${w.dir}/worker.md`, (w) => ({ meta: obj(w.meta), body: w.body })),
    automations: list(tree.automations, (n) => `automations/${n}/automation.md`, (a) => obj(a.meta)),
    scorers: list(tree.scorers, (n) => `scorers/${n}/scorer.md`, (s) => ({ meta: obj(s.meta), body: s.body ?? '' })),
    runners: list(tree.runners, (n) => `runners/${n}.yaml`, obj),
    webhooks: list(tree.webhooks, (n) => `webhooks/${n}.yaml`, obj),
    suites: list(tree.benchmarks, (n) => `benchmarks/${n}/suite.yaml`, (b) => ({ suite: obj(b.suite), tasks: b.tasks })),
  };
}

// ---- helpers shared by several rules -----------------------------------------------------------------------
const forgesOf = (c: Ctx) => arr(c.f.codeForges);
const repoForge = (c: Ctx, r: Obj): unknown => r.codeForge ?? (forgesOf(c).length === 1 ? forgesOf(c)[0] : undefined);

/** Every requiredRepos entry of a worker or automation, with where it sits. */
function repoRefs(c: Ctx): Array<{ e: Obj; file: string; p: string; who: string }> {
  const out: Array<{ e: Obj; file: string; p: string; who: string }> = [];
  for (const [n, w, file] of c.workers) arr(w.meta.requiredRepos).forEach((e, i) => out.push({ e: obj(e), file, p: `requiredRepos[${i}]`, who: `worker ${q(n)}` }));
  for (const [n, m, file] of c.automations) arr(m.requiredRepos).forEach((e, i) => out.push({ e: obj(e), file, p: `requiredRepos[${i}]`, who: `automation ${q(n)}` }));
  return out;
}

type RunnerRef = [file: string, path: string, who: string, runner: string];
// Runner references of workers. SPEC.md §5.2 states the rule for a worker's runner; workerDefaults and automations
// are included because §4 inheritance makes their runner the runner of the worker that runs (workerDefaults is a
// worker's inherited value, an automation overrides the target worker's).
function workerRunnerRefs(c: Ctx): RunnerRef[] {
  const out: RunnerRef[] = [];
  const wd = obj(c.f.workerDefaults);
  if (str(wd.runner)) out.push(['factory.yaml', 'workerDefaults.runner', 'workerDefaults', wd.runner]);
  for (const [n, w, file] of c.workers) if (str(w.meta.runner)) out.push([file, 'runner', `worker ${q(n)}`, w.meta.runner]);
  for (const [n, m, file] of c.automations) if (str(m.runner)) out.push([file, 'runner', `automation ${q(n)}`, m.runner]);
  return out;
}
// Scorer runners are outside §5.2 (which covers workers only): the runtime's own rule.
function scorerRunnerRefs(c: Ctx): RunnerRef[] {
  const out: RunnerRef[] = [];
  const sd = obj(c.f.scorerDefaults);
  if (str(sd.runner)) out.push(['factory.yaml', 'scorerDefaults.runner', 'scorerDefaults', sd.runner]);
  for (const [n, s, file] of c.scorers) if (str(s.meta.runner)) out.push([file, 'runner', `scorer ${q(n)}`, s.meta.runner]);
  return out;
}

/** The root worker, plus any worker marked foreman. */
const foremen = (c: Ctx) =>
  new Set<unknown>([...c.workers.filter(([, w]) => w.meta.workerRole === 'foreman').map(([n]) => n), ...(str(c.bp?.worker) ? [c.bp.worker] : [])]);
/** A path inside the factory root as a '/' path, or null when it escapes the root. */
const inside = (file: string): string | null => {
  const n = path.posix.normalize(file.replace(/\\/g, '/'));
  return /^(\/|[A-Za-z]:|\.\.(\/|$))/.test(n) ? null : n;
};

/** The harness a config selects itself: explicit harness.type, else `model:` shorthand, else null (it inherits). */
const declaredHarness = (cfg: unknown): string | null =>
  isObj(cfg) && isObj(cfg.harness) && str(cfg.harness.type) ? cfg.harness.type
    : isObj(cfg) && !isObj(cfg.harness) && str(cfg.model) ? DEFAULT_HARNESS
      : null;

// ---- the table: [rule id, spec section, check] --------------------------------------------------------------
type Rule = [id: string, section: string, check: (c: Ctx) => Hit[]];
const RULES: Rule[] = [
  // ---- 5.1 factory
  ['factory.codeforge-required', '§5.1', (c) => {
    const forges = forgesOf(c);
    if (forges.length < 2) return [];
    return arr(c.f.repositories).flatMap((r, i) => !str(obj(r).codeForge)
      ? [at('factory.yaml', `repositories[${i}].codeForge`, `repository ${q(`${obj(r).owner}/${obj(r).name}`)} must declare codeForge because factory.yaml lists ${forges.length} code forges (${forges.join(', ')})`)] : []);
  }],
  ['factory.required-repos-match', '§5.1', (c) => repoRefs(c).flatMap(({ e, file, p, who }) => {
    const name = `${e.owner}/${e.name}`;
    const hits = arr(c.f.repositories).map(obj).filter((r) => r.owner === e.owner && r.name === e.name);
    if (!hits.length) return [at(file, p, `${who} requires repository ${q(name)}, which factory.yaml does not declare in repositories`)];
    if (str(e.codeForge)) {
      return hits.some((r) => (repoForge(c, r) ?? e.codeForge) === e.codeForge) ? []
        : [at(file, p, `${who} requires ${q(name)} on code forge ${q(e.codeForge)}, but factory.yaml declares it only on ${hits.map((r) => q(repoForge(c, r))).join(', ')}`)];
    }
    const forges = new Set(hits.map((r) => repoForge(c, r)));
    return forges.size > 1 ? [at(file, p, `${who} requires ${q(name)}, which exists on several code forges (${[...forges].join(', ')}); the entry must say which with codeForge`)] : [];
  })],

  // ---- 5.2 workers
  ['workers.at-least-one', '§5.2', (c) => c.workerNames.size ? [] : [at('factory.yaml', undefined, 'the tree has no workers; add workers/<name>/worker.md and make exactly one of them workerRole: foreman')]],
  ['workers.one-foreman', '§5.2', (c) => {
    if (!c.workerNames.size || c.workers.length < c.workerNames.size) return []; // no workers at all, or a worker file failed to parse
    const names = c.workers.filter(([, w]) => w.meta.workerRole === 'foreman').map(([n]) => n);
    return names.length === 1 ? [] : [at('factory.yaml', undefined, names.length ? `${names.length} workers declare workerRole: foreman (${names.join(', ')}); exactly one must` : 'no worker declares workerRole: foreman; exactly one must')];
  }],
  ['workers.spawnable-by-unknown', '§5.2', (c) => c.workers.flatMap(([n, w, file]) => arr(w.meta.spawnableBy)
    .map((s, i) => [s, i] as const).filter(([s]) => !c.workerNames.has(s as string))
    .map(([s, i]) => at(file, `spawnableBy[${i}]`, `worker ${q(n)} lists ${q(s)} in spawnableBy, but there is no workers/${String(s)}/ directory`)))],
  ['workers.spawnable-by-with-blueprint', '§5.2', (c) => !c.bp ? [] : c.workers.filter(([, w]) => w.meta.spawnableBy !== undefined)
    .map(([n, , file]) => at(file, 'spawnableBy', `worker ${q(n)} declares spawnableBy, but factory.yaml defines a blueprint; the blueprint graph decides who may spawn whom`))],
  ['workers.runner-missing', '§5.2', (c) => workerRunnerRefs(c).filter(([, , , r]) => !has(c.tree.runners, r))
    .map(([file, p, who, r]) => at(file, p, `${who} uses runner ${q(r)}, but runners/${r}.yaml does not exist`))],

  // ---- 5.3 blueprint
  ['blueprint.root-worker-foreman', '§5.3', (c) => {
    const w = c.bp?.worker;
    if (!str(w) || !c.workerNames.has(w) || c.broken.has(`workers/${w}/worker.md`)) return []; // blueprint.worker-missing covers a missing worker
    return obj(c.tree.workers[w]!.meta).workerRole === 'foreman' ? []
      : [at('factory.yaml', 'blueprint.worker', `blueprint.worker is ${q(w)}, which is not the foreman; the root scope must be driven by the worker with workerRole: foreman`)];
  }],
  ['blueprint.worker-missing', '§5.3', (c) => !c.bp ? [] : [{ p: 'blueprint.worker', w: c.bp.worker }, ...c.stages.map((s) => ({ p: `${s.path}.worker`, w: s.stage.worker }))]
    .filter((x): x is { p: string; w: string } => str(x.w) && !c.workerNames.has(x.w))
    .map((x) => at('factory.yaml', x.p, `${x.p} names worker ${q(x.w)}, but there is no workers/${x.w}/ directory`))],
  ['blueprint.stage-name-unique', '§5.3', (c) => dupes(c.stages, (s) => s.name).map((s) => {
    const first = c.stages.find((o) => o.name === s.name)!;
    return at('factory.yaml', s.path, `stage name ${q(s.name)} at ${s.path} is already used at ${first.path}; stage names are unique across the whole blueprint, nested scopes included`);
  })],
  ['blueprint.stage-name-reserved', '§5.3', (c) => c.stages.flatMap((s) => RESERVED.includes(s.name)
    ? [at('factory.yaml', s.path, `stage name ${q(s.name)} at ${s.path} is reserved (start, end and foreman cannot name a stage)`)]
    : s.name.trim() === '' || s.name.includes('/') ? [at('factory.yaml', s.path, `stage name ${q(s.name)} at ${s.path} must be non-empty and must not contain "/"`)] : [])],
  ['blueprint.leaf-needs-prompt', '§5.3', (c) => c.stages.flatMap(({ stage: s, name, path: p }) => {
    const prompt = s.prompt !== undefined;
    const start = s.start !== undefined;
    const stages = s.stages !== undefined;
    if (prompt && (start || stages)) return [at('factory.yaml', p, `stage ${q(name)} at ${p} declares both a prompt and a nested scope; it must be one or the other`)];
    if (!prompt && start !== stages) return [at('factory.yaml', p, `stage ${q(name)} at ${p} declares only ${start ? 'start' : 'stages'}; a nested scope needs both start and stages`)];
    return prompt || start ? [] : [at('factory.yaml', p, `stage ${q(name)} at ${p} has no prompt; a leaf stage needs a prompt (inline text or {file: ...}), a nested scope needs start and stages`)];
  })],
  ['blueprint.prompt-file-missing', '§5.3', (c) => c.stages.flatMap(({ stage: s, name, path: p }) => {
    if (!isObj(s.prompt) || typeof s.prompt.file !== 'string') return [];
    const rel = inside(s.prompt.file);
    if (!rel) return [at('factory.yaml', `${p}.prompt.file`, `stage ${q(name)} points its prompt at ${q(s.prompt.file)}, which is outside the factory root`)];
    return c.tree.files.includes(rel) ? [] : [at('factory.yaml', `${p}.prompt.file`, `stage ${q(name)} points its prompt at ${q(rel)}, but that file does not exist in the factory`)];
  })],
  ['blueprint.containment-acyclic', '§5.3', (c) => c.stages.filter((s) => hasNested(s.stage) && str(s.stage.worker) && s.scope.chain.includes(s.stage.worker))
    .map((s) => at('factory.yaml', s.path, `worker ${q(s.stage.worker)} staffs the nested scope at ${s.path}, which sits inside a scope the same worker already staffs (${s.scope.path}); worker containment must be acyclic`))],
  ['blueprint.foreman-nested', '§5.3', (c) => {
    const fm = foremen(c);
    return c.stages.filter((s) => s.scope.depth >= 1 && fm.has(s.stage.worker))
      .map((s) => at('factory.yaml', `${s.path}.worker`, `stage ${q(s.name)} at ${s.path} is staffed by the foreman ${q(s.stage.worker)} inside a nested scope; the foreman may only staff the root scope`));
  }],
  ['blueprint.start-target', '§5.3', (c) => c.scopes.flatMap((sc) => targets(obj(sc.node.start).to, `${sc.path}.start.to`)
    .filter((t) => t.name === 'end' || !sc.names.has(t.name))
    .map((t) => at('factory.yaml', t.path, t.name === 'end' ? `${t.path} targets "end"; start must lead to a stage of this scope, never straight to end` : `stage ${q(t.name)} in ${t.path} does not exist in this scope`)))],
  ['blueprint.edge-target', '§5.3', (c) => c.stages.flatMap(({ stage, path: p, scope }) => targets(stage.to, `${p}.to`)
    .filter((t) => t.name !== 'end' && !scope.names.has(t.name))
    .map((t) => at('factory.yaml', t.path, `stage ${q(t.name)} in ${t.path} does not exist in this scope`)))],
  ['blueprint.end-reachable', '§5.3', (c) => c.scopes.filter((sc) => !endReachable(sc))
    .map((sc) => at('factory.yaml', sc.path, `"end" cannot be reached from start in the scope at ${sc.path}; following the to edges from start, at least one path must reach end`))],

  // ---- 5.4 automations
  ['automations.stage-needs-blueprint', '§5.4', (c) => c.bp ? [] : c.automations.filter(([, m]) => m.stage !== undefined)
    .map(([n, , file]) => at(file, 'stage', `automation ${q(n)} targets a stage, but factory.yaml defines no blueprint`))],
  ['automations.stage-missing', '§5.4', (c) => !c.bp ? [] : c.automations.filter(([, m]) => str(m.stage) && !c.stageNames.has(m.stage))
    .map(([n, m, file]) => at(file, 'stage', `automation ${q(n)} targets stage ${q(m.stage)}, which is not a stage of the blueprint`))],
  // Binding source: the vendored automation.schema.json, "if stage then not (worker | model | harness | runner |
  // secrets | mcpServers | requiredRepos)". SPEC.md §5.4 prose lists the same set minus worker, which it covers as
  // "mutually exclusive".
  ['automations.stage-overrides', '§5.4', (c) => c.automations.filter(([, m]) => m.stage !== undefined && OVERRIDES.some((k) => m[k] !== undefined))
    .map(([n, m, file]) => at(file, 'stage', `automation ${q(n)} targets a stage and also sets ${OVERRIDES.filter((k) => m[k] !== undefined).join(', ')}; a stage-targeted automation takes the stage's own worker and settings`))],
  ['automations.worker-missing', '§5.4', (c) => c.automations.filter(([, m]) => str(m.worker) && !c.workerNames.has(m.worker))
    .map(([n, m, file]) => at(file, 'worker', `automation ${q(n)} targets worker ${q(m.worker)}, but there is no workers/${String(m.worker)}/ directory`))],
  ['automations.schedule-cron', '§5.4', (c) => c.automations.flatMap(([n, m, file]) => arr(m.triggers).flatMap((t, i) => isSchedule(t) && !str(obj(obj(t).schedule).cron)
    ? [at(file, `triggers[${i}].schedule.cron`, `automation ${q(n)} has a schedule trigger at triggers[${i}] without schedule.cron; a cron_fired trigger must say when to fire`)] : []))],
  ['automations.schedule-unnamed', '§5.4', (c) => c.automations.flatMap(([n, m, file]) => {
    const unnamed = arr(m.triggers).map((t, i) => [obj(t), i] as const).filter(([t]) => isSchedule(t) && isObj(t.schedule) && !str(t.schedule.name));
    return unnamed.slice(1).map(([, i]) => at(file, `triggers[${i}].schedule.name`, `automation ${q(n)} has ${unnamed.length} inline schedules without a name; at most one may omit schedule.name`));
  })],
  ['automations.schedule-on-non-schedule', '§5.4', (c) => c.automations.flatMap(([n, m, file]) => arr(m.triggers).flatMap((t, i) => !isSchedule(t) && obj(t).schedule !== undefined
    ? [at(file, `triggers[${i}].schedule`, `automation ${q(n)} declares schedule on the ${q(`${String(obj(t).provider)}/${String(obj(t).event)}`)} trigger at triggers[${i}]; only provider schedule with event cron_fired takes a schedule`)] : []))],

  // ---- 5.5 runners
  ['runners.linux-image', '§5.5', (c) => c.runners.filter(([, r]) => (obj(r.platform).os ?? 'linux') === 'linux' && !str(obj(obj(r.platform).linux).dockerImage))
    .map(([n, , file]) => at(file, 'platform.linux.dockerImage', `runner ${q(n)} runs on linux but declares no platform.linux.dockerImage`))],
  ['runners.platform-mix', '§5.5', (c) => c.runners.flatMap(([n, r, file]) => {
    const p = obj(r.platform);
    const os = p.os ?? 'linux';
    const bad = (CONFLICTS.get(os) ?? []).filter((k) => p[k] !== undefined);
    return bad.map((k) => at(file, `platform.${k}`, `runner ${q(n)} targets ${String(os)} but declares platform.${k}; a ${String(os)} runner must not`));
  })],

  // ---- 5.6 webhooks
  ['webhooks.signature-scheme', '§5.6', (c) => c.webhooks.flatMap(([n, w, file]) => {
    const sig = (w.authMode ?? 'token') === 'signature';
    if (sig && !str(w.signatureScheme)) return [at(file, 'signatureScheme', `webhook ${q(n)} uses authMode signature but declares no signatureScheme`)];
    return !sig && w.signatureScheme !== undefined ? [at(file, 'signatureScheme', `webhook ${q(n)} declares signatureScheme but its authMode is ${q(w.authMode ?? 'token')}; only authMode signature takes one`)] : [];
  })],
  ['webhooks.delivery-header', '§5.6', (c) => c.webhooks.flatMap(([n, w, file]) => {
    const h = w.deliveryIdHeader;
    if (h === undefined) return [];
    if (typeof h !== 'string' || !HEADER_NAME.test(h)) return [at(file, 'deliveryIdHeader', `webhook ${q(n)} deliveryIdHeader ${q(h)} is not a valid HTTP header name`)];
    return CREDENTIAL_HEADER.test(h) ? [at(file, 'deliveryIdHeader', `webhook ${q(n)} deliveryIdHeader ${q(h)} names a credential-bearing header (SPEC.md §5.6 names Authorization and Cookie; matching other credential-like names is this runtime's reading of "such as"); use a header that carries only a delivery id`)] : [];
  })],

  // ---- 5.7 scorers
  ['scorers.target-one', '§5.7', (c) => c.scorers.flatMap(([n, s, file]) => {
    const set = ['workers', 'stages', 'scopeMode'].filter((k) => s.meta[k] !== undefined);
    return set.length === 1 ? [] : [at(file, undefined, `scorer ${q(n)} must target exactly one of workers, stages or scopeMode: task, but sets ${set.join(' and ') || 'none of them'}`)];
  })],
  ['scorers.workers-missing', '§5.7', (c) => c.scorers.flatMap(([n, s, file]) => arr(s.meta.workers).map((w, i) => [w, i] as const).filter(([w]) => !c.workerNames.has(w as string))
    .map(([w, i]) => at(file, `workers[${i}]`, `scorer ${q(n)} scores worker ${q(w)}, but there is no workers/${String(w)}/ directory`)))],
  ['scorers.stages-missing', '§5.7', (c) => c.scorers.flatMap(([n, s, file]) => !arr(s.meta.stages).length ? []
    : !c.bp ? [at(file, 'stages', `scorer ${q(n)} targets stages, but factory.yaml defines no blueprint`)]
      : arr(s.meta.stages).map((st, i) => [st, i] as const).filter(([st]) => !c.stageNames.has(st as string))
        .map(([st, i]) => at(file, `stages[${i}]`, `scorer ${q(n)} scores stage ${q(st)}, which is not a stage of the blueprint`)))],
  ['scorers.name-unique', '§5.7', (c) => dupes(c.scorers.filter(([, s]) => str(s.meta.name)), ([, s]) => s.meta.name)
    .map(([n, s, file]) => at(file, 'name', `scorer ${q(n)} reuses the name ${q(s.meta.name)}, which another scorer already has; scorer names are unique in the factory`))],
  ['scorers.labels', '§5.7', (c) => c.scorers.flatMap(([n, { meta: m }, file]) => {
    const labels = arr(m.labels).map(obj);
    const bad = (msg: string) => [at(file, 'labels', `scorer ${q(n)} ${msg}`)];
    if (labels.length < 2) return bad('needs at least 2 labels');
    const dup = dupes(labels, (l) => l.value)[0];
    if (dup) return bad(`has two labels with the value ${q(dup.value)}; label values are unique`);
    const ps = m.passingScore;
    if (typeof ps !== 'number') return [];
    const score = (l: Obj) => (typeof l.score === 'number' ? l.score : NaN); // NaN compares false both ways, like the absent score it stands for
    if (!labels.some((l) => score(l) >= ps)) return bad(`has no label that passes (score >= passingScore ${ps})`);
    return labels.some((l) => score(l) < ps) ? [] : bad(`has no label that fails (score < passingScore ${ps})`);
  })],
  ['scorers.body-empty', '§5.7', (c) => c.scorers.filter(([, s]) => s.body.trim() === '')
    .map(([n, , file]) => at(file, undefined, `scorer ${q(n)} has an empty body; the body is the rubric and must not be empty`))],

  // ---- 5.8 benchmarks
  ['benchmarks.target-one', '§5.8', (c) => c.suites.flatMap(([n, { suite: s }, file]) => {
    const set = ['worker', 'stage', 'scopeMode'].filter((k) => s[k] !== undefined);
    if (set.length !== 1) return [at(file, undefined, `benchmark suite ${q(n)} must target exactly one of worker, stage or scopeMode: task, but sets ${set.join(' and ') || 'none of them'}`)];
    // §5.8 "target exactly one of: `worker`, `stage` (requires a blueprint), or `scopeMode: task`"
    return set[0] === 'stage' && !c.bp ? [at(file, 'stage', `benchmark suite ${q(n)} targets a stage, but factory.yaml defines no blueprint; a stage target requires one`)] : [];
  })],
  // SPEC.md §5.8 requires a unique suite name but its rule list has no id for it; this runtime adds one.
  ['benchmarks.name-unique', '§5.8', (c) => dupes(c.suites.filter(([, b]) => str(b.suite.name)), ([, b]) => b.suite.name)
    .map(([n, b, file]) => at(file, 'name', `benchmark suite ${q(n)} reuses the name ${q(b.suite.name)}, which another suite already has; suite names are unique in the factory`))],
  ['benchmarks.tasks-match', '§5.8', (c) => c.suites.flatMap(([n, b, file]) => {
    const listed = arr(b.suite.tasks);
    const have = Object.keys(b.tasks);
    return [
      ...listed.filter((t) => !have.includes(t as string)).map((t) => at(file, 'tasks', `benchmark suite ${q(n)} lists task ${q(t)}, but benchmarks/${n}/tasks/${String(t)}.yaml does not exist`)),
      ...have.filter((t) => !listed.includes(t)).map((t) => at(`benchmarks/${n}/tasks/${t}.yaml`, undefined, `task file ${q(t)} is not listed in the tasks of benchmark suite ${q(n)}`)),
      ...dupes(listed, (t) => t).map((t) => at(file, 'tasks', `benchmark suite ${q(n)} lists task ${q(t)} more than once`)),
    ];
  })],
  ['benchmarks.config-worker-missing', '§5.8', (c) => c.suites.flatMap(([n, { suite: s }, file]) => arr(s.configurations).flatMap((cfg, i) => arr(obj(cfg).workers)
    .map((o, j) => [obj(o).worker, j] as const).filter((x): x is readonly [string, number] => str(x[0]) && !c.workerNames.has(x[0]))
    .map(([w, j]) => at(file, `configurations[${i}].workers[${j}].worker`, `configuration ${q(obj(cfg).name)} of benchmark suite ${q(n)} overrides worker ${q(w)}, but there is no workers/${w}/ directory`))))],
  ['benchmarks.config-name-unique', '§5.8', (c) => c.suites.flatMap(([n, { suite: s }, file]) => dupes(arr(s.configurations).map(obj), (x) => x.name)
    .map((x) => at(file, 'configurations', `benchmark suite ${q(n)} has two configurations named ${q(x.name)}; configuration names are unique within a suite`)))],
  ['benchmarks.repo-ref-sha', '§5.8', (c) => c.suites.flatMap(([n, b]) => Object.entries(b.tasks).flatMap(([t, task]) => {
    const file = `benchmarks/${n}/tasks/${t}.yaml`;
    if (c.broken.has(file)) return [];
    return arr(obj(task).startingRepoRefs).flatMap((r, i) => {
      const ref = typeof r === 'string' ? r.match(/@([^@]*)$/)?.[1] : obj(r).ref;
      return typeof ref === 'string' && /^[0-9a-fA-F]{40}$/.test(ref) ? []
        : [at(file, `startingRepoRefs[${i}]`, `startingRepoRefs[${i}] of task ${q(t)} pins ${q(ref ?? '')}, which is not a 40-character hexadecimal commit SHA`)];
    });
  }))],

  // ---- runtime rules: they need to know what this runtime can run, so they are skipped without a vocabulary
  ['runtime.harness-unsupported', 'runtime', (c) => {
    if (!c.vocabulary) return [];
    const supported = c.vocabulary.harnessTypes;
    const out: Hit[] = [];
    const check = (file: string, p: string, who: string, cfg: unknown) => {
      const type = declaredHarness(cfg);
      if (type && !supported.includes(type)) {
        out.push(at(file, p, `${who} runs on harness ${q(type)}${isObj(obj(cfg).harness) ? '' : ' (the default for model: shorthand)'}, which this runtime does not support (it supports ${supported.join(', ')})`));
      }
    };
    check('factory.yaml', 'workerDefaults', 'workerDefaults', c.f.workerDefaults);
    check('factory.yaml', 'scorerDefaults', 'scorerDefaults', c.f.scorerDefaults);
    for (const [n, w, file] of c.workers) check(file, 'harness', `worker ${q(n)}`, w.meta);
    for (const [n, m, file] of c.automations) check(file, 'harness', `automation ${q(n)}`, m);
    for (const [n, s, file] of c.scorers) check(file, 'model', `scorer ${q(n)}`, s.meta);
    for (const [n, { suite: s }, file] of c.suites) {
      arr(s.configurations).forEach((cfg, i) => arr(obj(cfg).workers).forEach((o, j) =>
        check(file, `configurations[${i}].workers[${j}]`, `configuration ${q(obj(cfg).name)} of benchmark suite ${q(n)}, worker ${q(obj(o).worker)}`, o)));
    }
    return out;
  }],
  // A runner a scorer or scorerDefaults names must exist. §5.2 covers workers only, so this is the runtime's rule:
  // the scorer needs a runner to run.
  ['runtime.runner-missing', 'runtime', (c) => !c.vocabulary ? [] : scorerRunnerRefs(c).filter(([, , , r]) => !has(c.tree.runners, r))
    .map(([file, p, who, r]) => at(file, p, `${who} uses runner ${q(r)}, but runners/${r}.yaml does not exist (this is the runtime's rule, not the spec's: the scorer needs a runner to run)`))],
  // SPEC.md §5.8 only requires exactly one target; a worker or stage that does not exist can never run, which the
  // runtime reports itself.
  ['runtime.benchmark-target-missing', 'runtime', (c) => !c.vocabulary ? [] : c.suites.flatMap(([n, { suite: s }, file]) => {
    const note = " (this is the runtime's rule, not the spec's: the suite could never run)";
    if (s.worker !== undefined && s.stage === undefined && str(s.worker) && !c.workerNames.has(s.worker)) {
      return [at(file, 'worker', `benchmark suite ${q(n)} targets worker ${q(s.worker)}, but there is no workers/${s.worker}/ directory${note}`)];
    }
    // A stage target without a blueprint is benchmarks.target-one's (a spec rule); this rule only asks whether the target exists.
    if (s.stage === undefined || s.worker !== undefined || !str(s.stage) || !c.bp) return [];
    return c.stageNames.has(s.stage) ? [] : [at(file, 'stage', `benchmark suite ${q(n)} targets stage ${q(s.stage)}, which is not a stage of the blueprint${note}`)];
  })],
  // A webhook delivery's entry carries the webhook's name as field `webhook` (conformance/vocabulary.yaml), so a
  // `filter.webhook` naming no webhook of the tree could never match: the automation would stay silent while the
  // webhook answers every delivery with no runs.
  ['runtime.webhook-missing', 'runtime', (c) => !c.vocabulary ? [] : c.automations.flatMap(([n, m, file]) => arr(m.triggers).flatMap((t, i) => {
    const tr = obj(t);
    if (tr.provider !== 'webhook' || !isObj(tr.filter) || tr.filter.webhook === undefined) return [];
    const want = tr.filter.webhook;
    return (Array.isArray(want) ? want : [want]).map(String).filter((w) => !Object.hasOwn(c.tree.webhooks, w))
      .map((w) => at(file, `triggers[${i}].filter.webhook`, `automation ${q(n)} listens to webhook ${q(w)}, but webhooks/${w}.yaml does not exist (this is the runtime's rule, not the spec's: the trigger could never match)`));
  }))],
];

export const RULE_IDS: string[] = RULES.map(([id]) => id);

/**
 * Run every cross-file rule over `tree`. The runtime.* rules run only when `vocabulary` is given.
 * Returns [] when factory.yaml itself failed to parse: nothing can be judged without it, and its parse finding stands.
 */
export function checkCrossFile(tree: Tree, vocabulary?: Vocabulary): Finding[] {
  // Only `parse` errors make a file broken; tree.parseErrors also holds tree.symlink warnings.
  const broken = new Set(tree.parseErrors.filter((e) => e.rule === 'parse').map((e) => e.file));
  if (broken.has('factory.yaml')) return [];
  const c = context(tree, vocabulary, broken);
  return RULES.flatMap(([rule, section, check]) => check(c).map((r): Finding => ({
    rule,
    file: r.file,
    ...(r.path !== undefined && { path: r.path }),
    message: r.message,
    spec: section === 'runtime' ? 'runtime' : `SPEC.md ${section}`,
    level: 'error',
  })));
}
