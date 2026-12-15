// The demo seed (R-3): a room with three invented people and real engine runs of the two example trees, made with
// the scripted harness through the same Room and LocalLauncher the server uses. No event is written by hand: every run
// is one the engine really ran, and every person in a run is a handle. The people, invites, sessions and room are kept
// in memory while the runs are made and written at the end, people.json last, so a seed that stopped part-way is
// seeded again rather than taken for done. A seed that fails removes the runs and store files it wrote first, so the
// next one does not add a second set beside them (the ledger keeps their spend; a crash, not a throw, leaves them).
// @anchor support: the demo seed of people, room messages and real scripted runs of the example trees
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { FileCollection, fileStores, makeAuth, MemoryCollection, memoryStores, Room } from '@glass-factory/surface';
import type { Collection, Person, RoomMessage } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { architectureData } from './architecture.ts';
import type { CodeIndex } from './code-index.ts';
import { FileRunReader } from './file-reader.ts';
import { LocalLauncher } from './local-launcher.ts';
import { GraphReferenceResolver } from './references.ts';

/** Where `gf surface serve --demo` and `gf surface seed` keep the demo, unless told otherwise. */
export const DEMO_STATE = path.join('.glass', 'demo');
/** The public URL an invite link is made for when the caller gives none: the default bind. */
export const DEMO_PUBLIC_URL = 'http://127.0.0.1:4317';

const TREES = ['examples/trees/gate-demo', 'examples/trees/city-demo'];
const TREES_OF = (repo: string): [string, string] => TREES.map((t) => path.join(repo, ...t.split('/'))) as [string, string];

/**
 * The demo's trees (by the name each factory.yaml gives it) and the scripts that drive them: the review gate goes on
 * with gate-approve.yaml, or gate-reject.yaml after a reject; the pocket-city stand-in (city-demo, ruling PF-2) runs
 * pocket-city/city.yaml, and goes on with city@publish.yaml or city@redraw.yaml after those answers.
 */
export function demoSetup(repo: string): { trees: Record<string, string>; scripts: Record<string, string> } {
  const [gateDir, cityDir] = TREES_OF(repo);
  const gate = loadTree(gateDir).name;
  const city = loadTree(cityDir).name;
  const script = (file: string) => path.join(repo, 'examples', 'scripts', ...file.split('/'));
  return {
    trees: { [gate]: gateDir, [city]: cityDir },
    scripts: {
      [`${gate}/review`]: script('gate-approve.yaml'),
      [`${gate}/review@reject`]: script('gate-reject.yaml'),
      [`${city}/city`]: script('pocket-city/city.yaml'),
      [`${city}/city@publish`]: script('pocket-city/city@publish.yaml'),
      [`${city}/city@redraw`]: script('pocket-city/city@redraw.yaml'),
    },
  };
}

/** A code index that finds nothing: the seed's references are rules and events, which never ask it. */
const noCodeIndex = Object.assign(async () => null, { builds: 0, close: async () => undefined }) as unknown as CodeIndex;

/** `token` out of `<publicUrl>/join/<token>`. */
const tokenOf = (link: string): string => link.slice(link.lastIndexOf('/') + 1);

async function copyInto<T extends { id: string }>(from: Collection<T>, to: Collection<T>): Promise<void> {
  for (const rec of await from.list()) await to.put(rec);
}

/**
 * Seeds `stateDir` with the demo, unless `<stateDir>/surface/people.json` exists: then it does nothing and returns
 * null. Otherwise it returns the demo owner and a one-time owner invite link made by them, for `opts.publicUrl`.
 */
export async function seedDemo(stateDir: string, repo: string, opts: { publicUrl?: string } = {}): Promise<{ owner: Person; inviteLink: string } | null> {
  const surfaceDir = path.join(stateDir, 'surface');
  if (existsSync(path.join(surfaceDir, 'people.json'))) return null;
  const runsDir = path.join(stateDir, 'runs');
  const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
  const runsBefore = new Set(list(runsDir));
  const filesBefore = new Set(list(surfaceDir));
  try {
    return await seedNow(stateDir, repo, opts);
  } catch (e) {
    for (const run of list(runsDir)) if (!runsBefore.has(run)) rmSync(path.join(runsDir, run), { recursive: true, force: true });
    for (const file of STORE_FILES) if (!filesBefore.has(file)) rmSync(path.join(surfaceDir, file), { force: true });
    throw e;
  }
}

const STORE_FILES = ['room.json', 'sessions.json', 'invites.json', 'people.json'];

