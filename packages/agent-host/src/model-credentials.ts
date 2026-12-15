// A session's model-only credentials (L-20): a role session of the deployment's model-only role, whose policy allows
// nothing but model calls, assumed from the runner's own role and renewed before it runs out. Claude Code signs its
// model calls with them, read through its gf-model profile's credential_process from a file the host keeps fresh; they
// are the only AWS credentials its session selects, so a session's tools hold these, never the runner's role.
// @anchor deviation L-20: the model-only role session a Claude Code session signs model calls with, assumed per session with retries on throttling, renewed before each step and during a long one
import { AssumeRoleCommand } from '@aws-sdk/client-sts';

/** What the model-only role's policy allows on the direct route (infra agents-stack): model calls on the deployment's profiles, nothing else. */
export const MODEL_ONLY_ACTIONS: readonly string[] = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:GetInferenceProfile'];
/**
 * What it allows on the gateway route (D-25) instead: invoking the deployment's model gateway, and reading its profiles.
 * No `InvokeModel*`: on that route every model call goes through the gateway.
 */
export const MODEL_GATEWAY_ACTIONS: readonly string[] = ['bedrock-agentcore:InvokeGateway', 'bedrock:GetInferenceProfile'];

/** The life of a model-only role session: an hour, the most STS allows a chained role session. */
export const MODEL_ROLE_SECONDS = 3600;
/** How long one role session is handed out: 55 minutes, so credentials handed out have at least 5 minutes left. */
export const MODEL_CREDENTIALS_MS = 55 * 60 * 1000;
/** The waits before the second and third AssumeRole attempts, after throttling or a 5xx: three attempts in all. */
export const MODEL_ASSUME_BACKOFF_MS: readonly number[] = [200, 800];

/**
 * The model-only credentials, by the names of the AWS variables (and `AWS_CREDENTIAL_EXPIRATION`, ISO 8601): the
 * harness writes them to the session's process-credentials file, never into its environment.
 */
export type ModelEnv = Record<'AWS_ACCESS_KEY_ID' | 'AWS_SECRET_ACCESS_KEY' | 'AWS_SESSION_TOKEN' | 'AWS_REGION' | 'AWS_CREDENTIAL_EXPIRATION', string>;

/** The part of an STS client this needs: AssumeRole, and the client's region (the region model calls go to). */
export interface StsLike {
  send(command: AssumeRoleCommand): Promise<{ Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: Date } }>;
  config: { region: () => Promise<string> };
}

/** STS throttled the call, or failed on its side (5xx): worth another attempt. */
function retryable(err: unknown): boolean {
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  if (e?.name === 'ThrottlingException' || e?.name === 'Throttling') return true;
  const status = e?.$metadata?.httpStatusCode;
  return typeof status === 'number' && status >= 500 && status < 600;
}

/** The role session name of a session's model credentials: `gf-model-<session>`, each character STS refuses as `-`, cut to 64. */
export const modelSessionName = (session: string): string => `gf-model-${session}`.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);

const nameOf = (err: unknown): string => {
  const n = (err as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n !== '' ? n : 'Error';
};

/**
 * One session's model-only credentials. `env()` assumes the role on its first call, then hands out the same
 * credentials for `MODEL_CREDENTIALS_MS` and assumes it again after; calls that overlap share one assumption. An
 * AssumeRole that STS throttles or fails with a 5xx is tried again after 200 ms, then after 800 ms (three attempts in
 * all); any other error fails at once. A failure throws `model credentials unavailable`, naming STS's error name only,
 * never its message or a value, and the next call tries again.
 */
export class ModelCredentials {
  private cached: { env: ModelEnv; at: number } | null = null;
  private pending: Promise<ModelEnv> | null = null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: { sts: StsLike; roleArn: string; sessionName: string; now?: () => number; sleep?: (ms: number) => Promise<void> }) {
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  env(): Promise<ModelEnv> {
    const c = this.cached;
    if (c !== null && this.now() - c.at < MODEL_CREDENTIALS_MS) return Promise.resolve(c.env);
    if (this.pending === null) {
      this.pending = this.assume().finally(() => {
        this.pending = null;
      });
    }
    return this.pending;
  }

  private async assume(): Promise<ModelEnv> {
    const at = this.now();
    let out;
    let region: string;
    for (let attempt = 0; ; attempt++) {
      try {
        out = await this.deps.sts.send(new AssumeRoleCommand({ RoleArn: this.deps.roleArn, RoleSessionName: this.deps.sessionName, DurationSeconds: MODEL_ROLE_SECONDS }));
        region = await this.deps.sts.config.region();
        break;
      } catch (err) {
        const wait = MODEL_ASSUME_BACKOFF_MS[attempt];
        if (wait === undefined || !retryable(err)) throw new Error(`model credentials unavailable: the model-only role could not be assumed (${nameOf(err)})`);
        await this.sleep(wait);
      }
    }
    const c = out.Credentials;
    if (c?.AccessKeyId === undefined || c.SecretAccessKey === undefined || c.SessionToken === undefined) {
      throw new Error('model credentials unavailable: STS gave no credentials for the model-only role');
    }
    const expiration = (c.Expiration instanceof Date && !Number.isNaN(c.Expiration.getTime()) ? c.Expiration : new Date(at + MODEL_ROLE_SECONDS * 1000)).toISOString();
    const env: ModelEnv = {
      AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey, AWS_SESSION_TOKEN: c.SessionToken, AWS_REGION: region, AWS_CREDENTIAL_EXPIRATION: expiration,
    };
    this.cached = { env, at };
    return env;
  }
}
