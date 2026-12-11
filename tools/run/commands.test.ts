import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../gf.ts';
import '../commands.ts';
import { summarize } from './commands.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE = path.join(ROOT, 'examples', 'trees', 'gate-demo');
const GATE_SCRIPT = path.join(ROOT, 'examples', 'scripts', 'gate-approve.yaml');
const ASK_SCRIPT = path.join(ROOT, 'examples', 'scripts', 'minimal-ask.yaml');
const IDLE_SCRIPT = path.join(ROOT, 'packages', 'runtime', 'test', 'scripts', 'idle.yaml');
// CI checks the trees repo out at ./trees; locally it sits next to this repo.
const MINIMAL = [path.join(ROOT, 'trees', 'minimal'), path.resolve(ROOT, '..', 'glass-factory-trees', 'minimal')].find((p) => existsSync(p));

const dirs: string[] = [];
const stateDir = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gf-run-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function gf(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await main(argv);
  const text = (s: typeof out) => s.mock.calls.map((c) => String(c[0])).join('');
  const r = { code, out: text(out), err: text(err) };
  out.mockRestore();
  err.mockRestore();
  return r;
}

const runIds = (state: string): string[] => readdirSync(path.join(state, 'runs'));
const events = (state: string, id: string): Array<Record<string, unknown>> =>
  readFileSync(path.join(state, 'runs', id, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

describe('gf run', () => {
  it.skipIf(MINIMAL === undefined)('runs the minimal tree end to end: completed, exit 0, scripted lines marked', async () => {
    const state = stateDir();
    const r = await gf('run', '--tree', MINIMAL!, '--entry', 'chat/command', '--field', 'command=ask', '--text', 'hello', '--script', ASK_SCRIPT, '--state-dir', state);
    expect(r.code).toBe(0);
    const lines = r.out.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^1 entry\.received \[runtime\] chat\/command$/);
    expect(lines.some((l) => /^\d+ turn \[scripted\] .*\(not spec semantics\)$/.test(l))).toBe(true);
    expect(lines.some((l) => /^\d+ spawn\.refused \[runtime\] /.test(l))).toBe(true);
    expect(lines.every((l) => !l.includes('[runtime]') || !l.includes('(not spec semantics)'))).toBe(true);
    expect(lines.at(-1)).toMatch(/^run r-\d{14}-[0-9a-f]{4}: completed$/);
    const [id] = runIds(state);
    expect(id).toMatch(/^r-\d{14}-[0-9a-f]{4}$/);
    expect(existsSync(path.join(state, 'runs', id!, 'state.json'))).toBe(true);
    const es = events(state, id!);
    expect(es.length).toBeGreaterThan(5);
    for (const e of es) {
      expect(e.schemaVersion).toBe(1);
      expect(e.run).toBe(id);
      expect(e.specCommit).toMatch(/^[0-9a-f]{40}$/);
    }
    const list = await gf('runs', '--state-dir', state);
    expect(list.code).toBe(0);
    expect(list.out).toMatch(new RegExp(`^${id} minimal ask completed \\$0\\.\\d+$`, 'm'));
  });

  it('pauses at a gate with exit 10, prints the answer command; gf answer approve completes with exit 0', async () => {
    const state = stateDir();
    const run = await gf('run', '--tree', GATE, '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
    expect(run.code).toBe(10);
    const [id] = runIds(state);
    expect(run.out).toMatch(/^run r-\d{14}-[0-9a-f]{4}: waiting$/m);
    expect(run.out).toContain(`gf answer --run ${id} --stage draft --gate approval --answer "<approve or reject>" --by "<name>" --reason "<text>"`);
    expect(events(state, id!).map((e) => e.kind)).toContain('gate.opened');

    const listed = await gf('runs', '--state-dir', state);
    expect(listed.out).toMatch(new RegExp(`^${id} case review waiting `, 'm'));

    const bad = await gf('answer', '--run', id!, '--stage', 'draft', '--gate', 'approval', '--answer', 'maybe', '--by', 'Grace', '--reason', 'unsure', '--script', GATE_SCRIPT, '--state-dir', state);
    expect(bad.code).toBe(10);
    expect(bad.out).toMatch(/gate\.answered \[runtime\]/);

    const ok = await gf('answer', '--run', id!, '--stage', 'draft', '--gate', 'approval', '--answer', 'approve', '--by', 'Grace', '--reason', 'looks right', '--script', GATE_SCRIPT, '--state-dir', state);
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/^run .*: completed$/m);
    expect(ok.out).toMatch(/gate\.answered \[person\]/);
    const es = events(state, id!);
    expect(es.map((e) => e.kind)).toContain('run.completed');
    expect(es.map((e) => e.seq)).toEqual(es.map((_, i) => i + 1)); // seq keeps counting across processes
    for (const e of es) expect(e.schemaVersion).toBe(1);
    // the same session carries on after the answer
    expect(es.filter((e) => e.kind === 'session.started')).toHaveLength(1);
    expect(es.filter((e) => e.kind === 'session.resumed')).toHaveLength(1);
  });

  it('gf answer returns 2 for operator errors: unknown run, wrong gate, answered gate', async () => {
    const state = stateDir();
    await gf('run', '--tree', GATE, '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
    const [id] = runIds(state);
    const ans = (run: string, stage: string, gate: string) =>
      gf('answer', '--run', run, '--stage', stage, '--gate', gate, '--answer', 'approve', '--by', 'Grace', '--reason', 'ok', '--script', GATE_SCRIPT, '--state-dir', state);
    expect((await ans('r-nope', 'draft', 'approval')).code).toBe(2);
    expect((await ans(id!, 'ship', 'approval')).code).toBe(2);
    expect((await ans(id!, 'draft', 'nogate')).code).toBe(2);
    expect((await ans(id!, 'draft', 'approval')).code).toBe(0);
    expect((await ans(id!, 'draft', 'approval')).code).toBe(2); // run finished
  });

  it('exits 2 and says why per automation when nothing matches', async () => {
    const state = stateDir();
    const r = await gf('run', '--tree', GATE, '--entry', 'chat/command', '--field', 'command=other', '--script', GATE_SCRIPT, '--state-dir', state);
    expect(r.code).toBe(2);
    expect(r.out).toContain('review: not matched: trigger chat/command: filter key "command" wants "review", but the entry has "other"\n');
    expect(existsSync(path.join(state, 'runs'))).toBe(false);
    const r2 = await gf('run', '--tree', GATE, '--entry', 'github/pull_request_opened', '--script', GATE_SCRIPT, '--state-dir', state);
    expect(r2.code).toBe(2);
    expect(r2.out).toContain('trigger chat/command is not the entry github/pull_request_opened');
  });

  it('bad usage exits 2', async () => {
    expect((await gf('run')).code).toBe(2);
    expect((await gf('run', '--tree', GATE, '--entry', 'nope', '--script', GATE_SCRIPT)).code).toBe(2);
    expect((await gf('answer', '--run', 'r-1')).code).toBe(2);
  });

  it('a run that stops exits 1 and prints the reason', async () => {
    const state = stateDir();
    const r = await gf('run', '--tree', GATE, '--entry', 'chat/command', '--field', 'command=review', '--script', IDLE_SCRIPT, '--state-dir', state);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^run .*: stopped \(.+\)$/m);
  });
});

describe('summarize', () => {
  it('caps a line at 120 characters', () => {
    const s = summarize({ kind: 'move.rejected', stage: 'a', worker: 'b', payload: { rule: 'r', message: 'x'.repeat(300) } } as never);
    expect(s.length).toBeLessThanOrEqual(120);
  });
});
