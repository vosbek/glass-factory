import { join } from 'node:path';
import { GF_MODEL_CREDS_PATH } from '@glass-factory/agent-host';
import type { SessionSpec } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { claudeSessionEnv, effortFor, modelCredentialJson, modelProfileConfig, modelProfileEnv, reservedSecretName, sessionEnv, workerProfileFiles } from '../src/index.ts';
import type { EnvHost, ModelRoute } from '../src/index.ts';

// Stand-ins for profile ARNs: the code never checks more than the `arn:` prefix, so tests use no real ARN shape.
const route: ModelRoute = { mode: 'direct', arn: 'arn:test:profile/sonnet' };
const tiers = {
  haiku: { mode: 'direct', arn: 'arn:test:profile/haiku' },
  sonnet: { mode: 'direct', arn: 'arn:test:profile/sonnet' },
  opus: { mode: 'direct', arn: 'arn:test:profile/opus' },
} satisfies EnvHost['tiers'];
// The gateway route: an invented gateway host, and application profile ARNs in the AWS documentation's example account.
const GATEWAY = 'https://gf-models-abcde12345.gateway.bedrock-agentcore.us-east-1.amazonaws.com';
const gwArn = (id: string) => `arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/${id}`;
const gwRoute = (id: string): ModelRoute => ({ mode: 'gateway', url: GATEWAY, model: gwArn(id) });
const gwTiers = { haiku: gwRoute('haiku'), sonnet: gwRoute('sonnet'), opus: gwRoute('opus') } satisfies EnvHost['tiers'];

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  worker: 'builder', systemPrompt: 'Build it.', harness: { type: 'claude-code', model: 'claude-sonnet-5-5', reasoningLevel: null, auth: null },
  runner: null, networkPolicy: null, secrets: ['NPM_READ_TOKEN'], mcpServers: {}, skills: [], requiredRepos: [], sources: {}, ...over,
});
const host = (over: Partial<EnvHost> = {}): EnvHost => ({ workdir: '/work', region: 'region-1', session: 'sess-0001', tiers, base: { PATH: '/bin' }, ...over });

