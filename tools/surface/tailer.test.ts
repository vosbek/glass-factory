import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RunEvent } from '@glass-factory/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { EventTailer } from './tailer.ts';

const event = (run: string, seq: number, kind: RunEvent['kind'] = 'turn'): RunEvent => ({
  schemaVersion: 1, run, seq, time: `2026-12-12T10:00:${String(seq).padStart(2, '0')}.000Z`, tree: 'gate-demo', treeCommit: 't1',
  runtimeCommit: 'r1', specCommit: 's1', mode: null, workflow: null, scope: null, stage: null, worker: null, session: null,
  harness: null, model: null, kind, source: 'runtime', spec: [], treeRef: null, component: 'engine', payload: {}, cost: null,
  durationMs: null, outcome: null, redactions: 0,
});
const line = (e: RunEvent) => `${JSON.stringify(e)}\n`;

let dir = '';
let tailer: EventTailer | null = null;
afterEach(async () => {
  await tailer?.stop();
  tailer = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  dir = mkdtempSync(path.join(tmpdir(), 'gf-tailer-'));
  const file = (run: string) => {
    mkdirSync(path.join(dir, 'runs', run), { recursive: true });
    return path.join(dir, 'runs', run, 'events.jsonl');
  };
  const t = new EventTailer(dir, { intervalMs: 60_000 });
  tailer = t;
  const seen: string[] = [];
  t.on((e) => seen.push(`${e.run}#${e.seq}`));
  return { t, file, seen };
}

describe('EventTailer', () => {
  it('pushes appended events in order', async () => {
    const { t, file, seen } = setup();
    const f = file('r-20261212100000-aaaa');
    writeFileSync(f, line(event('r-20261212100000-aaaa', 1)));
    t.start();
    await t.tick();
    expect(seen).toEqual([]); // what was there at start is not news
    appendFileSync(f, line(event('r-20261212100000-aaaa', 2)) + line(event('r-20261212100000-aaaa', 3)));
    await t.tick();
    appendFileSync(f, line(event('r-20261212100000-aaaa', 4)));
    await t.tick();
    expect(seen).toEqual(['r-20261212100000-aaaa#2', 'r-20261212100000-aaaa#3', 'r-20261212100000-aaaa#4']);
  });

  it('tailer skips a torn last line and resumes', async () => {
    const { t, file, seen } = setup();
    const f = file('r-20261212100000-aaaa');
    writeFileSync(f, '');
    t.start();
    const whole = line(event('r-20261212100000-aaaa', 1));
    const cut = Math.floor(whole.length / 2);
    appendFileSync(f, whole.slice(0, cut));
    await t.tick();
    expect(seen).toEqual([]);
    appendFileSync(f, whole.slice(cut));
    await t.tick();
    await t.tick();
    expect(seen).toEqual(['r-20261212100000-aaaa#1']);
  });

  it('never pushes a duplicate', async () => {
    const { t, file, seen } = setup();
    const f = file('r-20261212100000-aaaa');
    writeFileSync(f, line(event('r-20261212100000-aaaa', 1)));
    t.start();
    appendFileSync(f, line(event('r-20261212100000-aaaa', 2)));
    await t.tick();
    // The engine writes an event again after a crash: same run#seq, possibly after higher seqs, and even one from
    // before the tailer started.
    appendFileSync(f, line(event('r-20261212100000-aaaa', 2)) + line(event('r-20261212100000-aaaa', 1)) + line(event('r-20261212100000-aaaa', 3)));
    await t.tick();
    expect(seen).toEqual(['r-20261212100000-aaaa#2', 'r-20261212100000-aaaa#3']);
  });

  it('remembers one number per run, not one entry per event', async () => {
    const { t, file, seen } = setup();
    const runs = ['r-20261212100000-aaaa', 'r-20261212110000-bbbb'];
    for (const run of runs) writeFileSync(file(run), Array.from({ length: 300 }, (_, i) => line(event(run, i + 1))).join(''));
    t.start();
    for (const run of runs) appendFileSync(file(run), Array.from({ length: 300 }, (_, i) => line(event(run, i + 301))).join(''));
    await t.tick();
    expect(seen).toHaveLength(600);
    // Everything the tailer keeps in a Map or Set: the offsets and the last seq per run, and its one listener.
    const held = Object.values(t).reduce((n: number, v: unknown) => n + (v instanceof Map || v instanceof Set ? v.size : 0), 0);
    expect(held).toBeLessThanOrEqual(2 * runs.length + 1);
  });

  it('picks up a new run directory', async () => {
    const { t, file, seen } = setup();
    mkdirSync(path.join(dir, 'runs'), { recursive: true });
    t.start();
    await t.tick();
    const f = file('r-20261212110000-bbbb');
    writeFileSync(f, line(event('r-20261212110000-bbbb', 1, 'run.started')) + line(event('r-20261212110000-bbbb', 2)));
    await t.tick();
    expect(seen).toEqual(['r-20261212110000-bbbb#1', 'r-20261212110000-bbbb#2']);
  });

  it('skips a line that is not an event of its run, and keeps going', async () => {
    const { t, file, seen } = setup();
    const f = file('r-20261212100000-aaaa');
    t.start();
    appendFileSync(f, 'not json\n' + line(event('r-20261212120000-cccc', 1)) + '{"run":"r-20261212100000-aaaa"}\n' + line(event('r-20261212100000-aaaa', 1)));
    await t.tick();
    expect(seen).toEqual(['r-20261212100000-aaaa#1']);
  });

  it('polls on its own while started, and stops', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'gf-tailer-'));
    mkdirSync(path.join(dir, 'runs', 'r-20261212100000-aaaa'), { recursive: true });
    const t = new EventTailer(dir, { intervalMs: 20 });
    tailer = t;
    const seen: number[] = [];
    const off = t.on((e) => seen.push(e.seq));
    t.start();
    appendFileSync(path.join(dir, 'runs', 'r-20261212100000-aaaa', 'events.jsonl'), line(event('r-20261212100000-aaaa', 1)));
    await expect.poll(() => seen, { timeout: 2000 }).toEqual([1]);
    off();
    appendFileSync(path.join(dir, 'runs', 'r-20261212100000-aaaa', 'events.jsonl'), line(event('r-20261212100000-aaaa', 2)));
    await t.tick();
    expect(seen).toEqual([1]);
    await t.stop();
  });
});
