// What a Claude Code session is given: its effort level (S-029), and its environment. Bedrock only, through
// application inference profiles; credentials come from the ambient environment (S-030) or, in a deployment, the
// model-only role (L-20) as the selected gf-model profile, whose credential_process reads the host's file of them, with
// the worker's assumed role (S-046) as the gf-worker profile, and declared secrets are set as variables of the same
// name (S-041), never written to a file.
// @anchor deviation D-24 D-25 D-27 L-16 L-20: the Claude session's effort level and environment: Bedrock profile ARNs directly or through the model gateway, timeouts, secrets, role credentials as the gf-worker profile, and in a deployment an allow-list with the model-only gf-model profile
import { join } from 'node:path';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { GF_MODEL_CREDS_PATH } from '@glass-factory/agent-host';
import type { SessionSpec } from '@glass-factory/runtime';

/**
 * How a logical model is reached: `direct`, Bedrock runtime with the profile ARN; or `gateway` (D-25), the deployment's
 * AgentCore Gateway at `url` (scheme and host only), with the profile ARN as `model` (the gateway maps no names).
 */
export type ModelRoute = { mode: 'direct'; arn: string } | { mode: 'gateway'; url: string; model: string };

/** An AgentCore Gateway's URL as the route holds it: `https://<gateway id>.gateway.bedrock-agentcore.<region>.amazonaws.com`. */
export const GATEWAY_URL = /^https:\/\/[a-z0-9]+(-[a-z0-9]+)*\.gateway\.bedrock-agentcore\.[a-z]{2}(-[a-z]+)+-\d\.amazonaws\.com(\.cn)?$/;

/** Maps a logical model name to its route. Refuses (`model.unknown`) any name it does not map, and any non-logical value. */
export interface ModelResolver {
  route(logical: string): Promise<ModelRoute>;
}

/** Credentials from the worker's assumed role (`cloudProviders.aws.roleArn`). */
export interface RoleCreds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** When they expire. The driver renews them before a step when they expire within `ROLE_RENEW_MS`; none: never renewed. */
  expiration?: Date;
}

/** Role credentials that expire within this long are renewed before the session's next step: 15 minutes. */
export const ROLE_RENEW_MS = 15 * 60 * 1000;

export type Tier = 'haiku' | 'sonnet' | 'opus';

/** The logical model behind each Claude Code model alias: background work uses the haiku one. */
export const TIER_MODELS: Record<Tier, string> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' };

/** Where the session runs. */
export interface EnvHost {
  workdir: string;
  region: string;
  /** The engine session id: it names the transcript directory, so a resumed session finds its transcript. */
  session: string;
  /** The route of each alias; a tier left out takes the session's own profile. */
  tiers?: Partial<Record<Tier, ModelRoute>>;
  /** Host configuration, applied over the defaults (timeout, retry cap) but under everything the harness sets itself. */
  extraEnv?: Record<string, string>;
  /** The ambient environment. Default: `process.env`. */
  base?: Record<string, string | undefined>;
  /**
   * The model-only profile (L-20): `dir`, the host's directory of its files (`modelFiles`), and `region`, the region of
   * model calls. When set, the ambient environment passes through `sessionEnv`'s allow-list, and the gf-model profile,
   * whose credential_process reads the model-only credentials the host keeps fresh, is the session's only AWS
   * credentials. Unset: the ambient environment is kept (a local run).
   */
  model?: { dir: string; region: string };
  /** The Claude Code binary the gf-claude wrapper runs as the agent's user (`GF_CLAUDE_BIN`); unset when there is no wrapper. */
  claudeBin?: string;
}

