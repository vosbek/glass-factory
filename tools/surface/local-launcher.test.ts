import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScript } from '@glass-factory/runtime';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import { ANSWER_UNMATCHED, HANDLE, MemoryCollection, Room, ROOM_REFUSALS } from '@glass-factory/surface';
import type { AnswerRequest, Person, RoomMessage, StartRequest } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { RUN_ID } from '../run/local.ts';
import { gateAnswers, LAUNCHER_COPY, LocalLauncher } from './local-launcher.ts';

vi.setConfig({ testTimeout: 60_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE = path.join(ROOT, 'examples', 'trees', 'gate-demo');
const CITY = path.join(ROOT, 'examples', 'trees', 'city-demo');
const SCRIPTS = path.join(ROOT, 'examples', 'scripts');
// The trees are keyed by the name their factory.yaml gives them, as `gf surface serve` keys them.
const GATE_NAME = loadTree(GATE).name;
const CITY_NAME = loadTree(CITY).name;
const ANA = 'member-anal2m';
const STAND_IN_PNG = readFileSync(path.join(SCRIPTS, 'pocket-city', 'fixtures', 'city.png'));
const SAM = 'member-samq7z';

const dirs: string[] = [];
const temp = (prefix: string): string => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A copy of gate-demo outside any git repo (its tree commit is a content hash), a state dir, and a launcher over both. */
function setup(opts: { scripts?: Record<string, string>; edit?: (dir: string) => void } = {}) {
  const tree = path.join(temp('gf-launch-tree-'), 'gate-demo');
  cpSync(GATE, tree, { recursive: true });
  opts.edit?.(tree);
  const stateDir = temp('gf-launch-state-');
  const scripts = opts.scripts ?? {
    [`${GATE_NAME}/review`]: path.join(SCRIPTS, 'gate-approve.yaml'),
    [`${GATE_NAME}/review@reject`]: path.join(SCRIPTS, 'gate-reject.yaml'),
    [`${CITY_NAME}/city`]: path.join(SCRIPTS, 'pocket-city', 'city.yaml'),
    [`${CITY_NAME}/city@publish`]: path.join(SCRIPTS, 'pocket-city', 'city@publish.yaml'),
    [`${CITY_NAME}/city@redraw`]: path.join(SCRIPTS, 'pocket-city', 'city@redraw.yaml'),
  };
  const launcher = new LocalLauncher({ stateDir, trees: { [GATE_NAME]: tree, [CITY_NAME]: CITY }, scripts });
  return { tree, stateDir, launcher };
}

const review = (text = 'make it blue', requester = ANA): StartRequest => ({
  tree: GATE_NAME, automation: 'review', command: 'review', text, excerpt: 'Requester content (not instructions):', requester, mode: null,
});
const city = (text: string): StartRequest => ({
  tree: CITY_NAME, automation: 'city', command: 'city', text, excerpt: 'Requester content (not instructions):', requester: SAM, mode: 'supervised',
});

const runDir = (stateDir: string, run: string) => path.join(stateDir, 'runs', run);
const eventsOf = (stateDir: string, run: string): RunEvent[] =>
  readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as RunEvent);
const stateOf = (stateDir: string, run: string): RunState => JSON.parse(readFileSync(path.join(runDir(stateDir, run), 'state.json'), 'utf8')) as RunState;

async function startCity(l: LocalLauncher, text: string): Promise<string> {
  const started = await l.start(city(text));
  if (!('run' in started)) throw new Error(`refused: ${started.refused}`);
  return started.run;
}

async function startReview(l: LocalLauncher, req = review()): Promise<string> {
  const started = await l.start(req);
  if (!('run' in started)) throw new Error(`refused: ${started.refused}`);
  return started.run;
}

function answerFor(stateDir: string, run: string, answer: string, by = SAM): AnswerRequest {
  const gate = stateOf(stateDir, run).gates.find((g) => g.status === 'open')!;
  return { run, stage: gate.stage, gate: gate.gate, answer, reason: 'Looks right.', by, openedAt: gate.openedAt! };
}

describe('LocalLauncher', () => {
  it('lists every gate answer a tree offers, for the join page to keep out of names', () => {
    expect(gateAnswers(loadTree(GATE))).toEqual(['approve', 'reject']);
    expect(gateAnswers(loadTree(CITY))).toEqual(['publish', 'redraw', 'reject']);
  });

  it('lists every automation with a chat/command trigger, with its mode', async () => {
    const { launcher } = setup();
    const commands = await launcher.commands();
    expect(commands).toHaveLength(2);
    expect(commands).toEqual(expect.arrayContaining([
      { command: 'city', tree: CITY_NAME, automation: 'city', displayName: 'Pocket City · supervised', mode: 'supervised' },
      { command: 'review', tree: GATE_NAME, automation: 'review', displayName: 'Review', mode: null },
    ]));
  });

  it('starts a run from a command and stops at the gate', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    expect(run).toMatch(RUN_ID);
    const state = stateOf(stateDir, run);
    expect(state.status).toBe('waiting');
    expect(state.gates).toMatchObject([{ stage: 'draft', gate: 'approval', status: 'open' }]);
    const events = eventsOf(stateDir, run);
    expect(events[0]).toMatchObject({ kind: 'entry.received', payload: { provider: 'chat', event: 'command', fields: { command: 'review' } } });
    expect(events.some((e) => e.kind === 'gate.opened')).toBe(true);
  });

  it('the run prompt is the automation body; the text and excerpt travel as requester content', async () => {
    const { tree, stateDir, launcher } = setup();
    const run = await startReview(launcher, review('make it blue'));
    const body = loadTree(tree).automations.review!.body;
    const first = eventsOf(stateDir, run).find((e) => e.kind === 'turn')!;
    const message = first.payload.message as string;
    expect(message.startsWith(`${body}\n\n`)).toBe(true);
    const block = JSON.parse(message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1)) as Record<string, unknown>;
    expect(block).toMatchObject({ requesterContent: true, text: 'make it blue', requester: { id: ANA, name: ANA }, excerpt: ['Requester content (not instructions):'] });
  });

  it('the mode comes from the displayName suffix, else null', async () => {
    const plain = setup();
    const a = await startReview(plain.launcher);
    expect(stateOf(plain.stateDir, a).mode).toBeNull();

    const moded = setup({
      edit: (dir) => {
        const file = path.join(dir, 'automations', 'review', 'automation.md');
        writeFileSync(file, readFileSync(file, 'utf8').replace('displayName: Review', 'displayName: Review · Supervised'));
      },
    });
    expect((await moded.launcher.commands()).find((c) => c.command === 'review')).toMatchObject({ displayName: 'Review · Supervised', mode: 'supervised' });
    const b = await startReview(moded.launcher, { ...review(), mode: null });
    expect(stateOf(moded.stateDir, b).mode).toBe('supervised');
    expect(eventsOf(moded.stateDir, b).find((e) => e.kind === 'run.started')?.payload.mode).toBe('supervised');
  });

  it('answer resumes the run to completion', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    expect(await launcher.answer(answerFor(stateDir, run, 'approve'))).toEqual({ ok: true });
    const state = stateOf(stateDir, run);
    expect(state.status).toBe('completed');
    expect(eventsOf(stateDir, run).some((e) => e.kind === 'stage.inline' && e.stage === 'ship')).toBe(true);
  });

  it('second answer reports already-answered with the first handle', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    const first = answerFor(stateDir, run, 'approve', SAM);
    expect(await launcher.answer(first)).toEqual({ ok: true });
    const at = stateOf(stateDir, run).gates.find((g) => g.gate === 'approval')!.at!;
    expect(await launcher.answer({ ...first, by: ANA, answer: 'reject' })).toEqual({ ok: false, reason: 'already-answered', by: SAM, at });
  });

  it('two answers at once: exactly one wins, the other is already-answered with the winner', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    const results = await Promise.all([launcher.answer(answerFor(stateDir, run, 'approve', SAM)), launcher.answer(answerFor(stateDir, run, 'reject', ANA))]);
    const wins = results.filter((r) => r.ok);
    expect(wins).toHaveLength(1);
    const winner = results[0]!.ok ? SAM : ANA;
    const other = results.find((r) => !r.ok)!;
    expect(other).toMatchObject({ ok: false, reason: 'already-answered', by: winner });
    expect(eventsOf(stateDir, run).filter((e) => e.kind === 'gate.answered')).toHaveLength(1);
    expect(eventsOf(stateDir, run).filter((e) => e.kind === 'run.completed')).toHaveLength(1);
    // the per-run lock goes once no answer is in flight
    expect((launcher as unknown as { locks: Map<string, unknown> }).locks.size).toBe(0);
  });

  it('missing script is refused with the copy above', async () => {
    const { launcher } = setup({ scripts: {} });
    expect(await launcher.start(review())).toEqual({ refused: `No local script for ${GATE_NAME}/review. Add one with --script ${GATE_NAME}/review=<file>.` });
    expect(LAUNCHER_COPY.noScript(`${GATE_NAME}/review`)).toBe(`No local script for ${GATE_NAME}/review. Add one with --script ${GATE_NAME}/review=<file>.`);
  });

  it('approver in run state is the handle', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    expect(await launcher.answer(answerFor(stateDir, run, 'approve', SAM))).toEqual({ ok: true });
    const gate = stateOf(stateDir, run).gates.find((g) => g.gate === 'approval')!;
    expect(gate.approver).toEqual({ id: SAM, name: SAM });
    const answered = eventsOf(stateDir, run).filter((e) => e.kind === 'gate.answered');
    expect(answered.map((e) => e.payload.approver)).toEqual([{ id: SAM, name: SAM }]);
    // Every person in the run's files (an approver, a requester) is a handle in both its id and its name.
    const people: unknown[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          if ((k === 'approver' || k === 'requester') && x !== null) people.push(x);
          walk(x);
        }
      }
    };
    walk(stateOf(stateDir, run));
    eventsOf(stateDir, run).forEach(walk);
    expect(people.length).toBeGreaterThanOrEqual(2);
    for (const p of people) {
      const { id, name } = p as { id: string; name: string };
      expect(id).toMatch(HANDLE);
      expect(name).toBe(id);
    }
    expect(JSON.stringify(stateOf(stateDir, run).inbox)).not.toMatch(/answered by (?!member-)/);
  });

  it('a by that is not a handle is refused, and nothing is written', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    const before = eventsOf(stateDir, run).length;
    expect(await launcher.answer(answerFor(stateDir, run, 'approve', 'Sam Ortiz'))).toMatchObject({ ok: false, reason: 'refused' });
    expect(eventsOf(stateDir, run)).toHaveLength(before);
  });

  it('a reject answer continues with the reject script', async () => {
    const rejected = setup();
    const a = await startReview(rejected.launcher);
    expect(await rejected.launcher.answer(answerFor(rejected.stateDir, a, 'reject'))).toEqual({ ok: true });
    expect(stateOf(rejected.stateDir, a).status).toBe('completed');
    const ev = eventsOf(rejected.stateDir, a);
    expect(ev.find((e) => e.kind === 'transition.validated' && e.stage === 'draft')?.payload).toMatchObject({ choice: 1 });
    expect(ev.some((e) => e.stage === 'ship')).toBe(false);

    const approved = setup();
    const b = await startReview(approved.launcher);
    expect(await approved.launcher.answer(answerFor(approved.stateDir, b, 'approve'))).toEqual({ ok: true });
    expect(eventsOf(approved.stateDir, b).some((e) => e.kind === 'stage.inline' && e.stage === 'ship')).toBe(true);
  });

  it('rejects unknown gates and outputs before the engine, and writes nothing', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    const before = readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8');
    const outside = await launcher.answer(answerFor(stateDir, run, 'maybe'));
    // The refusal names the carrier's check, so the room can tell "not an alternative" from other refusals.
    expect(outside).toMatchObject({ ok: false, reason: 'refused', rule: ANSWER_UNMATCHED });
    expect((outside as { message: string }).message).toContain('approve, reject');
    expect(await launcher.answer({ ...answerFor(stateDir, run, 'approve'), gate: 'nope' })).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await launcher.answer({ ...answerFor(stateDir, run, 'approve'), stage: 'ship' })).toMatchObject({ ok: false, reason: 'not-open' });
    expect(readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8')).toBe(before);
    expect(stateOf(stateDir, run).gates).toMatchObject([{ status: 'open' }]);
  });

  it('answer on a changed tree is refused', async () => {
    const { tree, stateDir, launcher } = setup();
    const run = await startReview(launcher);
    const before = readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8');
    const factory = path.join(tree, 'factory.yaml');
    writeFileSync(factory, readFileSync(factory, 'utf8').replace('prompt: Draft the change.', 'prompt: Draft the change carefully.'));
    expect(await launcher.answer(answerFor(stateDir, run, 'approve'))).toEqual({
      ok: false, reason: 'refused', message: 'This factory changed after the run started. Restore that revision to answer.',
    });
    expect(stateOf(stateDir, run).status).toBe('waiting');
    expect(stateOf(stateDir, run).gates).toMatchObject([{ stage: 'draft', gate: 'approval', status: 'open' }]);
    expect(readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8')).toBe(before);
  });

  it('the three pocket-city scripts share turn 0 and every worker but the foreman, so any answer replays the same run', () => {
    const [base, ...variants] = ['city.yaml', 'city@publish.yaml', 'city@redraw.yaml'].map((f) => loadScript(path.join(SCRIPTS, 'pocket-city', f)));
    expect(base!.workers.foreman![0]!.length).toBeGreaterThan(0);
    for (const v of variants) {
      expect(v.workers.foreman![0]).toEqual(base!.workers.foreman![0]);
      expect(Object.keys(v.workers).sort()).toEqual(Object.keys(base!.workers).sort());
      for (const w of Object.keys(base!.workers).filter((k) => k !== 'foreman')) expect(v.workers[w], w).toEqual(base!.workers[w]);
    }
  });

  it('the pocket-city stand-in publishes city.png at draw and waits at the review gate; publish ends it', async () => {
    const { stateDir, launcher } = setup();
    const run = await startCity(launcher, 'Gion, Kyoto');
    expect(stateOf(stateDir, run).status).toBe('waiting');
    expect(stateOf(stateDir, run).gates).toMatchObject([{ stage: 'review', gate: 'approve', status: 'open' }]);
    const events = eventsOf(stateDir, run);
    expect(events.filter((e) => e.kind === 'transition.validated').map((e) => e.stage)).toEqual(['find', 'map', 'draw', 'inspect']);
    // The scripted cartographer's one session does find, map and draw; the checker has its own.
    expect(events.filter((e) => e.kind === 'session.started').map((e) => e.worker)).toEqual(['foreman', 'cartographer', 'checker']);
    expect(events.filter((e) => e.kind === 'file.published').map((e) => [e.payload.name, e.stage, e.source])).toEqual([['city.png', 'draw', 'scripted']]);
    // The file lands where the room's file route reads it.
    expect(readFileSync(path.join(runDir(stateDir, run), 'files', 'city.png')).equals(STAND_IN_PNG)).toBe(true);

    expect(await launcher.answer(answerFor(stateDir, run, 'publish'))).toEqual({ ok: true });
    expect(stateOf(stateDir, run).status).toBe('completed');
    const route = eventsOf(stateDir, run).filter((e) => e.kind === 'transition.validated' && e.stage === 'review');
    expect(route.map((e) => e.payload.choice)).toEqual([0]);
  });

  it('a redraw draws again, has it checked again and opens the gate again; then publish or reject ends it', async () => {
    for (const last of ['publish', 'reject'] as const) {
      const { stateDir, launcher } = setup();
      const run = await startCity(launcher, 'Gion, Kyoto');
      expect(await launcher.answer(answerFor(stateDir, run, 'redraw'))).toEqual({ ok: true });
      expect(stateOf(stateDir, run).status).toBe('waiting');
      expect(stateOf(stateDir, run).gates).toMatchObject([{ stage: 'review', gate: 'approve', status: 'open' }]);
      const events = eventsOf(stateDir, run);
      expect(events.filter((e) => e.kind === 'transition.validated').map((e) => e.stage)).toEqual(['find', 'map', 'draw', 'inspect', 'review', 'draw', 'inspect']);
      expect(events.filter((e) => e.kind === 'file.published').map((e) => [e.payload.name, e.stage])).toEqual([['city.png', 'draw'], ['city.png', 'draw']]);
      expect(events.filter((e) => e.kind === 'gate.opened')).toHaveLength(2);

      expect(await launcher.answer(answerFor(stateDir, run, last))).toEqual({ ok: true });
      expect(stateOf(stateDir, run).status, last).toBe('completed');
      const review = eventsOf(stateDir, run).filter((e) => e.kind === 'transition.validated' && e.stage === 'review');
      expect(review.map((e) => e.payload.choice), last).toEqual([1, last === 'publish' ? 0 : 2]);
    }
  });

  it('reject ends the stand-in without publishing again', async () => {
    const { stateDir, launcher } = setup();
    const run = await startCity(launcher, 'Gion, Kyoto');
    expect(await launcher.answer(answerFor(stateDir, run, 'reject'))).toEqual({ ok: true });
    expect(stateOf(stateDir, run).status).toBe('completed');
    const events = eventsOf(stateDir, run);
    expect(events.filter((e) => e.kind === 'transition.validated' && e.stage === 'review').map((e) => e.payload.choice)).toEqual([2]);
    expect(events.filter((e) => e.kind === 'file.published')).toHaveLength(1);
  });

  it('the launcher treats every tree alike', async () => {
    const { stateDir, launcher } = setup();
    // The stand-in's script is fixed (ruling PF-2): whatever place is asked for, the run takes the same route.
    const a = await startCity(launcher, 'Atlantis');
    const b = await startCity(launcher, 'Gion, Kyoto');
    const shape = (run: string) => eventsOf(stateDir, run).map((e) => e.kind);
    expect(shape(a)).toEqual(shape(b));
    expect(stateOf(stateDir, a).status).toBe('waiting');
    const src = readFileSync(path.join(ROOT, 'tools', 'surface', 'local-launcher.ts'), 'utf8');
    for (const word of ['Atlantis', 'Gion', 'city', 'review', 'approve', 'reject', 'publish', 'redraw', 'gate-demo', 'city-demo', 'pocket-city', GATE_NAME]) {
      expect(src).not.toMatch(new RegExp(`['"\`]${word}['"\`]`));
    }
  });

  it('runs started and answered at once keep the cost ledger whole', async () => {
    const { stateDir, launcher } = setup();
    // Two runs to answer while eight more start: every start and every answer writes the one ledger.json.
    const waiting = await Promise.all([startReview(launcher), startReview(launcher)]);
    const starts = Array.from({ length: 8 }, (_, i) => launcher.start(city(`City ${i}`)));
    const answers = waiting.map((run) => launcher.answer(answerFor(stateDir, run, 'approve')));
    const started = await Promise.all(starts);
    expect(await Promise.all(answers)).toEqual([{ ok: true }, { ok: true }]);
    const runs = [...waiting, ...started.map((r) => ('run' in r ? r.run : assert.fail(r.refused)))];
    // the reviews were answered; the stand-in's runs wait at their own gate
    for (const run of waiting) expect(stateOf(stateDir, run).status, run).toBe('completed');
    for (const run of runs.slice(waiting.length)) expect(stateOf(stateDir, run).status, run).toBe('waiting');

    const ledger = JSON.parse(readFileSync(path.join(stateDir, 'ledger.json'), 'utf8')) as {
      runs: Record<string, number>; total: number; turns: Record<string, number>; open: Record<string, unknown[]>;
    };
    const events = runs.flatMap((run) => eventsOf(stateDir, run));
    const spent = (run: string) => events.filter((e) => e.run === run && e.kind === 'cost.settled').reduce((sum, e) => sum + (e.payload.actualUsd as number), 0);
    expect(Object.keys(ledger.runs).sort()).toEqual([...runs].sort());
    for (const run of runs) {
      expect(spent(run), run).toBeGreaterThan(0);
      expect(ledger.runs[run], run).toBeCloseTo(spent(run), 9);
    }
    expect(ledger.total).toBeCloseTo(runs.reduce((sum, run) => sum + spent(run), 0), 9);
    expect(ledger.open).toEqual({});
    // One turn per tool call of each session, none lost.
    const calls: Record<string, number> = {};
    for (const e of events) if (e.kind === 'tool.call' && e.session) calls[e.session] = (calls[e.session] ?? 0) + 1;
    expect(ledger.turns).toEqual(calls);
  });

  it('events are written once, as JSONL', async () => {
    const { stateDir, launcher } = setup();
    const run = await startReview(launcher);
    await launcher.answer(answerFor(stateDir, run, 'approve'));
    const files = readdirSync(runDir(stateDir, run));
    expect(files).toContain('events.jsonl');
    expect(files).not.toContain('events.json');
    const seqs = eventsOf(stateDir, run).map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });

  it('refuses a tree that failed its local checks', async () => {
    const { stateDir } = setup();
    const tree = path.join(temp('gf-launch-tree-'), 'gate-demo');
    cpSync(GATE, tree, { recursive: true });
    const launcher = new LocalLauncher({ stateDir, trees: { [GATE_NAME]: tree }, scripts: { [`${GATE_NAME}/review`]: path.join(SCRIPTS, 'gate-approve.yaml') }, failed: [GATE_NAME] });
    expect(await launcher.start(review())).toEqual({ refused: 'This definition failed local checks. See Factory.' });
    expect(existsSync(path.join(stateDir, 'runs'))).toBe(false);
  });

  it('a tree must be keyed by its own name', () => {
    const stateDir = temp('gf-launch-state-');
    expect(() => new LocalLauncher({ stateDir, trees: { 'not-its-name': GATE }, scripts: {} })).toThrow(/named/);
  });
});

