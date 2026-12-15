// End to end: two people in one room, against `gf surface serve --demo` on a temp state directory and a free loopback
// port. The owner ("Ines Duarte") joins from the printed link and invites a member ("Rui Costa"); the demo seed's own
// people are Ana Lima, Sam Ortiz and Demo owner. The scenarios share the room and run in order, as the reference's
// review.test.py did. Every wait is on a state of the page, bounded; none sleeps for a fixed time. Invite links and
// cookies are never printed.
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { freePort, redact, removeState, startSurface, tempState } from './server.ts';
import type { Running } from './server.ts';

const OWNER = 'Ines Duarte';
const MEMBER = 'Rui Costa';
/** Every display name in the room: the seed's and the two joined here. None may reach a run. */
const NAMES = ['Ana Lima', 'Sam Ortiz', 'Demo owner', OWNER, MEMBER];
const GATE_TREE = 'case';
const RECORDED = 'Your answer is recorded and shared with the room.';
const ANNOUNCED = 'Answer recorded and shared with the room.';
const WIDTHS = [1440, 1024, 720, 390] as const;

test.describe.configure({ mode: 'serial' });

let stateDir = '';
let port = 0;
let server: Running;
let owner: Page;
let member: Page;
let ownerContext: BrowserContext;
let memberContext: BrowserContext;
/** Set by the scenarios, read by the later ones. */
const runs: { approved?: string; rejected?: string; city?: string } = {};
let memberHandle = '';

// ---------------------------------------------------------------------------------------------------------------
// Helpers

/**
 * Opens a join link and joins as `name`. A failure anywhere in it (the goto, or a call log that says where the page
 * navigated) is thrown again with the link redacted, and without the original error's stack or call log.
 */
async function join(page: Page, link: string, name: string): Promise<void> {
  try {
    await page.goto(link);
    await page.getByLabel('Name shown to teammates').fill(name);
    await page.getByRole('button', { name: 'Join room' }).click();
    await expect(page.getByRole('heading', { name: 'Shared room', exact: true })).toBeVisible();
  } catch (e) {
    throw new Error(`joining as ${name} failed: ${redact(e instanceof Error ? e.message : String(e))}`);
  }
}

/** Goes to an in-app path the way a link does, so the live connection stays open. */
async function visit(page: Page, to: string): Promise<void> {
  await page.evaluate((p) => {
    history.pushState(null, '', p);
    dispatchEvent(new PopStateEvent('popstate'));
  }, to);
}

const feed = (page: Page): Locator => page.getByRole('region', { name: 'Room messages' });
const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message to the shared room' });
const decisions = (page: Page): Locator => page.getByRole('region', { name: 'Open decisions' });
/** The open decision card of the run whose request is `request`. */
const card = (page: Page, request: string): Locator =>
  decisions(page).getByRole('article', { name: 'Needs a decision' }).filter({ has: page.getByRole('heading', { name: request, exact: true }) });

/** Posts `text` to the room from the Room tab. */
async function say(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(composer(page)).toHaveValue('');
}

/** Posts a room command and returns the id of the run it started, read from the room's "Started run" message. */
async function command(page: Page, text: string): Promise<string> {
  const started = feed(page).getByRole('article').filter({ hasText: /Started run r-/ });
  const before = await started.count();
  await say(page, text);
  await expect(started).toHaveCount(before + 1);
  const said = (await started.last().textContent()) ?? '';
  const id = /Started run (r-[\w-]+)/.exec(said)?.[1];
  expect(id, 'the run id in the room').toBeTruthy();
  return id!;
}

/**
 * Starts collecting, afresh, what a page says about an answer: the card's note and the polite live region. Both are
 * caught as they are added, since a card goes away (or is redrawn) as the run moves on, and the region clears after
 * 5 s. Installed after the page's last navigation.
 */
