import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../gf.ts';
import '../commands.ts';
import { treeIn, missing } from '../trees-checkout.ts';
import { summarize, treeCommitOf } from './commands.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE = path.join(ROOT, 'examples', 'trees', 'gate-demo');
const GATE_SCRIPT = path.join(ROOT, 'examples', 'scripts', 'gate-approve.yaml');
const ASK_SCRIPT = path.join(ROOT, 'examples', 'scripts', 'minimal-ask.yaml');
const IDLE_SCRIPT = path.join(ROOT, 'packages', 'runtime', 'test', 'scripts', 'idle.yaml');
// CI checks the trees repo out at ./trees; locally it sits next to this repo. With GF_TREES_DIR set it must be there.
const MINIMAL_AT = treeIn(ROOT, 'minimal');
const MINIMAL = MINIMAL_AT.dir;
// The skip notice is given by a test, never at load: `vitest list` crashes on console output while it collects.

// Each test spawns git and runs the engine several times; under a full parallel run (the infra synth, cdk-nag, the
// bundle tests) 5 seconds is not enough (final review M-1).
vi.setConfig({ testTimeout: 60_000 });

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

/** A copy of the gate-demo tree outside any git repo: its tree commit is a content hash. */
const gateCopy = (): string => {
  const d = path.join(stateDir(), 'tree');
  cpSync(GATE, d, { recursive: true });
  return d;
};

