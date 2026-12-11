import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../gf.ts';
import '../commands.ts';
import { formatFinding } from './commands.ts';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'conformance', 'fixtures');

afterEach(() => vi.restoreAllMocks());

/** Run gf with stdout captured. */
async function gf(...argv: string[]): Promise<{ code: number; out: string }> {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await main(argv);
  return { code, out: out.mock.calls.map((c) => String(c[0])).join('') };
}

describe('gf check-tree', () => {
  it('exits 0 for passing trees', async () => {
    const r = await gf('check-tree', path.join(FIXTURES, 'pass', 'tiny'), path.join(FIXTURES, 'pass', 'gate'));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/tiny: ok \(0 errors, 0 warnings\)/);
  });

  it('prints each finding and exits 1 when any tree is not ok', async () => {
    const r = await gf('check-tree', path.join(FIXTURES, 'pass', 'tiny'), path.join(FIXTURES, 'fail', 'blueprint.edge-target'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('error blueprint.edge-target factory.yaml[blueprint.stages.draft.to[0]]: stage "reserach" in blueprint.stages.draft.to[0] does not exist in this scope (SPEC.md §5.3)\n');
    expect(r.out).toMatch(/blueprint\.edge-target: not ok/);
  });

  it('runs the runtime rules with the default vocabulary', async () => {
    const r = await gf('check-tree', path.join(FIXTURES, 'fail', 'runtime.harness-unsupported'));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^error runtime\.harness-unsupported factory\.yaml\[workerDefaults\]: .*\(runtime\)$/m);
  });

  it('reports a directory without factory.yaml and exits 1', async () => {
    const r = await gf('check-tree', FIXTURES);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/no factory\.yaml/);
  });

  it('with no directory prints usage and exits 2', async () => {
    expect((await gf('check-tree')).code).toBe(2);
  });

  it('formats a finding without a path', () => {
    expect(formatFinding({ rule: 'r', file: 'f', message: 'm', spec: 's', level: 'warning' })).toBe('warning r f: m (s)');
  });
});