async function collectNotes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { gfNotes?: string[] };
    if (w.gfNotes) {
      w.gfNotes.length = 0;
      return;
    }
    const notes: string[] = [];
    w.gfNotes = notes;
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.target instanceof Element && r.target.id === 'toast' && r.target.textContent) notes.push(r.target.textContent);
        for (const n of r.addedNodes)
          if (n instanceof Element) for (const x of [n, ...n.querySelectorAll('.answered-note')]) if (x.classList.contains('answered-note')) notes.push(x.textContent ?? '');
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
}
/** What the page said about an answer since `collectNotes`: `recorded`, `already` (with the note), or nothing. */
async function answerSeen(page: Page): Promise<{ recorded: boolean; already: string | null }> {
  const said = await page.evaluate(() => (window as unknown as { gfNotes?: string[] }).gfNotes ?? []);
  return {
    recorded: said.some((n) => n === RECORDED || n === ANNOUNCED),
    already: said.find((n) => n.startsWith('Already answered by ')) ?? null,
  };
}

/** Opens the decision form of a card and fills it, leaving the submit to the caller. */
async function fillAnswer(page: Page, request: string, answer: string, reason: string): Promise<Locator> {
  await card(page, request).getByRole('button', { name: 'Review decision' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: answer }).check();
  await dialog.getByLabel('Reason').fill(reason);
  return dialog.getByRole('button', { name: 'Record answer' });
}

/** The run's recorded events, from its events file. */
function events(run: string): { kind: string; stage: string | null; payload: Record<string, unknown> }[] {
  return readFileSync(path.join(stateDir, 'runs', run, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as { kind: string; stage: string | null; payload: Record<string, unknown> });
}

/** Waits until the run's events file holds an event of `kind`. */
async function recorded(run: string, kind: string): Promise<void> {
  await expect.poll(() => events(run).some((e) => e.kind === kind), { timeout: 30_000, message: `${run} records ${kind}` }).toBe(true);
}

/** Every file under a directory. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

/** Waits for the screen to settle: its heading drawn and nothing in the main region still loading. */
async function settled(page: Page): Promise<void> {
  await expect(page.locator('main h1').first()).toBeVisible();
  await expect(page.locator('main .loading')).toHaveCount(0);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function newPerson(browser: Browser): Promise<[BrowserContext, Page]> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error(`page error: ${redact(e.message)}`));
  return [context, page];
}

// ---------------------------------------------------------------------------------------------------------------

test.beforeAll(async ({ browser }) => {
  stateDir = tempState();
  port = await freePort();
  server = await startSurface(stateDir, port);
  [ownerContext, owner] = await newPerson(browser);
  [memberContext, member] = await newPerson(browser);
});

// The failure screenshots CI keeps: both people's pages, with the invite link masked.
test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  for (const [who, page] of [['owner', owner], ['member', member]] as const) {
    if (!page || page.isClosed()) continue;
    await page.screenshot({ path: info.outputPath(`${who}.png`), mask: [page.getByLabel('Invitation link')], timeout: 10_000 }).catch(() => undefined);
  }
});

test.afterAll(async () => {
  await ownerContext?.close();
  await memberContext?.close();
  await server?.stop();
  if (stateDir) removeState(stateDir);
});

