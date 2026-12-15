import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { missing, TREES_ENV, treeIn } from './trees-checkout.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** An invented workspace: a repo root, with whichever tree directories are named. */
function workspace(...trees: string[]): string {
  const ws = mkdtempSync(path.join(tmpdir(), 'gf-trees-'));
  dirs.push(ws);
  const root = path.join(ws, 'glass-factory');
  mkdirSync(root);
  for (const t of trees) mkdirSync(path.join(ws, t), { recursive: true });
  return root;
}

describe('treeIn', () => {
  it('without GF_TREES_DIR, finds ./trees first, then ../glass-factory-trees, and a missing tree may be skipped', () => {
    let root = workspace('glass-factory/trees/widget', 'glass-factory-trees/widget');
    expect(treeIn(root, 'widget', {})).toMatchObject({ dir: path.join(root, 'trees', 'widget'), required: false });
    root = workspace('glass-factory-trees/widget');
    expect(treeIn(root, 'widget', {})).toMatchObject({ dir: path.resolve(root, '..', 'glass-factory-trees', 'widget'), required: false });
    root = workspace();
    const none = treeIn(root, 'widget', {});
    expect(none).toMatchObject({ dir: undefined, required: false });
    expect(missing('widget', none)).not.toContain(TREES_ENV);
  });

  it('with GF_TREES_DIR (relative to the repo, as CI sets it), looks only there, and a missing tree must fail', () => {
    const root = workspace('glass-factory/trees/widget', 'glass-factory-trees/other');
    expect(treeIn(root, 'widget', { [TREES_ENV]: 'trees' })).toEqual({ dir: path.join(root, 'trees', 'widget'), required: true, looked: [path.join(root, 'trees', 'widget')] });
    const absent = treeIn(root, 'other', { [TREES_ENV]: 'trees' });
    expect(absent).toMatchObject({ dir: undefined, required: true });
    expect(missing('other', absent)).toBe(`other is not checked out (looked in ${path.join(root, 'trees', 'other')}), and GF_TREES_DIR is set, so it must be`);
    // an absolute path, and a blank value, which counts as unset
    expect(treeIn(root, 'other', { [TREES_ENV]: path.resolve(root, '..', 'glass-factory-trees') }).dir).toBe(path.resolve(root, '..', 'glass-factory-trees', 'other'));
    expect(treeIn(root, 'widget', { [TREES_ENV]: '  ' }).required).toBe(false);
  });
});

describe('CI runs the tests against the trees', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
  const ci = parse(readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')) as { env?: object; jobs: Record<string, { env?: object; steps: Step[] }> };
  const job = ci.jobs.conformance!;

  it('after the trees checkout, with GF_TREES_DIR set to it; npm test before it, without', () => {
    const steps = job.steps;
    const checkout = steps.findIndex((s) => s.uses?.startsWith('actions/checkout@') && s.with?.repository === 'vosbek/glass-factory-trees');
    const unit = steps.findIndex((s) => s.run === 'npm test');
    const drift = steps.findIndex((s) => s.env?.[TREES_ENV] !== undefined);
    expect(unit).toBeGreaterThanOrEqual(0);
    expect(checkout).toBeGreaterThan(unit);
    expect(drift).toBeGreaterThan(checkout);
    expect(steps[drift]!.env![TREES_ENV]).toBe(steps[checkout]!.with!.path);
    for (const file of ['tools/surface/pocket-city-drift.test.ts', 'tools/run/commands.test.ts']) expect(steps[drift]!.run).toContain(file);
    // set on that step only: npm test must still pass before the trees are there
    expect(steps.filter((s) => s.env?.[TREES_ENV] !== undefined)).toHaveLength(1);
    expect(Object.keys(ci.env ?? {})).not.toContain(TREES_ENV);
    expect(Object.keys(job.env ?? {})).not.toContain(TREES_ENV);
  });
});
