import { join } from 'node:path';
import type { SessionSpec } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { effortFor, reservedSecretName, sessionEnv, workerProfileFiles } from '../src/index.ts';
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
    const env = sessionEnv(spec(), route, { NPM_READ_TOKEN: 'tok-1234', OTHER: 'not declared' }, {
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
    const env = sessionEnv(spec({ secrets: [] }), route, {}, creds, host({ base, extraEnv: { AWS_PROFILE: 'gf-worker' } }));
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE']) expect(env, k).not.toHaveProperty(k);
    for (const v of Object.values(creds)) expect(Object.values(env)).not.toContain(v);
    // Claude Code's own Bedrock calls fall through to the runtime's container role.
    expect(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe('http://169.254.170.23/v1/credentials');
    for (const k of ['AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'GF_WORKER_AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE']) {
      expect(() => sessionEnv(spec({ secrets: [k] }), route, { [k]: 'x' }, creds, host()), k).toThrow(/^secret\.reserved-name/);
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
    const env = sessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ base: { PATH: '/bin', ...all }, extraEnv: all }));
    for (const k of never) expect(env).not.toHaveProperty(k);
    for (const k of never) {
      expect(() => sessionEnv(spec({ secrets: [k] }), route, { [k]: 'x' }, undefined, host()), k).toThrow(/^secret\.reserved-name/);
    }
  });

  it('every model variable is a profile ARN: a tier the resolver did not map takes the session profile', () => {
    const env = sessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ tiers: {}, base: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku', ANTHROPIC_DEFAULT_FABLE_MODEL: 'fable' } }));
    const models = Object.keys(env).filter((k) => /^ANTHROPIC_.*MODEL$/.test(k) || k === 'CLAUDE_CODE_SUBAGENT_MODEL');
    expect(models.sort()).toEqual([
      'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
    ]);
    for (const k of models) expect(env[k], k).toBe('arn:test:profile/sonnet');
    // With every tier mapped, the fable alias and subagents still stay on the worker's own profile (L-16).
    const mapped = sessionEnv(spec({ secrets: [] }), route, {}, undefined, host());
    expect(mapped.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('arn:test:profile/sonnet');
    expect(mapped.CLAUDE_CODE_SUBAGENT_MODEL).toBe('arn:test:profile/sonnet');
  });

  it('extraEnv tunes the timeout and retry cap but cannot replace the model or the region', () => {
    const env = sessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ extraEnv: { API_TIMEOUT_MS: '60000', CLAUDE_CODE_MAX_RETRIES: '2', ANTHROPIC_MODEL: 'sonnet', AWS_REGION: 'elsewhere' } }));
    expect(env).toMatchObject({ API_TIMEOUT_MS: '60000', CLAUDE_CODE_MAX_RETRIES: '2', ANTHROPIC_MODEL: 'arn:test:profile/sonnet', AWS_REGION: 'region-1' });
  });

  it('without role credentials the ambient AWS credentials stay (auth.source environment)', () => {
    const env = sessionEnv(spec({ secrets: [], harness: { type: 'claude-code', model: 'claude-sonnet-5-5', reasoningLevel: null, auth: { source: 'environment' } } }), route, {}, undefined,
      host({ base: { PATH: '/bin', AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials' } }));
    expect(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe('http://169.254.170.23/v1/credentials');
    expect(env).not.toHaveProperty('AWS_ACCESS_KEY_ID');
  });

  it('gateway route env sets ANTHROPIC_BEDROCK_BASE_URL and profile ARNs for every ANTHROPIC_*MODEL variable, never a short name, an API key or CLAUDE_CODE_SKIP_BEDROCK_AUTH', () => {
    const ambient = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', ANTHROPIC_BEDROCK_BASE_URL: 'https://elsewhere.example', ANTHROPIC_CUSTOM_HEADERS: 'X-Other: 1' };
    const env = sessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: gwTiers, run: 'run-0001', base: ambient, extraEnv: ambient }));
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
    // The run and the session ride on every model call as headers, for the gateway's model.call record; nothing else does.
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe('X-Gf-Run: run-0001\nX-Gf-Session: sess-0001');
    for (const k of Object.keys(env).filter((x) => x !== 'PATH')) expect(reservedSecretName(k), k).toBe(true);
  });

  it('the direct route never sets a base URL or custom headers, whatever the ambient environment holds', () => {
    const env = sessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ run: 'run-0001', base: { PATH: '/bin', ANTHROPIC_CUSTOM_HEADERS: 'X-Other: 1', ANTHROPIC_BEDROCK_BASE_URL: GATEWAY } }));
    expect(env).not.toHaveProperty('ANTHROPIC_BEDROCK_BASE_URL');
    expect(env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(() => sessionEnv(spec({ secrets: ['ANTHROPIC_CUSTOM_HEADERS'] }), route, { ANTHROPIC_CUSTOM_HEADERS: 'x' }, undefined, host())).toThrow(/^secret\.reserved-name/);
  });

  it('a header value is encoded: an id cannot add a header line', () => {
    const env = sessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: gwTiers, session: 'sess/1', run: 'run-1\nX-Evil: 1' }));
    expect(env.ANTHROPIC_CUSTOM_HEADERS!.split('\n')).toEqual(['X-Gf-Run: run-1%0AX-Evil%3A%201', 'X-Gf-Session: sess%2F1']);
    // No run (a session the host opened outside a run): the session header only.
    expect(sessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: gwTiers })).ANTHROPIC_CUSTOM_HEADERS).toBe('X-Gf-Session: sess-0001');
  });

  it('a gateway route needs a profile ARN and a gateway URL, and every alias on the same route', () => {
    expect(() => sessionEnv(spec({ secrets: [] }), { mode: 'gateway', url: GATEWAY, model: 'claude-sonnet-5-5' }, {}, undefined, host({ tiers: gwTiers }))).toThrow(/^model\.not-a-profile/);
    for (const url of ['http://gf-models-abcde12345.gateway.bedrock-agentcore.us-east-1.amazonaws.com', `${GATEWAY}/inference`, 'https://gateway.example', `${GATEWAY}.example`]) {
      expect(() => sessionEnv(spec({ secrets: [] }), { mode: 'gateway', url, model: gwArn('sonnet') }, {}, undefined, host({ tiers: {} })), url).toThrow(/^model\.route-bad/);
    }
    // A direct alias under a gateway session, a gateway alias under a direct one, or two gateways: refused.
    expect(() => sessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: { ...gwTiers, haiku: tiers.haiku } }))).toThrow(/^model\.route-mixed/);
    expect(() => sessionEnv(spec({ secrets: [] }), route, {}, undefined, host({ tiers: { ...tiers, haiku: gwTiers.haiku } }))).toThrow(/^model\.route-mixed/);
    const other = { mode: 'gateway' as const, url: GATEWAY.replace('abcde12345', 'zzzzz99999'), model: gwArn('haiku') };
    expect(() => sessionEnv(spec({ secrets: [] }), gwRoute('sonnet'), {}, undefined, host({ tiers: { ...gwTiers, haiku: other } }))).toThrow(/^model\.route-mixed/);
  });

  it('refuses a model that is not a profile ARN', () => {
    expect(() => sessionEnv(spec({ secrets: [] }), { mode: 'direct', arn: 'claude-sonnet-5-5' }, {}, undefined, host())).toThrow(/^model\.not-a-profile/);
  });

  it('refuses a declared secret with no value, and one whose name the harness sets itself', () => {
    expect(() => sessionEnv(spec(), route, {}, undefined, host())).toThrow(/^secret\.missing: .*NPM_READ_TOKEN/);
    expect(() => sessionEnv(spec({ secrets: ['ANTHROPIC_MODEL'] }), route, { ANTHROPIC_MODEL: 'x' }, undefined, host())).toThrow(/^secret\.reserved-name/);
    expect(() => sessionEnv(spec({ secrets: ['AWS_SESSION_TOKEN'] }), route, { AWS_SESSION_TOKEN: 'x' }, undefined, host())).toThrow(/^secret\.reserved-name/);
  });

  it('reservedSecretName covers every variable sessionEnv sets, so a secret store can refuse them first', () => {
    const env = sessionEnv(spec({ secrets: [] }), route, {}, { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c' }, host({ base: {} }));
    for (const k of Object.keys(env)) expect(reservedSecretName(k), k).toBe(true);
    for (const k of ['ANTHROPIC_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_PROFILE', 'AWS_SESSION_TOKEN']) expect(reservedSecretName(k), k).toBe(true);
    expect(reservedSecretName('NPM_READ_TOKEN')).toBe(false);
  });

  it('refuses harness credentials from a managed secret (L-1)', () => {
    const s = spec({ secrets: [], harness: { type: 'claude-code', model: 'claude-sonnet-5-5', reasoningLevel: null, auth: { source: 'secret', secretName: 'KEY' } } });
    expect(() => sessionEnv(s, route, {}, undefined, host())).toThrow(/^harness\.auth-unsupported/);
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