test('a member answers a gate the room started, and the owner sees it live', async () => {
  // 1. The owner joins from the printed link.
  expect(server.link, 'the demo prints an owner link').toBeTruthy();
  await join(owner, server.link!, OWNER);

  // 2. The owner makes a member invite; the member joins it in a second browser context.
  await owner.getByRole('button', { name: 'Invite member' }).first().click();
  await owner.getByRole('dialog').getByRole('button', { name: 'Create invite' }).click();
  const link = await owner.getByRole('dialog').getByRole('textbox', { name: 'Invitation link' }).inputValue();
  await owner.keyboard.press('Escape');
  await join(member, link, MEMBER);
  memberHandle = await member.evaluate(async () => ((await (await fetch('/api/me')).json()) as { person: { handle: string } }).person.handle);
  expect(memberHandle).toMatch(/^member-[a-z2-7]{6}$/);

  // 3–4. A message names the member, then the command; the run's start is said in the room.
  await say(owner, `${MEMBER} will check the export button wording.`);
  runs.approved = await command(owner, `/review rename the export button as ${MEMBER} asked`);
  const request = `rename the export button as ${MEMBER} asked`;

  // 5. Both see the gate card.
  await expect(card(owner, request)).toBeVisible({ timeout: 30_000 });
  await expect(card(member, request)).toBeVisible({ timeout: 30_000 });

  // 6. The member approves it, with a reason.
  await collectNotes(member);
  await (await fillAnswer(member, request, 'approve', 'The new label matches the page.')).click();
  await expect.poll(async () => (await answerSeen(member)).recorded).toBe(true);

  // 7. The owner's room shows the answer live, by name.
  await expect(feed(owner).getByText(`${MEMBER} answered "approve"`, { exact: false })).toBeVisible();
  await owner.getByRole('region', { name: 'Team conversation' }).getByRole('button', { name: 'Decisions' }).click();
  const decided = owner.getByRole('region', { name: 'Decisions' }).getByRole('article').filter({ hasText: 'The new label matches the page.' });
  await expect(decided).toContainText(MEMBER);
  await expect(decided).toContainText('approve');
  await owner.getByRole('region', { name: 'Team conversation' }).getByRole('button', { name: 'All activity' }).click();

  // 8. Runs shows the run completed.
  await recorded(runs.approved, 'run.completed');
  await owner.getByRole('link', { name: 'Runs', exact: true }).click();
  const row = owner.locator(`tr.run-row[data-run="${runs.approved}"]`);
  await expect(row).toContainText('Completed');

  // 9. The run's gate.answered event cites its spec section in the inspector.
  await row.getByRole('link').first().click();
  const timeline = owner.getByRole('region', { name: 'Event timeline' });
  await timeline.getByRole('link').filter({ hasText: 'gate.answered' }).first().click();
  const inspector = owner.getByRole('region', { name: /^Inside event \d+$/ });
  await expect(inspector.getByRole('heading', { name: 'Human answer recorded' })).toBeVisible();
  const cited = inspector.locator('.teach-block').filter({ hasText: 'Cited by the event' });
  await expect(cited.getByRole('link', { name: /^5\.3 Blueprint/ })).toHaveAttribute('href', /spec%3Asection%3ASPEC\.md%2353-blueprint/);

  // 10. On Architecture, a component lights while a run is going.
  await owner.getByRole('link', { name: 'Architecture', exact: true }).click();
  await expect(owner.getByRole('region', { name: 'Glass Factory application diagram' })).toBeVisible();
  await owner.evaluate(() => {
    const lit: string[] = [];
    (window as unknown as { gfLit: string[] }).gfLit = lit;
    new MutationObserver((records) => {
      for (const r of records) {
        const t = r.target as Element;
        if ((t.classList.contains('is-live') || t.classList.contains('is-live-static')) && t.getAttribute('data-node')) lit.push(t.getAttribute('data-node')!);
      }
    }).observe(document.querySelector('main')!, { attributes: true, attributeFilter: ['class'], subtree: true });
  });
  await command(member, '/city Lisbon');
  await expect.poll(() => owner.evaluate(() => (window as unknown as { gfLit: string[] }).gfLit), { timeout: 30_000 }).toContainEqual(expect.stringMatching(/^rt:/));
});

