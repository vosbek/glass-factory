// @vitest-environment jsdom
import { REFUSALS } from '@glass-factory/surface';
import type { CostMeter, RoomMessage, RunSummary } from '@glass-factory/surface';
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.ts';
import { boot } from '../src/app.ts';
import { SurfaceState } from '../src/state.ts';
import type { PublicPerson } from '../src/state.ts';
import { ana, fakeApi, FakeLive, makeCtx, sam } from './harness.ts';

const STALE = 'The files behind this room changed. Restart the surface to load them.';

const meter = (day = 1.2): CostMeter => ({ run: null, day: { spent: day, cap: 20 }, total: { spent: 3.45, cap: 100 } });
const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: 'run-1', tree: 'gate-demo', automation: 'review', displayName: 'Review', workflow: null, mode: null, status: 'running',
  startedAt: '2026-12-14T10:00:00Z', updatedAt: '2026-12-14T10:01:00Z', costUsd: 0.4, openGates: 0, scripted: false,
  requester: 'member-aaaaaa', request: 'Rename the export button', events: 4, historical: false, build: { spec: 'spec-0', runtime: 'runtime-0' }, answers: [], path: [], ...over,
});
const totals = (runs: RunSummary[]) => ({ runs: runs.length, costUsd: 0, openGates: 0, byStatus: {}, byTree: [] });

function routes(me: PublicPerson = ana, over: Record<string, unknown> = {}) {
  const runs = [summary()];
  return {
    'GET /api/me': { person: me },
    'GET /api/people': [ana, sam],
    'GET /api/cost': meter(),
    'GET /api/runs': { runs, totals: totals(runs) },
    'GET /api/revision': { signature: 'sig', stale: false },
    ...over,
  };
}

async function start(me: PublicPerson = ana, over: Record<string, unknown> = {}, path = '/room') {
  history.replaceState(null, '', path);
  const api = fakeApi(routes(me, over));
  const live = new FakeLive();
  const ctx = makeCtx({ api, live });
  document.body.replaceChildren();
  await boot(document.body, ctx);
  return { api, live, ctx, user: userEvent.setup() };
}

const openMenu = async (user: ReturnType<typeof userEvent.setup>, name = 'Ana Lima') => {
  await user.click(screen.getByRole('button', { name: new RegExp(name) }));
  return screen.getByRole('dialog');
};

