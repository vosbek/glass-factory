// M-3: a gf-out/ swapped for another directory while the host lists it is refused whole. The swap is made inside the
// host's own readdir call (node:fs/promises is wrapped for this file only), the narrowest window there is.
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventInput, RunFiles } from '@glass-factory/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';

const swap: { during: null | (() => Promise<void>) } = { during: null };

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readdir: (async (...args: Parameters<typeof real.readdir>) => {
      const out = await (real.readdir as (...a: unknown[]) => Promise<unknown>)(...args);
      const during = swap.during;
      swap.during = null;
      if (during !== null) await during();
      return out;
    }) as typeof real.readdir,
  };
});

const { collectRunFiles, GF_OUT } = await import('../src/index.ts');

const dirs: string[] = [];
afterEach(async () => {
  swap.during = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

describe('a gf-out/ swapped during the listing (M-3)', () => {
  it('is refused whole as not-regular, and nothing listed in it is read or put', async () => {
    const wd = await mkdtemp(join(tmpdir(), 'gf-swap-'));
    dirs.push(wd);
    await mkdir(join(wd, GF_OUT));
    await writeFile(join(wd, GF_OUT, 'city.png'), png);
    swap.during = async () => {
      await rename(join(wd, GF_OUT), join(wd, 'old-out'));
      await mkdir(join(wd, GF_OUT));
      await writeFile(join(wd, GF_OUT, 'city.png'), png);
    };
    const puts: string[] = [];
    const files: RunFiles = {
      put: async (name) => void puts.push(name), get: async () => null, list: async () => [], delete: async () => undefined,
    };
    const events: EventInput[] = [];
    await collectRunFiles(wd, new Set(), files, (e) => events.push(e), { worker: 'cartographer', uid: null });
    expect(events.map((e) => [e.kind, e.payload])).toEqual([['file.refused', { name: GF_OUT, reason: 'not-regular', worker: 'cartographer' }]]);
    expect(puts).toEqual([]);
  });
});
