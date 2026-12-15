// @vitest-environment jsdom
import { ANSWER_MAX as CORE_ANSWER_MAX, REASON_MAX as CORE_REASON_MAX, ROOM_REFUSALS } from '@glass-factory/surface';
import type { CommandInfo, RoomMessage, RoomReference, RunDetail, RunSummary } from '@glass-factory/surface';
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api.ts';
import { boot, screens } from '../src/app.ts';
import { ANSWER_MAX, ANSWER_WRITE, REASON_MAX, room } from '../src/room.ts';
import { announce, discuss, discussion, referenceUrl } from '../src/ui.ts';
import { ana, fakeApi, FakeLive, makeCtx, mount, sam } from './harness.ts';

const BUILD = { runtimeCommit: 'a'.repeat(40), specCommit: 'b'.repeat(40) };
const OLD_BUILD = { runtimeCommit: `1234567${'c'.repeat(33)}`, specCommit: 'b'.repeat(40) };

const commands: CommandInfo[] = [
  { command: 'review', tree: 'gate-demo', automation: 'review', displayName: 'Change review · Supervised', mode: 'supervised' },
  { command: 'city', tree: 'city-demo', automation: 'city', displayName: 'City sketch', mode: null },
];

const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: 'run-1', tree: 'gate-demo', automation: 'review', displayName: 'Change review · Supervised', workflow: null, mode: 'supervised', status: 'completed',
  startedAt: '2026-12-14T09:00:00Z', updatedAt: '2026-12-14T09:05:00Z', costUsd: 0.2, openGates: 0, scripted: true,
  requester: ana.handle, request: 'Tighten the onboarding copy', events: 12, historical: false, build: { spec: 'spec-0', runtime: 'runtime-0' }, answers: [], path: [], ...over,
});

const waitingRun = summary({
  id: 'run-2', status: 'waiting', openGates: 1, requester: sam.handle, request: 'Rename the export button',
  startedAt: '2026-12-14T10:00:00Z', updatedAt: '2026-12-14T10:05:00Z',
});
const answeredRun = summary({
  answers: [{ stage: 'review', gate: 'approval', by: sam.handle, at: '2026-12-14T09:04:00Z', decision: 'approve', reason: 'Reads well for member-aaaaaa.' }],
});

const detail = (s: RunSummary, over: Partial<RunDetail> = {}): RunDetail => ({
  summary: s,
  darkNotice: null,
  revisions: { spec: 'b', tree: 't', runtime: 'a' },
  path: [
    { kind: 'request', key: 'request', label: 'Request', seq: 1 },
    { kind: 'stage', key: 'review', label: 'Review', seq: 2 },
    { kind: 'gate', key: 'approval', label: 'approval', seq: 5 },
  ],
  refused: [
    { seq: 3, tool: 'move', rule: 'run.not-running', message: 'Not now' },
    { seq: 4, tool: 'move', rule: 'run.not-running', message: 'Not now' },
  ],
  stages: [{ key: 'review', label: 'Review', items: [{ seq: 5, time: s.updatedAt, kind: 'gate.opened', source: 'scripted', stage: 'review', title: 'Human decision requested', summary: 'The stage paused for a human decision. The draft is ready.', explanation: '', scripted: true, call: null, component: 'carrier', tool: 'open_gate' }] }],
  decisions: [],
  sessions: [],
  tools: [],
  gates: [{ stage: 'review', stageLabel: 'Review', gate: 'approval', prompt: 'Approve this change to the export page?', alternatives: ['approve', 'reject'], status: 'open', openedAt: '2026-12-14T10:05:00Z' }],
  files: [],
  subject: s.request,
  ...over,
});

const walk = [{
  trigger: { automation: 'review', command: 'review', file: 'automations/review/automation.md' },
  start: 'review',
  stages: [{
    key: 'review', label: 'Review', description: '', worker: 'writer', prompt: '', line: 10,
    gates: [{ name: 'approval', prompt: 'Approve this change to the export page?', alternatives: ['approve', 'reject'], line: 14 }],
    to: [{ when: 'approved', to: 'ship', line: 16 }, { when: 'rejected', to: 'end', line: 17 }],
  }],
}];

const msg = (seq: number, over: Partial<RoomMessage> = {}): RoomMessage => ({
  id: `msg-${seq}`, seq, time: `2026-12-14T10:${String(seq).padStart(2, '0')}:00Z`, author: { kind: 'person', personId: ana.id }, text: `Message ${seq}`, ...over,
});

