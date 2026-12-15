// A session's model-only credentials (L-20): a role session of the deployment's model-only role, whose policy allows
// nothing but model calls, assumed from the runner's own role and renewed before it runs out. Claude Code signs its
// model calls with them; they are the only AWS credentials in the session's environment, so a session's tools hold
// these, never the runner's role.
// @anchor deviation L-20: the model-only role session a Claude Code session signs model calls with, assumed per session and renewed before each step
import { AssumeRoleCommand } from '@aws-sdk/client-sts';

/** What the model-only role's policy allows (infra agents-stack): model calls on the deployment's profiles, nothing else. */
export const MODEL_ONLY_ACTIONS: readonly string[] = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:GetInferenceProfile'];
/** What it also allows on the gateway route (D-25): invoking the deployment's model gateway. */
export const MODEL_GATEWAY_ACTIONS: readonly string[] = ['bedrock-agentcore:InvokeGateway'];

/** The life of a model-only role session: an hour, the most STS allows a chained role session. */
export const MODEL_ROLE_SECONDS = 3600;
/** How long one role session is handed out: 55 minutes, so credentials handed out have at least 5 minutes left. */
export const MODEL_CREDENTIALS_MS = 55 * 60 * 1000;

/** The variables a session signs its model calls with. */
export type ModelEnv = Record<'AWS_ACCESS_KEY_ID' | 'AWS_SECRET_ACCESS_KEY' | 'AWS_SESSION_TOKEN' | 'AWS_REGION', string>;

/** The part of an STS client this needs: AssumeRole, and the client's region (the region model calls go to). */
export interface StsLike {
  send(command: AssumeRoleCommand): Promise<{ Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } }>;
  config: { region: () => Promise<string> };
}

/** The role session name of a session's model credentials: `gf-model-<session>`, each character STS refuses as `-`, cut to 64. */
export const modelSessionName = (session: string): string => `gf-model-${session}`.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);

const nameOf = (err: unknown): string => {
  const n = (err as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n !== '' ? n : 'Error';
};

/**
 * One session's model-only credentials. `env()` assumes the role on its first call, then hands out the same
 * credentials for `MODEL_CREDENTIALS_MS` and assumes it again after; calls that overlap share one assumption. A failure
 * throws `model credentials unavailable`, naming STS's error name only, never its message or a value, and the next call
 * tries again.
 */
export class ModelCredentials {
  private cached: { env: ModelEnv; at: number } | null = null;
  private pending: Promise<ModelEnv> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: { sts: StsLike; roleArn: string; sessionName: string; now?: () => number }) {
    this.now = deps.now ?? (() => Date.now());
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
    try {
      out = await this.deps.sts.send(new AssumeRoleCommand({ RoleArn: this.deps.roleArn, RoleSessionName: this.deps.sessionName, DurationSeconds: MODEL_ROLE_SECONDS }));
      region = await this.deps.sts.config.region();
    } catch (err) {
      throw new Error(`model credentials unavailable: the model-only role could not be assumed (${nameOf(err)})`);
    }
    const c = out.Credentials;
    if (c?.AccessKeyId === undefined || c.SecretAccessKey === undefined || c.SessionToken === undefined) {
      throw new Error('model credentials unavailable: STS gave no credentials for the model-only role');
    }
    const env: ModelEnv = { AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey, AWS_SESSION_TOKEN: c.SessionToken, AWS_REGION: region };
    this.cached = { env, at };
    return env;
  }
}
