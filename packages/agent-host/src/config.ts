// The container's configuration, from the variables CDK sets on each AgentCore runtime. The runtime map's format and
// the runtime key live in packages/aws (`parseRuntimeMap`, `runtimeKey`); the container entry passes the parser in.
// @anchor support: the agent host's configuration from its environment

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
 * other than driver or runner (`config.bad-role`), and a runtime map `parseRuntimeMap` refuses (the aws package's, which
 * the container entry passes). Only the driver reads the events queue and the runtime map.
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
  const workdir = env.GF_WORKDIR?.trim() ? env.GF_WORKDIR : '/work';
  return {
    prefix: get('GF_PREFIX'), role, region: get('AWS_REGION'), runsTable: get('GF_RUNS_TABLE'), ledgerTable: get('GF_LEDGER_TABLE'),
    treesBucket: get('GF_TREES_BUCKET'), sessionsBucket: get('GF_SESSIONS_BUCKET'), eventsQueueUrl, runtimes, workdir,
  };
}
