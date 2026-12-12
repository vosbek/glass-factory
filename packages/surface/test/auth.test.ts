import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COOKIE, fileStores, INVITE_DAYS, makeAuth, memoryStores, REFUSALS, SESSION_DAYS } from '../src/index.ts';
import type { Person, Refusal, SurfaceStores } from '../src/index.ts';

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
async function setup(stores: SurfaceStores = memoryStores()) {
  const clock = { t: START };
  const auth = makeAuth({ stores, now: () => clock.t, publicUrl: 'http://127.0.0.1:4317/' });
  const boot = ok(await auth.createInvite(null, 'owner'));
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
    const { auth, owner, clock, join } = await setup();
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
    // a member creating an invite
    const sam = await join('Sam Ortiz');
    expectRefusal(await auth.createInvite(sam.person, 'member'), 403, 'ownerOnly');
    expectRefusal(await auth.createInvite({ ...sam.person, role: 'owner' }, 'member'), 403, 'ownerOnly');
    // no caller once an owner exists
    expectRefusal(await auth.createInvite(null, 'owner'), 403, 'ownerOnly');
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
    const first = tokenOf(ok(await auth.createInvite(null, 'owner')).link);
    const second = tokenOf(ok(await auth.createInvite(null, 'owner')).link);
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
    expect(await stores.people.get(ana.person.id)).toBeNull();
    expect(await auth.revokePerson(ana.person.id)).toBe(false);
    expect((await auth.sessionFrom(ownerSession))?.name).toBe('Demo owner');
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
