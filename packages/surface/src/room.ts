// The room (design §5.3): one shared conversation where people talk, start runs with `/command`, and answer gates.
// A command starts the automation whose chat trigger names it; the words after it and a bounded excerpt of the room
// travel to the run as requester content, with every name swapped for a handle (privacy.ts), so no display name
// ever reaches a run. A gate answer goes through the launcher, which lets exactly one answer win per gate opening.
// A message may point at a spec rule, an event or an architecture node, but only one the resolver can find; the
// resolver's label and build are stored, so the reference later says which build it was made on.
// A command whose text looks like a home (a street address or coordinates) is refused before anything is stored, and
// a chat message that looks like one is left out of every run's excerpt.
// @anchor support: the room's messages, commands, gate answers and resolved references
import { REFUSALS } from './auth.ts';
import type { Person } from './auth.ts';
import { ANSWER_UNMATCHED } from './ports.ts';
import type { AnswerRequest, AnswerResult, ReferenceResolver, RoomReference, RunLauncher } from './ports.ts';
import { ADDRESS_REFUSAL, EXCERPT_MAX, excerptFor, looksLikeAddress, toHandles } from './privacy.ts';
import { Mutex } from './store.ts';
import type { Collection } from './store.ts';

export interface RoomMessage {
  /** `msg-<seq>`. */
  id: string;
  /** 1, 2, 3 and so on, with no gaps. */
  seq: number;
  time: string;
  /** A foreman post made for an event carries that event's `seq`, so it is posted once per run and seq. */
  author: { kind: 'person'; personId: string } | { kind: 'foreman'; run: string; seq?: number } | { kind: 'system' };
  text: string;
  command?: { name: string; rest: string };
  run?: string;
  reference?: RoomReference;
  /**
   * A picture the run published (D-31), on the foreman's post for its `file.published` event: the file's name, the
   * event's seq (the version the card shows) and the run's subject as text (handles, never names).
   */
  file?: { name: string; seq: number; label: string };
}

/**
 * The longest gate answer the room takes, in characters (after trimming). The cap is on what the person typed: the
 * scrub that follows can lengthen it, by up to 10 characters for each 3-letter name it swaps for a 13-character handle.
 */
export const ANSWER_MAX = 500;
/** The longest reason the room takes with a gate answer, in characters (after trimming): the answer's cap, on the same terms. */
export const REASON_MAX = ANSWER_MAX;

/** The plain copy of the room's own refusals. */
export const ROOM_REFUSALS = {
  reference: 'This reference is unavailable in the current room.',
  reason: 'Give a reason for your answer.',
  answer: 'Write an answer.',
  answerLong: `Keep the answer to ${ANSWER_MAX} characters or fewer.`,
  reasonLong: `Keep the reason to ${REASON_MAX} characters or fewer.`,
  answerIsName:
    "This answer matches a member's name, so it was not recorded. Rename the gate's outputs in the tree, or choose a different answer.",
  blank: 'Write a message first.',
  /** A command whose text looks like a street address or coordinates (P5-1). */
  address: ADDRESS_REFUSAL,
  /**
   * A command whose text spans lines (N-1, ruling FW-3): a line of its own could end the heredoc a tree's skill writes
   * the text with (pocket-city's find), so the text must be one line.
   */
  multiline: 'Put the command on one line.',
} as const;

/** A handle at the very start of a text, as a whole word. */
const LEAD_HANDLE = /^member-[a-z2-7]{6}(?![\p{L}\p{N}\p{M}_-])/u;

const COMMAND = /^\/([a-z][a-z0-9-]{0,39})(?:\s+([\s\S]*))?$/u;

/** `/name rest` as a command (the name is 1 to 40 lowercase letters, digits or `-`, starting with a letter), else null. */
export function parseCommand(text: string): { name: string; rest: string } | null {
  const m = COMMAND.exec(text.trim());
  return m ? { name: m[1]!, rest: (m[2] ?? '').trim() } : null;
}

type Draft = Omit<RoomMessage, 'id' | 'seq' | 'time'>;

export class Room {
  private readonly messages: Collection<RoomMessage>;
  private readonly people: Collection<Person>;
  private readonly launcher: RunLauncher;
  private readonly references: ReferenceResolver | undefined;
  private readonly now: () => Date;
  private readonly appending = new Mutex();
  private readonly listeners = new Set<(m: RoomMessage) => void>();

