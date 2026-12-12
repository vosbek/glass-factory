// The runtime key: which AgentCore runtime hosts a worker's sessions, named from the tree, the worker's runner and its
// resolved network policy, and the deployed runtime map that turns a key into a runtime ARN. The infra plan names its
// runtimes by this key, the driver finds a session's runtime by it, and the entry Lambda refuses a run whose runtime is
// missing (run.infra-stale, Review Focus 5).
// @anchor deviation D-22: the runtime key of a worker's sessions and the deployed runtime map, shared by the driver, entry and infra plan
import { createHash } from 'node:crypto';

/**
 * A runtime map (`GF_RUNTIME_MAP`): a non-empty JSON object of runtime key to runtime ARN. Anything else is refused
 * (`config.bad-runtime-map`).
 */
export function parseRuntimeMap(text: string): Record<string, string> {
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
