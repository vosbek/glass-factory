import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { activePeople, COOKIE, excerptFor, fileStores, INVITE_DAYS, makeAuth, memoryStores, REFUSALS, SESSION_DAYS, toHandles } from '../src/index.ts';
import type { Person, Refusal, Role, SurfaceStores } from '../src/index.ts';

const DAY = 24 * 3600 * 1000;
const START = Date.parse('2026-12-12T10:00:00.000Z');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const isRefusal = (x: unknown): x is Refusal => typeof x === 'object' && x !== null && 'status' in x;

function ok<T extends object>(x: T | Refusal): T {
  if (isRefusal(x)) throw new Error(`refused ${x.status}: ${x.message}`);
  return x;
}
const tokenOf = (link: string) => link.slice(link.lastIndexOf('/') + 1);

/** A fresh auth with the owner ("Demo owner") signed in, on a clock the test moves. */
async function setup(stores: SurfaceStores = memoryStores(), reserved?: () => Iterable<string>) {
  const clock = { t: START };
  const auth = makeAuth({ stores, now: () => clock.t, publicUrl: 'http://127.0.0.1:4317/', ...(reserved ? { reserved } : {}) });
  const boot = ok(await auth.createFirstOwnerInvite());
  const { person: owner, sessionId: ownerSession } = ok(await auth.redeemInvite(tokenOf(boot.link), 'Demo owner'));
  const join = async (name: string, by: Person = owner) => ok(await auth.redeemInvite(tokenOf(ok(await auth.createInvite(by, 'member')).link), name));
  return { stores, clock, auth, owner, ownerSession, join };
}