/** A git repo (invented identity) holding a copy of gate-demo at trees/gate beside an unrelated file; returns both paths. */
const gitRepoWithGate = (): { repo: string; tree: string } => {
  const repo = stateDir();
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Acme Bot', '-c', 'user.email=bot@acmecorp.invalid', '-c', 'core.autocrlf=false', ...a], { stdio: 'ignore' });
  git('init', '-q');
  const tree = path.join(repo, 'trees', 'gate');
  cpSync(GATE, tree, { recursive: true });
  writeFileSync(path.join(repo, 'NOTES.md'), 'first\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'trees');
  return { repo, tree };
};
const commitIn = (repo: string, file: string, text: string): void => {
  writeFileSync(path.join(repo, file), text);
  for (const a of [['add', '-A'], ['commit', '-q', '-m', 'unrelated']])
    execFileSync('git', ['-C', repo, '-c', 'user.name=Acme Bot', '-c', 'user.email=bot@acmecorp.invalid', '-c', 'core.autocrlf=false', ...a], { stdio: 'ignore' });
};

const runIds = (state: string): string[] => readdirSync(path.join(state, 'runs'));
const events = (state: string, id: string): Array<Record<string, unknown>> =>
  readFileSync(path.join(state, 'runs', id, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

describe('gf run', () => {
  it('says whether the trees checkout holds the minimal tree', () => {
    if (MINIMAL === undefined && !MINIMAL_AT.required) console.warn(`gf run against the trees repo: skipped, ${missing('minimal', MINIMAL_AT)}.`);
    expect(MINIMAL_AT.looked.length).toBeGreaterThan(0);
  });

  it.skipIf(MINIMAL === undefined && !MINIMAL_AT.required)('runs the minimal tree end to end: completed, exit 0, scripted lines marked', async () => {
    expect(MINIMAL, missing('minimal', MINIMAL_AT)).toBeDefined();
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
    const run = await gf('run', '--tree', gateCopy(), '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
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

  it('a script\'s file step publishes a run file: file.published in the run\'s events, the file at <state-dir>/runs/<id>/files/<name> (D-31)', async () => {
    const state = stateDir();
    const dir = stateDir();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
    mkdirSync(path.join(dir, 'fixtures'));
    writeFileSync(path.join(dir, 'fixtures', 'city.png'), png);
    const script = path.join(dir, 'city.yaml');
    // gate-approve's first turn, with a file step once the draft stage is dispatched.
    writeFileSync(script, readFileSync(GATE_SCRIPT, 'utf8').replace(
      '      - call: open_gate\n',
      '      - file: { name: city.png, from: fixtures/city.png }\n      - call: open_gate\n',
    ));
    const run = await gf('run', '--tree', gateCopy(), '--entry', 'chat/command', '--field', 'command=review', '--script', script, '--state-dir', state);
    expect(run.code).toBe(10);
    const [id] = runIds(state);
    const published = events(state, id!).filter((e) => e.kind === 'file.published');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      source: 'scripted', worker: 'foreman', stage: 'draft',
      payload: { name: 'city.png', contentType: 'image/png', bytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), stage: 'draft', worker: 'foreman' },
    });
    expect(readFileSync(path.join(state, 'runs', id!, 'files', 'city.png'))).toEqual(png);
    expect(run.out).toMatch(/^\d+ file\.published \[scripted\] .*\(not spec semantics\)$/m);
  });

  it('gf answer returns 2 for operator errors: unknown run, wrong gate, answered gate', async () => {
    const state = stateDir();
    await gf('run', '--tree', gateCopy(), '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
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

describe('tree pinning, gf resume, exit codes', () => {
  const answerArgs = (id: string, state: string, answer = 'approve') =>
    ['answer', '--run', id, '--stage', 'draft', '--gate', 'approval', '--answer', answer, '--by', 'Grace', '--reason', 'ok', '--script', GATE_SCRIPT, '--state-dir', state];

  it('a tree outside git is pinned by a hash of its layout files: same files, same id; any change, another', () => {
    const a = gateCopy();
    const b = gateCopy();
    expect(treeCommitOf(a)).toMatch(/^local-[0-9a-f]{12}$/);
    expect(treeCommitOf(a)).toBe(treeCommitOf(b));
    appendFileSync(path.join(b, 'factory.yaml'), '# edited\n');
    expect(treeCommitOf(b)).not.toBe(treeCommitOf(a));
    const c = gateCopy();
    writeFileSync(path.join(c, 'workers', 'foreman', 'extra.md'), 'x');
    expect(treeCommitOf(c)).not.toBe(treeCommitOf(a));
    expect(treeCommitOf(GATE)).toMatch(/^[0-9a-f]{40}$/);
  });

  it('gf answer and gf resume refuse with exit 2 when the tree changed while the run waited, naming both commits', async () => {
    const state = stateDir();
    const tree = gateCopy();
    const before = treeCommitOf(tree);
    expect((await gf('run', '--tree', tree, '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state)).code).toBe(10);
    const [id] = runIds(state);
    expect(JSON.parse(readFileSync(path.join(state, 'runs', id!, 'state.json'), 'utf8')).treeCommit).toBe(before);
    appendFileSync(path.join(tree, 'factory.yaml'), '# edited while waiting\n');
    const after = treeCommitOf(tree);
    const n = events(state, id!).length;
    const ans = await gf(...answerArgs(id!, state));
    expect(ans.code).toBe(2);
    expect(ans.err).toContain('run.tree-changed');
    expect(ans.err).toContain(before);
    expect(ans.err).toContain(after);
    const res = await gf('resume', '--run', id!, '--state-dir', state);
    expect(res.code).toBe(2);
    expect(res.err).toContain('run.tree-changed');
    expect(events(state, id!)).toHaveLength(n);
  });

  it('gf resume: a waiting run exits 10 with the answer command, a completed one 0, an unknown one 2', async () => {
    const state = stateDir();
    await gf('run', '--tree', gateCopy(), '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
    const [id] = runIds(state);
    const waiting = await gf('resume', '--run', id!, '--script', GATE_SCRIPT, '--state-dir', state);
    expect(waiting.code).toBe(10);
    expect(waiting.out).toMatch(/^run .*: waiting$/m);
    expect(waiting.out).toContain(`gf answer --run ${id} --stage draft --gate approval`);
    expect((await gf(...answerArgs(id!, state))).code).toBe(0);
    const n = events(state, id!).length;
    const done = await gf('resume', '--run', id!, '--state-dir', state);
    expect(done.code).toBe(0);
    expect(done.out).toMatch(/^run .*: completed$/m);
    expect(events(state, id!)).toHaveLength(n);
    expect((await gf('resume', '--run', 'r-nope', '--state-dir', state)).code).toBe(2);
    expect((await gf('resume')).code).toBe(2);
    // A run id that is not one plain path segment is an operator error too, even where meta.json resolves.
    const slash = await gf('resume', '--run', `${id}/`, '--state-dir', state);
    expect(slash.code).toBe(2);
    expect(slash.err).toContain('bad run id');
    expect((await gf(...answerArgs(`${id}/`, state))).code).toBe(2);
  });

  it('gf resume picks up a run left running by a crash and drives it on', async () => {
    const state = stateDir();
    await gf('run', '--tree', gateCopy(), '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
    const [id] = runIds(state);
    // Simulate a process that died after the gate was answered: the run is running with the gate answered.
    const file = path.join(state, 'runs', id!, 'state.json');
    const st = JSON.parse(readFileSync(file, 'utf8')) as { status: string; gates: Array<Record<string, unknown>> };
    st.status = 'running';
    Object.assign(st.gates[0]!, { status: 'answered', answer: 'approve', approver: { id: 'p1', name: 'Grace' }, reason: 'ok', at: st.gates[0]!.openedAt });
    writeFileSync(file, JSON.stringify(st));
    const r = await gf('resume', '--run', id!, '--state-dir', state);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/session\.resumed/);
    expect(r.out).toMatch(/^run .*: completed$/m);
  });

  it('gf answer exits 1, not 2, when the engine itself fails (a sink that cannot write)', async () => {
    const state = stateDir();
    await gf('run', '--tree', gateCopy(), '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
    const [id] = runIds(state);
    const log = path.join(state, 'runs', id!, 'events.jsonl');
    rmSync(log);
    mkdirSync(log); // appending to a directory fails
    const r = await gf(...answerArgs(id!, state, 'maybe'));
    expect(r.code).toBe(1);
  });

  it('gf run exits 2 before writing anything when the tree\'s x-glass-factory.fences is malformed', async () => {
    const state = stateDir();
    const tree = gateCopy();
    appendFileSync(path.join(tree, 'factory.yaml'), 'x-glass-factory:\n  fences: nope\n');
    const r = await gf('run', '--tree', tree, '--entry', 'chat/command', '--field', 'command=review', '--script', GATE_SCRIPT, '--state-dir', state);
    expect(r.code).toBe(2);
    expect(r.err).toContain('x-glass-factory.fences must be a list');
    expect(existsSync(path.join(state, 'runs'))).toBe(false);
  });
});

describe('tree pinning follow-up: layout-only hash, tree objects, dirty trees, bad scripts', () => {
  const runGate = (tree: string, state: string, script = GATE_SCRIPT) =>
    gf('run', '--tree', tree, '--entry', 'chat/command', '--field', 'command=review', '--script', script, '--state-dir', state);
  const approve = (id: string, state: string, ...extra: string[]) =>
    gf('answer', '--run', id, '--stage', 'draft', '--gate', 'approval', '--answer', 'approve', '--by', 'Grace', '--reason', 'ok', '--state-dir', state, ...extra);

  it('a state dir inside a tree outside git does not change its pin: the run is answered', async () => {
    const tree = gateCopy();
    const state = path.join(tree, '.glass');
    const before = treeCommitOf(tree);
    expect((await runGate(tree, state)).code).toBe(10);
    expect(treeCommitOf(tree)).toBe(before);
    const [id] = runIds(state);
    const r = await approve(id!, state);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    // Files outside the SPEC §2 layout never count; files inside it do.
    writeFileSync(path.join(tree, 'README.md'), 'notes');
    expect(treeCommitOf(tree)).toBe(before);
    writeFileSync(path.join(tree, 'workers', 'foreman', 'notes.md'), 'x');
    expect(treeCommitOf(tree)).not.toBe(before);
  });

  it('a git tree is pinned to its tree object: an unrelated commit in the repo still lets the answer through', async () => {
    const { repo, tree } = gitRepoWithGate();
    const pin = treeCommitOf(tree);
    expect(pin).toMatch(/^[0-9a-f]{40}$/);
    const state = stateDir();
    expect((await runGate(tree, state)).code).toBe(10);
    const [id] = runIds(state);
    commitIn(repo, 'NOTES.md', 'second\n');
    expect(treeCommitOf(tree)).toBe(pin);
    expect((await approve(id!, state)).code).toBe(0);
  });

  it('an uncommitted edit to a git tree\'s factory.yaml refuses the waiting run with run.tree-changed', async () => {
    const { tree } = gitRepoWithGate();
    const state = stateDir();
    const pin = treeCommitOf(tree);
    expect((await runGate(tree, state)).code).toBe(10);
    const [id] = runIds(state);
    appendFileSync(path.join(tree, 'factory.yaml'), '# edited, not committed\n');
    const dirty = treeCommitOf(tree);
    expect(dirty).toMatch(new RegExp(`^${pin}-dirty-[0-9a-f]{12}$`));
    const r = await approve(id!, state);
    expect(r.code).toBe(2);
    expect(r.err).toContain('run.tree-changed');
    expect(r.err).toContain(dirty);
  });

  it('a state dir inside a git tree does not make it dirty', async () => {
    const { tree } = gitRepoWithGate();
    const pin = treeCommitOf(tree);
    const state = path.join(tree, '.glass');
    expect((await runGate(tree, state)).code).toBe(10);
    expect(treeCommitOf(tree)).toBe(pin);
    const [id] = runIds(state);
    expect((await approve(id!, state)).code).toBe(0);
  });

  it('a bad --script exits 2: gf run before writing any run file, gf answer and gf resume', async () => {
    const state = stateDir();
    const missing = path.join(state, 'no-such-script.yaml');
    const run = await runGate(GATE, state, missing);
    expect(run.code).toBe(2);
    expect(run.err).toContain('cannot load script');
    expect(existsSync(path.join(state, 'runs'))).toBe(false);
    expect((await runGate(GATE, state)).code).toBe(10);
    const [id] = runIds(state);
    const ans = await approve(id!, state, '--script', missing);
    expect(ans.code).toBe(2);
    expect(ans.err).toContain('cannot load script');
    const res = await gf('resume', '--run', id!, '--state-dir', state, '--script', missing);
    expect(res.code).toBe(2);
    expect(res.err).toContain('cannot load script');
  });
});

describe('summarize', () => {
  it('caps a line at 120 characters', () => {
    const s = summarize({ kind: 'move.rejected', stage: 'a', worker: 'b', payload: { rule: 'r', message: 'x'.repeat(300) } } as never);
    expect(s.length).toBeLessThanOrEqual(120);
  });
});