function routes(over: Record<string, unknown> = {}) {
  const runs = [waitingRun, answeredRun];
  return {
    'GET /api/me': { person: ana },
    'GET /api/people': [ana, sam],
    'GET /api/commands': commands,
    'GET /api/room?after=0': [msg(1, { text: 'Welcome to the room.' })],
    'GET /api/runs': { runs, totals: { runs: 2, costUsd: 0, openGates: 1, byStatus: {}, byTree: [] } },
    'GET /api/runs/run-2': detail(waitingRun),
    'GET /api/runs/run-1': detail(answeredRun, { gates: [], refused: [] }),
    'GET /api/factory/gate-demo/walkthrough': walk,
    'GET /api/architecture': { commits: { runtime: BUILD.runtimeCommit, spec: BUILD.specCommit } },
    ...over,
  };
}

async function open(over: Record<string, unknown> = {}) {
  history.replaceState(null, '', '/room');
  const table = routes(over);
  const api = fakeApi(table);
  const live = new FakeLive();
  const { root, ctx } = mount((c) => room(c), { api, live, announce });
  await ctx.state.load('me');
  ctx.state.connect(live);
  live.open();
  const user = userEvent.setup();
  // Settled: the feed, the commands and the decision card have read what they need.
  await waitFor(() => expect(root.querySelector('.feed .loading, .room-gates .loading, .work-menu .loading')).toBeNull());
  return { root, ctx, api, live, user, table };
}

const composer = () => screen.getByRole('textbox', { name: 'Message to the shared room' }) as HTMLTextAreaElement;
const feed = () => screen.getByRole('region', { name: 'Room messages' });
const toast = () => document.getElementById('toast')?.textContent ?? '';

