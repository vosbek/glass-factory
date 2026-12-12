// Sign-in (design §9.1): one-time invite links, display names and revocable sessions. No passwords and no accounts
// anywhere else. A person picks a name when they redeem an invite; they also get a handle, which is all a run ever
// sees of them (privacy.ts).
//
// Stored records hold only sha256 hashes of secrets, never the secrets:
//   invites   { id: sha256hex(token), role, createdBy: personId | null, createdAt, expiresAt, usedAt?, usedBy? }.
//             The token is 32 random bytes in base64url, sent once, in the link <publicUrl>/join/<token>.
//   sessions  { id: sha256hex(sessionId), personId, createdAt, expiresAt, lastSeenAt }. The session id is 32 random
//             bytes in base64url and lives only in the person's `gf_session` cookie.
//   people    Person, keyed by id; the handle is unique too.
// A lookup is by hash, so no constant-time compare is needed: finding a hash's preimage is the only way in.
// @anchor support: invite links, display names, handles and revocable sessions for the surface
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { newHandle } from './privacy.ts';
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
  taken: 'Someone here already uses that name. Add an initial or pick another name.',
  invalid: 'This invite link is not valid. Check that you copied all of it, or ask for a new one.',
  used: 'This invite link has been used. Ask whoever sent it for a new one.',
  expired: 'This invite link is more than 7 days old. Ask whoever sent it for a new one.',
  ownerOnly: 'Only the owner can invite new people. Ask the owner for an invite link.',
  signIn: 'Sign in first. Open the invite link you were sent.',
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

/**
 * A display name in its stored form (NFC, trimmed, inner runs of spaces made one), or null when it breaks the rule:
 * 1 to 40 letters, numbers or spaces, and not only spaces.
 */
export function checkName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC').trim().replace(/ {2,}/gu, ' ');
  return NAME.test(name) ? name : null;
}

/** Two names are the same when they match ignoring case, edge whitespace and the length of inner whitespace runs. */
const nameKey = (n: string) => n.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const refuse = (status: Refusal['status'], message: string): Refusal => ({ status, message });

export function makeAuth({ stores, now = () => Date.now(), publicUrl }: { stores: SurfaceStores; now?: () => number; publicUrl: string }) {
  const { people, invites, sessions } = stores;
  const iso = (ms: number) => new Date(ms).toISOString();
  const base = publicUrl.replace(/\/+$/u, '');
  // Redeems run one at a time in this process, so two can never take one name, one handle, or the first owner's place.
  const redeeming = new Mutex();

  /**
   * A one-time link for a new person with `role`. `by` is the owner asking; it is looked up again, so a role is never
   * taken from the caller's word. `by === null` (the command line on a first run) is allowed only while no owner
   * exists.
   */
  async function createInvite(by: Person | null, role: Role): Promise<{ link: string; expiresAt: string } | Refusal> {
    if (role !== 'owner' && role !== 'member') return refuse(400, 'An invite is for an owner or a member.');
    let createdBy: string | null = null;
    if (by === null) {
      if ((await people.list()).some((p) => p.role === 'owner')) return refuse(403, REFUSALS.ownerOnly);
    } else {
      const who = typeof by?.id === 'string' ? await people.get(by.id) : null;
      if (!who) return refuse(401, REFUSALS.signIn);
      if (who.role !== 'owner') return refuse(403, REFUSALS.ownerOnly);
      createdBy = who.id;
    }
    const token = secret();
    const t = now();
    const expiresAt = iso(t + INVITE_DAYS * DAY);
    await invites.put({ id: sha(token), role, createdBy, createdAt: iso(t), expiresAt });
    return { link: `${base}/join/${token}`, expiresAt };
  }

  /**
   * Uses an invite: checks the link, then the name, then (one redeem at a time) that the name is free, marks the
   * invite used in one update, and makes the person and a session. A refusal changes nothing. A first-run link
   * redeemed after an owner exists is refused as used, so a stale one can never make a second owner.
   */
  async function redeemInvite(token: string, rawName: string): Promise<{ person: Person; sessionId: string } | Refusal> {
    if (typeof token !== 'string' || !SECRET.test(token)) return refuse(400, REFUSALS.invalid);
    const id = sha(token);
    const inv = await invites.get(id);
    if (!inv) return refuse(400, REFUSALS.invalid);
    if (inv.usedAt) return refuse(410, REFUSALS.used);
    const t = now();
    if (Date.parse(inv.expiresAt) <= t) return refuse(410, REFUSALS.expired);
    const name = checkName(rawName);
    if (!name) return refuse(400, REFUSALS.name);

    return redeeming.run(async () => {
      const everyone = await people.list();
      if (inv.createdBy === null && everyone.some((p) => p.role === 'owner')) return refuse(410, REFUSALS.used);
      if (everyone.some((p) => nameKey(p.name) === nameKey(name))) return refuse(409, REFUSALS.taken);

      const person: Person = {
        id: `p-${randomUUID()}`,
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

      if (!(await people.put(person, { ifAbsent: true }))) throw new Error(`person id ${person.id} already exists`);
      const sessionId = secret();
      await sessions.put({ id: sha(sessionId), personId: person.id, createdAt: iso(t), expiresAt: iso(t + SESSION_DAYS * DAY), lastSeenAt: iso(t) });
      return { person, sessionId };
    });
  }

  /**
   * The person a session id (the cookie's value) belongs to, or null. Reads the stores every time, so a revoked
   * session or person is signed out on their next request; an expired session, or one whose person is gone, is
   * deleted. Stores `lastSeenAt` at most once every 5 minutes.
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
    if (!p) {
      await sessions.delete(sid);
      return null;
    }
    if (!(t - Date.parse(s.lastSeenAt) <= SEEN_EVERY)) {
      const seen = iso(t);
      await sessions.update(sid, (cur) => ({ ...cur, lastSeenAt: seen }));
      return (await people.update(p.id, (cur) => ({ ...cur, lastSeenAt: seen }))) ?? null;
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
   * Removes a person: every session of theirs, every invite of theirs not yet used, then the person. Their name and
   * handle are free again afterwards. → true when there was such a person.
   */
  async function revokePerson(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !(await people.get(id))) return false;
    for (const s of await sessions.list()) if (s.personId === id) await sessions.delete(s.id);
    for (const i of await invites.list()) if (i.createdBy === id && !i.usedAt) await invites.delete(i.id);
    await people.delete(id);
    return true;
  }

  return { createInvite, redeemInvite, sessionFrom, revokeSession, revokePerson };
}

/** What `makeAuth` returns. */
export type Auth = ReturnType<typeof makeAuth>;