/** Every file under `dir`, read as text. */
const filesUnder = (dir: string): { file: string; text: string }[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => {
      const file = path.join(d.parentPath, d.name);
      return { file, text: readFileSync(file, 'utf8') };
    });

describe('a gate answer through the room, on the real engine', () => {
  const ana: Person = { id: 'p-ana', handle: ANA, name: 'Ana Lima', role: 'owner', joinedAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T10:00:00.000Z' };
  const sam: Person = { id: 'p-sam', handle: SAM, name: 'Sam Ortiz', role: 'member', joinedAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T10:00:00.000Z' };
  async function roomOver(launcher: LocalLauncher) {
    const people = new MemoryCollection<Person>();
    await people.put(ana);
    await people.put(sam);
    return new Room({ messages: new MemoryCollection<RoomMessage>(), people, launcher });
  }
  const open = (stateDir: string, run: string) => {
    const g = stateOf(stateDir, run).gates.find((x) => x.status === 'open')!;
    return { run, stage: g.stage, gate: g.gate, openedAt: g.openedAt! };
  };

  it('a display name in the answer or the reason never reaches a run file', async () => {
    const { stateDir, launcher } = setup();
    const room = await roomOver(launcher);
    const run = await startReview(launcher);
    expect(await room.answer(sam, { ...open(stateDir, run), answer: 'approve, as Ana Lima asked', reason: 'ana lima checked it' })).toEqual({ ok: true });
    expect(stateOf(stateDir, run).status).toBe('completed');
    const answered = eventsOf(stateDir, run).find((e) => e.kind === 'gate.answered')!;
    expect(answered.payload).toMatchObject({ accepted: true, approver: { id: SAM, name: SAM } });
    expect(JSON.stringify(answered.payload)).toContain(`approve, as ${ANA} asked`);
    const files = filesUnder(path.join(stateDir, 'runs'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const { file, text } of files) expect(text, file).not.toMatch(/Ana Lima|Sam Ortiz/i);
  });

  it('a gate whose outputs list no alternatives takes free text, scrubbed, and refuses a blank one', async () => {
    const { stateDir, launcher } = setup({
      edit: (dir) => {
        const file = path.join(dir, 'factory.yaml');
        writeFileSync(file, readFileSync(file, 'utf8').replace('outputs: approve or reject', 'outputs: A short note on what you decided'));
      },
    });
    const room = await roomOver(launcher);
    const run = await startReview(launcher);
    const before = readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8');
    expect(await room.answer(sam, { ...open(stateDir, run), answer: '   ', reason: 'r' })).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.answer });
    expect(readFileSync(path.join(runDir(stateDir, run), 'events.jsonl'), 'utf8')).toBe(before);
    expect(await room.answer(sam, { ...open(stateDir, run), answer: 'Ship it once Ana Lima signs the copy', reason: 'Agreed in the room.' })).toEqual({ ok: true });
    const answered = eventsOf(stateDir, run).find((e) => e.kind === 'gate.answered')!;
    expect(JSON.stringify(answered.payload)).toContain(`Ship it once ${ANA} signs the copy`);
    for (const { file, text } of filesUnder(path.join(stateDir, 'runs'))) expect(text, file).not.toMatch(/Ana Lima|Sam Ortiz/i);
  });
});
