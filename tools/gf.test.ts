import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, register } from './gf.ts';

afterEach(() => vi.restoreAllMocks());

describe('gf', () => {
  it('unknown command exits 2 and says so on stderr', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['nope'])).toBe(2);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('unknown command: nope');
  });

  it('help exits 0 and lists registered commands', async () => {
    register('demo-cmd', async () => 0);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['help'])).toBe(0);
    expect(out.mock.calls.map((c) => String(c[0])).join('')).toContain('demo-cmd');
  });

  it('dispatches registered commands with args and returns their exit code', async () => {
    let seen: string[] = [];
    register('echo-args', async (a) => { seen = a; return 7; });
    expect(await main(['echo-args', 'x', 'y'])).toBe(7);
    expect(seen).toEqual(['x', 'y']);
  });
});

describe('register', () => {
  it('throws on a duplicate name', () => {
    register('dup-cmd', async () => 0);
    expect(() => register('dup-cmd', async () => 0)).toThrow(/already registered/);
  });
});
