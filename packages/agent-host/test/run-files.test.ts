import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, Ledger, MemoryLedgerStore, RUN_FILE_MAX_BYTES, RUN_FILE_MAX_COUNT, sessionSpecFor } from '@glass-factory/runtime';
import type { EventInput, RunFiles, StepRequest } from '@glass-factory/runtime';
import { loadTree } from '@glass-factory/tree';
import { afterEach, describe, expect, it } from 'vitest';
import { collectRunFile, collectRunFiles, GF_IN, GF_OUT, GF_OUT_MAX_ENTRIES, localAgentFs, placeRunFiles, ScriptedSessionDriver, setprivAgentFs, WorkerHost } from '../src/index.ts';
import type { SessionDriver } from '../src/index.ts';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Bytes a PNG reader would take for one: the signature, then filler. */
const png = (n = 64, fill = 1): Buffer => Buffer.concat([PNG_SIG, Buffer.alloc(Math.max(0, n - PNG_SIG.length), fill)]);
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

const dirs: string[] = [];
const temp = async (p = 'gf-files-'): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** One run's files in memory, recording each put. */
interface Faults {
  /** A put of this name fails, as S3 would. */
  failPut?: string;
  /** A get of this name fails. */
  failGet?: string;
  /** Every listing fails. */
  failList?: boolean;
  /** Names another session puts at the same moment: a listing after any put sees them too (M-5). */
  racers?: string[];
}

/** One run's files in memory, recording each put, delete and listing. */
function memoryFiles(initial: Record<string, { bytes: Buffer; contentType: string }> = {}, faults: Faults = {}) {
  const files = new Map(Object.entries(initial));
  const puts: string[] = [];
  const deletes: string[] = [];
  let lists = 0;
  let racing = false;
  const store: RunFiles = {
    async put(name, bytes, contentType) {
      if (name === faults.failPut) throw Object.assign(new Error('Service Unavailable'), { name: 'ServiceUnavailable' });
      puts.push(name);
      files.set(name, { bytes: Buffer.from(bytes), contentType });
      racing = true;
    },
    async get(name) {
      if (name === faults.failGet) throw Object.assign(new Error('Slow Down'), { name: 'SlowDown' });
      return files.get(name) ?? null;
    },
    async list() {
      lists += 1;
      if (faults.failList) throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      return [...new Set([...files.keys(), ...(racing ? faults.racers ?? [] : [])])].sort();
    },
    async delete(name) {
      deletes.push(name);
      files.delete(name);
    },
  };
  return { store, puts, deletes, files, lists: () => lists };
}

/** A session working dir with a `gf-out/` made by `fill`. */
async function workdir(fill: (out: string) => Promise<void>): Promise<string> {
  const wd = await temp();
  await mkdir(join(wd, GF_OUT));
  await fill(join(wd, GF_OUT));
  return wd;
}

async function collect(wd: string, store: RunFiles, published = new Set<string>()) {
  const events: EventInput[] = [];
  await collectRunFiles(wd, published, store, (e) => events.push(e), { worker: 'cartographer', uid: null });
  return events;
}

const refusals = (es: EventInput[]) => es.filter((e) => e.kind === 'file.refused').map((e) => e.payload as { name: string; reason: string; worker: string });