/** How long one own MCP tool call may run: below the driver's step timeout (14 minutes), so a hung server cannot pin a step. */
export const OWN_TOOL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Documented Claude Code variables:
 * - `API_TIMEOUT_MS` bounds each request attempt until its response headers, and `CLAUDE_CODE_MAX_RETRIES` caps the
 *   retries of a failed request (default 10): without them one call hung for over four minutes in the sandbox spike;
 * - `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` removes background runs, whose completions start turns of their own between
 *   the runtime's turns;
 * - `MCP_TOOL_TIMEOUT` bounds an MCP tool call (default about 28 hours);
 * - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` switches off telemetry, error reporting and update checks, so a session
 *   on an open-network runner does not rely on the Bedrock provider's defaults for them (final review M-8).
 */
export const REQUEST_DEFAULTS: Readonly<Record<string, string>> = {
  API_TIMEOUT_MS: '300000',
  CLAUDE_CODE_MAX_RETRIES: '3',
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  MCP_TOOL_TIMEOUT: String(OWN_TOOL_TIMEOUT_MS),
};

/**
 * Never in a session's environment from any source but the harness: models are reached through Bedrock profiles with
 * SigV4, never an API key, a Bedrock API key or a skipped auth, and never through another provider or a host-managed
 * one. The base URL is the gateway route's, which the harness sets itself; no custom header is ever sent.
 */
const NEVER = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'AWS_BEARER_TOKEN_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'ANTHROPIC_CUSTOM_HEADERS',
];
const ROLE_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'];
/** Variables that pick AWS credentials files or profiles: the harness owns them. */
const PROFILE_KEYS = ['AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'GF_WORKER_AWS_PROFILE'];

/** The variables `claudeSessionEnv` sets itself. */
const OWN_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_PROJECT_DIR_NAME',
  'GF_CLAUDE_BIN',
];

/** What a model-only session keeps of the host's environment (L-20): nothing else of it reaches the session. */
export const HOST_KEEP: readonly string[] = ['PATH', 'HOME', 'LANG', 'TZ'];

/**
 * The environment of a model-only session (L-20), an allow-list: `PATH`, `HOME`, `LANG` and `TZ` of `base` (each only
 * when set), then `extra`, then `model`, the variables that select the model-only profile (`modelProfileEnv`). No
 * `AWS_CONTAINER_*` variable and no AWS key variable comes from `base` or `extra`: the session's only AWS credentials
 * are the model-only role's, read through its profile, so neither the host's container credentials nor its own keys
 * reach the session's tools.
 */
export function sessionEnv(base: NodeJS.ProcessEnv, model: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of HOST_KEEP) {
    const v = base[k];
    if (v !== undefined && v !== '') env[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) if (!k.startsWith('AWS_CONTAINER_') && !ROLE_KEYS.includes(k)) env[k] = v;
  for (const [k, v] of Object.entries(model)) env[k] = v;
  return env;
}

/**
 * True for a name a declared secret may not have: a variable the harness sets itself, owns, or never lets into a
 * session. A secret store refuses such a name before it reads a value.
 */
export function reservedSecretName(name: string): boolean {
  return OWN_KEYS.includes(name) || ROLE_KEYS.includes(name) || PROFILE_KEYS.includes(name) || NEVER.includes(name) || Object.hasOwn(REQUEST_DEFAULTS, name);
}

/** The named profile that holds the worker role's credentials, for the worker's own tools (`--profile gf-worker`). */
export const WORKER_PROFILE = 'gf-worker';

/** The named profile of the model-only role (L-20): the session's selected profile (`AWS_PROFILE`). */
export const MODEL_PROFILE = 'gf-model';

/** The directory of a session's model-only profile under the host's root of them (`/run/gf-creds` in a runner). */
export const credsDir = (root: string, session: string): string => join(root, projectDirName(session));

/** The files of a model-only profile: the credentials in the process format, and the config file selecting them. */
export const modelFiles = (dir: string): { json: string; config: string } => ({ json: join(dir, 'model.json'), config: join(dir, 'config') });

/**
 * The AWS config file of a model-only session (L-20): the gf-model profile, whose `credential_process` is the runner's
 * root-owned reader (`GF_MODEL_CREDS_PATH <name>`), which prints the model-only credentials the host keeps in
 * `<CREDS_ROOT>/<name>/model.json`, with the region of model calls; and, when the worker has a role, the gf-worker
 * profile's region (its keys stay in the credentials file, D-27). `name` is the session's dir name (`credsDir`): the
 * AWS SDKs run the line through a shell, so a name of other characters than the reader takes is refused.
 */
export function modelProfileConfig(name: string, region: string, worker: boolean): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || !/^[a-z0-9-]+$/.test(region)) throw new Error('harness.model-credentials: the session\'s dir name or the region has a character the profile cannot hold');
  return `[profile ${MODEL_PROFILE}]\nregion = ${region}\ncredential_process = ${GF_MODEL_CREDS_PATH} ${name}\n`
    + (worker ? `\n[profile ${WORKER_PROFILE}]\nregion = ${region}\n` : '');
}

/**
 * The model-only credentials in the process-credentials format the AWS SDKs read from a `credential_process`: version
 * 1, the key id, secret, token and expiration. `model` holds them as the variables `ModelCredentials` hands out.
 */
export function modelCredentialJson(model: Record<string, string>): string {
  const [id, secret, token, expiration] = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_CREDENTIAL_EXPIRATION'].map((k) => model[k]);
  if (!id || !secret || !token || !expiration || Number.isNaN(Date.parse(expiration))) throw new Error('harness.model-credentials: the model-only credentials lack a key id, secret, token or expiration');
  return `${JSON.stringify({ Version: 1, AccessKeyId: id, SecretAccessKey: secret, SessionToken: token, Expiration: new Date(expiration).toISOString() })}\n`;
}

/** The variables that select a model-only profile (L-20): its config file, the profile, the region of model calls. */
export const modelProfileEnv = (model: { dir: string; region: string }): Record<string, string> => ({
  AWS_CONFIG_FILE: modelFiles(model.dir).config, AWS_PROFILE: MODEL_PROFILE, AWS_REGION: model.region,
});

/** The session's AWS credentials and config files, in its config dir. */
export const awsFiles = (config: string): { credentials: string; config: string } => ({
  credentials: join(config, 'aws', 'credentials'),
  config: join(config, 'aws', 'config'),
});

/**
 * The files of the worker profile: a credentials file with the `gf-worker` profile only (no default profile, so
 * Claude Code's own Bedrock calls fall through to the runtime's container role), and a config file with its region.
 * A value that could break the INI format is refused (`harness.role-credentials`).
 */
export function workerProfileFiles(creds: RoleCreds, region: string): { credentials: string; config: string } {
  for (const v of [creds.accessKeyId, creds.secretAccessKey, creds.sessionToken, region]) {
    if (!/^[\x21-\x7e]+$/.test(v) || /[[\]]/.test(v)) throw new Error('harness.role-credentials: a role credential or the region has a character a credentials file cannot hold');
  }
  return {
    credentials: `[${WORKER_PROFILE}]\naws_access_key_id = ${creds.accessKeyId}\naws_secret_access_key = ${creds.secretAccessKey}\naws_session_token = ${creds.sessionToken}\n`,
    config: `[profile ${WORKER_PROFILE}]\nregion = ${region}\n`,
  };
}
const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** `harness.reasoningLevel` as the SDK's `effort` (S-029): the identity on the SDK's levels; null sets none. */
export function effortFor(reasoningLevel: string | null): EffortLevel | undefined {
  if (reasoningLevel === null) return undefined;
  if ((EFFORTS as readonly string[]).includes(reasoningLevel)) return reasoningLevel as EffortLevel;
  throw new Error(`harness.reasoning-level: "${reasoningLevel}" is not an effort level of this harness (${EFFORTS.join(', ')})`);
}

/**
 * The profile ARN of a route, and its gateway URL (null on the direct route). A value that is not an ARN is refused,
 * on either route, and so is a gateway URL that is not an AgentCore gateway's.
 */
function profileOf(route: ModelRoute, what: string): { arn: string; gateway: string | null } {
  const arn = route.mode === 'direct' ? route.arn : route.model;
  // Claude Code rewrites a short model name to a system profile, which bypasses ours; the gateway maps no short name
  // either (a call to one is a 404, spike 1): only an ARN is safe here.
  if (!arn.startsWith('arn:')) throw new Error(`model.not-a-profile: ${what} must be an application inference profile ARN`);
  if (route.mode === 'direct') return { arn, gateway: null };
  if (!GATEWAY_URL.test(route.url)) throw new Error(`model.route-bad: ${what} has a gateway route whose URL is not an AgentCore gateway's (https://<id>.gateway.bedrock-agentcore.<region>.amazonaws.com)`);
  return { arn, gateway: route.url };
}