test('a waiting gate survives a restart', async () => {
  await visit(owner, '/room');
  const request = 'keep this gate across a restart';
  const run = await command(owner, `/review ${request}`);
  await expect(card(owner, request)).toBeVisible({ timeout: 30_000 });
  await recorded(run, 'gate.opened');
  await visit(owner, `/runs/${run}`);
  const tally = owner.getByRole('region', { name: 'Event timeline' }).locator('.panelhead .micro');
  await expect(tally).toHaveText(/^\d+ events · UTC$/);
  const before = { shown: await tally.textContent(), recorded: events(run).length };

  await server.stop();
  server = await startSurface(stateDir, port);

  // The same browser session, on the same address: no join page, the same gate and the same events.
  await owner.reload();
  await expect(owner.getByRole('region', { name: 'Event timeline' })).toBeVisible();
  await expect(tally).toHaveText(before.shown!);
  expect(events(run)).toHaveLength(before.recorded);
  await visit(owner, '/room');
  await expect(card(owner, request)).toBeVisible();
  await collectNotes(owner);
  await (await fillAnswer(owner, request, 'approve', 'Still the right call after the restart.')).click();
  await expect.poll(async () => (await answerSeen(owner)).recorded).toBe(true);
  await recorded(run, 'run.completed');
  // The member's page lost its server too: it reads the room again on the same session.
  await member.reload();
  await expect(member.getByRole('heading', { name: 'Shared room', exact: true })).toBeVisible();
});

test('two members answer at once', async () => {
  const request = 'answer this gate from two tabs';
  const run = await command(owner, `/review ${request}`);
  await expect(card(owner, request)).toBeVisible({ timeout: 30_000 });
  await expect(card(member, request)).toBeVisible({ timeout: 30_000 });
  await collectNotes(owner);
  await collectNotes(member);
  const a = await fillAnswer(owner, request, 'approve', 'Owner says approve.');
  const b = await fillAnswer(member, request, 'approve', 'Member says approve.');
  // Both submits go out before either answer comes back.
  await Promise.all([a.click(), b.click()]);
  // One of them sees the answer recorded, the other who answered first; neither sees an error.
  const both = async () => [await answerSeen(owner), await answerSeen(member)];
  await expect.poll(async () => (await both()).filter((x) => x.recorded || x.already).length).toBe(2);
  const [o, m] = await both();
  expect([o!.recorded, m!.recorded].filter(Boolean)).toHaveLength(1);
  const [winner, loser] = o!.recorded ? [OWNER, m!] : [MEMBER, o!];
  expect(loser.recorded).toBe(false);
  expect(loser.already).toMatch(new RegExp(`^Already answered by ${winner} at \\d{2}:\\d{2}\\.$`));
  for (const page of [owner, member]) await expect(page.getByRole('dialog').getByRole('alert')).toHaveCount(0);
  await recorded(run, 'run.completed');
  // One answer recorded, and the run resumed once.
  expect(events(run).filter((e) => e.kind === 'gate.answered' && e.payload.accepted !== false)).toHaveLength(1);
  expect(events(run).filter((e) => e.kind === 'session.resumed')).toHaveLength(1);
  expect(events(run).filter((e) => e.kind === 'run.completed')).toHaveLength(1);
});

test('reject takes the other route', async () => {
  const request = `rename the help page as ${MEMBER} asked`;
  runs.rejected = await command(member, `/review ${request}`);
  await expect(card(owner, request)).toBeVisible({ timeout: 30_000 });
  await collectNotes(owner);
  await (await fillAnswer(owner, request, 'reject', 'Out of scope for this release.')).click();
  await expect.poll(async () => (await answerSeen(owner)).recorded).toBe(true);
  await recorded(runs.rejected, 'run.completed');
  // The approved run went through ship; the rejected one ended without it.
  expect(events(runs.approved!).some((e) => e.stage === 'ship')).toBe(true);
  expect(events(runs.rejected).some((e) => e.stage === 'ship')).toBe(false);
  await visit(owner, `/runs/${runs.rejected}`);
  const strip = owner.getByRole('region', { name: 'Observed run path' });
  await expect(strip).toContainText('Complete');
  await expect(strip).not.toContainText('ship');
});