describe('collectRunFiles (D-31): what a session wrote to gf-out/', () => {
  it('a valid city.png is put once, with one file.published carrying its sha256; collecting again uploads nothing', async () => {
    const body = png(2048);
    const wd = await workdir((out) => writeFile(join(out, 'city.png'), body));
    const { store, puts, files } = memoryFiles();
    const published = new Set<string>();
    const first = await collect(wd, store, published);
    expect(puts).toEqual(['city.png']);
    expect(files.get('city.png')).toEqual({ bytes: body, contentType: 'image/png' });
    expect(first).toEqual([{
      kind: 'file.published', source: 'runtime', component: 'agent-host', spec: ['DEVIATIONS.md D-31'], worker: 'cartographer',
      payload: { name: 'city.png', contentType: 'image/png', bytes: 2048, sha256: sha(body), stage: null, worker: 'cartographer' },
    }]);
    expect(await collect(wd, store, published)).toEqual([]);
    expect(puts).toEqual(['city.png']);
  });

  it('a redrawn file (new bytes, same name) is published again; html goes out as text/html', async () => {
    const wd = await workdir(async (out) => {
      await writeFile(join(out, 'city.png'), png(100, 1));
      await writeFile(join(out, 'city.html'), '<!doctype html><p>OpenStreetMap contributors</p>');
    });
    const { store, puts, files } = memoryFiles();
    const published = new Set<string>();
    await collect(wd, store, published);
    expect(puts).toEqual(['city.html', 'city.png']);
    expect(files.get('city.html')!.contentType).toBe('text/html; charset=utf-8');
    await writeFile(join(wd, GF_OUT, 'city.png'), png(100, 2));
    const again = await collect(wd, store, published);
    expect(puts).toEqual(['city.html', 'city.png', 'city.png']);
    expect(again.map((e) => [e.kind, e.payload!.name])).toEqual([['file.published', 'city.png']]);
  });

  it('a reopened session (a new seen set) whose gf-out/ holds an unchanged published file puts nothing and says nothing (M-4)', async () => {
    const body = png(2048);
    const wd = await workdir((out) => writeFile(join(out, 'city.png'), body));
    const { store, puts } = memoryFiles({ 'city.png': { bytes: body, contentType: 'image/png' } });
    // The same name with the same sha256 is not a new version: no second file.published, so no second picture card.
    expect(await collect(wd, store, new Set())).toEqual([]);
    expect(puts).toEqual([]);
    // Then a redraw in that session (new bytes) is published as before.
    const seen = new Set<string>();
    await collect(wd, store, seen);
    await writeFile(join(wd, GF_OUT, 'city.png'), png(2048, 2));
    expect((await collect(wd, store, seen)).map((e) => [e.kind, e.payload!.name])).toEqual([['file.published', 'city.png']]);
    expect(puts).toEqual(['city.png']);
  });

  it('a reopened session whose stored copy cannot be read says store and tries again after the next step (M-4)', async () => {
    const body = png(2048);
    const wd = await workdir((out) => writeFile(join(out, 'city.png'), body));
    const { store, puts } = memoryFiles({ 'city.png': { bytes: body, contentType: 'image/png' } }, { failGet: 'city.png' });
    expect(refusals(await collect(wd, store, new Set()))).toEqual([{ name: 'city.png', reason: 'store', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
  });

  it('no gf-out/ at all: nothing is put and nothing is said', async () => {
    const { store, puts } = memoryFiles();
    expect(await collect(await temp(), store)).toEqual([]);
    expect(puts).toEqual([]);
  });

  // Review Focus 4: each case gives one file.refused and no put.
  for (const name of ['X.PNG', '.png', 'city.jpg', 'a']) {
    it(`a file named "${name}" is refused by name, never uploaded`, async () => {
      const wd = await workdir(async (out) => {
        if (name === 'a') {
          await mkdir(join(out, 'a'));
          await writeFile(join(out, 'a', 'b.png'), png());
        } else await writeFile(join(out, name), png());
      });
      const { store, puts } = memoryFiles();
      const events = await collect(wd, store);
      expect(refusals(events)).toEqual([{ name, reason: 'name', worker: 'cartographer' }]);
      expect(events).toHaveLength(1);
      expect(puts).toEqual([]);
    });
  }

  for (const name of ['../x.png', 'a/b.png', 'x/../../x.png', '']) {
    it(`a name with a path in it ("${name}") is refused before any path is made from it`, async () => {
      const wd = await temp();
      // gf-out/../x.png would exist: the check never reaches the filesystem.
      await mkdir(join(wd, GF_OUT, 'a'), { recursive: true });
      await writeFile(join(wd, 'x.png'), png());
      await writeFile(join(wd, GF_OUT, 'a', 'b.png'), png());
      const { store, puts } = memoryFiles();
      const events: EventInput[] = [];
      await collectRunFile(wd, name, new Set(), store, (e) => events.push(e), { worker: 'cartographer', uid: null });
      expect(refusals(events)).toEqual([{ name, reason: 'name', worker: 'cartographer' }]);
      expect(puts).toEqual([]);
    });
  }

  it('a file one byte over 4 MiB is refused for size; one of exactly 4 MiB is published (ruling T2-2)', async () => {
    const wd = await workdir(async (out) => {
      await writeFile(join(out, 'big.png'), png(RUN_FILE_MAX_BYTES + 1));
      await writeFile(join(out, 'edge.png'), png(RUN_FILE_MAX_BYTES));
    });
    const { store, puts } = memoryFiles();
    const events = await collect(wd, store);
    expect(RUN_FILE_MAX_BYTES).toBe(4_194_304);
    expect(refusals(events)).toEqual([{ name: 'big.png', reason: 'size', worker: 'cartographer' }]);
    expect(puts).toEqual(['edge.png']);
  });

  it('a .png that is not a PNG is refused for its type', async () => {
    const wd = await workdir((out) => writeFile(join(out, 'city.png'), '<script>alert(1)</script>'));
    const { store, puts } = memoryFiles();
    expect(refusals(await collect(wd, store))).toEqual([{ name: 'city.png', reason: 'type', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
  });

  it('a 9th file of the run is refused for count; a file the run already holds is not counted again', async () => {
    const held = Object.fromEntries(Array.from({ length: RUN_FILE_MAX_COUNT }, (_, i) => [`f${i}.png`, { bytes: png(), contentType: 'image/png' }]));
    const wd = await workdir(async (out) => {
      await writeFile(join(out, 'ninth.png'), png());
      await writeFile(join(out, 'f0.png'), png(80, 7));
    });
    const { store, puts } = memoryFiles(held);
    const events = await collect(wd, store);
    expect(RUN_FILE_MAX_COUNT).toBe(8);
    expect(refusals(events)).toEqual([{ name: 'ninth.png', reason: 'count', worker: 'cartographer' }]);
    expect(puts).toEqual(['f0.png']);
  });

  it('a directory named x.png is refused as not-regular (on every platform)', async () => {
    const wd = await workdir((out) => mkdir(join(out, 'x.png')));
    const { store, puts } = memoryFiles();
    const events = await collect(wd, store);
    expect(refusals(events)).toEqual([{ name: 'x.png', reason: 'not-regular', worker: 'cartographer' }]);
    expect(events).toHaveLength(1);
    expect(puts).toEqual([]);
  });

  it('40 entries: only the first 32 by name are handled, with one gf-out count refusal; the run is listed once, then once per new file', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}.png`);
    const wd = await workdir(async (out) => {
      for (const n of names) await writeFile(join(out, n), png());
    });
    const { store, puts, lists } = memoryFiles();
    const seen = new Set<string>();
    const events = await collect(wd, store, seen);
    expect(GF_OUT_MAX_ENTRIES).toBe(32);
    expect(puts).toEqual(names.slice(0, 8));
    const refused = refusals(events);
    expect(refused.filter((r) => r.name === GF_OUT)).toEqual([{ name: GF_OUT, reason: 'count', worker: 'cartographer' }]);
    expect(refused.filter((r) => r.name !== GF_OUT).map((r) => r.name)).toEqual(names.slice(8, 32));
    expect(refused.filter((r) => r.name !== GF_OUT).every((r) => r.reason === 'count')).toBe(true);
    // Once for the pass, and one recount after each of the 8 new puts (M-5); never once per entry.
    expect(lists()).toBe(1 + 8);
    // Nothing new on the next step: the summary and each refusal are said once.
    expect(await collect(wd, store, seen)).toEqual([]);
  });

  it('a run already holding 8 files: a new file is refused for count before its bytes are read (an oversize one is not called size)', async () => {
    const held = Object.fromEntries(Array.from({ length: RUN_FILE_MAX_COUNT }, (_, i) => [`h${i}.png`, { bytes: png(), contentType: 'image/png' }]));
    const wd = await workdir(async (out) => {
      await writeFile(join(out, 'huge.png'), png(RUN_FILE_MAX_BYTES + 10));
      for (let i = 0; i < 39; i++) await writeFile(join(out, `n${String(i).padStart(2, '0')}.png`), png());
    });
    const { store, puts, lists } = memoryFiles(held);
    const events = await collect(wd, store);
    const refused = refusals(events);
    expect(refused.find((r) => r.name === 'huge.png')).toEqual({ name: 'huge.png', reason: 'count', worker: 'cartographer' });
    expect(refused.filter((r) => r.name !== GF_OUT)).toHaveLength(32);
    expect(refused.filter((r) => r.name === GF_OUT)).toEqual([{ name: GF_OUT, reason: 'count', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
    expect(lists()).toBe(1);
  });

  it('a new bad name on a later step is refused once; the earlier one is not said again', async () => {
    const wd = await workdir((out) => writeFile(join(out, 'X.PNG'), png()));
    const { store } = memoryFiles();
    const seen = new Set<string>();
    expect(refusals(await collect(wd, store, seen)).map((r) => r.name)).toEqual(['X.PNG']);
    await writeFile(join(wd, GF_OUT, 'Y.PNG'), png());
    expect(refusals(await collect(wd, store, seen)).map((r) => r.name)).toEqual(['Y.PNG']);
    expect(await collect(wd, store, seen)).toEqual([]);
  });

  it('a store error on a put refuses that file with reason store and goes on; it is tried again on the next step (M-4)', async () => {
    const wd = await workdir(async (out) => {
      await writeFile(join(out, 'a.png'), png());
      await writeFile(join(out, 'b.png'), png());
    });
    const faults: Faults = { failPut: 'a.png' };
    const { store, puts } = memoryFiles({}, faults);
    const seen = new Set<string>();
    const events = await collect(wd, store, seen);
    expect(events.map((e) => [e.kind, e.payload!.name, e.payload!.reason])).toEqual([['file.refused', 'a.png', 'store'], ['file.published', 'b.png', undefined]]);
    expect(puts).toEqual(['b.png']);
    delete faults.failPut;
    expect((await collect(wd, store, seen)).map((e) => [e.kind, e.payload!.name])).toEqual([['file.published', 'a.png']]);
  });

  it('a store error listing the run refuses the pass with reason store, and nothing is read or put (M-4)', async () => {
    const wd = await workdir((out) => writeFile(join(out, 'a.png'), png()));
    const { store, puts } = memoryFiles({}, { failList: true });
    expect(refusals(await collect(wd, store))).toEqual([{ name: GF_OUT, reason: 'store', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
  });

  it('a 9th file put at the same moment as another session\'s: the recount finds 9, the file is deleted and refused for count (M-5)', async () => {
    const held = Object.fromEntries(Array.from({ length: RUN_FILE_MAX_COUNT - 1 }, (_, i) => [`h${i}.png`, { bytes: png(), contentType: 'image/png' }]));
    const wd = await workdir((out) => writeFile(join(out, 'mine.png'), png()));
    const { store, puts, deletes, files } = memoryFiles(held, { racers: ['theirs.png'] });
    const events = await collect(wd, store);
    expect(puts).toEqual(['mine.png']);
    expect(deletes).toEqual(['mine.png']);
    expect(files.has('mine.png')).toBe(false);
    expect(events.map((e) => [e.kind, e.payload!.name, e.payload!.reason])).toEqual([['file.refused', 'mine.png', 'count']]);
  });

  it('a redraw in a full run is put over the old file and never deleted by the recount', async () => {
    const held = Object.fromEntries(Array.from({ length: RUN_FILE_MAX_COUNT }, (_, i) => [`h${i}.png`, { bytes: png(), contentType: 'image/png' }]));
    const wd = await workdir((out) => writeFile(join(out, 'h0.png'), png(90, 5)));
    const { store, puts, deletes } = memoryFiles(held, { racers: ['theirs.png'] });
    const events = await collect(wd, store);
    expect(puts).toEqual(['h0.png']);
    expect(deletes).toEqual([]);
    expect(events.map((e) => e.kind)).toEqual(['file.published']);
  });

  it('a refusal is said once, not after every step', async () => {
    const wd = await workdir((out) => writeFile(join(out, 'X.PNG'), png()));
    const { store } = memoryFiles();
    const published = new Set<string>();
    expect(await collect(wd, store, published)).toHaveLength(1);
    expect(await collect(wd, store, published)).toEqual([]);
  });
});

// Links on win32 need a privilege the test runner lacks: these run on Linux (CI, or WSL).
describe.skipIf(process.platform === 'win32')('planted links and odd files in gf-out/ (real filesystem; skipped on win32, where symlinks need privileges)', () => {
  it('a symlink is refused as not-regular and what it points at is never read or uploaded', async () => {
    const outside = await temp('gf-outside-');
    await writeFile(join(outside, 'secret.png'), png());
    const wd = await workdir((out) => symlink(join(outside, 'secret.png'), join(out, 'city.png')));
    const { store, puts } = memoryFiles();
    const events = await collect(wd, store);
    expect(refusals(events)).toEqual([{ name: 'city.png', reason: 'not-regular', worker: 'cartographer' }]);
    expect(events).toHaveLength(1);
    expect(puts).toEqual([]);
  });

  it('a FIFO named x.png is refused as not-regular, and the host never blocks on it', async () => {
    const wd = await workdir(async (out) => void execFileSync('mkfifo', [join(out, 'x.png')]));
    const { store, puts } = memoryFiles();
    const events = await collect(wd, store);
    expect(refusals(events)).toEqual([{ name: 'x.png', reason: 'not-regular', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
  });

  it('a refused gf-out link is reported once, not after every step', async () => {
    const outside = await temp('gf-outside-');
    const wd = await temp();
    await symlink(outside, join(wd, GF_OUT));
    const { store } = memoryFiles();
    const seen = new Set<string>();
    expect(await collect(wd, store, seen)).toHaveLength(1);
    expect(await collect(wd, store, seen)).toEqual([]);
  });

  it('a gf-out/ that is itself a link is refused, and nothing it points at is listed or read', async () => {
    const outside = await temp('gf-outside-');
    await writeFile(join(outside, 'city.png'), png());
    const wd = await temp();
    await symlink(outside, join(wd, GF_OUT));
    const { store, puts } = memoryFiles();
    expect(refusals(await collect(wd, store))).toEqual([{ name: GF_OUT, reason: 'not-regular', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
  });

  it('a file another user owns is refused as not-regular when the host reads as the agent (uid given)', async () => {
    const wd = await workdir((out) => writeFile(join(out, 'city.png'), png()));
    const { store, puts } = memoryFiles();
    const events: EventInput[] = [];
    // The test's own uid is not 10001: the file is not the agent's.
    await collectRunFiles(wd, new Set(), store, (e) => events.push(e), { worker: 'cartographer', uid: 10001 });
    expect(refusals(events)).toEqual([{ name: 'city.png', reason: 'not-regular', worker: 'cartographer' }]);
    expect(puts).toEqual([]);
  });

  it('placeRunFiles through setpriv writes as the agent and replaces a planted gf-in link, never writing where it points', async () => {
    const bin = await temp('gf-bin-');
    const fake = join(bin, 'setpriv');
    await writeFile(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    await chmod(fake, 0o755);
    const outside = await temp('gf-outside-');
    const wd = await temp();
    await symlink(outside, join(wd, GF_IN));
    const body = png();
    const { store } = memoryFiles({ 'city.png': { bytes: body, contentType: 'image/png' } });
    await placeRunFiles(wd, ['city.png'], store, setprivAgentFs({ uid: 10001, gid: 10001 }, fake));
    expect(await readdir(outside)).toEqual([]);
    expect((await lstat(join(wd, GF_IN))).isDirectory()).toBe(true);
    expect(await readFile(join(wd, GF_IN, 'city.png'))).toEqual(body);
    expect((await lstat(join(wd, GF_IN, 'city.png'))).mode & 0o777).toBe(0o444);
  });
});

describe('placeRunFiles (D-31): earlier files in gf-in/, read-only', () => {
  it('writes gf-in/city.png with mode 0444, and drops what an earlier step left there', async () => {
    const body = png(300);
    const wd = await temp();
    await mkdir(join(wd, GF_IN));
    await writeFile(join(wd, GF_IN, 'stale.png'), png());
    const { store } = memoryFiles({ 'city.png': { bytes: body, contentType: 'image/png' } });
    await placeRunFiles(wd, ['city.png'], store);
    expect(await readdir(join(wd, GF_IN))).toEqual(['city.png']);
    expect(await readFile(join(wd, GF_IN, 'city.png'))).toEqual(body);
    const mode = (await lstat(join(wd, GF_IN, 'city.png'))).mode & 0o777;
    // win32 keeps only the read-only bit: 0444 reads back as 0444 there too.
    expect(mode).toBe(0o444);
    // A second placing replaces the read-only file.
    await placeRunFiles(wd, ['city.png'], store);
    expect(await readFile(join(wd, GF_IN, 'city.png'))).toEqual(body);
  });

  it('a store error reading one file skips it with a warning and places the rest (M-4)', async () => {
    const wd = await temp();
    const { store } = memoryFiles({ 'a.png': { bytes: png(), contentType: 'image/png' }, 'b.png': { bytes: png(), contentType: 'image/png' } }, { failGet: 'a.png' });
    const warnings: Array<Record<string, unknown>> = [];
    await placeRunFiles(wd, ['a.png', 'b.png'], store, localAgentFs, (w) => warnings.push(w));
    expect(await readdir(join(wd, GF_IN))).toEqual(['b.png']);
    expect(warnings).toEqual([{ event: 'files.place-skipped', name: 'a.png', error: 'SlowDown' }]);
  });

  it('a name that is not a run file name, or one the store no longer has, is never placed', async () => {
    const wd = await temp();
    const { store } = memoryFiles({ 'city.png': { bytes: png(), contentType: 'image/png' } });
    await placeRunFiles(wd, ['../escape.png', 'gone.png', 'city.png'], store);
    expect(await readdir(join(wd, GF_IN))).toEqual(['city.png']);
    expect(await readdir(wd)).toEqual([GF_IN]);
  });
});

describe('the worker host and run files (D-31)', () => {
  const tree = loadTree(join(fileURLToPath(new URL('.', import.meta.url)), '../../../examples/trees/gate-demo'));
  const clock = () => new Date('2026-12-15T10:00:00.000Z');
  const req = (input: StepRequest['input']): StepRequest => ({
    op: 'session.step', run: 'run-1', worker: 'foreman', session: 's-1', epoch: 0, spec: sessionSpecFor(tree, 'foreman'), input,
  });

  it('places the run\'s files in gf-in/ before a turn starts, and publishes what the step left in gf-out/ with its events', async () => {
    const wd = await temp();
    const seen: string[][] = [];
    const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ say: 'drawn' }], [{ say: 'again' }]] } });
    const driver: SessionDriver = {
      start: async (spec, id, h) => {
        const live = await scripted.start(spec, id, h);
        const inner = live.step.bind(live);
        return Object.assign(live, {
          files: () => ({ workdir: wd, uid: null, fs: localAgentFs }),
          step: async (input: StepRequest['input']) => {
            seen.push(await readdir(join(wd, GF_IN)).catch(() => []));
            await mkdir(join(wd, GF_OUT), { recursive: true });
            await writeFile(join(wd, GF_OUT, 'city.png'), png());
            return inner(input);
          },
        });
      },
      resume: async () => { throw new Error('not used'); },
    };
    const { store, puts } = memoryFiles({ 'earlier.png': { bytes: png(), contentType: 'image/png' } });
    const runs: string[] = [];
    const h = new WorkerHost({
      driver, hooks: () => [], ledger: new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock), secrets: async () => [], clock,
      runFiles: (run) => (runs.push(run), store),
    });
    const res = await h.handle(req({ kind: 'message', text: 'draw', tools: [] }));
    expect(new Set(runs)).toEqual(new Set(['run-1']));
    expect(seen).toEqual([['earlier.png']]);
    expect(puts).toEqual(['city.png']);
    expect(res.events.filter((e) => e.kind === 'file.published').map((e) => e.payload!.name)).toEqual(['city.png']);
    const again = await h.handle(req({ kind: 'message', text: 'again', tools: [] }));
    expect(seen[1]).toEqual(['city.png', 'earlier.png']);
    // Unchanged since: not uploaded or said again.
    expect(puts).toEqual(['city.png']);
    expect(again.events.filter((e) => e.kind === 'file.published')).toEqual([]);
  });

  it('a run file store that is down never fails the step: placing is skipped with a warning, collecting says store (M-4)', async () => {
    const wd = await temp();
    const scripted = new ScriptedSessionDriver({ workers: { foreman: [[{ say: 'drawn' }]] } });
    const driver: SessionDriver = {
      start: async (spec, id, h) => {
        const live = await scripted.start(spec, id, h);
        const inner = live.step.bind(live);
        return Object.assign(live, {
          files: () => ({ workdir: wd, uid: null, fs: localAgentFs }),
          step: async (input: StepRequest['input']) => {
            await mkdir(join(wd, GF_OUT), { recursive: true });
            await writeFile(join(wd, GF_OUT, 'city.png'), png());
            return inner(input);
          },
        });
      },
      resume: async () => { throw new Error('not used'); },
    };
    const { store } = memoryFiles({}, { failList: true });
    const warnings: Array<Record<string, unknown>> = [];
    const h = new WorkerHost({
      driver, hooks: () => [], ledger: new Ledger(new MemoryLedgerStore(), DEFAULT_LIMITS, clock), secrets: async () => [], clock,
      runFiles: () => store, warn: (w) => warnings.push(w),
    });
    const res = await h.handle(req({ kind: 'message', text: 'draw', tools: [] }));
    expect(res.kind).toBe('turn-end');
    expect(res.events.filter((e) => e.kind === 'file.refused').map((e) => e.payload)).toEqual([{ name: GF_OUT, reason: 'store', worker: 'foreman' }]);
    expect(warnings).toEqual([{ event: 'files.place-skipped', name: null, error: 'AccessDenied' }]);
  });
});