describe('room', () => {
  afterEach(() => {
    discussion.reference = null;
    discussion.text = '';
    discussion.focus = false;
    document.getElementById('dialog')?.remove();
    document.getElementById('toast')?.remove();
  });

  it('messages render as text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await open({ 'GET /api/room?after=0': [msg(1, { text: evil })] });
    const entry = within(feed()).getByText(evil);
    expect(entry.textContent).toBe(evil);
    expect(feed().querySelector('img')).toBeNull();
  });

  it('handles render as names', async () => {
    const anaHandle = { ...ana, handle: 'member-abc234' };
    await open({
      'GET /api/people': [anaHandle, sam],
      'GET /api/room?after=0': [msg(1, { author: { kind: 'foreman', run: 'run-2', seq: 5 }, text: 'member-abc234 asked for a review.', run: 'run-2' })],
    });
    expect(within(feed()).getByText('Ana Lima asked for a review.')).toBeTruthy();
    expect(feed().textContent).not.toContain('member-abc234');
  });

  it('composer suggests commands after /', async () => {
    const { user } = await open();
    await user.type(composer(), '/');
    const options = within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option');
    expect(options.map((o) => o.querySelector('code')?.textContent)).toEqual(['/review', '/city']);
    expect(options[0]!.textContent).toContain('Change review · Supervised');
    expect(options[0]!.querySelector('.pill')?.textContent).toBe('supervised');
    expect(options[1]!.querySelector('.pill')?.textContent).toBe('no mode');
    await user.keyboard('{ArrowDown}');
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
    expect(composer().getAttribute('aria-activedescendant')).toBe(options[0]!.id);
    await user.keyboard('{ArrowDown}');
    expect(options[1]!.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Enter}');
    expect(composer().value).toBe('/city ');
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
    // the prefix narrows the list
    await user.clear(composer());
    await user.type(composer(), '/re');
    expect(within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')).toHaveLength(1);
  });

  it('the composer is a textbox that drives the command listbox: aria-controls, and aria-activedescendant only while it is open', async () => {
    const { user } = await open();
    // Not a combobox: a multi-line textbox whose picker is announced as a listbox.
    expect(screen.queryByRole('combobox', { name: 'Message to the shared room' })).toBeNull();
    expect(composer().getAttribute('role')).toBeNull();
    expect(composer().getAttribute('aria-controls')).toBe('command-options');
    expect(composer().hasAttribute('aria-activedescendant')).toBe(false);
    await user.type(composer(), '/');
    const list = screen.getByRole('listbox', { name: 'Commands' });
    expect(list.id).toBe('command-options');
    await user.keyboard('{ArrowDown}');
    expect(composer().getAttribute('aria-activedescendant')).toBe(within(list).getAllByRole('option')[0]!.id);
    // Escape closes the picker: no active descendant points into a closed list.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
    expect(composer().hasAttribute('aria-activedescendant')).toBe(false);
    // Typing past the command closes it too.
    await user.type(composer(), 'r');
    await user.keyboard('{ArrowDown}');
    expect(composer().getAttribute('aria-activedescendant')).toBe('command-option-0');
    await user.type(composer(), 'eview now');
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
    expect(composer().hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('gate card shows the prompt (S-081), alternatives and a required reason', async () => {
    const posted: unknown[] = [];
    const { user } = await open({ 'POST /api/runs/run-2/gates/review/approval': (b: unknown) => (posted.push(b), { ok: true }) });
    const card = screen.getByRole('article', { name: 'Needs a decision' });
    expect(within(card).getByText('Approve this change to the export page?')).toBeTruthy();
    await user.click(within(card).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Approve this change to the export page?')).toBeTruthy();
    expect(within(dialog).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['approve', 'reject']);
    await user.click(within(dialog).getByRole('radio', { name: 'reject' }));
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    expect(within(dialog).getByRole('alert').textContent).toBe('Give a reason for your answer.');
    expect(posted).toEqual([]);
    await user.type(within(dialog).getByLabelText('Reason'), 'Out of scope this week.');
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    await waitFor(() => expect(posted).toEqual([{ answer: 'reject', reason: 'Out of scope this week.', openedAt: '2026-12-14T10:05:00Z' }]));
  });

  it('a gate whose outputs list no alternatives takes a written answer, and requires it', async () => {
    const posted: unknown[] = [];
    const prose = { stage: 'review', stageLabel: 'Review', gate: 'approval', prompt: 'Approve this change to the export page?', alternatives: [], outputs: 'A short note on what you decided', status: 'open' as const, openedAt: '2026-12-14T10:05:00Z' };
    const { user } = await open({
      'GET /api/runs/run-2': detail(waitingRun, { gates: [prose] }),
      'POST /api/runs/run-2/gates/review/approval': (b: unknown) => (posted.push(b), { ok: true }),
    });
    const card = screen.getByRole('article', { name: 'Needs a decision' });
    await user.click(within(card).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryAllByRole('radio')).toEqual([]);
    expect(within(dialog).queryByRole('group', { name: 'Your answer' })).toBeNull();
    const field = within(dialog).getByRole('textbox', { name: 'Your answer' }) as HTMLInputElement;
    expect(field.required).toBe(true);
    expect(field.maxLength).toBe(ANSWER_MAX);
    expect((within(dialog).getByLabelText('Reason') as HTMLTextAreaElement).maxLength).toBe(REASON_MAX);
    expect(field.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toContain('A short note on what you decided');
    await user.type(within(dialog).getByLabelText('Reason'), 'Checked with the team.');
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    expect(within(dialog).getByRole('alert').textContent).toBe(ANSWER_WRITE);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(posted).toEqual([]);
    await user.type(field, 'Ship it after the copy pass');
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    await waitFor(() => expect(posted).toEqual([{ answer: 'Ship it after the copy pass', reason: 'Checked with the team.', openedAt: '2026-12-14T10:05:00Z' }]));
    // The app's copy and bounds are the core's.
    expect([ANSWER_WRITE, ANSWER_MAX, REASON_MAX]).toEqual([ROOM_REFUSALS.answer, CORE_ANSWER_MAX, CORE_REASON_MAX]);
  });

  it('already-answered shows who and when', async () => {
    const { user, live, api } = await open({
      'POST /api/runs/run-2/gates/review/approval': { ok: false, reason: 'already-answered', by: ana.handle, at: '2026-12-14T10:42:00Z' },
    });
    const card = screen.getByRole('article', { name: 'Needs a decision' });
    await user.click(within(card).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'approve' }));
    await user.type(within(dialog).getByLabelText('Reason'), 'Looks right.');
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    const note = await within(card).findByText('Already answered by Ana Lima at 10:42.');
    expect(note.closest('.form-error, [role="alert"], .error-state')).toBeNull();
    expect(card.classList.contains('answered')).toBe(true);
    expect(within(card).queryByRole('button', { name: 'Review decision' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    // Focus does not fall to the body when the button that opened the dialog goes: the open decisions take it.
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Open decisions' }));
    // A people change repaints names in place, so the answered card keeps its state.
    live.emit({ type: 'people' });
    await waitFor(() => expect(api.calls.filter((c) => c.path === '/api/people').length).toBeGreaterThan(1));
    expect(card.isConnected).toBe(true);
    expect(card.classList.contains('answered')).toBe(true);
  });

  it('focus moves to the open decisions after a recorded answer', async () => {
    const { user } = await open({ 'POST /api/runs/run-2/gates/review/approval': { ok: true } });
    const card = screen.getByRole('article', { name: 'Needs a decision' });
    await user.click(within(card).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'approve' }));
    await user.type(within(dialog).getByLabelText('Reason'), 'Looks right.');
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    await within(card).findByText('Your answer is recorded and shared with the room.');
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Open decisions' }));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('the answer note stays on the card when the runs list is redrawn while the dialog is open, until the card goes', async () => {
    const { user, live } = await open({ 'POST /api/runs/run-2/gates/review/approval': { ok: true } });
    const before = screen.getByRole('article', { name: 'Needs a decision' });
    await user.click(within(before).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'approve' }));
    await user.type(within(dialog).getByLabelText('Reason'), 'Looks right.');
    // A new event on the same run redraws the open decisions under the dialog: the card is drawn again.
    live.emit({ type: 'run', summary: { ...waitingRun, events: waitingRun.events + 1, updatedAt: '2026-12-14T10:06:00Z' } });
    await waitFor(() => expect(before.isConnected).toBe(false));
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    const shown = () => screen.getByRole('article', { name: 'Needs a decision' });
    await within(shown()).findByText('Your answer is recorded and shared with the room.');
    expect(shown().classList.contains('answered')).toBe(true);
    // Another redraw while the gate is still open keeps the note.
    live.emit({ type: 'run', summary: { ...waitingRun, events: waitingRun.events + 2, updatedAt: '2026-12-14T10:07:00Z' } });
    await waitFor(() => expect(shown().textContent).toContain('Your answer is recorded and shared with the room.'));
    // Once the gate is answered the card goes, and the note with it.
    live.emit({ type: 'run', summary: { ...waitingRun, status: 'running', openGates: 0, events: waitingRun.events + 3, updatedAt: '2026-12-14T10:08:00Z' } });
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Needs a decision' })).toBeNull());
  });

  it('a failed runs read shows the error state with a retry in the decisions and run path panels', async () => {
    const { table } = await open({ 'GET /api/runs': new ApiError(503, 'Runs are unavailable.') });
    const decisions = screen.getByRole('region', { name: 'Open decisions' });
    const path = screen.getByRole('region', { name: 'Run path' });
    for (const panel of [decisions, path]) {
      expect(within(panel).getByRole('alert').textContent).toBe('Runs are unavailable.');
      expect(panel.textContent).not.toContain('Loading');
    }
    (table as Record<string, unknown>)['GET /api/runs'] = { runs: [waitingRun, answeredRun], totals: { runs: 2, costUsd: 0, openGates: 1, byStatus: {}, byTree: [] } };
    await userEvent.setup().click(within(decisions).getByRole('button', { name: 'Try again' }));
    expect(await within(decisions).findByRole('article', { name: 'Needs a decision' })).toBeTruthy();
    await waitFor(() => expect(within(path).getAllByRole('listitem')).toHaveLength(3));
  });

  it('the run path of a dark run shows the dark notice', async () => {
    const dark = summary({ id: 'run-5', mode: 'dark', displayName: 'Change review · Dark', startedAt: '2026-12-14T12:00:00Z', updatedAt: '2026-12-14T12:01:00Z' });
    await open({
      'GET /api/runs': { runs: [dark, waitingRun], totals: { runs: 2, costUsd: 0, openGates: 1, byStatus: {}, byTree: [] } },
      'GET /api/runs/run-5': detail(dark, { darkNotice: 'This run is dark: no gate on its route can open.', gates: [], refused: [] }),
    });
    const path = screen.getByRole('region', { name: 'Run path' });
    expect(await within(path).findByText('This run is dark: no gate on its route can open.')).toBeTruthy();
    expect(within(path).getByRole('link', { name: 'run-5' })).toBeTruthy();
  });

  it('a refused answer shows the server copy in the form', async () => {
    const { user } = await open({
      'POST /api/runs/run-2/gates/review/approval': new ApiError(409, 'The tree changed since this gate opened.'),
    });
    await user.click(within(screen.getByRole('article', { name: 'Needs a decision' })).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'approve' }));
    await user.type(within(dialog).getByLabelText('Reason'), 'Fine.');
    await user.click(within(dialog).getByRole('button', { name: 'Record answer' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('The tree changed since this gate opened.'));
    expect((within(dialog).getByRole('button', { name: 'Record answer' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('live room message appends and is announced', async () => {
    const { live } = await open({ 'GET /api/room?after=0': [msg(1), msg(2, { author: { kind: 'person', personId: sam.id } })] });
    const before = [...feed().querySelectorAll('.feed-entry')];
    expect(before).toHaveLength(2);
    live.emit({ type: 'room', message: msg(3, { author: { kind: 'person', personId: sam.id }, text: 'Ready for review, member-aaaaaa.' }) });
    const after = [...feed().querySelectorAll('.feed-entry')];
    expect(after).toHaveLength(3);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]!.textContent).toContain('Ready for review, Ana Lima.');
    const region = document.getElementById('toast')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(toast()).toBe('Sam Ortiz: Ready for review, Ana Lima.');
  });

  const pictureCard = (seq: number, run: string, label: string, pictureSeq: number) =>
    msg(seq, { author: { kind: 'foreman', run, seq: pictureSeq }, run, text: 'Published city.png from stage draw.', file: { name: 'city.png', seq: pictureSeq, label } });

  it('a published picture is a card in the room: the picture from the file route, and a link to its run', async () => {
    await open({ 'GET /api/room?after=0': [msg(1), pictureCard(2, 'run-9', `Gion, for ${ana.handle}`, 39)] });
    const card = feed().querySelectorAll<HTMLElement>('.feed-entry')[1]!;
    const img = within(card).getByRole('img');
    const src = new URL(img.getAttribute('src')!, 'http://surface.test');
    expect(src.pathname).toBe('/api/runs/run-9/files/city.png');
    expect(src.searchParams.get('v')).toBe('39');
    expect(img.getAttribute('alt')).toBe('Pocket City drawing of Gion, for Ana Lima');
    expect(img.getAttribute('width')).toBe('1200');
    expect(img.getAttribute('height')).toBe('750');
    expect(within(card).getByRole('link', { name: 'View run' }).getAttribute('href')).toBe('/runs/run-9');
    expect(card.textContent).toContain('Foreman');
    expect(feed().querySelectorAll('iframe, object, embed')).toHaveLength(0);
  });

  it('each version gets its own card; a card comes live; values from events stay text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const { live } = await open({ 'GET /api/room?after=0': [pictureCard(1, 'run-9', 'Gion', 39)] });
    live.emit({ type: 'room', message: pictureCard(2, 'run-9', evil, 60) });
    await waitFor(() => expect(feed().querySelectorAll('img')).toHaveLength(2));
    const imgs = [...feed().querySelectorAll('img')];
    expect(imgs.map((i) => new URL(i.getAttribute('src')!, 'http://surface.test').searchParams.get('v'))).toEqual(['39', '60']);
    expect(imgs[1]!.getAttribute('alt')).toBe(`Pocket City drawing of ${evil}`);
    // A message that names no valid run file shows no picture.
    live.emit({ type: 'room', message: msg(3, { author: { kind: 'foreman', run: 'run-9', seq: 61 }, run: 'run-9', text: 'odd', file: { name: '../x.png', seq: 61, label: '' } }) });
    live.emit({ type: 'room', message: msg(4, { author: { kind: 'foreman', run: 'run-9', seq: 62 }, run: 'run-9', text: 'page', file: { name: 'city.html', seq: 62, label: '' } }) });
    await waitFor(() => expect(feed().querySelectorAll('.feed-entry')).toHaveLength(4));
    expect(feed().querySelectorAll('img')).toHaveLength(2);
  });

  it('a picture card whose run id would make an unsafe file route shows only its View run link, and the room never throws (T7-P)', async () => {
    const { live } = await open({ 'GET /api/room?after=0': [msg(1), pictureCard(2, 'run.9', 'Gion', 39)] });
    await waitFor(() => expect(feed().querySelectorAll('.feed-entry')).toHaveLength(2));
    const card = feed().querySelectorAll<HTMLElement>('.feed-entry')[1]!;
    expect(card.querySelectorAll('img, figure')).toHaveLength(0);
    expect(within(card).getByRole('link', { name: 'View run' }).getAttribute('href')).toBe('/runs/run.9');
    // A good card after it still draws: the feed went on.
    live.emit({ type: 'room', message: pictureCard(3, 'run-9', 'Gion', 40) });
    await waitFor(() => expect(feed().querySelectorAll('img')).toHaveLength(1));
  });

  it('empty room', async () => {
    await open({ 'GET /api/room?after=0': [] });
    expect(within(feed()).getByText('No messages yet. Type / to start an automation.')).toBeTruthy();
  });

  it('open gates come first', async () => {
    const { root, user } = await open();
    const primary = root.querySelector('.room-primary')!;
    const card = within(primary as HTMLElement).getByRole('article', { name: 'Needs a decision' });
    // the card comes before the conversation
    expect(card.compareDocumentPosition(feed()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(card).getByRole('heading', { name: 'Rename the export button' })).toBeTruthy();
    expect(card.textContent).toContain('Requested by Sam Ortiz');
    expect(card.textContent).toContain('review / approval');
    expect(within(card).getByText('Approve this change to the export page?')).toBeTruthy();
    const line = await within(card).findByRole('link', { name: 'factory.yaml · line 14' });
    expect(line.getAttribute('href')).toBe('/factory/gate-demo/source?file=factory.yaml&line=14');
    expect(within(card).getByRole('button', { name: 'Review decision' })).toBeTruthy();
    expect(within(card).getByRole('link', { name: 'Inspect run' }).getAttribute('href')).toBe('/runs/run-2/5');
    await user.click(within(card).getByRole('button', { name: 'Review decision' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Review decision' })).toBeTruthy();
    expect(within(dialog).getByText('Everyone in this room can read your answer and reason.')).toBeTruthy();
  });

  it('start work lists every command', async () => {
    const { user } = await open();
    const panel = screen.getByRole('region', { name: 'Start work' });
    const rows = [...panel.querySelectorAll('.work-choice')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Change review · Supervised');
    expect(rows[0]!.textContent).toContain('gate-demo');
    expect(rows[0]!.querySelector('.pill')?.textContent).toBe('supervised');
    expect(rows[1]!.textContent).toContain('city-demo');
    expect(rows[1]!.querySelector('.pill')?.textContent).toBe('no mode');
    await user.click(within(panel).getByRole('button', { name: '/city' }));
    expect(composer().value).toBe('/city ');
    expect(document.activeElement).toBe(composer());
  });

  it('run path shows the newest run\'s route', async () => {
    await open();
    const panel = screen.getByRole('region', { name: 'Run path' });
    await waitFor(() => expect(within(panel).getAllByRole('listitem')).toHaveLength(3));
    expect(within(panel).getByRole('link', { name: 'run-2' }).getAttribute('href')).toBe('/runs/run-2');
    const steps = within(panel).getAllByRole('listitem').map((li) => li.querySelector('a')!);
    expect(steps.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Request', '/runs/run-2/1'],
      ['Review', '/runs/run-2/2'],
      ['approval', '/runs/run-2/5'],
    ]);
    expect(within(panel).getByRole('link', { name: 'Inspect 2 refused moves' }).getAttribute('href')).toBe('/runs/run-2/3');
  });

  it('a message shows its reference as a chip', async () => {
    const rule: RoomReference = { kind: 'rule', key: 'S-080', label: 'S-080 A gate answer picks an edge', build: BUILD };
    const event: RoomReference = { kind: 'event', run: 'run-1', seq: 7, label: 'Run run-1, event 7: Gate answered', build: OLD_BUILD };
    const method: RoomReference = { kind: 'architecture', key: 'runtime:module:packages/runtime/src/engine.ts', definition: 'Engine', member: 'answer', label: 'Engine.answer in engine.ts', build: BUILD };
    await open({ 'GET /api/room?after=0': [msg(1, { reference: rule }), msg(2, { reference: event }), msg(3, { reference: method })] });
    const chips = [...feed().querySelectorAll('a.reference-chip')];
    expect(chips.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['S-080 A gate answer picks an edge', '/architecture/maps?node=spec%3Astatement%3AS-080'],
      ['Run run-1, event 7: Gate answered', '/runs/run-1/7'],
      ['Engine.answer in engine.ts', '/architecture/maps?node=runtime%3Amodule%3Apackages%2Fruntime%2Fsrc%2Fengine.ts&definition=Engine&member=answer'],
    ]);
    await waitFor(() => expect(feed().textContent).toContain('earlier build 1234567'));
    expect(feed().textContent!.match(/earlier build/g)).toHaveLength(1);
    expect(referenceUrl(rule)).toBe(chips[0]!.getAttribute('href'));
  });

  it('an attached reference is sent with the message and can be removed before sending', async () => {
    const posted: unknown[] = [];
    const { user } = await open({ 'POST /api/room': (b: unknown) => (posted.push(b), []) });
    discuss({ kind: 'rule', key: 'S-081', label: 'S-081 A gate prompt says what to show' });
    // discuss routes to the room; the screen built for that route shows the chip
    expect(location.pathname).toBe('/room');
    mount((c) => room(c), { api: fakeApi(routes({ 'POST /api/room': (b: unknown) => (posted.push(b), []) })), announce });
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    const attached = document.querySelector('.attached') as HTMLElement;
    expect(within(attached).getByRole('link', { name: 'S-081 A gate prompt says what to show' }).getAttribute('href')).toBe('/architecture/maps?node=spec%3Astatement%3AS-081');
    await user.type(composer(), 'Is this the rule?');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    // the label the client showed is not sent: the server labels the reference itself
    expect(posted[0]).toEqual({ text: 'Is this the rule?', reference: { kind: 'rule', key: 'S-081' } });
    expect(document.querySelector('.attached')!.childElementCount).toBe(0);
    // attach again, remove, send: no reference
    discuss({ kind: 'event', run: 'run-1', seq: 7, label: 'Run run-1, event 7' });
    mount((c) => room(c), { api: fakeApi(routes({ 'POST /api/room': (b: unknown) => (posted.push(b), []) })), announce });
    await user.click(within(document.querySelector('.attached') as HTMLElement).getByRole('button', { name: 'Remove' }));
    expect(document.querySelector('.attached')!.childElementCount).toBe(0);
    await user.type(composer(), 'Never mind.');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({ text: 'Never mind.' });
  });

  it('a draft survives a live update', async () => {
    const { live, user } = await open();
    discussion.reference = null;
    await user.type(composer(), 'Half a thought');
    composer().setSelectionRange(4, 4);
    const input = composer();
    live.emit({ type: 'room', message: msg(2, { author: { kind: 'person', personId: sam.id }, text: 'Hello' }) });
    live.emit({ type: 'people' });
    expect(composer()).toBe(input);
    expect(input.value).toBe('Half a thought');
    expect(input.selectionStart).toBe(4);
    expect(document.activeElement).toBe(input);
  });

  it('a draft keeps its attached reference through a live update', async () => {
    discuss({ kind: 'rule', key: 'S-079', label: 'S-079 Gates pause the run' });
    const { live, user } = await open();
    await user.type(composer(), 'About this');
    live.emit({ type: 'room', message: msg(2, { author: { kind: 'person', personId: sam.id }, text: 'Hello' }) });
    expect(within(document.querySelector('.attached') as HTMLElement).getByRole('link', { name: 'S-079 Gates pause the run' })).toBeTruthy();
    expect(composer().value).toBe('About this');
  });

  it('decisions filter shows only gate answers', async () => {
    const { user } = await open();
    const panel = screen.getByRole('region', { name: 'Team conversation' });
    await user.click(within(panel).getByRole('button', { name: 'Decisions' }));
    expect(within(panel).getByRole('button', { name: 'Decisions' }).getAttribute('aria-pressed')).toBe('true');
    const shown = [...panel.querySelectorAll('.feed-entry')].filter((n) => !n.closest('[hidden]'));
    expect(shown).toHaveLength(1);
    // the decision exactly as recorded, by name, with the reason's handles as names
    expect(shown[0]!.querySelector('.decision-record')!.textContent).toContain('approve');
    expect(shown[0]!.textContent).toContain('Sam Ortiz');
    expect(shown[0]!.textContent).toContain('Reads well for Ana Lima.');
    expect(shown[0]!.textContent).not.toContain('Welcome to the room.');
    await user.click(within(panel).getByRole('button', { name: 'All activity' }));
    expect(within(feed()).getByText('Welcome to the room.')).toBeTruthy();
  });

  it('scripted run messages say not spec semantics', async () => {
    await open({
      'GET /api/room?after=0': [
        msg(1, { author: { kind: 'system' }, text: 'Started run run-2: Change review · Supervised', run: 'run-2' }),
        msg(2, { text: 'A plain message' }),
      ],
    });
    // Every run the messages name is scripted: said once, under the heading, and on no message (R-15).
    const note = () => screen.getByRole('region', { name: 'Team conversation' }).querySelector('.conversation-note') as HTMLElement;
    await waitFor(() => expect(note().hidden).toBe(false));
    expect(note().textContent).toBe('Runs started here use scripted workers · not spec semantics');
    for (const entry of feed().querySelectorAll('.feed-entry')) expect(entry.textContent).not.toContain('not spec semantics');
    // The open decisions say it once for the region, never on the card (R-15).
    const decisions = screen.getByRole('region', { name: 'Open decisions' });
    expect(decisions.querySelector('.decisions-note')?.textContent).toBe('Scripted runs · not spec semantics');
    expect(screen.getByRole('article', { name: 'Needs a decision' }).textContent).not.toContain('not spec semantics');
  });

  it('open decisions say not spec semantics once for every scripted card', async () => {
    const other = { ...waitingRun, id: 'run-5', request: 'Update the pricing note', startedAt: '2026-12-14T09:30:00Z' };
    await open({
      'GET /api/runs': { runs: [waitingRun, other], totals: { runs: 2, costUsd: 0, openGates: 2, byStatus: {}, byTree: [] } },
      'GET /api/runs/run-5': detail(other),
    });
    const decisions = screen.getByRole('region', { name: 'Open decisions' });
    await waitFor(() => expect(decisions.querySelectorAll('article.decision')).toHaveLength(2));
    expect(decisions.textContent!.split('not spec semantics')).toHaveLength(2);
    for (const card of decisions.querySelectorAll('article.decision')) expect(card.textContent).not.toContain('not spec semantics');
  });

  it('with scripted and other cards open, each scripted card carries the label and no region note shows', async () => {
    const plain = { ...waitingRun, id: 'run-5', request: 'Update the pricing note', startedAt: '2026-12-14T09:30:00Z', scripted: false };
    await open({
      'GET /api/runs': { runs: [waitingRun, plain], totals: { runs: 2, costUsd: 0, openGates: 2, byStatus: {}, byTree: [] } },
      'GET /api/runs/run-5': detail(plain),
    });
    const decisions = screen.getByRole('region', { name: 'Open decisions' });
    await waitFor(() => expect(decisions.querySelectorAll('article.decision')).toHaveLength(2));
    const [first, second] = [...decisions.querySelectorAll('article.decision')];
    expect(first!.textContent).toContain('not spec semantics');
    expect(second!.textContent).not.toContain('not spec semantics');
    expect(decisions.querySelector('.decisions-note')).toBeNull();
  });

  it('with scripted and other runs in the messages, each scripted message carries the label', async () => {
    await open({
      'GET /api/room?after=0': [
        msg(1, { author: { kind: 'system' }, text: 'Started run run-2: Change review · Supervised', run: 'run-2' }),
        msg(2, { author: { kind: 'system' }, text: 'Started run run-7', run: 'run-7' }),
      ],
      'GET /api/runs': { runs: [waitingRun, answeredRun, { ...waitingRun, id: 'run-7', scripted: false }], totals: { runs: 3, costUsd: 0, openGates: 1, byStatus: {}, byTree: [] } },
    });
    const entries = () => [...feed().querySelectorAll('.feed-entry')];
    await waitFor(() => expect(entries()[0]!.textContent).toContain('not spec semantics'));
    expect(entries()[1]!.textContent).not.toContain('not spec semantics');
    expect((screen.getByRole('region', { name: 'Team conversation' }).querySelector('.conversation-note') as HTMLElement).hidden).toBe(true);
  });

  it('a command reply is announced, and the composer clears after sending', async () => {
    const reply = [msg(2, { text: '/review Rename it', command: { name: 'review', rest: 'Rename it' } }), msg(3, { author: { kind: 'system' }, text: 'Started run run-9: Change review · Supervised', run: 'run-9' })];
    const { user } = await open({ 'POST /api/room': reply });
    await user.type(composer(), '/review Rename it');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(composer().value).toBe(''));
    const entries = [...feed().querySelectorAll('.feed-entry')];
    expect(entries).toHaveLength(3);
    expect(entries[1]!.querySelector('code')?.textContent).toBe('/review');
    expect(toast()).toBe('Factory: Started run run-9: Change review · Supervised');
  });

  it('trace a review opens the newest waiting run of any tree', async () => {
    const cityWaiting = summary({ id: 'run-3', tree: 'city-demo', automation: 'city', status: 'waiting', openGates: 1, startedAt: '2026-12-14T11:00:00Z', updatedAt: '2026-12-14T11:00:00Z' });
    const runs = [cityWaiting, waitingRun, answeredRun];
    const { user } = await open({
      'GET /api/runs': { runs, totals: { runs: 3, costUsd: 0, openGates: 2, byStatus: {}, byTree: [] } },
      'GET /api/runs/run-3': detail(cityWaiting, { gates: [{ ...detail(cityWaiting).gates[0]!, stage: 'sketch', gate: 'look' }] }),
      'GET /api/factory/city-demo/walkthrough': [{ trigger: { automation: 'city', command: 'city', file: 'automations/city/automation.md' }, start: 'sketch', stages: [] }],
    });
    await user.click(screen.getByRole('button', { name: 'Trace a review' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('run-3'));
    expect(within(dialog).getByRole('link', { name: 'What starts the run?' }).getAttribute('href')).toBe('/factory/city-demo/source?file=automations%2Fcity%2Fautomation.md');
  });
});

describe('api', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a gate refusal (409 with { message }) carries the server copy, not the unreachable copy', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ok: false, reason: 'refused', message: 'The tree changed since this gate opened.' }), { status: 409, headers: { 'content-type': 'application/json' } }));
    const err = await api.post('/api/runs/run-2/gates/review/approval', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).message).toBe('The tree changed since this gate opened.');
  });
});

describe('room in the shell', () => {
  afterEach(() => {
    delete screens.room;
    discussion.reference = null;
    discussion.text = '';
    discussion.focus = false;
    history.replaceState(null, '', '/');
  });

  it('discuss routes to the room through the shell and focuses the composer with the reference attached', async () => {
    screens.room = room;
    history.replaceState(null, '', '/runs');
    const api = fakeApi({ ...routes(), 'GET /api/cost': { run: null, day: { spent: 0, cap: 20 }, total: { spent: 0, cap: 100 } }, 'GET /api/revision': { signature: 's', stale: false } });
    document.body.replaceChildren();
    await boot(document.body, makeCtx({ api, live: new FakeLive(), announce }));
    discuss({ kind: 'rule', key: 'S-081', label: 'S-081 A gate prompt says what to show' });
    expect(location.pathname).toBe('/room');
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(within(document.querySelector('.attached') as HTMLElement).getByRole('link', { name: 'S-081 A gate prompt says what to show' })).toBeTruthy();
    expect(document.activeElement).not.toBe(document.getElementById('main'));
  });
});
