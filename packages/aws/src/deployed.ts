// What a deployment provisions, beside its runtime map: the runtime keys, the logical models, the webhooks and the
// schedules of the trees it was deployed for. The agents stack writes it to SSM `/<prefix>/deployed`; the entry and
// webhook Lambdas read it, so a tree republished without a redeploy is refused as `run.infra-stale` rather than failing
// late (final review M-2), and `gf publish-tree --deployed` warns before publishing such a tree.
// @anchor deviation D-22: what a deployment provisions (runtimes, models, webhooks, schedules), read to refuse a tree that needs a redeploy
export interface Deployed {
  /** Runtime keys (`runtimeKey`). */
  runtimes: string[];
  /** Logical model names (the deploy config's `models`). */
  models: string[];
  /** `<tree>/<webhook>` of every webhook whose secret the webhook function is granted. */
  webhooks: string[];
  /** `<tree>/<automation>` of every cron trigger with an EventBridge schedule. */
  schedules: string[];
}

/** The SSM parameter of the deployed list. */
export const deployedParameter = (prefix: string): string => `/${prefix}/deployed`;
export const webhookKey = (tree: string, webhook: string): string => `${tree}/${webhook}`;
export const scheduleKey = (tree: string, automation: string): string => `${tree}/${automation}`;

const KEYS = ['runtimes', 'models', 'webhooks', 'schedules'] as const;

/** The deployed list from its JSON; anything else is `config.bad-deployed`. */
export function parseDeployed(text: string): Deployed {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = null;
  }
  const o = v as Record<string, unknown> | null;
  const ok = o !== null && typeof o === 'object' && !Array.isArray(o)
    && KEYS.every((k) => Array.isArray(o[k]) && (o[k] as unknown[]).every((x) => typeof x === 'string'));
  if (!ok) throw new Error('config.bad-deployed: the deployed list is not { runtimes, models, webhooks, schedules } of strings');
  return { runtimes: o.runtimes as string[], models: o.models as string[], webhooks: o.webhooks as string[], schedules: o.schedules as string[] };
}