/**
 * The gateway route's own variable: Claude Code's Bedrock client sends every call to `<gateway>/inference`, signed
 * with SigV4 as usual (no key, no skipped auth: IAM inbound auth needs the signature).
 */
const gatewayEnv = (url: string): Record<string, string> => ({ ANTHROPIC_BEDROCK_BASE_URL: `${url}/inference` });

/** A directory name from the session id: what Claude Code stores this session's transcripts under. */
export const projectDirName = (session: string): string => session.replace(/[^A-Za-z0-9_-]/g, '-');

/**
 * The session's own Claude Code config directory (`CLAUDE_CONFIG_DIR`). The session loads no setting source from it
 * (`settingSources: []`): Claude Code keeps its transcripts there, and the harness the worker profile while it runs.
 */
export const configDir = (workdir: string, session: string): string => join(workdir, '.claude-config', projectDirName(session));

/**
 * The session's own local plugin under `root`, outside its config dir: the only way its skills reach it. A runner's
 * root is `/var/lib/gf/plugins`, root-owned and read-only to the agent, which cannot rename or replace it (L-20); a
 * local run's is `<workdir>/.gf-plugins`.
 */
export const pluginDir = (root: string, session: string): string => join(root, projectDirName(session));

/**
 * The session's environment (`options.env` replaces the subprocess environment, so this is all of it): the ambient
 * environment, then the request defaults, then `extraEnv`, then the declared secrets, then what the harness sets
 * itself (Bedrock, profile ARNs, config dir, role credentials). With model credentials (`host.model`, L-20), the
 * ambient environment passes through `sessionEnv`'s allow-list and the model-only profile is the one selected. Keys in `NEVER` are
 * removed whatever their source.
 */
