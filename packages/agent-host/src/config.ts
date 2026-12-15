// The container's configuration, from the variables CDK sets on each AgentCore runtime. The runtime map's format and
// the runtime key live in packages/aws (`parseRuntimeMap`, `runtimeKey`); the container entry passes the parser in.
// @anchor support: the agent host's configuration from its environment
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import type { Limits } from '@glass-factory/runtime';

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
  /** The deployment's cost caps (`GF_CAPS`, from the deploy config), each at most its D-1 default; null when not set. */
  caps: Caps | null;
  /**
   * The logical models the deployment provisions (`GF_MODELS`, the deploy config's `models`), sorted: the role reads only
   * their SSM parameters, so the hosts never ask for another (I-3).
   */
  models: string[];
  /**
   * A runner's model-only role (`GF_MODEL_ROLE_ARN`, L-20): its sessions sign model calls with a role session of it,
   * never with the runner's own role. Null on the driver, which runs no session.
   */
  modelRoleArn: string | null;
}

/** `GF_MODELS`: logical model names separated by commas (spaces around them allowed), sorted; anything else is refused (`config.bad-models`). */
export function parseModels(text: string): string[] {
  const names = text.split(',').map((s) => s.trim());
  for (const n of names) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(n)) throw new Error(`config.bad-models: GF_MODELS must list logical model names separated by commas; "${n}" is not one`);
  }
  return [...new Set(names)].sort();
}

/** The cost caps a deployment sets (deploy config `caps`): a tree's own limits may lower them, never raise them. */
export type Caps = Pick<Limits, 'runUsd' | 'dayUsd' | 'totalUsd'>;
const CAP_KEYS = ['runUsd', 'dayUsd', 'totalUsd'] as const;

/**
 * `GF_CAPS`: a JSON object of exactly `runUsd`, `dayUsd` and `totalUsd`, each a positive number no higher than its D-1
 * default (the deploy config refuses higher ones too). Anything else is refused (`config.bad-caps`).
 */
function parseCaps(text: string): Caps {
  const bad = (why: string) => new Error(`config.bad-caps: GF_CAPS ${why}`);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw bad('is not JSON');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw bad('is not a JSON object');
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.join() !== [...CAP_KEYS].sort().join()) throw bad(`must have exactly ${CAP_KEYS.join(', ')}; it has ${keys.join(', ') || 'none'}`);
  for (const k of CAP_KEYS) {
    const n = o[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) throw bad(`${k} must be a positive number`);
    if (n > DEFAULT_LIMITS[k]) throw bad(`${k} is ${n}, above its D-1 default of ${DEFAULT_LIMITS[k]}`);
  }
  return { runUsd: o.runUsd as number, dayUsd: o.dayUsd as number, totalUsd: o.totalUsd as number };
}

/** A tree's limits under the deployment's caps: each cost limit is the lower of the two; the other limits stay the tree's. */
export function capLimits(limits: Limits, caps: Caps | null): Limits {
  if (caps === null) return { ...limits };
  const out = { ...limits };
  for (const k of CAP_KEYS) out[k] = Math.min(limits[k], caps[k]);
  return out;
}

const COMMON = ['GF_PREFIX', 'GF_ROLE', 'AWS_REGION', 'GF_RUNS_TABLE', 'GF_LEDGER_TABLE', 'GF_TREES_BUCKET', 'GF_SESSIONS_BUCKET', 'GF_MODELS'] as const;
const DRIVER = ['GF_EVENTS_QUEUE_URL', 'GF_RUNTIME_MAP'] as const;
const RUNNER = ['GF_MODEL_ROLE_ARN'] as const;

/**
 * Reads the configuration. A variable that is missing or blank is refused by name (`config.missing`); so is a role
 * other than driver or runner (`config.bad-role`), and a runtime map `parseRuntimeMap` refuses (the aws package's, which
 * the container entry passes). Only the driver reads the events queue and the runtime map; only a runner the model-only
 * role, without which its sessions would hold the runner's own credentials (L-20). `GF_CAPS` is optional (`parseCaps`);
 * `GF_MODELS` is not (`parseModels`).
 */
export function loadConfig(
  env: Record<string, string | undefined>,
  opts: { parseRuntimeMap: (text: string) => Record<string, string> },
): HostConfig {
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
    runtimes = opts.parseRuntimeMap(get('GF_RUNTIME_MAP'));
  }
  let modelRoleArn: string | null = null;
  if (role === 'runner') {
    for (const name of RUNNER) get(name);
    modelRoleArn = get('GF_MODEL_ROLE_ARN');
  }
  const workdir = env.GF_WORKDIR?.trim() ? env.GF_WORKDIR : '/work';
  const caps = env.GF_CAPS?.trim() ? parseCaps(env.GF_CAPS) : null;
  return {
    prefix: get('GF_PREFIX'), role, region: get('AWS_REGION'), runsTable: get('GF_RUNS_TABLE'), ledgerTable: get('GF_LEDGER_TABLE'),
    treesBucket: get('GF_TREES_BUCKET'), sessionsBucket: get('GF_SESSIONS_BUCKET'), eventsQueueUrl, runtimes, workdir, caps,
    models: parseModels(get('GF_MODELS')), modelRoleArn,
  };
}
