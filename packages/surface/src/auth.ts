// Sign-in (design §9.1): one-time invite links, display names and revocable sessions. No passwords and no accounts
// anywhere else. A person picks a name when they redeem an invite; they also get a handle, which is all a run ever
// sees of them (privacy.ts).
//
// Stored records hold only sha256 hashes of secrets, never the secrets:
//   invites   { id: sha256hex(token), role, createdBy: personId | null, createdAt, expiresAt, usedAt?, usedBy? }.
//             The token is 32 random bytes in base64url, sent once, in the link <publicUrl>/join/<token>.
//   sessions  { id: sha256hex(sessionId), personId, createdAt, expiresAt, lastSeenAt }. The session id is 32 random
//             bytes in base64url and lives only in the person's `gf_session` cookie.
//   people    Person, keyed by id; the handle is unique too. A revoked person is kept, marked `revokedAt`, so their
//             name can still be swapped for their handle in old messages; they never get a session again, and
//             their name is free for someone new.
// A lookup is by hash, so no constant-time compare is needed: finding a hash's preimage is the only way in.
// @anchor support: invite links, display names, handles and revocable sessions for the surface
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { newHandle, toHandles } from './privacy.ts';
import { FileCollection, MemoryCollection, Mutex } from './store.ts';
import type { Collection } from './store.ts';

export const INVITE_DAYS = 7;
export const SESSION_DAYS = 30;
export const COOKIE = 'gf_session';
const DAY = 24 * 3600 * 1000;
/** `lastSeenAt` is stored at most this often (on a session and its person). */
const SEEN_EVERY = 5 * 60 * 1000;

/** The plain copy of every refusal; each one says what to do instead. */
export const REFUSALS = {
  name: 'Use 1 to 40 letters, numbers or spaces.',
  short: 'Use a name with at least 3 letters.',
  reserved: 'That name is also an answer to a gate in this room, so an answer could be mistaken for it. Pick another name.',
  taken: 'Someone here already uses that name. Add an initial or pick another name.',
  invalid: 'This invite link is not valid. Check that you copied all of it, or ask for a new one.',
  used: 'This invite link has been used. Ask whoever sent it for a new one.',
  expired: 'This invite link is more than 7 days old. Ask whoever sent it for a new one.',
  ownerOnly: 'Only the owner can invite new people. Ask the owner for an invite link.',
  signIn: 'Sign in first. Open the invite link you were sent.',
  role: 'An invite is for an owner or a member.',
} as const;

export type Role = 'owner' | 'member';

export interface Person {
  id: string;
  /** `member-` plus 6 base32 characters: what runs see instead of the name. */
  handle: string;
  name: string;
  role: Role;
  joinedAt: string;
  lastSeenAt: string;
  /** Set by revokePerson. A revoked person never signs in again, but stays for `toHandles` and `excerptFor`. */
  revokedAt?: string;
}

/** The people who are still here (not revoked): the list for the UI, `taken` and owner checks. */
export function activePeople(people: Person[]): Person[] {
  return people.filter((p) => !p.revokedAt);
}

export interface InviteRecord {
  /** sha256 hex of the token. */
  id: string;
  role: Role;
  /** The owner who made it, or null for the first-run owner link. */
  createdBy: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
  /** The person it made. */
  usedBy?: string;
}

