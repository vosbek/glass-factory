import { describe, expect, it } from 'vitest';
import { parseRuntimeMap, policyKey, runtimeArnFor, runtimeKey } from '../src/index.ts';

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

describe('parseRuntimeMap', () => {
  it('reads a JSON object of runtime key to ARN and refuses anything else', () => {
    expect(parseRuntimeMap('{"k":"arn:example:runtime/k"}')).toEqual({ k: 'arn:example:runtime/k' });
    for (const bad of ['', 'nope', 'null', '{}', '[]', '{"k":""}', '{"k":1}']) expect(() => parseRuntimeMap(bad), bad).toThrow(/^config\.bad-runtime-map: GF_RUNTIME_MAP/);
  });
});
