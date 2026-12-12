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

  it('refuses a gateway route until Task 13 adds it', () => {
    const gw: ModelRoute = { mode: 'gateway', url: 'https://gateway.invalid/inference', model: 'claude-sonnet-5-5' };
    expect(() => sessionEnv(spec(), gw, { NPM_READ_TOKEN: 'x' }, undefined, host())).toThrow(/^model\.route-unsupported/);
    expect(() => sessionEnv(spec(), route, { NPM_READ_TOKEN: 'x' }, undefined, host({ tiers: { haiku: gw } }))).toThrow(/^model\.route-unsupported/);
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