export interface SessionRecord {
  /** sha256 hex of the session id. */
  id: string;
  personId: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

export interface SurfaceStores {
  people: Collection<Person>;
  invites: Collection<InviteRecord>;
  sessions: Collection<SessionRecord>;
}

export type Refusal = { status: 400 | 401 | 403 | 409 | 410; message: string };

/** Stores in memory, for tests and throwaway servers. */
export function memoryStores(): SurfaceStores {
  return { people: new MemoryCollection(), invites: new MemoryCollection(), sessions: new MemoryCollection() };
}

/** Stores as `people.json`, `invites.json` and `sessions.json` in `dir` (created on the first write). */
export function fileStores(dir: string): SurfaceStores {
  return {
    people: new FileCollection(join(dir, 'people.json')),
    invites: new FileCollection(join(dir, 'invites.json')),
    sessions: new FileCollection(join(dir, 'sessions.json')),
  };
}

const NAME = /^[\p{L}\p{N} ]{1,40}$/u;
/** 32 bytes in base64url without padding: the shape of every token and session id. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

// The scripts a name's letters are checked against, by Script_Extensions, so a letter shared by several scripts
// (the katakana long-vowel mark ー belongs to Hiragana and Katakana) counts for each of them.
const SCRIPTS = ['Latin', 'Greek', 'Cyrillic', 'Armenian', 'Georgian', 'Hebrew', 'Arabic', 'Syriac', 'Thaana', 'Devanagari',
  'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Thai', 'Lao',
  'Tibetan', 'Myanmar', 'Khmer', 'Ethiopic', 'Cherokee', 'Mongolian', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo']
  .map((sc) => ({ sc, re: new RegExp(`^\\p{Script_Extensions=${sc}}$`, 'u') }));
// Letters of no particular script (the Hawaiian ʻokina, µ): they go with any script, so they are not counted.
const NEUTRAL = /^[\p{Script=Common}\p{Script=Inherited}]$/u;
// Scripts that may share one name: Japanese mixes Han with kana, Korean Han with Hangul, Chinese Han with Bopomofo.
const MIXES = [new Set(['Han', 'Hiragana', 'Katakana']), new Set(['Han', 'Hangul']), new Set(['Han', 'Bopomofo'])];
/** What a name's letters may come from: any one script (a script not in SCRIPTS is "Other"), or one of MIXES. */
const ALLOWED = [...SCRIPTS.map((s) => new Set([s.sc])), new Set(['Other']), ...MIXES];

/**
 * True when no single script, and no allowed mix, covers every letter of `name` (Latin with Greek, and so on). Each
 * letter counts for every script its Script_Extensions name; a letter of no particular script is skipped.
 */
function mixesScripts(name: string): boolean {
  const letters: string[][] = [];
  for (const ch of name) {
    if (!/\p{L}/u.test(ch)) continue;
    const scx = SCRIPTS.filter((s) => s.re.test(ch)).map((s) => s.sc);
    if (scx.length > 0) letters.push(scx);
    else if (!NEUTRAL.test(ch)) letters.push(['Other']);
  }
  return !ALLOWED.some((group) => letters.every((scx) => scx.some((sc) => group.has(sc))));
}

/**
 * A display name in its stored form (NFC, trimmed, inner runs of spaces made one), or null when it breaks the rule:
 * 1 to 40 letters, numbers or spaces, not only spaces, and letters from one script (a name mixing Latin with Greek
 * or Cyrillic is how one person poses as another).
 */
export function checkName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC').trim().replace(/ {2,}/gu, ' ');
  return NAME.test(name) && !mixesScripts(name) ? name : null;
}

/**
 * The key two names are compared by: compatibility-normalised (NFKC, so fullwidth letters are plain ones), fully
 * case-folded (upper then lower, so "İ" and "ß" fold too), with accents dropped (as `toHandles` matches without them,
 * two names it cannot tell apart must not both be taken), and whitespace trimmed and collapsed.
 */
export const nameKey = (n: string) =>
  n.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').trim().replace(/\s+/gu, ' ');

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const refuse = (status: Refusal['status'], message: string): Refusal => ({ status, message });

/** Names shorter than this many letters are refused: a very short name, swapped for a handle, eats ordinary words. */
export const NAME_MIN_LETTERS = 3;

/**
 * `reserved` gives the gate answers of the loaded trees: a name is refused when `toHandles` would change any of them
 * (privacy.ts), so a member named "Approve" or "Request" (against `request-changes`) cannot turn an answer into a handle.
 */