describe('invite sign-in', () => {
  it('names its constants', () => {
    expect([INVITE_DAYS, SESSION_DAYS, COOKIE]).toEqual([7, 30, 'gf_session']);
  });

  it('invite link redeems once', async () => {
    const { auth, owner, clock } = await setup();
    expect(owner).toMatchObject({ name: 'Demo owner', role: 'owner' });
    const inv = ok(await auth.createInvite(owner, 'member'));
    expect(inv.link).toMatch(/^http:\/\/127\.0\.0\.1:4317\/join\/[A-Za-z0-9_-]{43}$/);
    expect(inv.expiresAt).toBe(new Date(clock.t + INVITE_DAYS * DAY).toISOString());
    const r = ok(await auth.redeemInvite(tokenOf(inv.link), 'Ana Lima'));
    expect(r.person).toMatchObject({ name: 'Ana Lima', role: 'member', joinedAt: new Date(START).toISOString() });
    expect(r.person.handle).toMatch(/^member-[a-z2-7]{6}$/);
    expect(r.sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await auth.sessionFrom(r.sessionId)).toEqual(r.person);
    expect(await auth.redeemInvite(tokenOf(inv.link), 'Sam Ortiz')).toEqual({ status: 410, message: REFUSALS.used });
  });

  it('two people racing one invite: exactly one gets in', async () => {
    const { auth, owner, stores } = await setup();
    const token = tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    const [a, b] = await Promise.all([auth.redeemInvite(token, 'Ana Lima'), auth.redeemInvite(token, 'Sam Ortiz')]);
    expect([a, b].filter(isRefusal)).toEqual([{ status: 410, message: REFUSALS.used }]);
    expect(await stores.people.list()).toHaveLength(2);
  });

  it('two invites racing one name: exactly one gets it', async () => {
    const { auth, owner, stores } = await setup();
    const t1 = tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    const t2 = tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    const rs = await Promise.all([auth.redeemInvite(t1, 'Ana Lima'), auth.redeemInvite(t2, 'ana lima')]);
    expect(rs.filter(isRefusal)).toEqual([{ status: 409, message: REFUSALS.taken }]);
    expect((await stores.people.list()).map((p) => p.name).sort()).toEqual(['Ana Lima', 'Demo owner']);
  });

  it('refusals', async () => {
    const { auth, owner, clock, join } = await setup(memoryStores(), () => ['approve', 'reject', 'send back', 'request-changes']);
    const fresh = async () => tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    const seen = new Set<string>();
    const expectRefusal = (got: unknown, status: Refusal['status'], key: keyof typeof REFUSALS) => {
      expect(got).toEqual({ status, message: REFUSALS[key] });
      seen.add(key);
    };

    // invalid token shape, and a well-formed token nobody issued
    expectRefusal(await auth.redeemInvite('not-a-token', 'Ana Lima'), 400, 'invalid');
    expectRefusal(await auth.redeemInvite(`${await fresh()}x`, 'Ana Lima'), 400, 'invalid');
    expectRefusal(await auth.redeemInvite('A'.repeat(43), 'Ana Lima'), 400, 'invalid');
    // used
    const used = await fresh();
    ok(await auth.redeemInvite(used, 'Ana Lima'));
    expectRefusal(await auth.redeemInvite(used, 'Sam Ortiz'), 410, 'used');
    // expired at INVITE_DAYS + 1 ms; valid 1 ms before the INVITE_DAYS mark
    const late = await fresh();
    const early = await fresh();
    clock.t += INVITE_DAYS * DAY - 1;
    ok(await auth.redeemInvite(early, 'Early Bird'));
    clock.t += 2;
    expectRefusal(await auth.redeemInvite(late, 'Sam Ortiz'), 410, 'expired');
    clock.t = START;
    // a taken name, case-insensitive, after trimming and collapsing inner spaces
    expectRefusal(await auth.redeemInvite(await fresh(), '  ana   LIMA '), 409, 'taken');
    expectRefusal(await auth.redeemInvite(await fresh(), 'DEMO OWNER'), 409, 'taken');
    // a bad name
    for (const bad of ['', '   ', 'x'.repeat(41), 'Ana <b>', "Sam O'Brien", 'Ana\tLima', 'Sam‮Ortiz', 'Ana 🙂']) {
      expectRefusal(await auth.redeemInvite(await fresh(), bad), 400, 'name');
    }
    // a name of fewer than 3 letters (digits and spaces do not count)
    for (const short of ['Al', 'A 1', 'Bo 12', 'x']) expectRefusal(await auth.redeemInvite(await fresh(), short), 400, 'short');
    // a name that the room's scrubber would swap into a gate answer: the whole answer or a word of one, ignoring case and
    // accents, where a hyphen splits words as it does for the scrubber ("Request" would turn request-changes into a handle)
    for (const word of ['Approve', 'REJECT', 'Send', 'back', 'send  back', 'Appróve', 'Request', 'changes']) expectRefusal(await auth.redeemInvite(await fresh(), word), 400, 'reserved');
    expect(ok(await auth.redeemInvite(await fresh(), 'Approver Lee')).person.name).toBe('Approver Lee');
    // the scrubber would leave request-changes alone for this name (a hyphen is not a space), so it may join
    expect(ok(await auth.redeemInvite(await fresh(), 'Request Changes')).person.name).toBe('Request Changes');
    // a member creating an invite
    const sam = await join('Sam Ortiz');
    expectRefusal(await auth.createInvite(sam.person, 'member'), 403, 'ownerOnly');
    expectRefusal(await auth.createInvite({ ...sam.person, role: 'owner' }, 'member'), 403, 'ownerOnly');
    // a first-owner link once an owner exists
    expectRefusal(await auth.createFirstOwnerInvite(), 403, 'ownerOnly');
    // a role that is neither owner nor member (from an untyped request body)
    expectRefusal(await auth.createInvite(owner, 'admin' as Role), 400, 'role');
    // a caller who is not (or no longer) here
    expectRefusal(await auth.createInvite({ ...owner, id: 'p-nobody' }, 'member'), 401, 'signIn');

    expect([...seen].sort()).toEqual(Object.keys(REFUSALS).sort());
  });

  it('a refused redeem leaves the invite usable', async () => {
    const { auth, owner } = await setup();
    const token = tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    expect(await auth.redeemInvite(token, 'demo owner')).toEqual({ status: 409, message: REFUSALS.taken });
    expect(await auth.redeemInvite(token, '')).toEqual({ status: 400, message: REFUSALS.name });
    expect(ok(await auth.redeemInvite(token, 'Ana Lima')).person.name).toBe('Ana Lima');
  });

  it('keeps names in their tidy form and accepts letters and numbers in any script', async () => {
    const { join } = await setup();
    expect((await join('  Sam   Ortiz ')).person.name).toBe('Sam Ortiz');
    expect((await join('José Núñez 2')).person.name).toBe('José Núñez 2');
    expect((await join('José B')).person.name).toBe('José B');
    expect((await join('x'.repeat(40))).person.name).toBe('x'.repeat(40));
  });

  it('gives every person a distinct handle', async () => {
    const { join, stores } = await setup();
    for (const n of ['Ana Lima', 'Sam Ortiz', 'Pat One', 'Pat Two']) await join(n);
    const handles = (await stores.people.list()).map((p) => p.handle);
    expect(new Set(handles).size).toBe(5);
    for (const h of handles) expect(h).toMatch(/^member-[a-z2-7]{6}$/);
  });

  it('an owner may invite another owner', async () => {
    const { auth, owner } = await setup();
    const r = ok(await auth.redeemInvite(tokenOf(ok(await auth.createInvite(owner, 'owner')).link), 'Ana Lima'));
    expect(r.person.role).toBe('owner');
  });

  it('a first-run link left over once an owner exists cannot make a second owner', async () => {
    const stores = memoryStores();
    const auth = makeAuth({ stores, now: () => START, publicUrl: 'http://127.0.0.1:4317' });
    const first = tokenOf(ok(await auth.createFirstOwnerInvite()).link);
    const second = tokenOf(ok(await auth.createFirstOwnerInvite()).link);
    ok(await auth.redeemInvite(first, 'Demo owner'));
    expect(await auth.redeemInvite(second, 'Ana Lima')).toEqual({ status: 410, message: REFUSALS.used });
    expect(await stores.people.list()).toHaveLength(1);
  });

  it('session expires after SESSION_DAYS', async () => {
    const { auth, clock, join, stores } = await setup();
    const ana = await join('Ana Lima');
    clock.t += SESSION_DAYS * DAY - 1;
    expect((await auth.sessionFrom(ana.sessionId))?.name).toBe('Ana Lima');
    clock.t += 1;
    expect(await auth.sessionFrom(ana.sessionId)).toBeNull();
    expect(await stores.sessions.get(sha(ana.sessionId))).toBeNull();
  });

  it('stores lastSeenAt at most once every 5 minutes', async () => {
    const { auth, clock, join, stores } = await setup();
    const ana = await join('Ana Lima');
    const seen = async () => [(await stores.sessions.get(sha(ana.sessionId)))!.lastSeenAt, (await stores.people.get(ana.person.id))!.lastSeenAt];
    const iso = (ms: number) => new Date(ms).toISOString();
    clock.t = START + 5 * 60 * 1000;
    await auth.sessionFrom(ana.sessionId);
    expect(await seen()).toEqual([iso(START), iso(START)]);
    clock.t += 1;
    await auth.sessionFrom(ana.sessionId);
    expect(await seen()).toEqual([iso(clock.t), iso(clock.t)]);
  });

  it('sessionFrom refuses garbage and unknown ids', async () => {
    const { auth } = await setup();
    expect(await auth.sessionFrom('')).toBeNull();
    expect(await auth.sessionFrom('short')).toBeNull();
    expect(await auth.sessionFrom('A'.repeat(43))).toBeNull();
  });

  it('revokeSession ends one session', async () => {
    const { auth, join, ownerSession } = await setup();
    const ana = await join('Ana Lima');
    expect(await auth.revokeSession(ana.sessionId)).toBe(true);
    expect(await auth.revokeSession(ana.sessionId)).toBe(false);
    expect(await auth.sessionFrom(ana.sessionId)).toBeNull();
    expect((await auth.sessionFrom(ownerSession))?.name).toBe('Demo owner');
  });

  it('revokePerson ends every session', async () => {
    const { auth, join, stores, ownerSession } = await setup();
    const ana = await join('Ana Lima');
    // a second session for the same person (another device)
    const other = 'B'.repeat(43);
    const rec = (await stores.sessions.get(sha(ana.sessionId)))!;
    await stores.sessions.put({ ...rec, id: sha(other) });
    expect((await auth.sessionFrom(other))?.name).toBe('Ana Lima');

    expect(await auth.revokePerson(ana.person.id)).toBe(true);
    expect(await auth.sessionFrom(ana.sessionId)).toBeNull();
    expect(await auth.sessionFrom(other)).toBeNull();
    expect((await stores.sessions.list()).filter((s) => s.personId === ana.person.id)).toEqual([]);
    expect((await stores.people.get(ana.person.id))?.revokedAt).toBe(new Date(START).toISOString());
    // a second revoke is allowed (it finishes any clean-up left over) and keeps the first revokedAt
    expect(await auth.revokePerson(ana.person.id)).toBe(true);
    expect(await auth.revokePerson('p-nobody')).toBe(false);
    expect((await auth.sessionFrom(ownerSession))?.name).toBe('Demo owner');
  });

  it('a revoked person never gets a session again, and their name is free for someone new', async () => {
    const { auth, join, stores } = await setup();
    const ana = await join('Ana Lima');
    const rec = (await stores.sessions.get(sha(ana.sessionId)))!;
    await auth.revokePerson(ana.person.id);
    // even a session record that survived (another process, a restore) signs nobody in, and is deleted
    await stores.sessions.put(rec);
    expect(await auth.sessionFrom(ana.sessionId)).toBeNull();
    expect(await stores.sessions.get(rec.id)).toBeNull();
    expect(await auth.createInvite(ana.person, 'member')).toEqual({ status: 401, message: REFUSALS.signIn });
    const again = await join('Ana Lima');
    expect(again.person.handle).not.toBe(ana.person.handle);
    expect(activePeople(await stores.people.list()).map((p) => p.name).sort()).toEqual(['Ana Lima', 'Demo owner']);
    expect(await stores.people.list()).toHaveLength(3);
  });

  it('excerpt after revoke still replaces the revoked name', async () => {
    const { auth, join, stores } = await setup();
    const ana = await join('Ana Lima');
    const sam = await join('Sam Ortiz');
    await auth.revokePerson(ana.person.id);
    const everyone = await stores.people.list();
    const messages = [
      { author: ana.person.id, text: 'I found the bug in the export' },
      { author: sam.person.id, text: 'Ana Lima found the bug in the export' },
    ];
    const x = excerptFor(messages, everyone);
    expect(x).not.toContain('Ana Lima');
    expect(x).not.toContain(ana.person.id);
    expect(x.split('\n').slice(1)).toEqual([
      `${ana.person.handle}: I found the bug in the export`,
      `${sam.person.handle}: ${ana.person.handle} found the bug in the export`,
    ]);
    expect(toHandles('fix what ana lima found', everyone)).toBe(`fix what ${ana.person.handle} found`);
  });

  it('revokePerson deletes the revoked owner\'s unused invites', async () => {
    const { auth, owner, stores } = await setup();
    const second = ok(await auth.redeemInvite(tokenOf(ok(await auth.createInvite(owner, 'owner')).link), 'Ana Lima')).person;
    const usedLink = ok(await auth.createInvite(second, 'member'));
    ok(await auth.redeemInvite(tokenOf(usedLink.link), 'Sam Ortiz'));
    const pending = tokenOf(ok(await auth.createInvite(second, 'member')).link);
    const ownersOwn = tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    expect(await auth.revokePerson(second.id)).toBe(true);
    expect(await auth.redeemInvite(pending, 'Pat One')).toEqual({ status: 400, message: REFUSALS.invalid });
    expect((await stores.invites.list()).filter((i) => i.createdBy === second.id).map((i) => !!i.usedAt)).toEqual([true]);
    expect(ok(await auth.redeemInvite(ownersOwn, 'Pat Two')).person.name).toBe('Pat Two');
  });

  it('revokePerson racing createInvite never leaves a live invite from the revoked owner', async () => {
    for (let i = 0; i < 10; i++) {
      const { auth, owner, stores } = await setup();
      const ana = ok(await auth.redeemInvite(tokenOf(ok(await auth.createInvite(owner, 'owner')).link), 'Ana Lima')).person;
      const [made] = await Promise.all([auth.createInvite(ana, 'member'), auth.revokePerson(ana.id)]);
      expect((await stores.invites.list()).filter((r) => r.createdBy === ana.id && !r.usedAt)).toEqual([]);
      if (!isRefusal(made)) expect(await auth.redeemInvite(tokenOf(made.link), 'Pat One')).toEqual({ status: 400, message: REFUSALS.invalid });
    }
  });

  it('sessionFrom gives nobody when the person is revoked while their lastSeenAt is stored', async () => {
    const { auth, join, stores, clock } = await setup();
    const ana = await join('Ana Lima');
    clock.t += 10 * 60 * 1000; // past the 5 minute mark, so sessionFrom stores lastSeenAt
    const get = stores.people.get.bind(stores.people);
    stores.people.get = async (id) => {
      const p = await get(id);
      // the revoke lands between sessionFrom's read and its lastSeenAt update
      if (p?.id === ana.person.id) await stores.people.update(id, (cur) => ({ ...cur, revokedAt: new Date(clock.t).toISOString() }));
      return p;
    };
    expect(await auth.sessionFrom(ana.sessionId)).toBeNull();
  });

  it('revokePerson can be run again to finish a revoke that failed part-way', async () => {
    const { auth, owner, stores, clock } = await setup();
    const second = ok(await auth.redeemInvite(tokenOf(ok(await auth.createInvite(owner, 'owner')).link), 'Ana Lima')).person;
    const pending = tokenOf(ok(await auth.createInvite(second, 'member')).link);
    const list = stores.invites.list.bind(stores.invites);
    stores.invites.list = async () => {
      throw new Error('disk busy');
    };
    await expect(auth.revokePerson(second.id)).rejects.toThrow('disk busy');
    stores.invites.list = list;
    const revokedAt = (await stores.people.get(second.id))!.revokedAt;
    expect(revokedAt).toBe(new Date(START).toISOString());
    expect((await stores.invites.list()).filter((i) => i.createdBy === second.id)).toHaveLength(1);
    clock.t += 1000;
    expect(await auth.revokePerson(second.id)).toBe(true);
    expect((await stores.invites.list()).filter((i) => i.createdBy === second.id)).toEqual([]);
    expect((await stores.people.get(second.id))!.revokedAt).toBe(revokedAt);
    expect(await auth.redeemInvite(pending, 'Pat One')).toEqual({ status: 400, message: REFUSALS.invalid });
  });

  it('an invite from a revoked owner is refused as invalid, even if the revoke left it behind', async () => {
    const { auth, owner, stores } = await setup();
    const second = ok(await auth.redeemInvite(tokenOf(ok(await auth.createInvite(owner, 'owner')).link), 'Ana Lima')).person;
    const pending = tokenOf(ok(await auth.createInvite(second, 'member')).link);
    // a revoke that marked the person and stopped before deleting their invites
    await stores.people.update(second.id, (cur) => ({ ...cur, revokedAt: new Date(START).toISOString() }));
    expect(await auth.redeemInvite(pending, 'Pat One')).toEqual({ status: 400, message: REFUSALS.invalid });
    expect((await stores.people.list()).map((p) => p.name).sort()).toEqual(['Ana Lima', 'Demo owner']);
  });

  it('createFirstOwnerInvite works only while no active owner exists', async () => {
    const stores = memoryStores();
    const auth = makeAuth({ stores, now: () => START, publicUrl: 'http://127.0.0.1:4317' });
    const r = ok(await auth.redeemInvite(tokenOf(ok(await auth.createFirstOwnerInvite()).link), 'Demo owner'));
    expect(r.person.role).toBe('owner');
    expect(await auth.createFirstOwnerInvite()).toEqual({ status: 403, message: REFUSALS.ownerOnly });
    await auth.revokePerson(r.person.id);
    expect(ok(await auth.createFirstOwnerInvite()).link).toMatch(/\/join\/[A-Za-z0-9_-]{43}$/);
  });

  it('look-alike names are refused or taken', async () => {
    const { auth, owner, join } = await setup();
    await join('Ana Lima');
    const fresh = async () => tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    const taken = { status: 409, message: REFUSALS.taken };
    const name = { status: 400, message: REFUSALS.name };
    expect(await auth.redeemInvite(await fresh(), '\uff21\uff4e\uff41 \uff2c\uff49\uff4d\uff41')).toEqual(taken); // fullwidth
    expect(await auth.redeemInvite(await fresh(), '\u0391na Lima')).toEqual(name); // Greek capital alpha
    expect(await auth.redeemInvite(await fresh(), 'ANA L\u0130MA')).toEqual(taken); // Turkish dotted capital I
    expect(await auth.redeemInvite(await fresh(), '\u00c1na Lima')).toEqual(taken); // an accent
    expect(await auth.redeemInvite(await fresh(), 'Sam \u041ertiz')).toEqual(name); // Cyrillic O in a Latin name
  });

  it('letters of no particular script do not count as a mix', async () => {
    const { join, auth, owner } = await setup();
    // katakana with the long-vowel mark (Common, used by Hiragana and Katakana), and a Latin name with an okina
    for (const n of ['\u30e6\u30fc\u30ea', '\u5c71\u7530 \u30e6\u30fc\u30ea', 'Ka\u02bbiulani', '\u30e9\u30fc\u30e1\u30f3', 'Ana \u00b5']) {
      expect((await join(n)).person.name).toBe(n);
    }
    const fresh = async () => tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    for (const n of ['\u0391na Lima', 'Sam \u041ertiz', '\u0405\u0430m', '\u039flga Ortiz']) {
      expect(await auth.redeemInvite(await fresh(), n)).toEqual({ status: 400, message: REFUSALS.name });
    }
  });

  it('a name may use one script, or the scripts Japanese, Korean and Chinese mix', async () => {
    const { join } = await setup();
    for (const n of ['\u5c71\u7530 \u306f\u306a\u3053', '\u5c71\u7530 \u30cf\u30ca\u30b3', '\uae40 \ubbfc\uc900', '\u0410\u043d\u043d\u0430 \u041f\u0435\u0442\u0440\u043e\u0432\u0430', '\u0391\u03bd\u03bd\u03b1']) {
      expect((await join(n)).person.name).toBe(n);
    }
  });

  it('a failed write after the invite is marked used rolls the invite back', async () => {
    const { auth, owner, stores } = await setup();
    const token = tokenOf(ok(await auth.createInvite(owner, 'member')).link);
    const put = stores.sessions.put.bind(stores.sessions);
    stores.sessions.put = async () => {
      throw new Error('disk full');
    };
    await expect(auth.redeemInvite(token, 'Ana Lima')).rejects.toThrow('disk full');
    stores.sessions.put = put;
    expect((await stores.people.list()).map((p) => p.name)).toEqual(['Demo owner']);
    const inv = (await stores.invites.get(sha(token)))!;
    expect([inv.usedAt, inv.usedBy]).toEqual([undefined, undefined]);
    expect(ok(await auth.redeemInvite(token, 'Ana Lima')).person.name).toBe('Ana Lima');
  });

  it('stores only hashes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gf-surface-auth-'));
    const { auth, owner, ownerSession, join: add } = await setup(fileStores(dir));
    const secrets = [ownerSession];
    const ana = await add('Ana Lima');
    secrets.push(ana.sessionId);
    const pending = ok(await auth.createInvite(owner, 'member'));
    secrets.push(tokenOf(pending.link));
    const used = ok(await auth.createInvite(owner, 'member'));
    secrets.push(tokenOf(used.link), ok(await auth.redeemInvite(tokenOf(used.link), 'Sam Ortiz')).sessionId);

    const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    expect(files).toEqual(['invites.json', 'people.json', 'sessions.json']);
    const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    for (const s of secrets) {
      expect(all).not.toContain(s);
      expect(all).toContain(sha(s));
    }
  });
});