test('a rule and a method are discussed in the room', async () => {
  // The owner attaches S-079 from the maps.
  const rulePath = '/architecture/maps?node=spec%3Astatement%3AS-079';
  await visit(owner, rulePath);
  await owner.getByRole('button', { name: 'Discuss selection' }).click();
  await expect(owner).toHaveURL(/\/room$/);
  await say(owner, 'Read the rule behind the pause.');
  // Then Carrier.validateGateAnswer from its class detail.
  const methodPath = '/architecture/maps?node=rt%3Amodule%3Apackages%2Fruntime%2Fsrc%2Fcarrier%2Fcarrier.ts&definition=Carrier&member=validateGateAnswer';
  await visit(owner, methodPath);
  await owner.getByRole('region', { name: 'Class detail' }).getByRole('button', { name: 'Discuss in Room' }).click({ timeout: 60_000 });
  await expect(owner).toHaveURL(/\/room$/);
  await say(owner, 'And the method that checks the answer.');

  // The member opens each from the conversation and lands on the same selection.
  const rule = feed(member).getByRole('article').filter({ hasText: 'Read the rule behind the pause.' }).locator(`a.reference-chip[href="${rulePath}"]`);
  await expect(rule).toBeVisible();
  await rule.click();
  await expect(member).toHaveURL(server.url + rulePath);
  await expect(member.getByRole('region', { name: 'Evidence for S-079' })).toBeVisible();
  await visit(member, '/room');
  const method = feed(member).getByRole('article').filter({ hasText: 'And the method that checks the answer.' }).locator(`a.reference-chip[href="${methodPath}"]`);
  await expect(method).toHaveText(/^Carrier\.validateGateAnswer/);
  await method.click();
  await expect(member).toHaveURL(server.url + methodPath);
  await expect(member.getByRole('region', { name: 'Class detail' })).toContainText('validateGateAnswer', { timeout: 60_000 });
});

