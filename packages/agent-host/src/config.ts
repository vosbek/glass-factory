// The container's configuration, from the variables CDK sets on each AgentCore runtime, and the key that names the
// runner runtime of a worker's sessions.
// @anchor support: the agent host's configuration from its environment, and the runtime key of a worker's sessions
import { createHash } from 'node:crypto';

export type HostRole = 'driver' | 'runner';

export interface HostConfig {
  prefix: string;
  role: HostRole;
  region: string;
  runsTable: string;
  ledgerTable: string;
  treesBucket: string;
  /** Session transcripts, and run states too large for their table item. */
  sessionsBucket: string;
  /** The driver's events queue; null on a runner. */
  eventsQueueUrl: string | null;
  /** The driver's runtime map: runtime key (`runtimeKey`) to runtime ARN. Empty on a runner. */
  runtimes: Record<string, string>;
  /** Where a runner's sessions work (`GF_WORKDIR`). Default: `/work`. */
  workdir: string;
}

const COMMON = ['GF_PREFIX', 'GF_ROLE', 'AWS_REGION', 'GF_RUNS_TABLE', 'GF_LEDGER_TABLE', 'GF_TREES_BUCKET', 'GF_SESSIONS_BUCKET'] as const;
const DRIVER = ['GF_EVENTS_QUEUE_URL', 'GF_RUNTIME_MAP'] as const;

/**
 * Reads the configuration. A variable that is missing or blank is refused by name (`config.missing`); so is a role
 * other than driver or runner (`config.bad-role`) and a runtime map that is not a JSON object of strings
 * (`config.bad-runtime-map`). Only the driver reads the events queue and the runtime map.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): HostConfig {
  const get = (name: string): string => {
    const v = env[name];
    if (v === undefined || v.trim() === '') throw new Error(`config.missing: ${name} is not set; the agent host cannot start without it`);
    return v;
  };
  for (const name of COMMON) get(name);
  const role = get('GF_ROLE');
  if (role !== 'driver' && role !== 'runner') throw new Error(`config.bad-role: GF_ROLE is "${role}", not driver or runner`);
  let runtimes: Record<string, string> = {};
  let eventsQueueUrl: string | null = null;
  if (role === 'driver') {
    for (const name of DRIVER) get(name);
    eventsQueueUrl = get('GF_EVENTS_QUEUE_URL');
    runtimes = parseRuntimeMap(get('GF_RUNTIME_MAP'));
  }
  const workdir = env.GF_WORKDIR?.trim() ? env.GF_WORKDIR : '/work';
  return {
    prefix: get('GF_PREFIX'), role, region: get('AWS_REGION'), runsTable: get('GF_RUNS_TABLE'), ledgerTable: get('GF_LEDGER_TABLE'),
    treesBucket: get('GF_TREES_BUCKET'), sessionsBucket: get('GF_SESSIONS_BUCKET'), eventsQueueUrl, runtimes, workdir,
  };
}

function parseRuntimeMap(text: string): Record<string, string> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = undefined;
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length === 0 || Object.values(v).some((x) => typeof x !== 'string' || x === '')) {
    throw new Error('config.bad-runtime-map: GF_RUNTIME_MAP is not a non-empty JSON object of runtime key to runtime ARN');
  }
  return { ...(v as Record<string, string>) };
}

/** JSON with object keys sorted and `x-` keys left out. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([k]) => !k.startsWith('x-')).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

/** The first 8 hex characters of the sha256 of the policy's canonical JSON (`null` for no policy). */
export function policyKey(networkPolicy: Record<string, unknown> | null): string {
  return createHash('sha256').update(canonical(networkPolicy)).digest('hex').slice(0, 8);
}

/**
 * The key of the runtime that hosts a worker's sessions: `<tree>-<runner>-<policyKey>`, `default` for a worker with no
 * runner. One runtime per (runner, resolved network policy) of a tree; the infra plan (Task 8) names its runtimes by it.
 */
export function runtimeKey(tree: string, runner: string | null, networkPolicy: Record<string, unknown> | null): string {
  return `${tree}-${runner ?? 'default'}-${policyKey(networkPolicy)}`;
}

/** The runtime ARN of a session; one the deployment lacks is refused (`run.infra-stale`), naming the key. */
export function runtimeArnFor(
  runtimes: Record<string, string>,
  tree: string,
  spec: { worker: string; runner: string | null; networkPolicy: Record<string, unknown> | null },
): string {
  const key = runtimeKey(tree, spec.runner, spec.networkPolicy);
  const arn = Object.hasOwn(runtimes, key) ? runtimes[key] : undefined;
  if (arn === undefined) {
    throw new Error(
      `run.infra-stale: worker "${spec.worker}" needs runtime "${key}" (runner "${spec.runner ?? 'default'}"), which this deployment does not have; redeploy the infrastructure for this tree`,
    );
  }
  return arn;
}
