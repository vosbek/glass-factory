import { describe, expect, it } from 'vitest';
import { loadConfig, policyKey, runtimeArnFor, runtimeKey } from '../src/index.ts';

const RUNNER_ENV = {
  GF_PREFIX: 'gf', GF_ROLE: 'runner', AWS_REGION: 'region-1', GF_RUNS_TABLE: 'gf-runs', GF_LEDGER_TABLE: 'gf-ledger',
  GF_TREES_BUCKET: 'gf-trees', GF_SESSIONS_BUCKET: 'gf-sessions',
};
const DRIVER_ENV = { ...RUNNER_ENV, GF_ROLE: 'driver', GF_EVENTS_QUEUE_URL: 'queue-ref', GF_RUNTIME_MAP: JSON.stringify({ 'minimal-light-0a1b2c3d': 'runtime-ref-1' }) };

describe('loadConfig', () => {
  it('reads a runner and a driver from the variables CDK sets', () => {
    expect(loadConfig(RUNNER_ENV)).toEqual({
      prefix: 'gf', role: 'runner', region: 'region-1', runsTable: 'gf-runs', ledgerTable: 'gf-ledger', treesBucket: 'gf-trees',
      sessionsBucket: 'gf-sessions', eventsQueueUrl: null, runtimes: {}, workdir: '/work',
    });
    expect(loadConfig({ ...RUNNER_ENV, GF_WORKDIR: '/srv/work' }).workdir).toBe('/srv/work');
    expect(loadConfig(DRIVER_ENV)).toMatchObject({ role: 'driver', eventsQueueUrl: 'queue-ref', runtimes: { 'minimal-light-0a1b2c3d': 'runtime-ref-1' } });
  });

  it('config refuses a missing variable by name', () => {
    for (const name of Object.keys(RUNNER_ENV)) {
      const env: Record<string, string | undefined> = { ...RUNNER_ENV, [name]: undefined };
      expect(() => loadConfig(env), name).toThrow(new RegExp(`^config\\.missing: ${name} is not set`));
      expect(() => loadConfig({ ...RUNNER_ENV, [name]: '  ' }), name).toThrow(new RegExp(`^config\\.missing: ${name} is not set`));
    }
    // Only the driver needs the events queue and the runtime map.
    for (const name of ['GF_EVENTS_QUEUE_URL', 'GF_RUNTIME_MAP']) {
      expect(() => loadConfig({ ...DRIVER_ENV, [name]: undefined }), name).toThrow(new RegExp(`^config\\.missing: ${name} is not set`));
    }
  });

  it('refuses an unknown role and a runtime map that is not a JSON object of strings', () => {
    expect(() => loadConfig({ ...RUNNER_ENV, GF_ROLE: 'boss' })).toThrow(/^config\.bad-role: GF_ROLE is "boss"/);
    for (const map of ['nope', '[]', '{"a":1}', 'null', '{}']) {
      expect(() => loadConfig({ ...DRIVER_ENV, GF_RUNTIME_MAP: map }), map).toThrow(/^config\.bad-runtime-map: GF_RUNTIME_MAP/);
    }
  });
});

describe('runtime keys', () => {
  it('names a runtime by tree, runner and an 8-hex key of its network policy; x- keys and key order do not count', () => {
    expect(policyKey(null)).toMatch(/^[0-9a-f]{8}$/);
    expect(policyKey({})).not.toBe(policyKey(null));
    expect(policyKey({ allowedHosts: ['a.example'], deniedHosts: [] })).toBe(policyKey({ deniedHosts: [], allowedHosts: ['a.example'], 'x-note': 'n' }));
    expect(policyKey({ allowedHosts: ['a.example'] })).not.toBe(policyKey({ allowedHosts: ['A.example'] }));
    expect(runtimeKey('minimal', 'light', {})).toBe(`minimal-light-${policyKey({})}`);
    expect(runtimeKey('minimal', null, null)).toBe(`minimal-default-${policyKey(null)}`);
  });

  it('finds the runtime of a session, and refuses one that is not deployed as run.infra-stale', () => {
    const key = runtimeKey('minimal', 'light', {});
    const runtimes = { [key]: 'runtime-ref-1' };
    expect(runtimeArnFor(runtimes, 'minimal', { worker: 'w', runner: 'light', networkPolicy: {} })).toBe('runtime-ref-1');
    expect(() => runtimeArnFor(runtimes, 'minimal', { worker: 'w', runner: 'heavy', networkPolicy: {} }))
      .toThrow(new RegExp(`^run\\.infra-stale: worker "w" needs runtime "minimal-heavy-${policyKey({})}"`));
  });
});