  constructor(opts: {
    messages: Collection<RoomMessage>;
    people: Collection<Person>;
    launcher: RunLauncher;
    references?: ReferenceResolver;
    now?: () => Date;
  }) {
    this.messages = opts.messages;
    this.people = opts.people;
    this.launcher = opts.launcher;
    this.references = opts.references;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Posts `text` as `person`, and returns every message appended: theirs, then a system reply when it was a command.
   * A command starts its automation and never carries a reference. A plain message carries `opts.reference` only
   * when the resolver finds it. A refusal (a person who is not here, a blank message, a command whose text looks like
   * a home address or coordinates, a reference the resolver cannot find) stores nothing, starts nothing and tells no
   * listener: it is the sender's reply only.
   */
  async post(person: Person, text: string, opts: { reference?: unknown } = {}): Promise<RoomMessage[] | { refused: string }> {
    const who = await this.active(person);
    if (!who) return { refused: REFUSALS.signIn };
    if (typeof text !== 'string' || text.trim() === '') return { refused: ROOM_REFUSALS.blank };
    const author = { kind: 'person' as const, personId: who.id };
    const command = parseCommand(text);
    // Before the message is stored or a run started: a refused address is never kept anywhere (P5-1).
    if (command && looksLikeAddress(command.rest)) return { refused: ROOM_REFUSALS.address };
    // Every command, /city among them: its text (trimmed by parseCommand) holds no line break.
    if (command && /[\r\n]/.test(command.rest)) return { refused: ROOM_REFUSALS.multiline };
    if (command) {
      const mine = await this.append({ author, text, command });
      return [mine, await this.start(who, command, mine)];
    }
    let reference: RoomReference | null = null;
    if (opts.reference !== undefined && opts.reference !== null) {
      reference = this.references ? await this.references.resolve(opts.reference) : null;
      if (!reference) return { refused: ROOM_REFUSALS.reference };
    }
    return [await this.append(reference ? { author, text, reference } : { author, text })];
  }

  /** The messages after `afterSeq` (all of them by default), in seq order. */
  async list(afterSeq = 0): Promise<RoomMessage[]> {
    return (await this.messages.list()).filter((m) => m.seq > afterSeq).sort((a, b) => a.seq - b.seq);
  }

  /**
   * Answers a gate as `person`, whose handle (looked up again, never taken from the caller) is the answerer, with the
   * names in the answer and the reason swapped for handles: the answer is free text after its alternative (or all
   * free text, for a gate whose `outputs` list none), and the run records it as given. A blank or over-long answer and
   * a blank or over-long reason are refused before the launcher is asked; the launcher then checks the answer as the carrier does.
   * When the answer wins, one system message records it. When the launcher refuses an answer whose first word was a
   * name made a handle (a member named like an alternative, as "Approve"), the room says so in place of the carrier's
   * message, which would quote the handle. Any other result is returned as the launcher gave it.
   */
  async answer(person: Person, req: Omit<AnswerRequest, 'by'>): Promise<AnswerResult> {
    const who = await this.active(person);
    if (!who) return { ok: false, reason: 'refused', message: REFUSALS.signIn };
    const said = typeof req.answer === 'string' ? req.answer.trim() : '';
    if (said === '') return { ok: false, reason: 'refused', message: ROOM_REFUSALS.answer };
    if (said.length > ANSWER_MAX) return { ok: false, reason: 'refused', message: ROOM_REFUSALS.answerLong };
    if (typeof req.reason !== 'string' || req.reason.trim() === '') return { ok: false, reason: 'refused', message: ROOM_REFUSALS.reason };
    if (req.reason.trim().length > REASON_MAX) return { ok: false, reason: 'refused', message: ROOM_REFUSALS.reasonLong };
    const everyone = await this.people.list();
    const answer = toHandles(said, everyone);
    const reason = toHandles(req.reason.trim(), everyone);
    const { run, stage, gate, openedAt } = req;
    const result = await this.launcher.answer({ run, stage, gate, answer, reason, by: who.handle, openedAt });
    if (result.ok) {
      await this.append({ author: { kind: 'system' }, text: `${who.handle} answered "${answer}" at gate ${gate} of stage ${stage}. Reason: ${reason}`, run });
    } else if (result.reason === 'refused' && result.rule === ANSWER_UNMATCHED && LEAD_HANDLE.test(answer) && !LEAD_HANDLE.test(said)) {
      // Only "not one of the alternatives": any other refusal (tree changed, no script) keeps its own copy.
      return { ok: false, reason: 'refused', message: ROOM_REFUSALS.answerIsName };
    }
    return result;
  }

  /**
   * Posts `text` from the foreman of `run`. Given the `seq` of the event it reports, the post is made once per run and
   * seq: when one is stored already (by this process or an earlier one), that message is returned and nothing is added.
   * `extra.file` makes the post a picture card (a published PNG).
   */
  foremanPost(run: string, text: string, seq?: number, extra: { file?: RoomMessage['file'] } = {}): Promise<RoomMessage> {
    const file = extra.file ? { file: { name: extra.file.name, seq: extra.file.seq, label: extra.file.label } } : {};
    if (seq === undefined) return this.append({ author: { kind: 'foreman', run }, text, run, ...file });
    const same = (m: RoomMessage) => m.author.kind === 'foreman' && m.author.run === run && m.author.seq === seq;
    return this.append({ author: { kind: 'foreman', run, seq }, text, run, ...file }, same);
  }

  /** Posts a notice from the surface itself (a system message), such as a deployment that cannot be reached. */
  notice(text: string): Promise<RoomMessage> {
    return this.system(text);
  }

  /** Calls `fn` with every message appended from now on, in seq order; the function returned stops it. */
  onMessage(fn: (m: RoomMessage) => void): () => void {
    const entry = (m: RoomMessage) => fn(m);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /** The stored record of `person` when they are still here (not revoked), else null. */
  private async active(person: Person): Promise<Person | null> {
    const p = typeof person?.id === 'string' ? await this.people.get(person.id) : null;
    return p && !p.revokedAt ? p : null;
  }

  /**
   * Starts the automation `command` names, with the words after it and an excerpt of the messages before `seq`, all
   * with names swapped for handles (revoked people's included) and with every message that looks like an address
   * left out, and posts the outcome as a system message. A launcher
   * that throws gets the plain reply `Could not start /<name>. Try again.`
   */
  private async start(who: Person, command: { name: string; rest: string }, mine: RoomMessage): Promise<RoomMessage> {
    try {
      return await this.launch(who, command, mine);
    } catch (e) {
      // The person's message is stored already: answer it plainly. The error's text stays out of the room and the
      // log, since it may quote the request.
      console.warn(`a run could not start (${e instanceof Error ? e.name : typeof e})`);
      return this.system(`Could not start /${command.name}. Try again.`);
    }
  }

  private async launch(who: Person, command: { name: string; rest: string }, mine: RoomMessage): Promise<RoomMessage> {
    const seq = mine.seq;
    const commands = await this.launcher.commands();
    const match = commands.find((c) => c.command === command.name);
    if (!match) {
      const known = commands.length > 0 ? `Commands here: ${commands.map((c) => `/${c.command}`).join(', ')}.` : 'No commands here yet.';
      return this.system(`No automation answers /${command.name}. ${known}`);
    }
    const everyone = await this.people.list();
    // Plain chat is stored as said, but an address said in it never crosses into a run (ruling T3-3). Walked from the
    // newest back and stopped once the excerpt's message budget is full, so only messages that could enter are checked.
    const history = (await this.list()).filter((m) => m.seq < seq);
    const earlier: RoomMessage[] = [];
    for (let i = history.length - 1; i >= 0 && earlier.length < EXCERPT_MAX.messages; i--) {
      if (!looksLikeAddress(history[i]!.text)) earlier.unshift(history[i]!);
    }
    const excerpt = excerptFor(earlier.map((m) => ({ author: m.author.kind === 'person' ? m.author.personId : m.author.kind, text: m.text })), everyone);
    const started = await this.launcher.start({
      tree: match.tree,
      automation: match.automation,
      command: match.command,
      text: toHandles(command.rest, everyone),
      excerpt,
      requester: who.handle,
      mode: match.mode,
      message: { id: mine.id, time: mine.time },
    });
    if ('run' in started) return this.append({ author: { kind: 'system' }, text: `Started run ${started.run}: ${match.displayName}`, run: started.run });
    return this.system(started.refused);
  }

  private system(text: string): Promise<RoomMessage> {
    return this.append({ author: { kind: 'system' }, text });
  }

  /**
   * Stores `draft` with the next seq, one append at a time, unless a stored message matches `existing` (that one is
   * returned instead, and no listener is told). The id is `msg-<seq>`, stored only when absent, so a
   * seq is never given twice even if another writer shares the collection. Listeners are told in seq order; one
   * that throws is reported and the others still hear.
   */
  private append(draft: Draft, existing?: (m: RoomMessage) => boolean): Promise<RoomMessage> {
    return this.appending.run(async () => {
      const all = await this.messages.list();
      const found = existing ? all.find(existing) : undefined;
      if (found) return found;
      let seq = all.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
      const time = this.now().toISOString();
      for (;;) {
        const msg: RoomMessage = { id: `msg-${seq}`, seq, time, ...draft };
        if (await this.messages.put(msg, { ifAbsent: true })) {
          for (const fn of this.listeners) {
            try {
              fn(structuredClone(msg));
            } catch (e) {
              console.warn(`a room listener failed: ${(e as Error).message}`);
            }
          }
          return msg;
        }
        seq++;
      }
    });
  }
}