export function claudeSessionEnv(
  spec: SessionSpec,
  route: ModelRoute,
  secrets: Record<string, string>,
  roleCreds: RoleCreds | undefined,
  host: EnvHost,
): Record<string, string> {
  const auth = spec.harness.auth as { source?: unknown } | null;
  if (auth !== null && typeof auth === 'object' && auth.source === 'secret') {
    throw new Error('harness.auth-unsupported: harness credentials from a managed secret are not offered (L-1); this runtime reaches models through Bedrock with the runtime role');
  }
  const session = profileOf(route, `model "${spec.harness.model}"`);
  const model = session.arn;
  // Every alias goes the session's way: a direct alias would leave the gateway, and another gateway is not ours.
  const tier = (t: Tier): string => {
    const r = host.tiers?.[t];
    if (r === undefined) return model;
    const p = profileOf(r, `the ${t} alias`);
    if (p.gateway !== session.gateway) throw new Error(`model.route-mixed: the ${t} alias has another model route than model "${spec.harness.model}"`);
    return p.arn;
  };
  const own: Record<string, string> = {
    CLAUDE_CODE_USE_BEDROCK: '1',
    AWS_REGION: host.region,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: tier('haiku'),
    ANTHROPIC_DEFAULT_SONNET_MODEL: tier('sonnet'),
    ANTHROPIC_DEFAULT_OPUS_MODEL: tier('opus'),
    // The fable alias and subagents stay on the worker's own model: no deployment provisions Fable (L-16), and an
    // unset alias would resolve to a system profile, not ours.
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CONFIG_DIR: configDir(host.workdir, host.session),
    CLAUDE_CODE_PROJECT_DIR_NAME: projectDirName(host.session),
    ...(host.claudeBin === undefined ? {} : { GF_CLAUDE_BIN: host.claudeBin }),
  };
  if (roleCreds !== undefined) {
    // Never the default variables: those would sign Claude Code's own model calls as the worker role. The role is a
    // named profile in the session's files (written by the driver), selected by no variable.
    const files = awsFiles(configDir(host.workdir, host.session));
    own.AWS_SHARED_CREDENTIALS_FILE = files.credentials;
    own.AWS_CONFIG_FILE = files.config;
    own.GF_WORKER_AWS_PROFILE = WORKER_PROFILE;
  }

  const declared: Record<string, string> = {};
  for (const name of spec.secrets) {
    if (Object.hasOwn(own, name) || reservedSecretName(name)) {
      throw new Error(`secret.reserved-name: secret "${name}" has the name of a variable the harness sets itself`);
    }
    const value = Object.hasOwn(secrets, name) ? secrets[name] : undefined;
    if (value === undefined) throw new Error(`secret.missing: no value for the declared secret "${name}"`);
    declared[name] = value;
  }

  let env: Record<string, string> = {};
  for (const layer of [REQUEST_DEFAULTS, host.extraEnv ?? {}, declared, own]) {
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) env[k] = v;
  }
  const base = host.base ?? process.env;
  const modelEnv = host.model === undefined ? undefined : modelProfileEnv(host.model);
  if (modelEnv !== undefined) env = sessionEnv(base, modelEnv, env);
  else {
    const ambient: Record<string, string> = {};
    for (const [k, v] of Object.entries(base)) if (v !== undefined) ambient[k] = v;
    env = { ...ambient, ...env };
  }
  for (const k of NEVER) delete env[k];
  if (session.gateway !== null) Object.assign(env, gatewayEnv(session.gateway));
  // With the worker profile in place, no ambient or configured profile may stay selected: Bedrock signs with the runtime role.
  if (roleCreds !== undefined) for (const k of ['AWS_PROFILE', 'AWS_DEFAULT_PROFILE']) delete env[k];
  // With a model-only profile, it is the one selected, and the config file is its own (it names gf-worker's region too).
  if (modelEnv !== undefined) Object.assign(env, modelEnv);
  return env;
}
