// A tree's AWS role for its worker runs (`cloudProviders.aws.roleArn`, S-046): each worker session assumes the role
// through STS, chained from the runner's own role (so for one hour at most), with session tags naming the tree, run and
// worker. The credentials go to the session's gf-worker profile (D-27), never to an event or a log. Also: the
// cloudProviders a deployment cannot serve (GCP, L-3), refused at deploy and at run start.
// @anchor deviation L-3: assumes the tree's AWS role for each worker session with session tags (S-046), and refuses the cloudProviders this deployment cannot serve
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { STSClientConfig } from '@aws-sdk/client-sts';
import type { RoleCreds } from '@glass-factory/harness-claude';
import type { SessionSpec } from '@glass-factory/runtime';
import type { Tree } from '@glass-factory/tree';

/**
 * The bounds of one STS call. Without them a hung connection held the step lock, and kept the runner HealthyBusy, for
 * up to 8 hours (final review M-5); `assumeWorkerRole` retries a timed-out call like any network error.
 */
export const STS_TIMEOUTS = { connectionTimeout: 3_000, requestTimeout: 10_000 } as const;

/** The runner's STS client: one try per call (`assumeWorkerRole` retries itself), each bounded by `timeouts`. */
export function stsClient(
  region: string, timeouts: { connectionTimeout: number; requestTimeout: number } = STS_TIMEOUTS, extra: Partial<STSClientConfig> = {},
): STSClient {
  // throwOnRequestTimeout: without it, this SDK only logs a warning when requestTimeout passes, and the call hangs on.
  return new STSClient({ region, maxAttempts: 1, requestHandler: { ...timeouts, throwOnRequestTimeout: true }, ...extra });
}

/** The life of the role's credentials: an hour, the most STS allows a chained role session. */
export const WORKER_ROLE_SECONDS = 3600;
/** Retries of a throttled or unreachable AssumeRole, after the first try. */
export const ASSUME_RETRIES = 3;
/** The first retry's wait; each next one doubles it. */
const BACKOFF_MS = 250;

/** What a worker session assumes, and the names its session is tagged with. */
export interface WorkerRoleRequest {
  roleArn: string;
  /** The engine session id: the role session is named after it. */
  sessionId: string;
  tree: string;
  worker: string;
  run: string;
}

export interface AssumeOptions {
  /** Waits between retries. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** An IAM role ARN, path included: `arn:<partition>:iam::<12-digit account>:role/<path/name>`. */
export const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
/** What STS answers when the caller may not assume the role, or the request names no valid role. */
const DENIED = new Set([
  'AccessDenied', 'AccessDeniedException', 'ValidationError', 'MalformedPolicyDocument', 'MalformedPolicyDocumentException',
  'InvalidParameterValue', 'InvalidParameterValueException', 'InvalidIdentityToken',
]);

/** The role session name: `gf-<session>`, each character STS refuses as `-`, cut to STS's 64. */
export const roleSessionName = (sessionId: string): string => `gf-${sessionId}`.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);

/**
 * A session tag value: each character STS refuses as `-`, cut to STS's 256. The runner role's policy conditions on
 * `aws:RequestTag/gf-tree` use it too (infra agents-stack), so the value it allows is the value a runner sends.
 */
export const sessionTagValue = (v: string): string => v.replace(/[^\p{L}\p{Z}\p{N}_.:/=+@-]/gu, '-').slice(0, 256);