describe('sessionEnv', () => {
  it('sessionEnv maps model, secrets and role credentials', () => {
    const env = claudeSessionEnv(spec(), route, { NPM_READ_TOKEN: 'tok-1234', OTHER: 'not declared' }, {
      accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example',
    }, host());
    expect(env).toMatchObject({
      PATH: '/bin',
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: 'region-1',
      ANTHROPIC_MODEL: 'arn:test:profile/sonnet',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'arn:test:profile/haiku',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'arn:test:profile/sonnet',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'arn:test:profile/opus',
      API_TIMEOUT_MS: '300000',
      CLAUDE_CODE_MAX_RETRIES: '3',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      // No telemetry, error reporting or update checks from a session, on any runner (final review M-8).
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      MCP_TOOL_TIMEOUT: '600000',
      CLAUDE_CONFIG_DIR: join('/work', '.claude-config', 'sess-0001'),
      CLAUDE_CODE_PROJECT_DIR_NAME: 'sess-0001',
      NPM_READ_TOKEN: 'tok-1234',
      // The role is a named profile in the session's own files, for the worker's tools only.
      AWS_SHARED_CREDENTIALS_FILE: join('/work', '.claude-config', 'sess-0001', 'aws', 'credentials'),
      AWS_CONFIG_FILE: join('/work', '.claude-config', 'sess-0001', 'aws', 'config'),
      GF_WORKER_AWS_PROFILE: 'gf-worker',
    });
    // Only declared secrets go in.
    expect(env).not.toHaveProperty('OTHER');
  });

  it('role credentials never sign model calls: no default variable holds or selects them', () => {
    const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' };
    const base = { PATH: '/bin', AWS_PROFILE: 'ambient', AWS_DEFAULT_PROFILE: 'ambient', AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials' };
    const env = claudeSessionEnv(spec({ secrets: [] }), route, {}, creds, host({ base, extraEnv: { AWS_PROFILE: 'gf-worker' } }));
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE']) expect(env, k).not.toHaveProperty(k);
    for (const v of Object.values(creds)) expect(Object.values(env)).not.toContain(v);
    // Claude Code's own Bedrock calls fall through to the runtime's container role.
    expect(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe('http://169.254.170.23/v1/credentials');
    for (const k of ['AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'GF_WORKER_AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE']) {
      expect(() => claudeSessionEnv(spec({ secrets: [k] }), route, { [k]: 'x' }, creds, host()), k).toThrow(/^secret\.reserved-name/);
    }
  });

  it('the credentials file holds only the gf-worker profile, and the config file its region', () => {
    const files = workerProfileFiles({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' }, 'region-1');
    expect(files.credentials).toBe('[gf-worker]\naws_access_key_id = AKIDEXAMPLE\naws_secret_access_key = secret-example\naws_session_token = token-example\n');
    expect(files.config).toBe('[profile gf-worker]\nregion = region-1\n');
    expect(files.credentials.match(/^\[/gm)).toHaveLength(1);
    expect(() => workerProfileFiles({ accessKeyId: 'A\n[default]', secretAccessKey: 's', sessionToken: 't' }, 'region-1')).toThrow(/^harness\.role-credentials/);
  });

  it('never contains a key named ANTHROPIC_API_KEY', () => {
    // Keys, provider switches and a host-managed provider: none may reach a session, whatever its source.
    const never = [
      'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_SMALL_FAST_MODEL',
      'AWS_BEARER_TOKEN_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
      'ANTHROPIC_CUSTOM_HEADERS',
    ];
    const all = Object.fromEntries(never.map((k) => [k, '1']));
    const env = claudeSessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ base: { PATH: '/bin', ...all }, extraEnv: all }));
    for (const k of never) expect(env).not.toHaveProperty(k);
    for (const k of never) {
      expect(() => claudeSessionEnv(spec({ secrets: [k] }), route, { [k]: 'x' }, undefined, host()), k).toThrow(/^secret\.reserved-name/);
    }
  });

  it('every model variable is a profile ARN: a tier the resolver did not map takes the session profile', () => {
    const env = claudeSessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ tiers: {}, base: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku', ANTHROPIC_DEFAULT_FABLE_MODEL: 'fable' } }));
    const models = Object.keys(env).filter((k) => /^ANTHROPIC_.*MODEL$/.test(k) || k === 'CLAUDE_CODE_SUBAGENT_MODEL');
    expect(models.sort()).toEqual([
      'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
    ]);
    for (const k of models) expect(env[k], k).toBe('arn:test:profile/sonnet');
    // With every tier mapped, the fable alias and subagents still stay on the worker's own profile (L-16).
    const mapped = claudeSessionEnv(spec({ secrets: [] }), route, {}, undefined, host());
    expect(mapped.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('arn:test:profile/sonnet');
    expect(mapped.CLAUDE_CODE_SUBAGENT_MODEL).toBe('arn:test:profile/sonnet');
  });

  it('extraEnv tunes the timeout and retry cap but cannot replace the model or the region', () => {
    const env = claudeSessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ extraEnv: { API_TIMEOUT_MS: '60000', CLAUDE_CODE_MAX_RETRIES: '2', ANTHROPIC_MODEL: 'sonnet', AWS_REGION: 'elsewhere' } }));
    expect(env).toMatchObject({ API_TIMEOUT_MS: '60000', CLAUDE_CODE_MAX_RETRIES: '2', ANTHROPIC_MODEL: 'arn:test:profile/sonnet', AWS_REGION: 'region-1' });
  });

  it('without role credentials the ambient AWS credentials stay (auth.source environment)', () => {
    const env = claudeSessionEnv(spec({ secrets: [], harness: { type: 'claude-code', model: 'claude-sonnet-5-5', reasoningLevel: null, auth: { source: 'environment' } } }), route, {}, undefined,
      host({ base: { PATH: '/bin', AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials' } }));
    expect(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe('http://169.254.170.23/v1/credentials');
    expect(env).not.toHaveProperty('AWS_ACCESS_KEY_ID');
  });

  it('gateway route env sets ANTHROPIC_BEDROCK_BASE_URL and profile ARNs for every ANTHROPIC_*MODEL variable, never a short name, an API key or CLAUDE_CODE_SKIP_BEDROCK_AUTH', () => {
    const ambient = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', ANTHROPIC_BEDROCK_BASE_URL: 'https://elsewhere.example', ANTHROPIC_CUSTOM_HEADERS: 'X-Other: 1' };
    const env = claudeSessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: gwTiers, base: ambient, extraEnv: ambient }));
    expect(env.ANTHROPIC_BEDROCK_BASE_URL).toBe(`${GATEWAY}/inference`);
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    const models = Object.keys(env).filter((k) => /^ANTHROPIC_.*MODEL$/.test(k) || k === 'CLAUDE_CODE_SUBAGENT_MODEL');
    expect(models.sort()).toEqual([
      'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
    ]);
    // The gateway has no name mapping: every model variable is a profile ARN, never a short name it would rewrite.
    for (const k of models) expect(env[k], k).toMatch(/^arn:aws:bedrock:us-east-1:111122223333:application-inference-profile\//);
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(gwArn('haiku'));
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(gwArn('opus'));
    expect(env.ANTHROPIC_MODEL).toBe(gwArn('sonnet'));
    // Signed with SigV4 by the ambient credentials: no key, no skipped auth.
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'AWS_BEARER_TOKEN_BEDROCK']) expect(env, k).not.toHaveProperty(k);
    // No custom headers: the interceptor is passed no request headers (they would carry the call's signature and token).
    expect(env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    for (const k of Object.keys(env).filter((x) => x !== 'PATH')) expect(reservedSecretName(k), k).toBe(true);
  });

  it('the direct route never sets a base URL or custom headers, whatever the ambient environment holds', () => {
    const env = claudeSessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ base: { PATH: '/bin', ANTHROPIC_CUSTOM_HEADERS: 'X-Other: 1', ANTHROPIC_BEDROCK_BASE_URL: GATEWAY } }));
    expect(env).not.toHaveProperty('ANTHROPIC_BEDROCK_BASE_URL');
    expect(env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(() => claudeSessionEnv(spec({ secrets: ['ANTHROPIC_CUSTOM_HEADERS'] }), route, { ANTHROPIC_CUSTOM_HEADERS: 'x' }, undefined, host())).toThrow(/^secret\.reserved-name/);
  });

  it('a gateway route needs a profile ARN and a gateway URL, and every alias on the same route', () => {
    expect(() => claudeSessionEnv(spec({ secrets: [] }), { mode: 'gateway', url: GATEWAY, model: 'claude-sonnet-5-5' }, {}, undefined, host({ tiers: gwTiers }))).toThrow(/^model\.not-a-profile/);
    for (const url of ['http://gf-models-abcde12345.gateway.bedrock-agentcore.us-east-1.amazonaws.com', `${GATEWAY}/inference`, 'https://gateway.example', `${GATEWAY}.example`]) {
      expect(() => claudeSessionEnv(spec({ secrets: [] }), { mode: 'gateway', url, model: gwArn('sonnet') }, {}, undefined, host({ tiers: {} })), url).toThrow(/^model\.route-bad/);
    }
    // A direct alias under a gateway session, a gateway alias under a direct one, or two gateways: refused.
    expect(() => claudeSessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: { ...gwTiers, haiku: tiers.haiku } }))).toThrow(/^model\.route-mixed/);
    expect(() => claudeSessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ tiers: { ...tiers, haiku: gwTiers.haiku } }))).toThrow(/^model\.route-mixed/);
    const other = { mode: 'gateway' as const, url: GATEWAY.replace('abcde12345', 'zzzzz99999'), model: gwArn('haiku') };
    expect(() => claudeSessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: { ...gwTiers, haiku: other } }))).toThrow(/^model\.route-mixed/);
  });

  it('refuses a model that is not a profile ARN', () => {
    expect(() => claudeSessionEnv(spec({ secrets: [] }), { mode: 'direct', arn: 'claude-sonnet-5-5' }, {}, undefined, host())).toThrow(/^model\.not-a-profile/);
  });

  it('refuses a declared secret with no value, and one whose name the harness sets itself', () => {
    expect(() => claudeSessionEnv(spec(), route, {}, undefined, host())).toThrow(/^secret\.missing: .*NPM_READ_TOKEN/);
    expect(() => claudeSessionEnv(spec({ secrets: ['ANTHROPIC_MODEL'] }), route, { ANTHROPIC_MODEL: 'x' }, undefined, host())).toThrow(/^secret\.reserved-name/);
    expect(() => claudeSessionEnv(spec({ secrets: ['AWS_SESSION_TOKEN'] }), route, { AWS_SESSION_TOKEN: 'x' }, undefined, host())).toThrow(/^secret\.reserved-name/);
  });

  it('reservedSecretName covers every variable claudeSessionEnv sets, so a secret store can refuse them first', () => {
    const env = claudeSessionEnv(spec({ secrets: [] }), route, {}, { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c' }, host({ base: {} }));
    for (const k of Object.keys(env)) expect(reservedSecretName(k), k).toBe(true);
    for (const k of ['ANTHROPIC_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_PROFILE', 'AWS_SESSION_TOKEN']) expect(reservedSecretName(k), k).toBe(true);
    expect(reservedSecretName('NPM_READ_TOKEN')).toBe(false);
  });

  it('refuses harness credentials from a managed secret (L-1)', () => {
    const s = spec({ secrets: [], harness: { type: 'claude-code', model: 'claude-sonnet-5-5', reasoningLevel: null, auth: { source: 'secret', secretName: 'KEY' } } });
    expect(() => claudeSessionEnv(s, route, {}, undefined, host())).toThrow(/^harness\.auth-unsupported/);
  });
});

