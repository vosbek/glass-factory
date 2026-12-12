// The infrastructure plan: what a deployment of a set of trees needs, read from the trees alone. One AgentCore runtime
// per (runner, resolved network policy) of a tree, named by the runtime key the driver and the entry Lambda look up
// (`runtimeKey`, packages/aws), so every worker's sessions run on its runner's runtime (S-093), a worker a stage hands
// to with another runner gets that runner's runtime (S-069), `networkPolicy: {}` is a deny-all runtime (S-042) and
// `allowedHosts` / `deniedHosts` are carried as written (S-044). Also: one schedule per cron trigger, the webhooks,
// the secret names, the logical models, and, in plain words, what this deployment cannot provide (refusals).
// The plan is sorted and holds no path of this machine, so it is byte-identical on every run and every OS.
// @anchor deviation D-22 L-1 L-3 L-6 L-7 L-8 L-13 L-14 L-16: plans one runtime per runner and network policy of a tree, its schedules, webhooks, secrets and models, and refuses the harness, runner and identity features this deployment does not offer
import { cloudProviderRefusals, policyKey, runtimeKey, scheduleKey, webhookKey } from '@glass-factory/aws';
import type { Deployed } from '@glass-factory/aws';
import { sessionSpecFor } from '@glass-factory/runtime';
import type { SessionSpec } from '@glass-factory/runtime';
import type { Tree } from '@glass-factory/tree';

/**
 * How a runtime's egress is set up, read as the runtime's egress hook reads the policy (packages/runtime hooks.ts):
 * `open` (no policy), `deny-all` (`{}`: no key but `x-` ones), `allow-list` (`allowedHosts` given: only those, minus
 * `deniedHosts`), `deny-list` (only `deniedHosts`: all but those). Anything but `open` needs network enforcement.
 */
export type PolicyMode = 'open' | 'deny-all' | 'allow-list' | 'deny-list';

export interface PlannedRuntime {
  /** `runtimeKey(tree, runner, networkPolicy)`: the key of the deployed runtime map (`GF_RUNTIME_MAP`). */
  key: string;
  tree: string;
  /** The runner's name, or `default` for workers with no runner. */
  runner: string;
  /** The workers whose sessions run here, sorted; `<worker> (automation <name>)` when an automation moves its driving worker here. */
  workers: string[];
  dockerImage: string;
  arch: 'aarch64' | 'x86_64';
  setupCommands: string[];
  shape: { vcpus: number; memoryGb: number } | null;
  policy: { key: string; mode: PolicyMode; allowedHosts: string[]; deniedHosts: string[] };
}

export interface InfraPlan {
  runtimes: PlannedRuntime[];
  /** One per cron trigger of an enabled automation; `schedule` is the trigger's `schedule.name` (null when unnamed). Cron is UTC (SPEC.md §5.4). */
  schedules: { tree: string; automation: string; schedule: string | null; cron: string; timezone: string }[];
  webhooks: { tree: string; name: string; authMode: string; secretName: string; enabled: boolean }[];
  /** Every secret name a tree's workers, automations and webhooks use: the deployment holds each as `<prefix>/<tree>/<name>`. */
  secrets: { tree: string; name: string }[];
  /** Logical model names used by any worker. */
  models: string[];
  /** What this deployment cannot provide, in plain words. Any refusal fails `gf infra-plan`. */
  refusals: { rule: string; where: string; message: string }[];
}

/**
 * The image of a runtime for workers with no runner (SPEC.md §4 leaves the default environment to the runtime):
 * node:22-bookworm-slim pinned by the digest of its image index, the base `Dockerfile.driver` builds on, so a redeploy
 * of the same tree builds the same default runtime.
 */
