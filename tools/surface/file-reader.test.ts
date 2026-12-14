import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RunEvent } from '@glass-factory/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { FileRunReader } from './file-reader.ts';

const event = (run: string, seq: number): RunEvent => ({
  schemaVersion: 1, run, seq, time: '2026-12-12T10:00:00.000Z', tree: 'gate-demo', treeCommit: 't1', runtimeCommit: 'r1',
  specCommit: 's1', mode: null, workflow: null, scope: null, stage: null, worker: null, session: null, harness: null,
  model: null, kind: 'turn', source: 'runtime', spec: [], treeRef: null, component: 'engine', payload: {}, cost: null,
  durationMs: null, outcome: null, redactions: 0,
});
const line = (e: RunEvent) => `${JSON.stringify(e)}\n`;

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  dir = mkdtempSync(path.join(tmpdir(), 'gf-reader-'));
  const runDir = (run: string) => {
    const d = path.join(dir, 'runs', run);
    mkdirSync(d, { recursive: true });
    return d;
  };
  return { reader: new FileRunReader(dir), runDir };
}

describe('FileRunReader', () => {
  it('lists run directories with valid ids', async () => {
    const { reader, runDir } = setup();
    expect(await reader.list()).toEqual([]);
    runDir('r-0000bbbb');
    runDir('r-0000aaaa');
    runDir('.hidden');
    writeFileSync(path.join(dir, 'runs', 'r-0000cccc'), 'a file, not a run');
    expect(await reader.list()).toEqual(['r-0000aaaa', 'r-0000bbbb']);
  });

  it('reads complete lines once per seq, in seq order, from fromSeq on', async () => {
    const { reader, runDir } = setup();
    const d = runDir('r-0000aaaa');
    const torn = line(event('r-0000aaaa', 4)).slice(0, 30);
    writeFileSync(path.join(d, 'events.jsonl'), line(event('r-0000aaaa', 1)) + line(event('r-0000aaaa', 3)) + line(event('r-0000aaaa', 2)) + line(event('r-0000aaaa', 3)) + 'garbage\n' + torn);
    expect((await reader.events('r-0000aaaa')).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await reader.events('r-0000aaaa', 2)).map((e) => e.seq)).toEqual([2, 3]);
    expect(await reader.events('r-0000ffff')).toEqual([]);
  });

  it('reads state, and null for an unknown run', async () => {
    const { reader, runDir } = setup();
    const d = runDir('r-0000aaaa');
    writeFileSync(path.join(d, 'state.json'), JSON.stringify({ id: 'r-0000aaaa', status: 'waiting' }));
    expect(await reader.state('r-0000aaaa')).toMatchObject({ id: 'r-0000aaaa', status: 'waiting' });
    expect(await reader.state('r-0000ffff')).toBeNull();
  });

  it('never reads outside the runs directory', async () => {
    const { reader } = setup();
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ id: '..' }));
    writeFileSync(path.join(dir, 'events.jsonl'), line(event('..', 1)));
    for (const bad of ['..', '../runs', '/etc', 'C:\\x', 'a/b', '', '.x']) {
      expect(await reader.state(bad)).toBeNull();
      expect(await reader.events(bad)).toEqual([]);
    }
  });
});