test('the guided review follows a real run', async () => {
  const run = runs.approved!;
  await visit(owner, '/architecture/maps');
  const steps = owner.getByRole('navigation', { name: 'Follow a review' }).getByRole('link');
  await expect(steps).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    // This step's own id, so the evidence below cannot be the previous step's.
    const step = new URL((await steps.nth(i).getAttribute('href'))!, server.url).searchParams.get('step');
    expect(step, `step ${i + 1} has an id`).toBeTruthy();
    await steps.nth(i).click();
    await expect.poll(() => new URL(owner.url()).searchParams.get('step')).toBe(step);
    const evidence = owner.getByRole('region', { name: /^Evidence for / });
    const picker = evidence.getByRole('combobox', { name: 'Example run' });
    if ((await picker.inputValue()) !== run) await picker.selectOption(run);
    // Each step names an event of that run.
    const event = evidence.getByRole('link', { name: /^#\d+ \S/ });
    await expect(event).toBeVisible();
    await expect(event).toHaveAttribute('href', new RegExp(`^/runs/${run}/\\d+$`));
  }
});

test('a removed member is signed out', async () => {
  await visit(member, '/room');
  await expect(member.getByRole('heading', { name: 'Shared room', exact: true })).toBeVisible();
  // The owner removes the member from the person menu.
  await owner.getByRole('button', { name: OWNER, exact: true }).click();
  await owner.getByRole('dialog').getByRole('button', { name: `Remove ${MEMBER}` }).click();
  await owner.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
  // The member's open tab shows the sign-in prompt within the revalidation tick (30 s), without a reload.
  await expect(member.getByText('Sign in first. Open the invite link you were sent.')).toBeVisible({ timeout: 35_000 });
  // The browser still holds the cookie; the server refuses it.
  expect((await memberContext.cookies()).some((c) => c.name === `gf_session_${port}`)).toBe(true);
  expect(await member.evaluate(async () => (await fetch('/api/me')).status)).toBe(401);
});

test('no display name reaches a run', async () => {
  const all = files(path.join(stateDir, 'runs'));
  expect(all.length).toBeGreaterThan(0);
  const text = all.map((f) => readFileSync(f, 'utf8'));
  for (const name of NAMES) {
    const holding = all.filter((_, i) => text[i]!.includes(name)).map((f) => path.relative(stateDir, f));
    expect(holding, `files holding "${name}"`).toEqual([]);
  }
  // The member was named in the room and in a request: what reached the runs is the handle.
  expect(text.some((t) => t.includes(memberHandle))).toBe(true);
});

test('the seeded picture shows in the room and on its run page, with no console error', async () => {
  const errors: string[] = [];
  const onConsole = (m: { type(): string; text(): string }) => {
    if (m.type() === 'error') errors.push(redact(m.text()));
  };
  const onPageError = (e: Error) => errors.push(redact(e.message));
  owner.on('console', onConsole);
  owner.on('pageerror', onPageError);
  try {
    await owner.reload();
    await visit(owner, '/room');
    await expect(owner.getByRole('heading', { name: 'Shared room', exact: true })).toBeVisible();
    const tabs = owner.getByRole('navigation', { name: 'Workspace' });
    const tabsAt = await tabs.boundingBox();
    // The demo seed's finished pocket-city run published city.png: the room has one card for it, by the foreman.
    const alt = 'Pocket City drawing of Gion, Kyoto';
    const roomPicture = feed(owner).getByRole('img', { name: alt });
    await expect(roomPicture).toHaveCount(1);
    await expect(roomPicture).toHaveAttribute('src', /^\/api\/runs\/r-[\w-]+\/files\/city\.png\?v=\d+$/);
    await expect.poll(() => roomPicture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
    const cityCard = feed(owner).getByRole('article').filter({ has: owner.getByRole('img', { name: alt }) });
    await expect(cityCard).toHaveCount(1);
    await expect(cityCard).toContainText('Foreman');
    const runLink = cityCard.getByRole('link', { name: 'View run' });
    const href = (await runLink.getAttribute('href', { timeout: 15_000 }))!;
    expect(href).toMatch(/^\/runs\/r-[\w-]+$/);
    expect(await roomPicture.getAttribute('src')).toContain(`/api${href}/files/city.png`);

    // The run page shows the same picture, from the same route, in its files region; no page is framed.
    await runLink.click();
    await expect(owner).toHaveURL(server.url + href);
    const files = owner.getByRole('region', { name: 'Run files' });
    const picture = files.getByRole('img', { name: alt });
    await expect(picture).toBeVisible();
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1200);
    await expect(owner.locator('iframe, object, embed')).toHaveCount(0);
    // The tab row stays where it was (R-15), and the picture is no wider than its panel.
    expect(await tabs.boundingBox()).toEqual(tabsAt);
    const box = (await picture.boundingBox())!;
    const panel = (await files.boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(panel.width);
    expect(Math.abs(box.width / box.height - 1200 / 750)).toBeLessThan(0.02);
    runs.city = href.split('/').pop()!;
    await settled(owner);
  } finally {
    owner.off('console', onConsole);
    owner.off('pageerror', onPageError);
  }
  expect(errors).toEqual([]);
});

test('the Guide is a tab of its own, the room points to it, and every document reads in the app', async () => {
  await visit(owner, '/room');
  await expect(owner.getByRole('heading', { name: 'Shared room', exact: true })).toBeVisible();
  const tabs = owner.getByRole('navigation', { name: 'Workspace' });
  const tabsAt = await tabs.boundingBox();
  const guide = tabs.getByRole('link', { name: 'Guide', exact: true });
  await expect(guide).toHaveAttribute('href', '/guide');
  await expect(guide).not.toHaveAttribute('aria-current', 'page');

  // "New here?" in the room's header opens the overview, with the Guide tab current and the tab row where it was.
  await owner.getByRole('link', { name: 'New here?', exact: true }).click();
  await expect(owner).toHaveURL(`${server.url}/guide`);
  await expect(guide).toHaveAttribute('aria-current', 'page');
  await expect(owner.getByRole('heading', { level: 1, name: 'Guide', exact: true })).toBeVisible();
  expect(await tabs.boundingBox()).toEqual(tabsAt);
  // The live links go to the real screens, and the picture loads.
  await expect(owner.getByRole('link', { name: 'Watch a real job' }).first()).toHaveAttribute('href', '/runs');
  await expect(owner.getByRole('link', { name: 'See the real recipe' }).first()).toHaveAttribute('href', '/factory/pocket-city');
  const picture = owner.getByRole('img', { name: /illustrated isometric city block of Gion/ });
  await picture.scrollIntoViewIfNeeded();
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);

  // A document from the Guides list: its heading, a contents list, and a link to another document that stays in the app.
  const guides = owner.getByRole('region', { name: 'Guides' });
  await guides.getByRole('link', { name: 'Start here: Glass Factory on your work AWS sandbox' }).click();
  await expect(owner).toHaveURL(`${server.url}/guide/start-here`);
  await expect(owner.getByRole('heading', { level: 1, name: /^Start here/ })).toBeVisible();
  await expect(guide).toHaveAttribute('aria-current', 'page');
  expect(await tabs.boundingBox()).toEqual(tabsAt);
  await owner.getByRole('article').getByRole('link', { name: 'migration-prompt.md' }).first().click();
  await expect(owner).toHaveURL(`${server.url}/guide/migration-prompt`);
  await expect(owner.getByRole('heading', { level: 1, name: /^Migration prompt/ })).toBeVisible();
  await expect(owner.getByRole('navigation', { name: 'Contents' }).getByRole('link').first()).toBeVisible();
  // A wide code block scrolls inside its own box, never the page.
  const wide = await owner.evaluate(() => [...document.querySelectorAll('pre.doc-code')].some((p) => p.scrollWidth > p.clientWidth));
  expect(wide).toBe(true);
  expect(await owner.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

  // An unknown document is a not-found state inside the tab.
  await visit(owner, '/guide/no-such-guide');
  await expect(owner.getByRole('heading', { name: 'This guide could not be found.' })).toBeVisible();
});

test('every screen fits', async () => {
  const screens: [string, string][] = [
    ['room', '/room'],
    ['runs', '/runs'],
    ['run', `/runs/${runs.approved}`],
    ['run with a picture', `/runs/${runs.city}`],
    ['factory walkthrough', `/factory/${GATE_TREE}/walkthrough`],
    ['factory blueprint', `/factory/${GATE_TREE}/blueprint`],
    ['factory source', `/factory/${GATE_TREE}/source`],
    ['architecture maps', '/architecture/maps'],
    ['architecture outline', '/architecture/outline'],
    ['architecture conformance', '/architecture/conformance'],
    ['architecture versions', '/architecture/versions'],
    ['guide', '/guide'],
    ['guide document', '/guide/migration-prompt'],
  ];
  const overflow: string[] = [];
  const moved: string[] = [];
  const tabs = owner.getByRole('navigation', { name: 'Workspace' });
  for (const width of WIDTHS) {
    await owner.setViewportSize({ width, height: 900 });
    let row: { y: number; height: number } | null = null;
    for (const [name, to] of screens) {
      await visit(owner, to);
      await settled(owner);
      const wide = await owner.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (wide > 0) overflow.push(`${name} at ${width}: ${wide}px`);
      // The tab row stays at the same height and place on every screen (R-15).
      const box = (await tabs.boundingBox())!;
      row ??= { y: box.y, height: box.height };
      if (box.y !== row.y || box.height !== row.height) moved.push(`${name} at ${width}: ${JSON.stringify(box)}`);
    }
  }
  await owner.setViewportSize({ width: 1440, height: 900 });
  expect(overflow).toEqual([]);
  expect(moved).toEqual([]);
});