export const DEFAULT_RUNNER_IMAGE = 'node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070';
/** The largest runtime AgentCore Runtime offers (L-13). */
export const MAX_SHAPE = { vcpus: 8, memoryGb: 32 } as const;
/** A logical model no deployment provisions (L-16). */
export const UNPROVISIONED_MODELS: readonly string[] = ['claude-fable-5-2'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** Code-unit order, the same on every machine (localeCompare is not). */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const by = <T>(...keys: ((x: T) => string)[]) => (a: T, b: T): number => {
  for (const k of keys) {
    const c = cmp(k(a), k(b));
    if (c !== 0) return c;
  }
  return 0;
};

/** The file a setting came from, by its `sources` level, for a refusal's `where`. */
function fileOf(tree: string, level: string | undefined, worker: string, automation: string | undefined): string {
  if (level === 'automation' && automation !== undefined) return `${tree}/automations/${automation}/automation.md`;
  if (level === 'worker') return `${tree}/workers/${worker}/worker.md`;
  return `${tree}/factory.yaml`;
}

function policyOf(np: Record<string, unknown> | null): PlannedRuntime['policy'] {
  const key = policyKey(np);
  if (np === null) return { key, mode: 'open', allowedHosts: [], deniedHosts: [] };
  const deniedHosts = strings(np.deniedHosts);
  if (Object.keys(np).every((k) => k.startsWith('x-'))) return { key, mode: 'deny-all', allowedHosts: [], deniedHosts: [] };
  if (np.allowedHosts !== undefined) return { key, mode: 'allow-list', allowedHosts: strings(np.allowedHosts), deniedHosts };
  return { key, mode: deniedHosts.length > 0 ? 'deny-list' : 'open', allowedHosts: [], deniedHosts };
}

/** The refusals of one runner file: what it asks for that this deployment does not offer. */
function runnerRefusals(tree: string, name: string, raw: unknown): InfraPlan['refusals'] {
  const r = isObj(raw) ? raw : {};
  const where = `${tree}/runners/${name}.yaml`;
  const out: InfraPlan['refusals'] = [];
  const os = isObj(r.platform) ? r.platform.os : undefined;
  if (os === 'macos') {
    out.push({ rule: 'L-6', where, message: `runner "${name}" asks for a macOS sandbox; this deployment has no macOS hosts (limit L-6)` });
  } else if (os === 'windows') {
    out.push({ rule: 'L-7', where, message: `runner "${name}" asks for a Windows sandbox; this deployment has no Windows hosts (limit L-7)` });
  }
  const linux = isObj(r.platform) && isObj(r.platform.linux) ? r.platform.linux : undefined;
  if (linux !== undefined && typeof linux.registryCredentialSecretName === 'string' && linux.registryCredentialSecretName !== '') {
    out.push({
      rule: 'L-14', where,
      message: `runner "${name}" pulls a private registry image with credentials; private registry images need deploy-time credentials, not supported yet (limit L-14)`,
    });
  }
  if (isObj(r.capabilities) && r.capabilities.computerUse === true) {
    out.push({ rule: 'L-8', where, message: `runner "${name}" asks for computer-use (GUI) tooling; this deployment's sandboxes have none (limit L-8)` });
  }
  const s = isObj(r.instanceShape) ? r.instanceShape : undefined;
  if (s !== undefined && ((typeof s.vcpus === 'number' && s.vcpus > MAX_SHAPE.vcpus) || (typeof s.memoryGb === 'number' && s.memoryGb > MAX_SHAPE.memoryGb))) {
    out.push({
      rule: 'L-13', where,
      message: `runner "${name}" asks for ${String(s.vcpus)} vCPU and ${String(s.memoryGb)} GB; the largest runtime this deployment offers is ${MAX_SHAPE.vcpus} vCPU and ${MAX_SHAPE.memoryGb} GB (limit L-13)`,
    });
  }
  return out;
}

/** The runtime of a runner (null: the default runtime), without its key, policy and workers. */
function runtimeOf(runner: string | null, raw: unknown): Pick<PlannedRuntime, 'dockerImage' | 'arch' | 'setupCommands' | 'shape'> {
  if (runner === null) return { dockerImage: DEFAULT_RUNNER_IMAGE, arch: 'aarch64', setupCommands: [], shape: null };
  const r = isObj(raw) ? raw : {};
  const platform = isObj(r.platform) ? r.platform : {};
  const linux = isObj(platform.linux) ? platform.linux : {};
  const s = isObj(r.instanceShape) ? r.instanceShape : undefined;
  return {
    dockerImage: typeof linux.dockerImage === 'string' ? linux.dockerImage : '',
    arch: platform.arch === 'x86_64' ? 'x86_64' : 'aarch64',
    setupCommands: strings(r.setupCommands),
    shape: s !== undefined && typeof s.vcpus === 'number' && typeof s.memoryGb === 'number' ? { vcpus: s.vcpus, memoryGb: s.memoryGb } : null,
  };
}

/** The worker a worker-targeted automation drives (its `worker`, else the foreman), as the engine picks it; null for a stage target. */
function drivenWorker(tree: Tree, meta: Obj): string | null {
  if (typeof meta.stage === 'string') return null;
  const target = typeof meta.worker === 'string'
    ? meta.worker
    : Object.keys(tree.workers).sort(cmp).find((w) => tree.workers[w]!.meta.workerRole === 'foreman');
  return target !== undefined && Object.hasOwn(tree.workers, target) ? target : null;
}

const isCron = (t: unknown): t is Obj => isObj(t) && t.provider === 'schedule' && t.event === 'cron_fired';

/**
 * The infrastructure the trees need. Each worker is planned with its own settings, and the worker an enabled
 * worker-targeted automation drives also with that automation's (its runner may differ), exactly as the engine
 * builds the session's spec (`sessionSpecFor`), so the keys are the ones the driver and the entry Lambda look up.
 */
export function planInfra(trees: Tree[]): InfraPlan {
  const runtimes = new Map<string, PlannedRuntime & { from: string | null }>();
  const plan: Omit<InfraPlan, 'runtimes' | 'models'> = { schedules: [], webhooks: [], secrets: [], refusals: [] };
  const models = new Set<string>();
  const seenTrees = new Set<string>();

  for (const tree of [...trees].sort((a, b) => cmp(a.name, b.name) || cmp(a.root, b.root))) {
    const t = tree.name;
    if (seenTrees.has(t)) {
      plan.refusals.push({ rule: 'infra.duplicate-tree', where: `${t}/factory.yaml`, message: `two of the trees are named "${t}"; a deployment holds each tree name once` });
      continue;
    }
    seenTrees.add(t);
    // cloudProviders.aws is served: each worker session assumes the role (S-046). GCP is not (L-3).
    for (const r of cloudProviderRefusals(tree)) plan.refusals.push({ ...r, where: `${t}/factory.yaml` });
    const refusedRunners = new Set<string>();
    for (const name of Object.keys(tree.runners).sort(cmp)) {
      const found = runnerRefusals(t, name, tree.runners[name]);
      if (found.length > 0) refusedRunners.add(name);
      plan.refusals.push(...found);
    }

    const secrets = new Set<string>();
    const sessions: { label: string; worker: string; automation: string | undefined; spec: SessionSpec }[] = [];
    for (const worker of Object.keys(tree.workers).sort(cmp)) sessions.push({ label: worker, worker, automation: undefined, spec: sessionSpecFor(tree, worker) });
    for (const automation of Object.keys(tree.automations).sort(cmp)) {
      const meta = tree.automations[automation]!.meta;
      if (meta.enabled === false) continue;
      for (const s of strings(meta.secrets)) secrets.add(s);
      for (const trigger of Array.isArray(meta.triggers) ? meta.triggers : []) {
        if (!isCron(trigger) || !isObj(trigger.schedule) || typeof trigger.schedule.cron !== 'string') continue;
        const name = typeof trigger.schedule.name === 'string' && trigger.schedule.name !== '' ? trigger.schedule.name : null;
        plan.schedules.push({ tree: t, automation, schedule: name, cron: trigger.schedule.cron, timezone: 'UTC' });
      }
      const worker = drivenWorker(tree, meta);
      if (worker !== null) sessions.push({ label: `${worker} (automation ${automation})`, worker, automation, spec: sessionSpecFor(tree, worker, automation) });
    }

    const baseKey = new Map<string, string>();
    for (const { label, worker, automation, spec } of sessions) {
      for (const s of spec.secrets) secrets.add(s);
      const model = spec.harness.model;
      if (model !== '') models.add(model);
      if (UNPROVISIONED_MODELS.includes(model)) {
        const who = automation === undefined ? `worker "${worker}"` : `worker "${worker}" under automation "${automation}"`;
        plan.refusals.push({
          rule: 'L-16', where: fileOf(t, spec.sources['harness.model'], worker, automation),
          message: `${who} uses model ${model}, which is not provisioned in this deployment (limit L-16); choose another model`,
        });
      }
      const auth = spec.harness.auth;
      if (isObj(auth) && auth.source === 'secret') {
        const who = automation === undefined ? `worker "${worker}"` : `worker "${worker}" under automation "${automation}"`;
        plan.refusals.push({
          rule: 'L-1', where: fileOf(t, spec.sources['harness.auth'], worker, automation),
          message: `${who} takes its harness credentials from a managed secret; this deployment reaches models through Bedrock with the runtime's role and offers no such secret (limit L-1); remove harness.auth`,
        });
      }
      const runner = spec.runner;
      if (runner !== null && !Object.hasOwn(tree.runners, runner)) {
        plan.refusals.push({
          rule: 'workers.runner-missing', where: fileOf(t, spec.sources.runner, worker, automation),
          message: `${automation === undefined ? `worker "${worker}"` : `automation "${automation}"`} names runner "${runner}", but the tree has no runners/${runner}.yaml`,
        });
        continue;
      }
      if (runner !== null && refusedRunners.has(runner)) continue;
      const key = runtimeKey(t, runner, spec.networkPolicy);
      if (automation !== undefined && baseKey.get(worker) === key) continue;
      if (automation === undefined) baseKey.set(worker, key);
      const policy = policyOf(spec.networkPolicy);
      const known = runtimes.get(key);
      if (known === undefined) {
        runtimes.set(key, { key, tree: t, runner: runner ?? 'default', workers: [label], ...runtimeOf(runner, runner === null ? undefined : tree.runners[runner]), policy, from: runner });
      } else if (known.tree !== t || known.from !== runner || JSON.stringify(known.policy) !== JSON.stringify(policy)) {
        plan.refusals.push({
          rule: 'infra.runtime-key-clash', where: fileOf(t, spec.sources.runner, worker, automation),
          message: `the runtime of ${label} would be named "${key}", which another runtime already has; rename the runner (a runner named "default" stands for no runner)`,
        });
      } else {
        known.workers.push(label);
      }
    }

    for (const name of Object.keys(tree.webhooks).sort(cmp)) {
      const w = isObj(tree.webhooks[name]) ? (tree.webhooks[name] as Obj) : {};
      const secretName = typeof w.secretName === 'string' ? w.secretName : '';
      if (secretName !== '') secrets.add(secretName);
      plan.webhooks.push({ tree: t, name, authMode: typeof w.authMode === 'string' ? w.authMode : 'token', secretName, enabled: w.enabled !== false });
    }
    for (const name of [...secrets].sort(cmp)) plan.secrets.push({ tree: t, name });
  }

  const sortedRuntimes = [...runtimes.values()].sort(by((r) => r.key)).map(({ from: _from, ...r }) => ({ ...r, workers: r.workers.sort(cmp) }));
  return withRefusals({
    runtimes: sortedRuntimes,
    schedules: plan.schedules.sort(by((s) => s.tree, (s) => s.automation, (s) => s.schedule ?? '')),
    webhooks: plan.webhooks.sort(by((w) => w.tree, (w) => w.name)),
    secrets: plan.secrets.sort(by((s) => s.tree, (s) => s.name)),
    models: [...models].sort(cmp),
    refusals: [],
  }, plan.refusals);
}

/**
 * The plan with `more` refusals added (a tree's validation errors, say), sorted and de-duplicated as `planInfra` does.
 */
export function withRefusals(plan: InfraPlan, more: InfraPlan['refusals']): InfraPlan {
  const seen = new Set<string>();
  const refusals = [...plan.refusals, ...more].sort(by((r) => r.where, (r) => r.rule, (r) => r.message)).filter((r) => {
    const k = JSON.stringify(r);
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return { ...plan, refusals };
}

/**
 * What `plan` needs that the deployment (`deployed`, its `/<prefix>/deployed` list) lacks, one line each: runtimes and
 * models (the entry refuses such a run as `run.infra-stale`), webhooks (refused the same way at delivery) and schedules
 * (a cron trigger with no EventBridge schedule never fires, and nothing else says so). Empty when nothing is missing (M-2).
 */
export function redeployNeeds(plan: InfraPlan, deployed: Deployed): string[] {
  return [
    ...plan.runtimes.filter((r) => !deployed.runtimes.includes(r.key)).map((r) => `runtime ${r.key} (workers ${r.workers.join(', ')})`),
    ...plan.models.filter((m) => !deployed.models.includes(m)).map((m) => `model ${m}`),
    ...plan.webhooks.filter((w) => !deployed.webhooks.includes(webhookKey(w.tree, w.name))).map((w) => `webhook ${webhookKey(w.tree, w.name)}`),
    ...plan.schedules.filter((s) => !deployed.schedules.includes(scheduleKey(s.tree, s.automation)))
      .map((s) => `schedule ${scheduleKey(s.tree, s.automation)} (${s.cron} ${s.timezone}; it never fires)`),
  ];
}
