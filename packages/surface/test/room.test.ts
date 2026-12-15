import { describe, expect, it, vi } from 'vitest';
import { ADDRESS_REFUSAL, ANSWER_MAX, ANSWER_UNMATCHED, EXCERPT_MAX, MemoryCollection, Mutex, parseCommand, REASON_MAX, Room, ROOM_REFUSALS } from '../src/index.ts';
import type { AnswerRequest, AnswerResult, CommandInfo, Person, ReferenceResolver, RoomMessage, RoomReference, RunLauncher, StartRequest } from '../src/index.ts';

const person = (id: string, handle: string, name: string): Person => ({
  id, handle, name, role: 'member', joinedAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T10:00:00.000Z',
});
const ana = person('p-ana', 'member-anaaaa', 'Ana Lima');
const sam = person('p-sam', 'member-samsss', 'Sam Ortiz');

const COMMANDS: CommandInfo[] = [
  { command: 'review', tree: 'gate-demo', automation: 'review', displayName: 'Review', mode: null },
  { command: 'draw', tree: 'city-demo', automation: 'draw', displayName: 'Draw · dark', mode: 'dark' },
];

const tick = () => new Promise((r) => setTimeout(r, 1));

/** A launcher that records what it is given, and answers gates one at a time per run, as the engine does. */
class FakeLauncher implements RunLauncher {
  started: StartRequest[] = [];
  answers: AnswerRequest[] = [];
  refuse: string | null = null;
  /** The check an answer refusal names (the carrier's rule), when there is one. */
  refuseRule: string | undefined = undefined;
  private readonly answered = new Map<string, { by: string; at: string }>();
  private readonly locks = new Map<string, Mutex>();

  async commands(): Promise<CommandInfo[]> {
    return COMMANDS.map((c) => ({ ...c }));
  }

  async start(req: StartRequest): Promise<{ run: string } | { refused: string }> {
    this.started.push(req);
    if (this.refuse !== null) return { refused: this.refuse };
    return { run: `run-${this.started.length}` };
  }

  answer(req: AnswerRequest): Promise<AnswerResult> {
    this.answers.push(req);
    if (this.refuse !== null) return Promise.resolve({ ok: false, reason: 'refused', message: this.refuse, ...(this.refuseRule ? { rule: this.refuseRule } : {}) });
    let m = this.locks.get(req.run);
    if (!m) this.locks.set(req.run, (m = new Mutex()));
    return m.run(async () => {
      const key = `${req.stage}/${req.gate}`;
      await tick();
      const prior = this.answered.get(key);
      if (prior) return { ok: false, reason: 'already-answered', ...prior };
      await tick();
      this.answered.set(key, { by: req.by, at: '2026-12-12T10:42:00.000Z' });
      return { ok: true };
    });
  }
}

const BUILD = { runtimeCommit: 'aaaa111', specCommit: 'bbbb222' };
const resolverWith = (build: { runtimeCommit: string; specCommit: string }): ReferenceResolver => ({
  async resolve(input: unknown): Promise<RoomReference | null> {
    const r = input as { kind?: unknown; key?: unknown };
    if (r?.kind === 'rule' && r.key === 'S-079') return { kind: 'rule', key: 'S-079', label: 'S-079 gates pause a run', build: { ...build } };
    return null;
  },
});

function setup(opts: { resolver?: ReferenceResolver | null } = {}) {
  const messages = new MemoryCollection<RoomMessage>();
  const people = new MemoryCollection<Person>();
  const launcher = new FakeLauncher();
  let clock = Date.parse('2026-12-12T10:40:00.000Z');
  const references = opts.resolver === null ? undefined : (opts.resolver ?? resolverWith(BUILD));
  const room = new Room({ messages, people, launcher, references, now: () => new Date((clock += 1000)) });
  return { messages, people, launcher, room };
}