export function makeAuth({
  stores,
  now = () => Date.now(),
  publicUrl,
  reserved = () => [],
}: {
  stores: SurfaceStores;
  now?: () => number;
  publicUrl: string;
  reserved?: () => Iterable<string>;
}) {
  const { people, invites, sessions } = stores;
  const iso = (ms: number) => new Date(ms).toISOString();
  const base = publicUrl.replace(/\/+$/u, '');
  // Everything that changes who is here runs one at a time in this process: redeems (so two can never take one
  // name, one handle, or the first owner's place), invites and revokes (so a revoked owner leaves no live invite).
  const serial = new Mutex();
  // An invite from an owner who has since been revoked is dead, even if a revoke failed before deleting it.
  const issuerRevoked = async (inv: InviteRecord) => inv.createdBy !== null && !!(await people.get(inv.createdBy))?.revokedAt;
  const hasOwner = async () => activePeople(await people.list()).some((p) => p.role === 'owner');

  async function issue(role: Role, createdBy: string | null) {
    const token = secret();
    const t = now();
    const id = sha(token);
    const expiresAt = iso(t + INVITE_DAYS * DAY);
    await invites.put({ id, role, createdBy, createdAt: iso(t), expiresAt });
    return { id, link: `${base}/join/${token}`, expiresAt };
  }

  /**
   * A one-time link for a new person with `role`, asked for by `by`. `by` is looked up again, so a role is never
   * taken from the caller's word: a person who is not here (or revoked) is refused `signIn`, a member `ownerOnly`.
   * After the invite is stored the owner is checked again, and the invite is withdrawn if they were revoked meanwhile.
   */
  function createInvite(by: Person, role: Role): Promise<{ link: string; expiresAt: string } | Refusal> {
    return serial.run(async () => {
      const active = async () => {
        const who = typeof by?.id === 'string' ? await people.get(by.id) : null;
        return who && !who.revokedAt ? who : null;
      };
      const who = await active();
      if (!who) return refuse(401, REFUSALS.signIn);
      if (who.role !== 'owner') return refuse(403, REFUSALS.ownerOnly);
      if (role !== 'owner' && role !== 'member') return refuse(400, REFUSALS.role);
      const inv = await issue(role, who.id);
      if ((await active())?.role !== 'owner') {
        await invites.delete(inv.id);
        return refuse(401, REFUSALS.signIn);
      }
      return { link: inv.link, expiresAt: inv.expiresAt };
    });
  }

  /** The first owner's link, for the command line on a first run: refused `ownerOnly` once an (active) owner exists. */
  function createFirstOwnerInvite(): Promise<{ link: string; expiresAt: string } | Refusal> {
    return serial.run(async () => {
      if (await hasOwner()) return refuse(403, REFUSALS.ownerOnly);
      const inv = await issue('owner', null);
      return { link: inv.link, expiresAt: inv.expiresAt };
    });
  }

  /**
   * Uses an invite: checks the link, then the name (its form, at least NAME_MIN_LETTERS letters, and not swapped into a gate answer),
   * then (one at a time) that the name is free among active people,
   * marks the invite used in one update, and makes the person and a session. A refusal changes nothing, and a failed
   * write after the invite is marked used rolls it back. A first-owner link redeemed after an owner exists is refused
   * as used, so a stale one can never make a second owner; an invite whose owner has been revoked is refused as invalid.
   */
  async function redeemInvite(token: string, rawName: string): Promise<{ person: Person; sessionId: string } | Refusal> {
    if (typeof token !== 'string' || !SECRET.test(token)) return refuse(400, REFUSALS.invalid);
    const id = sha(token);
    const inv = await invites.get(id);
    if (!inv) return refuse(400, REFUSALS.invalid);
    if (inv.usedAt) return refuse(410, REFUSALS.used);
    const t = now();
    if (Date.parse(inv.expiresAt) <= t) return refuse(410, REFUSALS.expired);
    if (await issuerRevoked(inv)) return refuse(400, REFUSALS.invalid);
    const name = checkName(rawName);
    if (!name) return refuse(400, REFUSALS.name);
    if ((name.match(/\p{L}/gu) ?? []).length < NAME_MIN_LETTERS) return refuse(400, REFUSALS.short);
    // The scrubber itself is the test: one notion of a word, of case and of accents, so the two cannot drift.
    const probe: Person[] = [{ id: '', handle: 'member-aaaaaa', name, role: 'member', joinedAt: '', lastSeenAt: '' }];
    for (const answer of reserved()) if (toHandles(answer, probe) !== answer) return refuse(400, REFUSALS.reserved);

    return serial.run(async () => {
      const everyone = await people.list();
      const here = activePeople(everyone);
      if (inv.createdBy === null && here.some((p) => p.role === 'owner')) return refuse(410, REFUSALS.used);
      if (await issuerRevoked(inv)) return refuse(400, REFUSALS.invalid);
      if (here.some((p) => nameKey(p.name) === nameKey(name))) return refuse(409, REFUSALS.taken);

      const person: Person = {
        id: `p-${randomUUID()}`,
        // handles are never reused, revoked people's included: old records still name them
        handle: newHandle(new Set(everyone.map((p) => p.handle))),
        name,
        role: inv.role,
        joinedAt: iso(t),
        lastSeenAt: iso(t),
      };
      // One winner per invite, decided inside the collection's own lock (another process may share the file).
      let won = false;
      await invites.update(id, (rec) => {
        won = false;
        if (rec.usedAt || Date.parse(rec.expiresAt) <= t) return rec;
        won = true;
        return { ...rec, usedAt: iso(t), usedBy: person.id };
      });
      if (!won) return refuse(410, REFUSALS.used);

      const sessionId = secret();
      let personStored = false;
      try {
        if (!(await people.put(person, { ifAbsent: true }))) throw new Error(`person id ${person.id} already exists`);
        personStored = true;
        await sessions.put({ id: sha(sessionId), personId: person.id, createdAt: iso(t), expiresAt: iso(t + SESSION_DAYS * DAY), lastSeenAt: iso(t) });
      } catch (e) {
        // give the invite back, so a failed write does not spend the link
        if (personStored) await people.delete(person.id).catch(() => undefined);
        await invites
          .update(id, (rec) => {
            if (rec.usedBy !== person.id) return rec;
            const back = { ...rec };
            delete back.usedAt;
            delete back.usedBy;
            return back;
          })
          .catch(() => undefined);
        throw e;
      }
      return { person, sessionId };
    });
  }

  /**
   * The person a session id (the cookie's value) belongs to, or null. Reads the stores every time, so a revoked
   * session or person is signed out on their next request; an expired session, or one whose person is gone or
   * revoked, is deleted. Stores `lastSeenAt` at most once every 5 minutes.
   */
  async function sessionFrom(sessionId: string): Promise<Person | null> {
    if (typeof sessionId !== 'string' || !SECRET.test(sessionId)) return null;
    const sid = sha(sessionId);
    const s = await sessions.get(sid);
    if (!s) return null;
    const t = now();
    if (Date.parse(s.expiresAt) <= t) {
      await sessions.delete(sid);
      return null;
    }
    const p = await people.get(s.personId);
    if (!p || p.revokedAt) {
      await sessions.delete(sid);
      return null;
    }
    if (!(t - Date.parse(s.lastSeenAt) <= SEEN_EVERY)) {
      const seen = iso(t);
      await sessions.update(sid, (cur) => ({ ...cur, lastSeenAt: seen }));
      // revoked between the read above and this update: still nobody
      const q = await people.update(p.id, (cur) => ({ ...cur, lastSeenAt: seen }));
      return q && !q.revokedAt ? q : null;
    }
    return p;
  }

  /** Ends one session, given its session id (the cookie's value). → true when there was one. */
  async function revokeSession(sessionId: string): Promise<boolean> {
    if (typeof sessionId !== 'string' || !SECRET.test(sessionId)) return false;
    const sid = sha(sessionId);
    if (!(await sessions.get(sid))) return false;
    await sessions.delete(sid);
    return true;
  }

  /**
   * Revokes a person: marks them `revokedAt` (the record stays, so their name is still swapped for their handle in
   * old messages), and deletes every session of theirs and every invite of theirs not yet used. Their name is free
   * for someone new; their handle is never reused. It can be run again: on a person already revoked it deletes any
   * session or unused invite left by a revoke that failed part-way. → true when there is a person with that id.
   */
  function revokePerson(id: string): Promise<boolean> {
    return serial.run(async () => {
      const p = typeof id === 'string' ? await people.get(id) : null;
      if (!p) return false;
      // a second call finishes the clean-up of a revoke that failed part-way, and keeps the first revokedAt
      if (!p.revokedAt) await people.update(id, (cur) => ({ ...cur, revokedAt: cur.revokedAt ?? iso(now()) }));
      for (const s of await sessions.list()) if (s.personId === id) await sessions.delete(s.id);
      for (const i of await invites.list()) if (i.createdBy === id && !i.usedAt) await invites.delete(i.id);
      return true;
    });
  }

  return { createInvite, createFirstOwnerInvite, redeemInvite, sessionFrom, revokeSession, revokePerson };
}

/** What `makeAuth` returns. */
export type Auth = ReturnType<typeof makeAuth>;
