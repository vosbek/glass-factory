// The deploy configuration: everything environment-specific about one deployment (prefix, region, trees, caps,
// budget, model sources, model route and gateway limit, GitHub names), in one JSON file checked against deploy.config.schema.json.
// @anchor deviation D-1 L-16: loads and checks the deploy configuration against its schema, the D-1 caps and the models no deployment provisions
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import AjvModule from 'ajv';
import type { ErrorObject } from 'ajv';
import { UNPROVISIONED_MODELS } from '../../tools/infra/plan.ts';

export interface DeployConfig {
  prefix: string;
  region: string;
  /** `dir` is absolute: resolved from the config file's folder. */
  trees: { dir: string; names: string[] };
  /** Each at most its D-1 default. */
  caps: { runUsd: number; dayUsd: number; totalUsd: number };
  budget: { monthlyUsd: number; email: string };
  /** Logical model name to the id of the system-defined inference profile its application inference profile copies. */
  models: Record<string, { copyFrom: string }>;
  /** How sessions reach Bedrock: `gateway` (the default, D-25), through the deployment's AgentCore gateway; or `direct`. */
  modelRoute: 'direct' | 'gateway';
  /**
   * The gateway route's settings: its target's limit on tokens per minute (default `GATEWAY_TOKENS_PER_MINUTE`), and
   * whether the gateway has its `model.call` response interceptor (default false: it would be passed every prompt; the
   * harness reports model calls itself). True shows the gateway's interception, for teaching.
   */
  modelGateway?: { tokensPerMinute?: number; interceptor?: boolean };
  github: { owner: string; runtimeRepo: string; treesRepo: string };
  /** Where VPC-mode runtimes run: two availability zone IDs AgentCore supports in the region (`azIdsFor`). */
  network?: { azIds?: string[] };
}

/** The zone IDs VPC-mode runtimes use when the config names none: two of those AgentCore Runtime supports there. */
export const DEFAULT_AZ_IDS: Readonly<Record<string, readonly string[]>> = { 'us-east-1': ['use1-az1', 'use1-az2'] };

/**
 * The zone IDs of the config's VPC-mode runtimes: `network.azIds`, else the region's default. A region with neither is
 * refused, naming the field (zone names map to IDs per account, so a lookup-free synth cannot pick them).
 */
export function azIdsFor(config: DeployConfig): string[] {
  const ids = config.network?.azIds ?? DEFAULT_AZ_IDS[config.region];
  if (ids === undefined) {
    throw new Error(`config.invalid: network.azIds is missing: region ${config.region} has no default zones for AgentCore VPC mode; set two zone IDs it supports there (for example use1-az1)`);
  }
  return [...ids];
}

export const SCHEMA_FILE = fileURLToPath(new URL('../deploy.config.schema.json', import.meta.url));

// CJS default interop: under NodeNext the module namespace is typed as the CJS exports object.
const Ajv = ((AjvModule as unknown as { default?: unknown }).default ?? AjvModule) as typeof AjvModule.default;
let validate: ReturnType<InstanceType<typeof Ajv>['compile']> | undefined;

/** `/caps/runUsd` as `caps.runUsd`; the root as `(config)`. */
const field = (path: string, extra?: string): string => {
  const parts = path.split('/').filter(Boolean).map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (extra !== undefined) parts.push(extra);
  return parts.length === 0 ? '(config)' : parts.join('.');
};

function describe(e: ErrorObject): string {
  const p = e.params as Record<string, unknown>;
  if (e.keyword === 'required') return `${field(e.instancePath, String(p.missingProperty))} is missing`;
  if (e.keyword === 'additionalProperties') return `${field(e.instancePath, String(p.additionalProperty))} is not a known field`;
  if (e.keyword === 'propertyNames') return `${field(e.instancePath, String(p.propertyName))} is not a logical model name`;
  if (e.keyword === 'const') return `${field(e.instancePath)} must be ${JSON.stringify(p.allowedValue)}`;
  return `${field(e.instancePath)} ${e.message ?? 'is not valid'}`;
}

/**
 * Checks a parsed config: the schema first (every error named by its field, `caps.runUsd`), then what the schema
 * cannot say: no cap above its D-1 default, and no logical model a deployment never provisions (L-16). `trees.dir`
 * is resolved from `baseDir`.
 */
export function parseDeployConfig(raw: unknown, baseDir: string, source = 'deploy config'): DeployConfig {
  validate ??= new Ajv({ allErrors: true, strict: true }).compile(JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')) as object);
  const problems: string[] = [];
  const models = raw !== null && typeof raw === 'object' && 'models' in raw && raw.models !== null && typeof raw.models === 'object' ? Object.keys(raw.models) : [];
  for (const m of models.filter((x) => UNPROVISIONED_MODELS.includes(x))) {
    problems.push(`models.${m} is a model no deployment provisions (limit L-16)`);
  }
  if (!validate(raw)) problems.push(...(validate.errors ?? []).filter((e) => e.keyword !== 'if').map(describe));
  if (problems.length === 0) {
    const caps = (raw as DeployConfig).caps;
    for (const k of ['runUsd', 'dayUsd', 'totalUsd'] as const) {
      if (caps[k] > DEFAULT_LIMITS[k]) problems.push(`caps.${k} is ${caps[k]}, above its D-1 default of ${DEFAULT_LIMITS[k]}`);
    }
  }
  if (problems.length > 0) throw new Error(`config.invalid: ${source}: ${[...new Set(problems)].join('; ')}`);
  const c = structuredClone(raw) as DeployConfig;
  return { ...c, trees: { ...c.trees, dir: resolve(baseDir, c.trees.dir) } };
}

/** Reads and checks `file` (`parseDeployConfig`); a file that is not JSON is refused with its path. */
export function loadDeployConfig(file: string): DeployConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`config.invalid: ${file} is not readable JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  return parseDeployConfig(raw, dirname(resolve(file)), file);
}