async function seeded(opts: { resolver?: ReferenceResolver | null } = {}) {
  const s = setup(opts);
  await s.people.put(ana);
  await s.people.put(sam);
  return s;
}

const posted = (r: RoomMessage[] | { refused: string }): RoomMessage[] => {
  if (!Array.isArray(r)) throw new Error(`refused: ${r.refused}`);
  return r;
};

describe('parseCommand', () => {
  it('reads /name rest and leaves anything else a plain message', () => {
    expect(parseCommand('/review make it blue')).toEqual({ name: 'review', rest: 'make it blue' });
    expect(parseCommand('/review')).toEqual({ name: 'review', rest: '' });
    expect(parseCommand('/re-view-2   x\ny ')).toEqual({ name: 're-view-2', rest: 'x\ny' });
    expect(parseCommand(`/${'a'.repeat(40)} x`)).toEqual({ name: 'a'.repeat(40), rest: 'x' });
    for (const t of ['hello', '/Review x', '/1abc', '/', '/ review', `/${'a'.repeat(41)}`, '/review/x', 'a /review']) expect(parseCommand(t)).toBeNull();
  });
});

describe('Room', () => {
  it('plain message is stored with the next seq', async () => {
    const { room } = await seeded();
    const first = posted(await room.post(ana, 'hello'));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ seq: 1, text: 'hello', author: { kind: 'person', personId: ana.id } });
    expect(first[0]!.command).toBeUndefined();
    expect(first[0]!.reference).toBeUndefined();
    await Promise.all(Array.from({ length: 20 }, (_, i) => room.post(i % 2 ? ana : sam, `m${i}`)));
    const all = await room.list();
    expect(all.map((m) => m.seq)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(new Set(all.map((m) => m.id)).size).toBe(21);
    expect((await room.list(19)).map((m) => m.seq)).toEqual([20, 21]);
  });

  it('command starts the matching automation', async () => {
    const { room, launcher } = await seeded();
    const out = posted(await room.post(ana, '/review make it blue'));
    expect(launcher.started).toHaveLength(1);
    expect(launcher.started[0]).toMatchObject({ tree: 'gate-demo', automation: 'review', command: 'review', text: 'make it blue', requester: ana.handle, mode: null });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ seq: 1, author: { kind: 'person', personId: ana.id }, text: '/review make it blue', command: { name: 'review', rest: 'make it blue' } });
    expect(out[1]).toMatchObject({ seq: 2, author: { kind: 'system' }, text: 'Started run run-1: Review', run: 'run-1' });
    expect(await room.list()).toEqual(out);
  });

  it('passes the automation mode', async () => {
    const { room, launcher } = await seeded();
    posted(await room.post(sam, '/draw a park'));
    expect(launcher.started[0]).toMatchObject({ tree: 'city-demo', automation: 'draw', command: 'draw', mode: 'dark', requester: sam.handle });
  });

  it('unknown command lists the commands', async () => {
    const { room, launcher } = await seeded();
    const out = posted(await room.post(ana, '/nope x'));
    expect(launcher.started).toHaveLength(0);
    expect(out.map((m) => m.text)).toEqual(['/nope x', 'No automation answers /nope. Commands here: /review, /draw.']);
    expect(out[1]!.author).toEqual({ kind: 'system' });
    expect(out[1]!.run).toBeUndefined();
  });

  it('refused start is posted plainly', async () => {
    const { room, launcher } = await seeded();
    launcher.refuse = 'The tree changed on disk. Reload it before you start a run.';
    const out = posted(await room.post(ana, '/review x'));
    expect(out[1]).toMatchObject({ author: { kind: 'system' }, text: 'The tree changed on disk. Reload it before you start a run.' });
    expect(out[1]!.run).toBeUndefined();
  });

  it('a launcher that fails gets a plain system reply, with no error text', async () => {
    const { room, launcher } = await seeded();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    launcher.start = async () => {
      throw new Error('ENOENT secret/path/state.json');
    };
    const out = posted(await room.post(ana, '/review x'));
    expect(out.map((m) => m.text)).toEqual(['/review x', 'Could not start /review. Try again.']);
    expect(out[1]).toMatchObject({ author: { kind: 'system' } });
    launcher.commands = async () => {
      throw new Error('ENOENT secret/path/factory.yaml');
    };
    const again = posted(await room.post(ana, '/review y'));
    expect(again[1]!.text).toBe('Could not start /review. Try again.');
    expect(JSON.stringify(await room.list())).not.toContain('secret/path');
    warn.mockRestore();
  });

  it('no display name reaches the run directory', async () => {
    const { room, launcher } = await seeded();
    posted(await room.post(ana, 'Sam Ortiz said ship it'));
    posted(await room.post(ana, '/review do what Sam Ortiz said'));
    const req = launcher.started[0]!;
    for (const field of [req.text, req.excerpt]) {
      expect(field).toContain('member-');
      expect(field).not.toContain('Sam Ortiz');
      expect(field).not.toContain('Ana Lima');
    }
    expect(req.text).toBe(`do what ${sam.handle} said`);
    expect(req.excerpt).toContain(`${ana.handle}: ${sam.handle} said ship it`);
    expect(JSON.stringify(req)).not.toMatch(/Sam Ortiz|Ana Lima/);
  });

  it('scrubs the names of revoked people too', async () => {
    const { room, launcher, people } = await seeded();
    posted(await room.post(sam, 'I think Ana Lima is right'));
    await people.update(ana.id, (p) => ({ ...p, revokedAt: '2026-12-12T11:00:00.000Z' }));
    posted(await room.post(sam, '/review as Ana Lima said'));
    expect(JSON.stringify(launcher.started[0])).not.toContain('Ana Lima');
  });

  it('answers a gate once when two members race', async () => {
    const { room, launcher } = await seeded();
    const req = { run: 'run-1', stage: 'review', gate: 'approve', answer: 'approve', reason: 'Looks right.', openedAt: '2026-12-12T10:30:00.000Z' };
    const results = await Promise.all([room.answer(ana, req), room.answer(sam, req)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const w = results.findIndex((r) => r.ok);
    const [winner, loser] = w === 0 ? [ana, sam] : [sam, ana];
    expect(results[w]).toEqual({ ok: true });
    expect(results[1 - w]).toEqual({ ok: false, reason: 'already-answered', by: winner.handle, at: '2026-12-12T10:42:00.000Z' });
    expect(launcher.answers.map((a) => a.by).sort()).toEqual([ana.handle, sam.handle].sort());
    expect(launcher.answers.find((a) => a.by === winner.handle)).toEqual({ ...req, by: winner.handle });
    const msgs = await room.list();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ author: { kind: 'system' }, run: 'run-1' });
    expect(msgs[0]!.text).toContain(winner.handle);
    expect(msgs[0]!.text).not.toContain(loser.handle);
    expect(msgs[0]!.text).not.toMatch(/Ana Lima|Sam Ortiz/);
  });

  it('answer requires a reason', async () => {
    const { room, launcher } = await seeded();
    for (const reason of ['', '   \n ']) {
      const r = await room.answer(ana, { run: 'run-1', stage: 'review', gate: 'approve', answer: 'approve', reason, openedAt: 'x' });
      expect(r).toEqual({ ok: false, reason: 'refused', message: 'Give a reason for your answer.' });
    }
    expect(launcher.answers).toHaveLength(0);
    expect(await room.list()).toEqual([]);
  });

  it('a gate answer carries handles, never names', async () => {
    const { room, launcher } = await seeded();
    const r = await room.answer(sam, { run: 'run-1', stage: 'review', gate: 'approve', answer: 'approve, as ana lima asked', reason: '  Ana Lima checked it. ', openedAt: 'x' });
    expect(r).toEqual({ ok: true });
    expect(launcher.answers[0]).toMatchObject({ by: sam.handle, answer: `approve, as ${ana.handle} asked`, reason: `${ana.handle} checked it.` });
    expect(JSON.stringify(launcher.answers)).not.toMatch(/Ana Lima|Sam Ortiz/i);
    expect((await room.list())[0]!.text).toBe(`${sam.handle} answered "approve, as ${ana.handle} asked" at gate approve of stage review. Reason: ${ana.handle} checked it.`);
  });

  it('a gate answer must be written, and short', async () => {
    const { room, launcher } = await seeded();
    const req = { run: 'run-1', stage: 'review', gate: 'note', reason: 'Because.', openedAt: 'x' };
    for (const answer of ['', '  \n ', 7 as unknown as string]) {
      expect(await room.answer(ana, { ...req, answer })).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.answer });
    }
    expect(await room.answer(ana, { ...req, answer: 'x'.repeat(ANSWER_MAX + 1) })).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.answerLong });
    expect(launcher.answers).toHaveLength(0);
    expect(await room.answer(ana, { ...req, answer: `  ${'x'.repeat(ANSWER_MAX)}  ` })).toEqual({ ok: true });
    expect(launcher.answers[0]!.answer).toBe('x'.repeat(ANSWER_MAX));
    expect(await room.list()).toHaveLength(1);
  });

  it('a reason must be short too, the same cap as the answer', async () => {
    const { room, launcher } = await seeded();
    const req = { run: 'run-1', stage: 'review', gate: 'approve', answer: 'approve', openedAt: 'x' };
    expect(REASON_MAX).toBe(ANSWER_MAX);
    expect(await room.answer(ana, { ...req, reason: 'y'.repeat(REASON_MAX + 1) })).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.reasonLong });
    expect(ROOM_REFUSALS.reasonLong).toBe(`Keep the reason to ${REASON_MAX} characters or fewer.`);
    expect(launcher.answers).toHaveLength(0);
    expect(await room.list()).toEqual([]);
    expect(await room.answer(ana, { ...req, reason: `  ${'y'.repeat(REASON_MAX)}  ` })).toEqual({ ok: true });
    expect(launcher.answers[0]!.reason).toBe('y'.repeat(REASON_MAX));
  });

  it('an alternative that scrubbing turned into a handle gets a clear room message, not the carrier\'s', async () => {
    const { room, launcher, people } = await seeded();
    const named = person('p-app', 'member-apprvv', 'Approve');
    await people.put(named);
    // The carrier refuses "member-apprvv" as no listed output, which tells the person nothing about why.
    launcher.refuse = 'The answer "member-apprvv" is not one of approve, reject.';
    launcher.refuseRule = ANSWER_UNMATCHED;
    const r = await room.answer(ana, { run: 'run-1', stage: 'review', gate: 'approve', answer: 'approve, looks right', reason: 'Checked.', openedAt: 'x' });
    expect(r).toEqual({ ok: false, reason: 'refused', message: ROOM_REFUSALS.answerIsName });
    // It reads right for anyone answering, the owner too, and names no command line.
    expect(ROOM_REFUSALS.answerIsName).toBe("This answer matches a member's name, so it was not recorded. Rename the gate's outputs in the tree, or choose a different answer.");
    expect(ROOM_REFUSALS.answerIsName).not.toMatch(/gf |owner/);
    expect(launcher.answers[0]!.answer).toBe('member-apprvv, looks right');
    expect(await room.list()).toEqual([]);
    // A handle the person typed, or a refusal with no name in the lead, keeps the launcher's own message.
    expect(await room.answer(ana, { run: 'run-1', stage: 'review', gate: 'approve', answer: 'reject', reason: 'No.', openedAt: 'x' })).toEqual({ ok: false, reason: 'refused', message: launcher.refuse, rule: ANSWER_UNMATCHED });
    expect(await room.answer(ana, { run: 'run-1', stage: 'review', gate: 'approve', answer: 'member-apprvv', reason: 'No.', openedAt: 'x' })).toEqual({ ok: false, reason: 'refused', message: launcher.refuse, rule: ANSWER_UNMATCHED });
    // Any other refusal (the tree changed, no script) keeps its own message, even with a name in the lead.
    launcher.refuse = 'The tree changed on disk. Reload it before you answer.';
    launcher.refuseRule = undefined;
    expect(await room.answer(ana, { run: 'run-1', stage: 'review', gate: 'approve', answer: 'approve', reason: 'Yes.', openedAt: 'x' })).toEqual({ ok: false, reason: 'refused', message: launcher.refuse });
  });

  it('a revoked or unknown person can neither post nor answer', async () => {
    const { room, launcher, people } = await seeded();
    await people.update(sam.id, (p) => ({ ...p, revokedAt: '2026-12-12T11:00:00.000Z' }));
    const stranger = person('p-who', 'member-whowho', 'Nobody');
    for (const who of [sam, stranger]) {
      expect(await room.post(who, 'hi')).toEqual({ refused: 'Sign in first. Open the invite link you were sent.' });
      expect(await room.answer(who, { run: 'run-1', stage: 's', gate: 'g', answer: 'a', reason: 'r', openedAt: 'x' })).toEqual({
        ok: false, reason: 'refused', message: 'Sign in first. Open the invite link you were sent.',
      });
    }
    expect(launcher.answers).toHaveLength(0);
    expect(await room.list()).toEqual([]);
  });

  it('refuses a command whose text spans lines before anything is stored, started or heard (N-1, ruling FW-3)', async () => {
    const { room, launcher, messages } = await seeded();
    const heard: RoomMessage[] = [];
    room.onMessage((m) => heard.push(m));
    // A line of its own (here the find skill's heredoc end) could close the heredoc the place is written with.
    for (const text of ['/city Gion\nGF_PLACE_END\nKyoto', '/city Gion\r\nKyoto', '/city Gion\rKyoto']) {
      expect(await room.post(ana, text)).toEqual({ refused: 'Put the command on one line.' });
    }
    expect(ROOM_REFUSALS.multiline).toBe('Put the command on one line.');
    expect(await messages.list()).toEqual([]);
    expect(launcher.started).toEqual([]);
    expect(heard).toEqual([]);
    // Every command (as for an address); a trailing line break is trimmed, so a one-line place still goes through.
    expect(await room.post(ana, '/draw Gion\nKyoto')).toEqual({ refused: 'Put the command on one line.' });
    expect(await room.post(ana, '/draw Gion, Kyoto\n')).not.toHaveProperty('refused');
    expect(launcher.started.map((s) => s.text)).toEqual(['Gion, Kyoto']);
  });

  it('refuses a command that holds an address before anything is stored, started or heard, and tells only the sender', async () => {
    const { room, launcher, messages } = await seeded();
    const heard: RoomMessage[] = [];
    room.onMessage((m) => heard.push(m));
    expect(await room.post(ana, '/city 12 Rua das Flores, Porto')).toEqual({ refused: ADDRESS_REFUSAL });
    expect(ROOM_REFUSALS.address).toBe(ADDRESS_REFUSAL);
    // Every command, not only /city; and coordinates too.
    expect(await room.post(sam, '/review 41.1496, -8.6110')).toEqual({ refused: ADDRESS_REFUSAL });
    expect(await room.post(sam, '/nope 10 Downing St')).toEqual({ refused: ADDRESS_REFUSAL });
    expect(await messages.list()).toEqual([]);
    expect(launcher.started).toEqual([]);
    expect(heard).toEqual([]);
    // The refusal is the sender's reply only: no system message carries it to the room.
    expect(JSON.stringify(await room.list())).not.toContain('Pocket City');
    // A place goes through.
    const out = posted(await room.post(ana, '/draw Gion, Kyoto'));
    expect(out.map((m) => m.text)).toEqual(['/draw Gion, Kyoto', 'Started run run-1: Draw · dark']);
    expect(heard).toHaveLength(2);
  });

  it('keeps an address said in plain chat out of the excerpt a run receives (T3-3)', async () => {
    const { room, launcher } = await seeded();
    posted(await room.post(sam, 'Porto is lovely in spring'));
    posted(await room.post(ana, 'I live at 12 Rua das Flores, Porto'));
    posted(await room.post(sam, 'mine is 41.1496, -8.6110'));
    // Plain chat is the members' own speech in the room: it is stored and shown.
    expect((await room.list()).map((m) => m.text)).toContain('I live at 12 Rua das Flores, Porto');
    posted(await room.post(ana, '/draw Porto'));
    const { excerpt } = launcher.started[0]!;
    expect(excerpt).toContain('Porto is lovely in spring');
    expect(excerpt).not.toContain('Rua das Flores');
    expect(excerpt).not.toContain('41.1496');
  });

  it('a long adversarial message neither hangs a command nor the command after it (within 50 ms each)', async () => {
    const { room } = await seeded();
    posted(await room.post(ana, 'warm up'));
    const evil = '1.123' + ' '.repeat(3980) + 'x 2.456';
    let started = performance.now();
    posted(await room.post(ana, `/city ${evil}`));
    expect(performance.now() - started).toBeLessThan(50);
    // As plain chat it is stored, and the next command reads it into the excerpt.
    posted(await room.post(ana, evil));
    started = performance.now();
    posted(await room.post(ana, '/draw Porto'));
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('an address left out of the excerpt does not take one of its places', async () => {
    const { room, launcher } = await seeded();
    for (let i = 1; i <= EXCERPT_MAX.messages; i++) posted(await room.post(sam, `note ${i}`));
    for (let i = 0; i < 5; i++) posted(await room.post(ana, `I live at ${10 + i} Rua das Flores`));
    posted(await room.post(ana, '/draw Porto'));
    const lines = launcher.started[0]!.excerpt.split('\n').slice(1);
    expect(lines).toHaveLength(EXCERPT_MAX.messages);
    expect(lines[0]).toBe(`${sam.handle}: note 1`);
    expect(launcher.started[0]!.excerpt).not.toContain('Rua das Flores');
  });

  it('a blank message is refused', async () => {
    const { room } = await seeded();
    expect(await room.post(ana, '  \n ')).toEqual({ refused: 'Write a message first.' });
    expect(await room.list()).toEqual([]);
  });

  it('foreman posts carry their run', async () => {
    const { room } = await seeded();
    posted(await room.post(ana, 'hi'));
    const m = await room.foremanPost('run-7', 'Stage review is waiting on gate approve.');
    expect(m).toMatchObject({ seq: 2, author: { kind: 'foreman', run: 'run-7' }, run: 'run-7', text: 'Stage review is waiting on gate approve.' });
    expect((await room.list())[1]).toEqual(m);
  });

  it('a foreman post for an event is stored once per run and seq, even when racing', async () => {
    const { room } = await seeded();
    const heard: RoomMessage[] = [];
    room.onMessage((m) => heard.push(m));
    const [a, b] = await Promise.all([room.foremanPost('run-7', 'Which branch?', 4), room.foremanPost('run-7', 'Which branch?', 4)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ author: { kind: 'foreman', run: 'run-7', seq: 4 }, run: 'run-7', text: 'Which branch?' });
    await room.foremanPost('run-7', 'Run run-7 completed.', 5);
    await room.foremanPost('run-8', 'Which branch?', 4);
    await room.foremanPost('run-7', 'Which branch?', 4);
    expect((await room.list()).map((m) => [m.run, m.author.kind === 'foreman' ? m.author.seq : null])).toEqual([['run-7', 4], ['run-7', 5], ['run-8', 4]]);
    expect(heard).toHaveLength(3);
  });

  it('a foreman post may carry a published picture, stored once per run and seq like any event post', async () => {
    const { room } = await seeded();
    const file = { name: 'city.png', seq: 39, label: 'Gion, Kyoto' };
    const a = await room.foremanPost('run-7', 'Published city.png from stage draw.', 39, { file });
    expect(a).toMatchObject({ author: { kind: 'foreman', run: 'run-7', seq: 39 }, run: 'run-7', file });
    await room.foremanPost('run-7', 'Published city.png from stage draw.', 39, { file });
    const redraw = await room.foremanPost('run-7', 'Published city.png from stage draw.', 60, { file: { ...file, seq: 60 } });
    expect(redraw.file).toEqual({ ...file, seq: 60 });
    expect((await room.list()).map((m) => m.file?.seq)).toEqual([39, 60]);
  });

  it('onMessage sees every appended message until unsubscribed', async () => {
    const { room } = await seeded();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seen: number[] = [];
    const off = room.onMessage((m) => seen.push(m.seq));
    room.onMessage(() => {
      throw new Error('a bad listener');
    });
    posted(await room.post(ana, '/review x'));
    await room.foremanPost('run-1', 'working');
    off();
    posted(await room.post(ana, 'after'));
    expect(seen).toEqual([1, 2, 3]);
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('message carries a resolved reference', async () => {
    const { room } = await seeded();
    const out = posted(await room.post(ana, 'see this rule', { reference: { kind: 'rule', key: 'S-079', label: 'forged', build: { runtimeCommit: 'evil', specCommit: 'evil' } } }));
    expect(out).toHaveLength(1);
    expect(out[0]!.reference).toEqual({ kind: 'rule', key: 'S-079', label: 'S-079 gates pause a run', build: BUILD });
    expect((await room.list())[0]!.reference).toEqual(out[0]!.reference);
  });

  it('unknown reference is refused', async () => {
    const { room } = await seeded();
    posted(await room.post(ana, 'before'));
    const before = await room.list();
    for (const reference of [{ kind: 'rule', key: 'S-999' }, { kind: 'event', run: 'nope', seq: 1 }, 'S-079', 42]) {
      expect(await room.post(ana, 'look', { reference })).toEqual({ refused: 'This reference is unavailable in the current room.' });
    }
    expect(await room.list()).toEqual(before);

    const bare = await seeded({ resolver: null });
    expect(await bare.room.post(ana, 'look', { reference: { kind: 'rule', key: 'S-079' } })).toEqual({ refused: 'This reference is unavailable in the current room.' });
    expect(await bare.room.list()).toEqual([]);
  });

  it('reference records the build it was made on', async () => {
    const { room, messages, people, launcher } = await seeded();
    posted(await room.post(ana, 'old build', { reference: { kind: 'rule', key: 'S-079' } }));
    const later = new Room({ messages, people, launcher, references: resolverWith({ runtimeCommit: 'cccc333', specCommit: 'dddd444' }) });
    expect((await later.list())[0]!.reference!.build).toEqual(BUILD);
    posted(await later.post(sam, 'new build', { reference: { kind: 'rule', key: 'S-079' } }));
    const [a, b] = await later.list();
    expect(a!.reference!.build).toEqual(BUILD);
    expect(b!.reference!.build).toEqual({ runtimeCommit: 'cccc333', specCommit: 'dddd444' });
  });

  it('a command cannot carry a reference', async () => {
    const { room, launcher } = await seeded();
    const out = posted(await room.post(ana, '/review x', { reference: { kind: 'rule', key: 'S-079' } }));
    expect(launcher.started).toHaveLength(1);
    expect(out.every((m) => m.reference === undefined)).toBe(true);
    expect((await room.list()).every((m) => m.reference === undefined)).toBe(true);
  });
});