async function seedNow(stateDir: string, repo: string, opts: { publicUrl?: string }): Promise<{ owner: Person; inviteLink: string }> {
  const surfaceDir = path.join(stateDir, 'surface');
  const publicUrl = opts.publicUrl ?? DEMO_PUBLIC_URL;
  const { trees, scripts } = demoSetup(repo);
  const gate = loadTree(TREES_OF(repo)[0]).name;

  const stores = memoryStores();
  const messages = new MemoryCollection<RoomMessage>();
  const auth = makeAuth({ stores, publicUrl });
  async function join(link: { link: string } | { message: string }, name: string): Promise<Person> {
    if (!('link' in link)) throw new Error(`the demo seed could not make an invite: ${link.message}`);
    const joined = await auth.redeemInvite(tokenOf(link.link), name);
    if (!('person' in joined)) throw new Error(`the demo seed could not add a person: ${joined.message}`);
    // nobody holds the seed's sessions
    await auth.revokeSession(joined.sessionId);
    return joined.person;
  }
  const owner = await join(await auth.createFirstOwnerInvite(), 'Demo owner');
  const ana = await join(await auth.createInvite(owner, 'member'), 'Ana Lima');
  const sam = await join(await auth.createInvite(owner, 'member'), 'Sam Ortiz');

  const architecture = architectureData(repo);
  const reader = new FileRunReader(stateDir);
  const references = new GraphReferenceResolver({ architecture, reader, codeIndex: noCodeIndex });
  const launcher = new LocalLauncher({ stateDir, trees, scripts });
  const room = new Room({ messages, people: stores.people, launcher, references });
  // The stopped run: the same review automation, driven by a script whose every move is refused.
  const stopping = new Room({
    messages,
    people: stores.people,
    launcher: new LocalLauncher({ stateDir, trees, scripts: { [`${gate}/review`]: path.join(repo, 'examples', 'scripts', 'demo-stop.yaml') } }),
    references,
  });

  async function say(who: Person, text: string, reference?: unknown): Promise<RoomMessage[]> {
    const out = await room.post(who, text, reference === undefined ? {} : { reference });
    if (!Array.isArray(out)) throw new Error(`the demo seed could not post: ${out.refused}`);
    return out;
  }
  /** Posts a command and returns the id of the run it started. */
  async function command(r: Room, who: Person, text: string): Promise<string> {
    const out = await r.post(who, text);
    const run = Array.isArray(out) ? out.find((m) => m.run !== undefined)?.run : undefined;
    if (run === undefined) throw new Error(`the demo seed could not start a run: ${Array.isArray(out) ? out.map((m) => m.text).join(' ') : out.refused}`);
    return run;
  }
  async function answer(who: Person, run: string, decision: string, reason: string): Promise<void> {
    const state = await reader.state(run);
    const open = state?.gates.find((g) => g.status === 'open');
    if (!open) throw new Error(`the demo seed found no open gate in run ${run}`);
    const result = await room.answer(who, { run, stage: open.stage, gate: open.gate, answer: decision, reason, openedAt: open.openedAt ?? '' });
    if (!result.ok) throw new Error(`the demo seed could not answer run ${run}: ${result.reason}`);
  }

  await say(owner, 'Welcome. This room runs the two example factories on this machine, with scripted runs in place of a model.');
  await say(ana, 'The widget onboarding copy needs a review before it ships.');
  const approved = await command(room, ana, '/review Tighten the onboarding copy for the widget settings page.');
  await say(sam, 'Read the draft. It is clear and short.');
  await answer(sam, approved, 'approve', 'The copy reads well and the steps match the page.');

  const rejected = await command(room, sam, '/review Rename the billing page for acmecorp accounts.');
  await answer(ana, rejected, 'reject', 'Out of scope this week; the billing work is frozen.');
  const route = (await reader.events(rejected)).find((e) => e.kind === 'gate.answered' && e.payload.accepted === true);
  await say(ana, 'The reject answer took the gate’s second edge, so the run ended without shipping.', { kind: 'rule', key: 'S-080' });
  if (route) await say(sam, 'Here is where that answer was recorded.', { kind: 'event', run: rejected, seq: route.seq });

  await command(room, ana, '/review Update the pricing note on the widget plans page.');
  await say(ana, 'That one waits at the approval gate for the owner.');

  await command(stopping, sam, '/review Ship the fix right away.');
  await say(sam, 'The last run tried to ship before drafting; every move was refused and it stopped.');

  // The pocket-city stand-in: a finished run whose draw stage published city.png, approved for publishing by a member.
  await say(owner, 'Try the second factory: a local stand-in for Pocket City. Its picture is a fixed scripted stand-in.');
  const city = await command(room, sam, '/city Gion, Kyoto');
  await say(ana, 'The picture is in the run. It is the labelled stand-in, as expected for a local run.');
  await answer(ana, city, 'publish', 'The stand-in picture shows up in the room, labelled as one.');

  // Write the stores, people last: once people.json exists the seed counts as done.
  mkdirSync(surfaceDir, { recursive: true });
  const files = fileStores(surfaceDir);
  await copyInto(messages, new FileCollection<RoomMessage>(path.join(surfaceDir, 'room.json')));
  await copyInto(stores.sessions, files.sessions);
  const invite = await auth.createInvite(owner, 'owner');
  if (!('link' in invite)) throw new Error(`the demo seed could not make the owner's link: ${invite.message}`);
  await copyInto(stores.invites, files.invites);
  await copyInto(stores.people, files.people);
  return { owner, inviteLink: invite.link };
}