const nameOf = (err: unknown): string => {
  const n = (err as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n !== '' ? n : 'Error';
};

/** Throttling, a server fault, or no HTTP answer at all (a network error): worth another try. */
function retryable(err: unknown): boolean {
  const e = err as { $retryable?: unknown; $metadata?: { httpStatusCode?: number } } | null;
  if (/Throttl|TooManyRequests|RequestLimitExceeded|SlowDown/.test(nameOf(err)) || e?.$retryable) return true;
  const status = e?.$metadata?.httpStatusCode;
  return status === undefined || status === 429 || status >= 500;
}

/**
 * Assumes the worker role for one session. The role session is `gf-<session>` for `WORKER_ROLE_SECONDS`, tagged
 * `gf-tree`, `gf-run` and `gf-worker` (so the role's trust policy must allow `sts:TagSession`); no source identity.
 * A role ARN that is not one, or a refusal (AccessDenied, a validation error), is `role.assume-denied`, at once.
 * Throttling and network errors are retried `ASSUME_RETRIES` times with doubling waits, then `role.assume-failed`, as
 * is any other error and an answer without credentials. A message names the role, the worker and STS's error name;
 * never a credential or STS's own message.
 */
export async function assumeWorkerRole(sts: STSClient, req: WorkerRoleRequest, opts: AssumeOptions = {}): Promise<RoleCreds> {
  const who = `worker "${req.worker}" of tree "${req.tree}"`;
  if (!ROLE_ARN.test(req.roleArn)) {
    throw new Error(`role.assume-denied: ${who} could not assume "${req.roleArn}": it is not an IAM role ARN (arn:<partition>:iam::<account>:role/<name>)`);
  }
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const input = {
    RoleArn: req.roleArn,
    RoleSessionName: roleSessionName(req.sessionId),
    DurationSeconds: WORKER_ROLE_SECONDS,
    Tags: [{ Key: 'gf-tree', Value: sessionTagValue(req.tree) }, { Key: 'gf-run', Value: sessionTagValue(req.run) }, { Key: 'gf-worker', Value: sessionTagValue(req.worker) }],
  };
  for (let attempt = 0; ; attempt++) {
    let out;
    try {
      out = await sts.send(new AssumeRoleCommand(input));
    } catch (err) {
      const name = nameOf(err);
      if (DENIED.has(name)) {
        throw new Error(`role.assume-denied: ${who} may not assume role ${req.roleArn} (${name}); the role must trust this deployment's runner roles for sts:AssumeRole and sts:TagSession, and carry the tag glass-factory:worker-role=true`);
      }
      if (retryable(err) && attempt < ASSUME_RETRIES) {
        await sleep(BACKOFF_MS * 2 ** attempt);
        continue;
      }
      throw new Error(`role.assume-failed: ${who} could not assume role ${req.roleArn} (${name}${retryable(err) ? `, after ${ASSUME_RETRIES} retries` : ''})`);
    }
    const c = out.Credentials;
    if (c?.AccessKeyId === undefined || c.SecretAccessKey === undefined || c.SessionToken === undefined) {
      throw new Error(`role.assume-failed: STS gave ${who} no credentials for role ${req.roleArn}`);
    }
    return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, ...(c.Expiration ? { expiration: c.Expiration } : {}) };
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const providersOf = (tree: Pick<Tree, 'factory'>): Obj => (isObj(tree.factory.cloudProviders) ? tree.factory.cloudProviders : {});

/** The tree's worker role (`cloudProviders.aws.roleArn`), or null when it declares none. */
export function workerRoleArn(tree: Pick<Tree, 'factory'>): string | null {
  const aws = providersOf(tree).aws;
  return isObj(aws) && typeof aws.roleArn === 'string' ? aws.roleArn : null;
}

/**
 * The `roleCreds` hook of a tree's worker sessions: the tree's role assumed for each session, or undefined, with no
 * STS call, for a tree that declares no AWS role.
 */
export function workerRoleCreds(
  sts: STSClient,
  tree: Pick<Tree, 'name' | 'factory'>,
  opts: AssumeOptions = {},
): (spec: SessionSpec, session: { session: string; run: string | null }) => Promise<RoleCreds | undefined> {
  const roleArn = workerRoleArn(tree);
  return async (spec, s) =>
    roleArn === null ? undefined : assumeWorkerRole(sts, { roleArn, sessionId: s.session, tree: tree.name, worker: spec.worker, run: s.run ?? '' }, opts);
}

/**
 * What a tree asks of `cloudProviders` that this deployment cannot serve: `gcp` (L-3), an AWS `roleArn` that is not
 * an IAM role ARN (`cloudProviders.aws-role-arn`; `${NAME}` placeholders are not resolved in it), and an AWS role for a
 * tree whose name the gf-tree session tag would alter (`cloudProviders.aws-tree-name`). A valid AWS role is
 * served (S-046). Refused at deploy (`gf infra-plan`) and at run start, so no worker runs believing it holds
 * credentials it was never given, and no run starts only to fail at its first session.
 */
export function cloudProviderRefusals(tree: Pick<Tree, 'name' | 'factory'>): Array<{ rule: string; message: string }> {
  const out: Array<{ rule: string; message: string }> = [];
  const roleArn = workerRoleArn(tree);
  if (roleArn !== null && !ROLE_ARN.test(roleArn)) {
    out.push({
      rule: 'cloudProviders.aws-role-arn',
      message: `tree "${tree.name}" has cloudProviders.aws.roleArn "${roleArn}", which is not an IAM role ARN (arn:<partition>:iam::<account>:role/<name>); \${NAME} placeholders are not resolved in it; write the role's ARN`,
    });
  }
  // The runner role's policy allows the session tag gf-tree only with its own tree's value, and a role's trust policy
  // may require it: the mapping must be one-to-one, or two trees could share a value. Tree names have no length cap of
  // their own (deploy.config.schema.json's pattern has none, and runtimeName cuts and hashes the runtime key), so a
  // name the tag would alter (a character STS refuses, or past 256) is refused.
  if (roleArn !== null && sessionTagValue(tree.name) !== tree.name) {
    out.push({
      rule: 'cloudProviders.aws-tree-name',
      message: `tree "${tree.name}" declares cloudProviders.aws, but its name cannot be the session tag gf-tree as it is (at most 256 characters: letters, digits, spaces and _.:/=+-@); rename the tree`,
    });
  }
  if (isObj(providersOf(tree).gcp)) {
    out.push({
      rule: 'L-3',
      message: `tree "${tree.name}" declares cloudProviders.gcp; this deployment runs on AWS and has no GCP workload identity federation to give its worker runs (limit L-3); remove cloudProviders.gcp`,
    });
  }
  return out;
}

/** The rule a run start refuses a cloud-provider refusal with: a limit is `run.cloud-provider-unsupported`. */
export const runRefusalRule = (r: { rule: string }): string => (r.rule.startsWith('L-') ? 'run.cloud-provider-unsupported' : r.rule);

/** Throws, as `<rule>: <messages>`, when `cloudProviderRefusals` refuses the tree: what a runner does before it hosts one. */
export function refuseUnserved(tree: Pick<Tree, 'name' | 'factory'>): void {
  const refused = cloudProviderRefusals(tree);
  if (refused.length > 0) throw new Error(`${runRefusalRule(refused[0]!)}: ${refused.map((r) => r.message).join('; ')}`);
}
