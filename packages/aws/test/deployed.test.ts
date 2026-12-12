import { describe, expect, it } from 'vitest';
import { deployedParameter, parseDeployed } from '../src/index.ts';

describe('the deployed list (M-2)', () => {
  it('parses what a deployment provisions; refuses anything else by name', () => {
    const d = { runtimes: ['t-light-0a1b2c3d'], models: ['claude-haiku-5-5'], webhooks: ['t/alerts'], schedules: ['t/nightly'] };
    expect(parseDeployed(JSON.stringify(d))).toEqual(d);
    for (const bad of ['nope', '[]', '{}', JSON.stringify({ ...d, models: 'x' }), JSON.stringify({ ...d, webhooks: [1] })]) {
      expect(() => parseDeployed(bad), bad).toThrow(/^config\.bad-deployed: /);
    }
    expect(deployedParameter('gf')).toBe('/gf/deployed');
  });
});