describe('shell', () => {
  let confirmSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    window.confirm = confirmSpy as unknown as typeof window.confirm;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    history.replaceState(null, '', '/');
  });

  it('five tabs, in order, with aria-current on the active one', async () => {
    const { user } = await start(ana, {}, '/runs/run-1');
    const nav = screen.getByRole('navigation', { name: 'Workspace' });
    const tabs = within(nav).getAllByRole('link');
    expect(tabs.map((t) => t.textContent)).toEqual(['Room', 'Runs', 'Factory', 'Architecture', 'Guide']);
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['/room', '/runs', '/factory', '/architecture', '/guide']);
    expect(tabs.filter((t) => t.getAttribute('aria-current') === 'page').map((t) => t.textContent)).toEqual(['Runs']);
    await user.click(tabs[2]!);
    expect(location.pathname).toBe('/factory');
    expect(within(nav).getByRole('link', { name: 'Factory' }).getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('link', { name: 'Runs' }).getAttribute('aria-current')).toBeNull();
    expect(document.activeElement?.id).toBe('main');
  });

  it('the cost meter shows three figures as spent / cap', async () => {
    await start(ana, { 'GET /api/cost?run=run-1': { ...meter(), run: { spent: 0.4, cap: 5 } } }, '/runs/run-1');
    const bar = screen.getByRole('region', { name: 'Workspace status' });
    const figures = [...bar.querySelectorAll('.budget > span')].map((f) => f.textContent);
    expect(figures).toEqual(['This run $0.40 / $5.00', 'Today $1.20 / $20.00', 'Total $3.45 / $100.00']);
  });

  it('a live cost message updates the meter', async () => {
    const { live } = await start();
    live.open();
    live.emit({ type: 'cost', meter: meter(2.5) });
    expect(screen.getByText('$2.50 / $20.00')).toBeTruthy();
  });

  it('the context bar says not spec semantics while any run is scripted, and Connecting until live opens', async () => {
    const { live, ctx } = await start();
    const bar = screen.getByRole('region', { name: 'Workspace status' });
    expect(within(bar).getByText('Local factory')).toBeTruthy();
    expect(bar.textContent).not.toContain('not spec semantics');
    expect(within(bar).getByText('Connecting')).toBeTruthy();
    live.open();
    expect(within(bar).getByText('Live')).toBeTruthy();
    live.emit({ type: 'run', summary: summary({ id: 'run-2', scripted: true }) });
    expect(within(bar).getByText('Scripted workers · simulated costs · not spec semantics')).toBeTruthy();
    // A filter that lists no run (Runs › Running with none running) keeps the label, so the bar does not jump.
    (ctx.state as unknown as { put(k: string, v: unknown): void }).put('runs', { runs: [], totals: { runs: 0, costUsd: 0, openGates: 0, byStatus: { running: 0, waiting: 0, completed: 0, stopped: 0 }, byTree: [] } });
    expect(within(bar).getByText('Scripted workers · simulated costs · not spec semantics')).toBeTruthy();
    live.drop(1006);
    expect(within(bar).getByText('Connecting')).toBeTruthy();
  });

  it('a deployment message is one quiet status line in the context bar; the tab row never moves (R-15)', async () => {
    const { live } = await start();
    live.open();
    const bar = screen.getByRole('region', { name: 'Workspace status' });
    const top = document.querySelector('.topbar')!;
    const tabsBefore = top.innerHTML;
    const status = bar.querySelector<HTMLElement>('.deployment-status')!;
    // Not a second live region: the room's system message says it (#toast is the one polite region).
    expect(status.getAttribute('role')).toBeNull();
    expect(status.getAttribute('aria-live')).toBeNull();
    // Nothing is said until the server says something: local mode never sends one.
    expect(status.textContent).toBe('');
    expect(status.hidden).toBe(true);
    live.emit({ type: 'deployment', reachable: false, message: "Can't reach the deployment. Retrying." });
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("Can't reach the deployment. Retrying.");
    expect(status.dataset.state).toBe('down');
    live.emit({ type: 'deployment', reachable: true, message: 'The deployment answers again.' });
    expect(status.textContent).toBe('The deployment answers again.');
    expect(status.dataset.state).toBe('up');
    // The same node each time, in the bar under the tabs; the tab row is untouched, and it holds no tile.
    expect(bar.querySelector('.deployment-status')).toBe(status);
    expect(bar.querySelectorAll('.deployment-status')).toHaveLength(1);
    expect(top.innerHTML).toBe(tabsBefore);
    expect(top.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.querySelectorAll('.stat, .tile, .kpi')).toHaveLength(0);
  });

  it('the deployment line is one line that never wraps', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/trace.css'), 'utf8');
    const body = /\.deployment-status \{([^}]*)\}/.exec(css)![1]!;
    expect(body).toMatch(/white-space: nowrap/);
    expect(body).toMatch(/text-overflow: ellipsis/);
    expect(body).toMatch(/overflow: hidden/);
  });

  it('a live run update keeps the anyScripted the server sent with the list', async () => {
    const state = new SurfaceState(fakeApi({ 'GET /api/runs': { runs: [], totals: totals([]), anyScripted: true } }));
    await state.load('runs');
    expect(state.runs?.anyScripted).toBe(true);
    state.apply({ type: 'run', summary: summary({ id: 'run-9', scripted: false }) });
    expect(state.runs?.runs.map((r) => r.id)).toEqual(['run-9']);
    expect(state.runs?.anyScripted).toBe(true);
    // A scripted run pushed into a list that had none makes it true.
    const fresh = new SurfaceState(fakeApi({ 'GET /api/runs': { runs: [], totals: totals([]), anyScripted: false } }));
    await fresh.load('runs');
    fresh.apply({ type: 'run', summary: summary({ id: 'run-9', scripted: true }) });
    expect(fresh.runs?.anyScripted).toBe(true);
  });

  it('the join page carries no tabs: only the brand above the join card (owner\'s Q7)', async () => {
    const { api } = await start(ana, {}, '/join/tok_123');
    expect(screen.getByLabelText('Name shown to teammates')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Workspace' })).toBeNull();
    expect(document.querySelector('#header a[data-tab]')).toBeNull();
    // Nothing is read before joining: the page asks for no person and no room.
    expect(api.calls.some((c) => c.path === '/api/me')).toBe(false);
  });

  it('401 from /api/me shows the join prompt copy', async () => {
    await start(ana, { 'GET /api/me': new ApiError(401, REFUSALS.signIn) });
    expect(screen.getByText(REFUSALS.signIn)).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Workspace' })).toBeNull();
  });

  it('a socket closed with 4401 brings back the sign-in prompt', async () => {
    let signedIn = true;
    const { live } = await start(ana, { 'GET /api/me': () => (signedIn ? { person: ana } : new ApiError(401, REFUSALS.signIn)) });
    live.open();
    signedIn = false;
    live.drop(4401);
    expect(await screen.findByText(REFUSALS.signIn)).toBeTruthy();
    expect(live.closed).toBe(true);
  });

  it('an owner sees Invite member and Remove; a member sees neither', async () => {
    const owner = await start(ana);
    let dialog = await openMenu(owner.user);
    expect(within(dialog).getByText('Room owner')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Invite member' })).toBeTruthy();
    const list = within(dialog).getByRole('list', { name: 'Members' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('Ana Lima'), expect.stringContaining('Sam Ortiz')]);
    // Remove beside each member, never beside an owner
    expect(within(dialog).getAllByRole('button', { name: /^Remove/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Remove Sam Ortiz']);

    const member = await start(sam);
    dialog = await openMenu(member.user, 'Sam Ortiz');
    expect(within(dialog).getByText('Member', { selector: 'small' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Invite member' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(within(within(dialog).getByRole('list', { name: 'Members' })).getAllByRole('listitem')).toHaveLength(2);
  });

  it('the person menu shows spend against limits and signs out without confirm', async () => {
    const { api, user, live } = await start(ana, { 'POST /api/signout': { ok: true } });
    const dialog = await openMenu(user);
    expect(within(dialog).getByText('Today').nextElementSibling?.textContent).toBe('$1.20 / $20.00');
    api.calls.length = 0;
    await user.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    expect(api.calls[0]).toMatchObject({ method: 'POST', path: '/api/signout' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(live.closed).toBe(true);
  });

  it('removing a member asks first, in a dialog', async () => {
    const { api, user, live } = await start(ana, { 'POST /api/people/p-sam/revoke': { ok: true } });
    let dialog = await openMenu(user);
    await user.click(within(dialog).getByRole('button', { name: 'Remove Sam Ortiz' }));
    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Remove Sam Ortiz?' })).toBeTruthy();
    expect(api.calls.some((c) => c.path.endsWith('/revoke'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(api.calls.filter((c) => c.method === 'POST')).toEqual([{ method: 'POST', path: '/api/people/p-sam/revoke', body: {} }]);
    expect(confirmSpy).not.toHaveBeenCalled();
    // the server's people message refreshes the list
    api.calls.length = 0;
    live.emit({ type: 'people' });
    await waitFor(() => expect(api.calls.some((c) => c.path === '/api/people')).toBe(true));
  });

  it('cancelling a removal posts nothing', async () => {
    const { api, user } = await start(ana);
    const dialog = await openMenu(user);
    await user.click(within(dialog).getByRole('button', { name: 'Remove Sam Ortiz' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(api.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('swapping the dialog between the menu and a confirmation leaves one people listener, and none once closed', async () => {
    const { ctx, user } = await start(ana);
    const peopleListeners = () => (Reflect.get(ctx.state, 'listeners') as Map<string, Set<unknown>>).get('people')?.size ?? 0;
    const before = peopleListeners();
    await openMenu(user);
    for (let i = 0; i < 3; i++) {
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove Sam Ortiz' }));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    }
    expect(peopleListeners()).toBe(before + 1);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close dialog' }));
    expect(peopleListeners()).toBe(before);
  });

  it('the invite link is shown once', async () => {
    const link = 'http://127.0.0.1:4317/join/secret-token';
    const { api, user } = await start(ana, { 'POST /api/invites': { link, expiresAt: '2026-12-21T00:00:00Z' } });
    let dialog = await openMenu(user);
    await user.click(within(dialog).getByRole('button', { name: 'Invite member' }));
    dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Create invite' }));
    expect(api.calls.find((c) => c.path === '/api/invites')).toEqual({ method: 'POST', path: '/api/invites', body: { role: 'member' } });
    expect((within(dialog).getByLabelText('Invitation link') as HTMLInputElement).value).toBe(link);
    expect(within(dialog).getByRole('button', { name: 'Copy link' })).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Close dialog' }));
    expect(document.body.textContent).not.toContain(link);
    dialog = await openMenu(user);
    await user.click(within(dialog).getByRole('button', { name: 'Invite member' }));
    dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByLabelText('Invitation link')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Create invite' })).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('secret-token');
  });

  it('the booted shell has one polite live region, #toast', async () => {
    await start();
    const regions = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')];
    expect(regions.map((r) => r.id)).toEqual(['toast']);
  });

  it('stale notice appears on a revision message', async () => {
    const { live } = await start();
    expect(screen.queryByText(STALE)).toBeNull();
    live.open();
    live.emit({ type: 'revision', stale: true });
    expect(screen.getByText(STALE)).toBeTruthy();
    live.emit({ type: 'revision', stale: false });
    expect(screen.queryByText(STALE)).toBeNull();
  });

  it('the stale notice is announced once, not again on a repeat message or a reconnect while still stale', async () => {
    const { api, ctx, live } = await start(ana, { 'GET /api/revision': { signature: 'sig', stale: true } });
    const said: string[] = [];
    ctx.state.on('stale', () => void said.push(String(ctx.state.stale)));
    live.open();
    live.emit({ type: 'revision', stale: true });
    live.drop(1006);
    api.calls.length = 0;
    live.open();
    await waitFor(() => expect(api.calls.map((c) => c.path)).toContain('/api/revision'));
    await Promise.resolve();
    expect(said).toEqual([]);
    live.emit({ type: 'revision', stale: false });
    expect(said).toEqual(['false']);
  });

  it('stale notice shows at start when /api/revision says stale', async () => {
    await start(ana, { 'GET /api/revision': { signature: 'sig', stale: true } });
    expect(screen.getByText(STALE)).toBeTruthy();
  });

  it('after a reconnect it catches up with typed reads, never everything', async () => {
    const message: RoomMessage = { id: 'msg-3', seq: 3, time: '2026-12-14T10:02:00Z', author: { kind: 'system' }, text: 'hello' };
    const { api, ctx, live } = await start(ana, {
      'GET /api/room?after=0': [{ ...message, id: 'msg-2', seq: 2 }],
      'GET /api/room?after=2': [message],
    });
    await ctx.state.load('room');
    live.open();
    live.drop(1006);
    api.calls.length = 0;
    live.open();
    await waitFor(() => expect(api.calls.some((c) => c.path === '/api/room?after=2')).toBe(true));
    // The runs list is read again once, with its filter (run messages may have been missed); the room only after its last seq.
    await waitFor(() => expect(api.calls.filter((c) => c.path === '/api/runs')).toHaveLength(1));
    expect(api.calls.map((c) => c.path)).not.toContain('/api/room?after=0');
    await waitFor(() => expect(ctx.state.room?.map((m) => m.seq)).toEqual([2, 3]));
  });
});
