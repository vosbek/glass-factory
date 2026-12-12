// Logical model names to Bedrock application inference profiles, through SSM: trees and code name logical models
// only, and the deployment maps each to its profile ARN at `/<prefix>/models/<logical>`.
// @anchor deviation D-25 L-16: maps logical model names to inference-profile ARNs from SSM, with the model route (direct or the gateway); Fable is never mapped
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import type { ModelResolver, ModelRoute } from '@glass-factory/harness-claude';

/** How long a parameter value is used before it is read again. */
export const MODEL_CACHE_MS = 5 * 60 * 1000;

/** A logical model name: lower-case words and numbers joined by `-`. */
const LOGICAL = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** An application inference profile's ARN, in any partition. */
const PROFILE_ARN = /^arn:aws[a-z-]*:bedrock:[a-z0-9-]+:\d{12}:application-inference-profile\/[a-z0-9]+$/;
/**
 * An AgentCore gateway's URL, scheme and host: harness-claude's `GATEWAY_URL`, repeated here because this package takes
 * only types from it (harness-claude builds on agent-host, which builds on this package); a test keeps the two equal.
 */
export const GATEWAY_URL = /^https:\/\/[a-z0-9]+(-[a-z0-9]+)*\.gateway\.bedrock-agentcore\.[a-z]{2}(-[a-z]+)+-\d\.amazonaws\.com(\.cn)?$/;
/** Logical names no deployment maps: Fable 5.2 needs a data-retention mode the account is not set to (L-16). */
const UNPROVISIONED: Record<string, string> = { 'claude-fable-5-2': 'L-16' };

export interface SsmModelResolverOptions {
  /** Milliseconds now. Default: `Date.now`. */
  clock?: () => number;
  /**
   * The logical models the deployment provisions (`GF_MODELS`): the role may read only their parameters, so any other
   * name is refused as `model.unknown` before SSM is asked (a read would be AccessDenied, I-3). Default: no such list.
   */
  provisioned?: readonly string[];
}

/**
 * Reads `/<prefix>/models/route` and `/<prefix>/models/<logical>`, each kept for 5 minutes; with `provisioned`, only for
 * a name in it (any other is `model.unknown` with no read). The route is `direct`
 * (Bedrock runtime) or the URL of the deployment's AgentCore gateway (D-25: the profile ARN is the gateway's model
 * name); anything else is refused (`model.route-bad`), and so is a missing route (`model.route-missing`). A name it
 * does not map (no parameter), or that is not a logical name, is refused (`model.unknown`); a parameter it cannot read
 * (AccessDenied, throttling) fails as `model parameter unreadable`, never as unmapped; a value that is not an application
 * inference profile ARN is refused (`model.not-a-profile`), so a bare model id never reaches Claude Code.
 */
export class SsmModelResolver implements ModelResolver {
  private readonly cache = new Map<string, { at: number; value: Promise<string | null> }>();
  private readonly clock: () => number;
  private readonly provisioned: ReadonlySet<string> | null;

  constructor(
    private readonly prefix: string,
    private readonly client: SSMClient,
    options: SsmModelResolverOptions = {},
  ) {
    if (!/^[A-Za-z0-9_.-]+$/.test(prefix)) throw new Error(`model.bad-prefix: bad prefix "${prefix}"`);
    this.clock = options.clock ?? Date.now;
    this.provisioned = options.provisioned === undefined ? null : new Set(options.provisioned);
  }

  async route(logical: string): Promise<ModelRoute> {
    const limit = UNPROVISIONED[logical];
    if (limit !== undefined) throw new Error(`model.unknown: "${logical}" is not provisioned in this deployment (${limit})`);
    if (!LOGICAL.test(logical) || logical === 'route') throw new Error(`model.unknown: "${logical}" is not a logical model name`);
    if (this.provisioned !== null && !this.provisioned.has(logical)) throw new Error(`model.unknown: "${logical}" is not provisioned in this deployment (GF_MODELS)`);
    const [route, arn] = await Promise.all([this.param('route'), this.param(logical)]);
    if (route === null) throw new Error(`model.route-missing: no model route at /${this.prefix}/models/route`);
    if (route !== 'direct' && !GATEWAY_URL.test(route)) {
      throw new Error(`model.route-bad: the model route at /${this.prefix}/models/route is neither "direct" nor an AgentCore gateway URL`);
    }
    if (arn === null) throw new Error(`model.unknown: "${logical}" has no profile at /${this.prefix}/models/${logical}`);
    if (!PROFILE_ARN.test(arn)) throw new Error(`model.not-a-profile: /${this.prefix}/models/${logical} is not an application inference profile ARN`);
    return route === 'direct' ? { mode: 'direct', arn } : { mode: 'gateway', url: route, model: arn };
  }

  /**
   * The value of `/<prefix>/models/<name>`, or null when there is none (`ParameterNotFound` only). Any other failure,
   * AccessDenied included, is `model parameter unreadable` (a misconfigured deployment, not an unmapped model). A value
   * and a not-found are cached; a failure is not, so the next call reads again.
   */
  private param(name: string): Promise<string | null> {
    const now = this.clock();
    const hit = this.cache.get(name);
    if (hit !== undefined && now - hit.at < MODEL_CACHE_MS) return hit.value;
    const value = this.client.send(new GetParameterCommand({ Name: `/${this.prefix}/models/${name}` })).then(
      (r) => r.Parameter?.Value ?? null,
      (e: unknown) => {
        if (e instanceof Error && e.name === 'ParameterNotFound') return null;
        const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        throw new Error(`model parameter unreadable: /${this.prefix}/models/${name}: ${why}`, { cause: e });
      },
    );
    this.cache.set(name, { at: now, value });
    value.catch(() => this.cache.delete(name));
    return value;
  }
}
