import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import { capLimits, loadConfig } from '../src/index.ts';

/** A stand-in for the aws package's parser (agent-host's library never imports aws): a JSON object of strings. */
const parseRuntimeMap = (text: string): Record<string, string> => {
  const v: unknown = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  })();
  if (v === null || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length === 0 || Object.values(v).some((x) => typeof x !== 'string')) {
    throw new Error('config.bad-runtime-map: GF_RUNTIME_MAP is not a runtime map');
  }
  return v as Record<string, string>;
};
const load = (env: Record<string, string | undefined>) => loadConfig(env, { parseRuntimeMap });

const RUNNER_ENV = {
  GF_PREFIX: 'gf', GF_ROLE: 'runner', AWS_REGION: 'region-1', GF_RUNS_TABLE: 'gf-runs', GF_LEDGER_TABLE: 'gf-ledger',
  GF_TREES_BUCKET: 'gf-trees', GF_SESSIONS_BUCKET: 'gf-sessions', GF_MODELS: 'claude-haiku-5-5,claude-sonnet-5-5',
  GF_MODEL_ROLE_ARN: 'arn:aws:iam::111122223333:role/gf-model-only',
};
const { GF_MODEL_ROLE_ARN: _runnerOnly, ...COMMON_ENV } = RUNNER_ENV;
const DRIVER_ENV = { ...COMMON_ENV, GF_ROLE: 'driver', GF_EVENTS_QUEUE_URL: 'queue-ref', GF_RUNTIME_MAP: JSON.stringify({ 'minimal-light-0a1b2c3d': 'runtime-ref-1' }) };

describe('loadConfig', () => {
  it('reads a runner and a driver from the variables CDK sets', () => {
    expect(load(RUNNER_ENV)).toEqual({
      prefix: 'gf', role: 'runner', region: 'region-1', runsTable: 'gf-runs', ledgerTable: 'gf-ledger', treesBucket: 'gf-trees',
      sessionsBucket: 'gf-sessions', eventsQueueUrl: null, runtimes: {}, workdir: '/work', caps: null, models: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
      modelRoleArn: 'arn:aws:iam::111122223333:role/gf-model-only',
    });
    expect(load({ ...RUNNER_ENV, GF_WORKDIR: '/srv/work' }).workdir).toBe('/srv/work');
    // The driver runs no session: it needs no model-only role.
    expect(load(DRIVER_ENV)).toMatchObject({ role: 'driver', eventsQueueUrl: 'queue-ref', runtimes: { 'minimal-light-0a1b2c3d': 'runtime-ref-1' }, modelRoleArn: null });
  });

  it('config refuses a missing variable by name', () => {
    for (const name of Object.keys(RUNNER_ENV)) {
      const env: Record<string, string | undefined> = { ...RUNNER_ENV, [name]: undefined };
      expect(() => load(env), name).toThrow(new RegExp(`^config\\.missing: ${name} is not set`));
      expect(() => load({ ...RUNNER_ENV, [name]: '  ' }), name).toThrow(new RegExp(`^config\\.missing: ${name} is not set`));
    }
    // Only the driver needs the events queue and the runtime map.
    for (const name of ['GF_EVENTS_QUEUE_URL', 'GF_RUNTIME_MAP']) {
      expect(() => load({ ...DRIVER_ENV, [name]: undefined }), name).toThrow(new RegExp(`^config\\.missing: ${name} is not set`));
    }
  });

  it('refuses an unknown role and a runtime map that is not a JSON object of strings', () => {
    expect(() => load({ ...RUNNER_ENV, GF_ROLE: 'boss' })).toThrow(/^config\.bad-role: GF_ROLE is "boss"/);
    for (const map of ['nope', '[]', '{"a":1}', 'null', '{}']) {
      expect(() => load({ ...DRIVER_ENV, GF_RUNTIME_MAP: map }), map).toThrow(/^config\.bad-runtime-map: GF_RUNTIME_MAP/);
    }
  });

  it('GF_MODELS: the logical models the deployment provisions, comma-separated; anything else is refused', () => {
    expect(load({ ...RUNNER_ENV, GF_MODELS: ' claude-opus-5-5 , claude-haiku-5-5' }).models).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
    for (const v of ['Claude-Haiku', 'claude-haiku-5-5,,x', 'a b', 'arn:aws:bedrock']) {
      expect(() => load({ ...RUNNER_ENV, GF_MODELS: v }), v).toThrow(/^config\.bad-models: GF_MODELS/);
    }
  });

  it('GF_CAPS: the deployment caps, each a positive number no higher than its D-1 default; absent means none', () => {
    const caps = { runUsd: 5, dayUsd: 50, totalUsd: 200 };
    expect(load({ ...RUNNER_ENV, GF_CAPS: JSON.stringify(caps) }).caps).toEqual(caps);
    expect(load({ ...DRIVER_ENV, GF_CAPS: JSON.stringify(caps) }).caps).toEqual(caps);
    expect(load(RUNNER_ENV).caps).toBeNull();
    const bad = ['nope', '[]', '{}', JSON.stringify({ ...caps, runUsd: 0 }), JSON.stringify({ ...caps, dayUsd: 'x' }), JSON.stringify({ ...caps, extra: 1 }),
      JSON.stringify({ ...caps, totalUsd: DEFAULT_LIMITS.totalUsd + 1 }), JSON.stringify({ runUsd: 1, dayUsd: 1 })];
    for (const v of bad) expect(() => load({ ...RUNNER_ENV, GF_CAPS: v }), v).toThrow(/^config\.bad-caps: GF_CAPS/);
  });

  it('capLimits lowers a run limit to the deployment cap, never raises one, and leaves the other limits alone', () => {
    const tree = { ...DEFAULT_LIMITS, runUsd: 3 };
    expect(capLimits(tree, { runUsd: 5, dayUsd: 50, totalUsd: 200 })).toEqual({ ...DEFAULT_LIMITS, runUsd: 3, dayUsd: 50, totalUsd: 200 });
    expect(capLimits(tree, null)).toEqual(tree);
    expect(capLimits(DEFAULT_LIMITS, { runUsd: 20, dayUsd: 100, totalUsd: 500 })).toEqual(DEFAULT_LIMITS);
  });
});