// What a runner's host holds (AgentCore's container credentials, its own role's keys, its tables) and must never reach a
// session (L-20, plan 5 Review Focus 3).
const HOST_ENV = {
  AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials',
  AWS_CONTAINER_AUTHORIZATION_TOKEN: 'container-token-0001',
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: '/var/run/secrets/token',
  AWS_ACCESS_KEY_ID: 'host',
  AWS_SECRET_ACCESS_KEY: 'host-secret',
  AWS_SESSION_TOKEN: 'host-token',
  AWS_PROFILE: 'host',
  AWS_REGION: 'host-region',
  GF_TABLES: 'gf-runs,gf-ledger',
  GF_LEDGER_TABLE: 'gf-ledger',
  NODE_OPTIONS: '--require /tmp/x.js',
  PATH: '/opt/node/bin:/usr/bin',
  HOME: '/home/agent',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
};
// The model-only profile (L-20): the host's directory of its files, and the region of model calls.
const PROFILE = { dir: '/run/gf-creds/s', region: 'us-east-1' };
const MODEL = modelProfileEnv(PROFILE);

describe('sessionEnv, the allow-list of a model-only session', () => {
  it('keeps only PATH, HOME, LANG and TZ of the host, then the extras, then the model-only profile\'s variables', () => {
    expect(MODEL).toEqual({ AWS_CONFIG_FILE: join('/run/gf-creds/s', 'config'), AWS_PROFILE: 'gf-model', AWS_REGION: 'us-east-1' });
    const env = sessionEnv(HOST_ENV, MODEL, { CLAUDE_CODE_USE_BEDROCK: '1', GF_CLAUDE_BIN: '/opt/gf/claude' });
    expect(env).toEqual({
      PATH: '/opt/node/bin:/usr/bin', HOME: '/home/agent', LANG: 'C.UTF-8', TZ: 'UTC',
      CLAUDE_CODE_USE_BEDROCK: '1', GF_CLAUDE_BIN: '/opt/gf/claude', ...MODEL,
    });
  });

  it('never carries an AWS_CONTAINER_* key or the host\'s own AWS_*, whatever the extras hold', () => {
    const extra = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/x', AWS_ACCESS_KEY_ID: 'extra', AWS_SHARED_CREDENTIALS_FILE: '/work/.claude-config/s/aws/credentials' };
    const env = sessionEnv(HOST_ENV, MODEL, extra);
    expect(Object.keys(env).filter((k) => k.startsWith('AWS_CONTAINER_'))).toEqual([]);
    expect(Object.values(env)).not.toContain('host');
    expect(Object.values(env)).not.toContain('host-secret');
    expect(Object.values(env)).not.toContain('container-token-0001');
    expect(env.AWS_PROFILE).toBe('gf-model');
    expect(env).not.toHaveProperty('GF_TABLES');
    expect(env).not.toHaveProperty('NODE_OPTIONS');
    // No AWS key at all: the session signs through the model-only profile; the harness's own file variables stay.
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) expect(env, k).not.toHaveProperty(k);
    expect(env).toMatchObject({ ...MODEL, AWS_SHARED_CREDENTIALS_FILE: '/work/.claude-config/s/aws/credentials' });
  });

  it('a variable the host lacks is left out, never set empty', () => {
    expect(sessionEnv({ PATH: '/bin' }, MODEL, {})).toEqual({ PATH: '/bin', ...MODEL });
  });

  it('claudeSessionEnv with model credentials builds on the allow-list: no container credentials, no host keys, model calls signed by the model-only role', () => {
    const creds = { accessKeyId: 'ASIAWORKER0001', secretAccessKey: 'worker-secret-0001', sessionToken: 'worker-token-0001' };
    const env = claudeSessionEnv(spec(), route, { NPM_READ_TOKEN: 'tok-1234' }, creds, host({ base: HOST_ENV, model: PROFILE, claudeBin: '/opt/gf/node_modules/x/claude' }));
    expect(Object.keys(env).filter((k) => k.startsWith('AWS_CONTAINER_'))).toEqual([]);
    expect(env).not.toHaveProperty('GF_TABLES');
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_PROFILE']) expect(env, k).not.toHaveProperty(k);
    // The gf-model profile is selected, its config file the session's (it names gf-worker's region too).
    expect(env).toMatchObject({ AWS_PROFILE: 'gf-model', AWS_CONFIG_FILE: join('/run/gf-creds/s', 'config'), AWS_REGION: 'us-east-1' });
    expect(env).toMatchObject({
      ...MODEL, PATH: HOST_ENV.PATH, HOME: '/home/agent', NPM_READ_TOKEN: 'tok-1234', CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_MODEL: 'arn:test:profile/sonnet', GF_CLAUDE_BIN: '/opt/gf/node_modules/x/claude', GF_WORKER_AWS_PROFILE: 'gf-worker',
    });
    // The worker role stays in its profile file (D-27), never in the variables.
    expect(Object.values(env).join('\n')).not.toMatch(/worker-secret|ASIAWORKER/);
    expect(reservedSecretName('GF_CLAUDE_BIN')).toBe(true);
  });

  it('the gf-model profile reads the host\'s file by credential_process, through the runner\'s root-owned reader; the file is the process-credentials format', () => {
    expect(GF_MODEL_CREDS_PATH).toBe('/usr/local/bin/gf-model-creds');
    expect(modelProfileConfig('sess-1', 'us-east-1', false)).toBe('[profile gf-model]\nregion = us-east-1\ncredential_process = /usr/local/bin/gf-model-creds sess-1\n');
    expect(modelProfileConfig('sess-1', 'us-east-1', true)).toBe(
      '[profile gf-model]\nregion = us-east-1\ncredential_process = /usr/local/bin/gf-model-creds sess-1\n\n[profile gf-worker]\nregion = us-east-1\n',
    );
    // The SDKs run credential_process through a shell, and the reader takes a dir name only: anything else is refused.
    for (const name of ['sess 1', 'sess;id', "s'x", '../x', '--check', '', 'a/b']) expect(() => modelProfileConfig(name, 'us-east-1', false), name).toThrow(/^harness\.model-credentials/);
    const vars = { AWS_ACCESS_KEY_ID: 'ASIAMODEL0001', AWS_SECRET_ACCESS_KEY: 'model-secret-0001', AWS_SESSION_TOKEN: 'model-token-0001', AWS_REGION: 'us-east-1', AWS_CREDENTIAL_EXPIRATION: '2026-12-11T11:00:00Z' };
    expect(JSON.parse(modelCredentialJson(vars))).toEqual({
      Version: 1, AccessKeyId: 'ASIAMODEL0001', SecretAccessKey: 'model-secret-0001', SessionToken: 'model-token-0001', Expiration: '2026-12-11T11:00:00.000Z',
    });
    expect(() => modelCredentialJson({ ...vars, AWS_CREDENTIAL_EXPIRATION: '' })).toThrow(/^harness\.model-credentials/);
  });
});

describe('effortFor', () => {
  it('is the identity on the five SDK effort levels, and null gives undefined', () => {
    for (const l of ['low', 'medium', 'high', 'xhigh', 'max'] as const) expect(effortFor(l)).toBe(l);
    expect(effortFor(null)).toBeUndefined();
  });

  it('effortFor rejects unknown levels', () => {
    for (const l of ['', 'minimal', 'HIGH', 'auto']) expect(() => effortFor(l)).toThrow(/^harness\.reasoning-level/);
  });
});
