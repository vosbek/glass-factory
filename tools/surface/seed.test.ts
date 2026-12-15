import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import { fileStores, FileCollection, HANDLE, makeAuth, Room } from '@glass-factory/surface';
import type { RoomMessage } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FileRunReader } from './file-reader.ts';
import { demoSetup, seedDemo } from './seed.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC = 'http://127.0.0.1:4399';

let stateDir = '';
let seeded: Awaited<ReturnType<typeof seedDemo>> = null;
let runs: { id: string; state: RunState; events: RunEvent[] }[] = [];
let messages: RoomMessage[] = [];

/** Every file under `dir`, by path relative to it, with its bytes as text. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  (function walk(rel: string) {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) walk(r);
      else out.set(r, `${statSync(path.join(dir, r)).mtimeMs} ${readFileSync(path.join(dir, r), 'utf8')}`);
    }
  })('');
  return out;
}

beforeAll(async () => {
  stateDir = mkdtempSync(path.join(tmpdir(), 'gf-seed-'));
  seeded = await seedDemo(stateDir, ROOT, { publicUrl: PUBLIC });
  const reader = new FileRunReader(stateDir);
  runs = await Promise.all((await reader.list()).map(async (id) => ({ id, state: (await reader.state(id))!, events: await reader.events(id) })));
  messages = await new FileCollection<RoomMessage>(path.join(stateDir, 'surface', 'room.json')).list();
});
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

const answered = (r: (typeof runs)[number], answer: string) => r.state.gates.some((g) => g.status === 'answered' && g.answer === answer);

describe('seedDemo', () => {
  it('a seed that fails part-way removes what it wrote, so the next one starts clean', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gf-seed-fail-'));
    try {
      const real = Room.prototype.post;
      let calls = 0;
      const spy = vi.spyOn(Room.prototype, 'post').mockImplementation(function (this: Room, ...args: Parameters<Room['post']>) {
        if (++calls === 8) throw new Error('stopped part-way');
        return real.apply(this, args);
      });
      await expect(seedDemo(dir, ROOT, { publicUrl: PUBLIC })).rejects.toThrow('stopped part-way');
      spy.mockRestore();
      expect(existsSync(path.join(dir, 'runs')) ? readdirSync(path.join(dir, 'runs')) : []).toEqual([]);
      expect(existsSync(path.join(dir, 'surface', 'people.json'))).toBe(false);
      expect(await seedDemo(dir, ROOT, { publicUrl: PUBLIC })).not.toBeNull();
      expect(readdirSync(path.join(dir, 'runs')).length).toBe(runs.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes three people, the owner first, and returns an owner sign-in link', async () => {
    const people = await fileStores(path.join(stateDir, 'surface')).people.list();
    expect(people.map((p) => p.name).sort()).toEqual(['Ana Lima', 'Demo owner', 'Sam Ortiz']);
    expect(people.find((p) => p.name === 'Demo owner')?.role).toBe('owner');
    expect(people.filter((p) => p.role === 'member').map((p) => p.name).sort()).toEqual(['Ana Lima', 'Sam Ortiz']);
    expect(seeded?.owner).toMatchObject({ name: 'Demo owner', role: 'owner' });
    // The link is never printed: only its shape is checked, and that it makes an owner.
    expect(seeded?.inviteLink.startsWith(`${PUBLIC}/join/`)).toBe(true);
    const auth = makeAuth({ stores: fileStores(path.join(stateDir, 'surface')), publicUrl: PUBLIC });
    const joined = await auth.redeemInvite(seeded!.inviteLink.split('/').pop()!, 'Visitor');
    expect('person' in joined && joined.person.role).toBe('owner');
  });

  it('leaves no session and no usable first-owner invite behind', async () => {
    const stores = fileStores(path.join(stateDir, 'surface'));
    const invites = await stores.invites.list();
    expect(invites.filter((i) => i.createdBy === null && !i.usedAt)).toEqual([]);
    const people = await stores.people.list();
    const sessions = await stores.sessions.list();
    // Only the visitor of the test above holds a session.
    expect(sessions.map((s) => people.find((p) => p.id === s.personId)?.name)).toEqual(['Visitor']);
  });

  it('writes at least 12 room messages, one with a rule reference and one with an event reference', () => {
    expect(messages.length).toBeGreaterThanOrEqual(12);
    expect(messages.map((m) => m.seq).sort((a, b) => a - b)).toEqual(messages.map((_, i) => i + 1));
    const rule = messages.find((m) => m.reference?.kind === 'rule');
    const event = messages.find((m) => m.reference?.kind === 'event');
    expect(rule?.reference).toMatchObject({ kind: 'rule', key: expect.stringMatching(/^S-\d{3}$/) });
    expect(event?.reference).toMatchObject({ kind: 'event', run: expect.any(String), seq: expect.any(Number) });
    const ref = event!.reference as { run: string; seq: number };
    expect(runs.find((r) => r.id === ref.run)?.events.some((e) => e.seq === ref.seq)).toBe(true);
  });

  it('makes real runs in every state the surface shows', () => {
    const { trees } = demoSetup(ROOT);
    const names = Object.keys(trees);
    expect(runs.length).toBeGreaterThanOrEqual(5);
    // completed, with an approved gate
    expect(runs.some((r) => r.state.status === 'completed' && answered(r, 'approve'))).toBe(true);
    // waiting at an open gate
    expect(runs.some((r) => r.state.status === 'waiting' && r.state.gates.some((g) => g.status === 'open'))).toBe(true);
    // stopped, by refused moves or a cap
    const stopped = runs.find((r) => r.state.status === 'stopped');
    expect(stopped?.events.some((e) => e.kind === 'move.rejected')).toBe(true);
    // a gate answered reject, the run ended by the gate's other edge
    const rejected = runs.find((r) => answered(r, 'reject'))!;
    expect(rejected.state.status).toBe('completed');
    const route = rejected.events.find((e) => e.kind === 'transition.validated' && e.payload.choice !== undefined && e.stage === rejected.state.gates[0]!.stage);
    expect(route?.payload.choice).toBe(1);
    // a stage with a displayName
    expect(runs.some((r) => r.events.some((e) => {
      const stages = (loadTree(trees[r.state.tree]!).factory.blueprint as { stages?: Record<string, { displayName?: string }> } | undefined)?.stages ?? {};
      return e.stage !== null && typeof stages[e.stage]?.displayName === 'string';
    }))).toBe(true);
    // runs from both trees, a completed one of each
    expect(new Set(runs.map((r) => r.state.tree))).toEqual(new Set(names));
    for (const name of names) expect(runs.some((r) => r.state.tree === name && r.state.status === 'completed')).toBe(true);
  });

  it('makes a finished pocket-city run: find, map, draw publishes city.png, inspect, the review gate answered publish', () => {
    const r = runs.find((x) => x.state.automation === 'city');
    expect(r, 'a run of the city automation').toBeDefined();
    const { events, state } = r!;
    expect(state.status).toBe('completed');
    // The place it was asked for is the stand-in's own: the room keeps the text, the run its entry.
    expect(JSON.stringify(events.find((e) => e.kind === 'turn' && e.worker === 'foreman')?.payload.message)).toContain('Gion, Kyoto');
    // The route it took, stage by stage, as the carrier recorded it.
    expect(events.filter((e) => e.kind === 'transition.validated').map((e) => e.stage)).toEqual(['find', 'map', 'draw', 'inspect', 'review']);
    // draw published the picture, once, as the run file city.png
    const published = events.filter((e) => e.kind === 'file.published');
    expect(published.map((e) => [e.payload.name, e.stage, e.payload.contentType])).toEqual([['city.png', 'draw', 'image/png']]);
    expect(events.some((e) => e.kind === 'file.refused')).toBe(false);
    const fixture = readFileSync(path.join(ROOT, 'examples', 'scripts', 'pocket-city', 'fixtures', 'city.png'));
    expect(readFileSync(path.join(stateDir, 'runs', r!.id, 'files', 'city.png')).equals(fixture)).toBe(true);
    expect(published[0]!.payload.bytes).toBe(fixture.length);
    // the review gate opened, and a member's handle answered publish
    expect(events.filter((e) => e.kind === 'gate.opened').map((e) => [e.stage, e.payload.gate])).toEqual([['review', 'approve']]);
    const answers = events.filter((e) => e.kind === 'gate.answered' && e.payload.accepted === true);
    expect(answers.map((e) => [e.stage, e.payload.gate, e.payload.answer])).toEqual([['review', 'approve', 'publish']]);
    expect((answers[0]!.payload.approver as { id: string }).id).toMatch(HANDLE);
    expect(events.some((e) => e.kind === 'run.completed')).toBe(true);
  });

  it('every event comes from the engine or the scripted harness', () => {
    for (const r of runs) {
      expect(r.events.length).toBeGreaterThan(0);
      expect(r.events.filter((e) => e.source === 'harness')).toEqual([]);
      expect(r.events.some((e) => e.source === 'scripted')).toBe(true);
      expect(r.events.filter((e) => e.kind === 'turn').every((e) => e.source === 'scripted')).toBe(true);
    }
  });

  it('writes no display name into any run file', () => {
    const files = snapshot(path.join(stateDir, 'runs'));
    expect(files.size).toBeGreaterThan(0);
    for (const [file, text] of files) {
      for (const name of [/Ana\s+Lima/, /Sam\s+Ortiz/, /Demo\s+owner/, /\bAna\b/, /\bSam\b/, /\bOrtiz\b/, /\bLima\b/]) expect(name.test(text), `${name} in ${file}`).toBe(false);
    }
  });

  it('a second call changes nothing', async () => {
    const before = snapshot(stateDir);
    expect(await seedDemo(stateDir, ROOT, { publicUrl: PUBLIC })).toBeNull();
    expect(snapshot(stateDir)).toEqual(before);
  });
});
