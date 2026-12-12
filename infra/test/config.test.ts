import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { loadDeployConfig } from '../lib/config.ts';
import { EXAMPLE, INFRA } from './support.ts';

const example = (): Record<string, unknown> => JSON.parse(readFileSync(EXAMPLE, 'utf8')) as Record<string, unknown>;

/** Writes a config next to a fresh folder and loads it. */
function load(raw: unknown): ReturnType<typeof loadDeployConfig> {
  const file = join(mkdtempSync(join(tmpdir(), 'gf-config-')), 'deploy.config.json');
  writeFileSync(file, JSON.stringify(raw));
  return loadDeployConfig(file);
}

describe('deploy config', () => {
  it('the example loads: its trees folder resolves from the config file, and it lists Haiku, Sonnet and Opus 5.5 only (L-16)', () => {
    const c = loadDeployConfig(EXAMPLE);
    expect(c.prefix).toBe('gf');
    expect(c.trees.dir).toBe(resolve(INFRA, '../tools/infra/fixtures'));
    expect(c.trees.names).toEqual(['minimal']);
    expect(Object.keys(c.models).sort()).toEqual(['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(c.modelRoute).toBe('direct');
  });

  it('config refuses a cap above the D-1 default, naming the field', () => {
    for (const field of ['runUsd', 'dayUsd', 'totalUsd'] as const) {
      const raw = example();
      raw.caps = { ...(raw.caps as object), [field]: DEFAULT_LIMITS[field] + 1 };
      expect(() => load(raw)).toThrow(new RegExp(`caps\\.${field}.*${DEFAULT_LIMITS[field]}`));
    }
    const raw = example();
    raw.caps = { ...(raw.caps as object), runUsd: DEFAULT_LIMITS.runUsd };
    expect(load(raw).caps.runUsd).toBe(DEFAULT_LIMITS.runUsd);
  });

  it('a missing, unknown or malformed field is refused by name', () => {
    const missing = example();
    delete (missing.budget as Record<string, unknown>).email;
    expect(() => load(missing)).toThrow(/budget\.email/);
    const extra = { ...example(), color: 'blue' };
    expect(() => load(extra)).toThrow(/color/);
    expect(() => load({ ...example(), prefix: 'Bad_Prefix' })).toThrow(/prefix/);
    expect(() => load({ ...example(), caps: { runUsd: -1, dayUsd: 1, totalUsd: 1 } })).toThrow(/caps\.runUsd/);
    expect(() => load({ ...example(), trees: { dir: 'x', names: [] } })).toThrow(/trees\.names/);
  });

  it("modelRoute accepts only 'direct' until the gateway route exists", () => {
    expect(() => load({ ...example(), modelRoute: 'gateway' })).toThrow(/modelRoute/);
  });

  it('a model no deployment provisions is refused, naming L-16; a model needs a copyFrom', () => {
    const fable = example();
    fable.models = { ...(fable.models as object), 'claude-fable-5-2': { copyFrom: (fable.models as Record<string, { copyFrom: string }>)['claude-haiku-5-5']!.copyFrom.replace('haiku-5-5', 'fable-5-2') } };
    expect(() => load(fable)).toThrow(/models\.claude-fable-5-2.*L-16/);
    expect(() => load({ ...example(), models: { 'claude-haiku-5-5': {} } })).toThrow(/models\.claude-haiku-5-5\.copyFrom/);
    expect(() => load({ ...example(), models: {} })).toThrow(/models/);
  });

  it('network.azIds is optional: two distinct zone ids when given', () => {
    expect(load({ ...example(), network: { azIds: ['use1-az1', 'use1-az4'] } }).network?.azIds).toEqual(['use1-az1', 'use1-az4']);
    expect(load(example()).network).toBeUndefined();
    expect(() => load({ ...example(), network: { azIds: ['us-east-1a', 'us-east-1b'] } })).toThrow(/network\.azIds/);
    expect(() => load({ ...example(), network: { azIds: ['use1-az1'] } })).toThrow(/network\.azIds/);
    expect(() => load({ ...example(), network: { azIds: ['use1-az1', 'use1-az1'] } })).toThrow(/network\.azIds/);
  });

  it('limits.gateWaitDays is optional, 7 days (D-1) by default, and never above it', () => {
    expect(load(example()).limits).toEqual({ gateWaitDays: DEFAULT_LIMITS.gateWaitDays });
    expect(load({ ...example(), limits: { gateWaitDays: 2 } }).limits.gateWaitDays).toBe(2);
    expect(() => load({ ...example(), limits: { gateWaitDays: DEFAULT_LIMITS.gateWaitDays + 1 } })).toThrow(/limits\.gateWaitDays.*D-1/);
    expect(() => load({ ...example(), limits: { gateWaitDays: 0 } })).toThrow(/limits\.gateWaitDays/);
    expect(() => load({ ...example(), limits: { maxTurns: 3 } })).toThrow(/limits\.maxTurns/);
  });

  it('a file that is not JSON is refused with its path', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'gf-config-')), 'deploy.config.json');
    writeFileSync(file, '{ not json');
    expect(() => loadDeployConfig(file)).toThrow(/deploy\.config\.json/);
  });
});
