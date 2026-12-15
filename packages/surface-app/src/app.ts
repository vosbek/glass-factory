// The app shell, ported from Codex's app.js (R-14): the top bar with the product name, five tabs and the person menu,
// the context bar under it, the stale notice, the join page and boot. The transport is the Task 6 routes and the live
// WebSocket; navigation is the History API. Nothing re-renders the page on a live update: each part patches its own
// nodes when the state it shows changes.
// @anchor support: the surface app's shell: top bar, context bar, person menu, members, stale notice, join page and boot
import { api as defaultApi, ApiError } from './api.ts';
import type { Api } from './api.ts';
import { connectLive } from './live.ts';
import type { Live } from './live.ts';
import { go, onRoute, route } from './router.ts';
import type { Route } from './router.ts';
import { SurfaceState } from './state.ts';
import type { PublicPerson } from './state.ts';
import {
  announce as announceLive, avatar, btn, code, dialog, el, empty, errorState, icon, it, link, liveRegion, loading, mark, modal, money, onDialogLeave, title, txt,
  invite,
} from './ui.ts';
import type { IconName } from './ui.ts';

export interface AppContext {
  api: Api;
  live: Live;
  state: SurfaceState;
  announce(text: string): void;
  /** Boots the app again: after joining, signing out, or a session that ended. */
  restart?: () => void;
}

/** A screen: a function of the context and the route that returns its element. Tasks 9 to 12b register theirs here. */
export type Screen = (ctx: AppContext, r: Route) => HTMLElement;

export const STALE_NOTICE = 'The files behind this room changed. Restart the surface to load them.';
export const SCRIPTED_LABEL = 'Scripted workers · simulated costs · not spec semantics';

type Tab = 'room' | 'runs' | 'factory' | 'architecture' | 'guide';
const nav: readonly [Tab, string, IconName][] = [
  ['room', 'Room', 'room'],
  ['runs', 'Runs', 'runs'],
  ['factory', 'Factory', 'factory'],
  ['architecture', 'Architecture', 'architecture'],
  ['guide', 'Guide', 'book'],
];
const SUBTITLES: Record<Tab, string> = {
  room: 'Start work, answer gates and talk it through with the room.',
  runs: 'Every run of this room, with its path, events and cost.',
  factory: 'Choose a type of work, follow its stages and inspect the source that defines them.',
  architecture: 'The spec and this runtime, side by side, with their conformance.',
  guide: 'What Glass Factory is, in plain words, and every guide to install and run it.',
};

/** The screens of the five tabs; a tab without one shows its heading and an empty state. */
export const screens: Partial<Record<Tab, Screen>> = {};

const tabOf = (r: Route): Tab | null => {
  const first = r.path.split('/')[1];
  return nav.some(([id]) => id === first) ? (first as Tab) : null;
};

// Listeners of the current boot; a new boot drops them.
let scope: (() => void)[] = [];
const keep = (off: () => void): void => void scope.push(off);

const brand = (): HTMLAnchorElement => link([mark(), txt('', 'Glass Factory')], '/room', 'brand');

/** The three figures of the cost meter: this run (when one is open), today and the total, each spent against its cap. */
export function budget(ctx: AppContext): [string, string][] {
  const m = ctx.state.cost;
  const pair = (f: { spent: number; cap: number } | null | undefined) => (f ? `${money(f.spent)} / ${money(f.cap)}` : '—');
  return [
    ['This run', pair(m?.run)],
    ['Today', pair(m?.day)],
    ['Total', pair(m?.total)],
  ];
}

/** The top bar: the product name, the five tabs and the person menu. */
export function topBar(ctx: AppContext): HTMLElement {
  const links = nav.map(([id, label, glyph]) => el('a', { href: `/${id}`, 'data-tab': id }, icon(glyph, 16), txt('nav-label', label)));
  const markActive = (r: Route) => {
    const active = tabOf(r);
    for (const a of links) {
      if (a.dataset.tab === active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  };
  markActive(route());
  keep(onRoute(markActive));
  return it('topbar', it('wrap top-inner', brand(), el('nav', { 'aria-label': 'Workspace', class: 'mainnav' }, links), personMenu(ctx)));
}

/**
 * The context bar under the top bar: "Local factory", the scripted label while any run is scripted, the live state,
 * the deployment's state when the server drives one (`--api`), and the cost meter. It replaces the mock-up's local
 * banner. The deployment line is one line that never wraps, below the tabs, so nothing it says moves them (R-15).
 */
export function contextBar(ctx: AppContext): HTMLElement {
  const scripted = txt('context-scripted');
  const status = txt('live-status', '');
  // Not a live region of its own (the one polite region is #toast): the room says the same as a system message.
  const deployment = el('span', { class: 'deployment-status', hidden: true });
  keep(
    ctx.live.subscribe('deployment', (m) => {
      deployment.textContent = m.message;
      deployment.title = m.message;
      deployment.dataset.state = m.reachable ? 'up' : 'down';
      deployment.hidden = m.message === '';
    }),
  );
  const figures = it('budget');
  const showScripted = () => scripted.replaceChildren(...(ctx.state.anyScripted ? [txt('context-divider', '/'), txt('', SCRIPTED_LABEL)] : []));
  const showStatus = (connected: boolean) => {
    status.textContent = connected ? 'Live' : 'Connecting';
    status.dataset.state = connected ? 'live' : 'connecting';
  };
  const showBudget = () => figures.replaceChildren(...budget(ctx).map(([label, value]) => txt('', `${label} `, code(value))));
  showScripted();
  showStatus(ctx.live.connected);
  showBudget();
  keep(ctx.state.on('runs', showScripted));
  keep(ctx.state.on('cost', showBudget));
  keep(ctx.live.onStatus(showStatus));
  return el(
    'section',
    { class: 'contextbar', 'aria-label': 'Workspace status' },
    it('wrap context-inner', it('environment', txt('env-symbol', icon('terminal', 12)), el('strong', {}, 'Local factory'), scripted, status, deployment), figures),
  );
}

const roleName = (p: PublicPerson): string => (p.role === 'owner' ? 'Owner' : 'Member');

/** The person menu: a button with the member's name that opens their membership dialog. */
export function personMenu(ctx: AppContext): HTMLButtonElement {
  const me = ctx.state.me;
  const name = me?.name ?? '';
  const button = btn([avatar(name), txt('account-name', name), icon('down', 13)], () => openPersonMenu(ctx), 'account');
  button.setAttribute('aria-haspopup', 'dialog');
  // The name is hidden on narrow screens; the button keeps it as its label.
  button.setAttribute('aria-label', name);
  return button;
}

function openPersonMenu(ctx: AppContext): void {
  const me = ctx.state.me;
  if (!me) return;
  const signOut = btn('Sign out', async () => {
    signOut.disabled = true;
    try {
      await ctx.api.post('/api/signout', {});
      ctx.live.close();
      dialog().close();
      ctx.restart?.();
    } catch (e) {
      signOut.disabled = false;
      ctx.announce(messageOf(e));
    }
  });
  modal(
    'Workspace membership',
    it(
      'dialogbody',
      it('member', avatar(me.name), it('', el('strong', {}, me.name), el('small', {}, me.role === 'owner' ? 'Room owner' : 'Member'))),
      el('h3', {}, 'Spend against limits'),
      el('dl', { class: 'budget-detail' }, budget(ctx).map(([label, value]) => it('', el('dt', {}, label), el('dd', {}, value)))),
      el('p', { class: 'small muted' }, 'Local costs are recorded by the scripted harness. Each browser profile has its own invite session.'),
      signOut,
      members(ctx),
    ),
  );
}

/** Every active person with their role. An owner also sees Invite member, and Remove beside each member. */
export function members(ctx: AppContext): HTMLElement {
  const list = el('ul', { class: 'member-list', 'aria-label': 'Members' });
  const show = () => {
    const me = ctx.state.me;
    const owner = me?.role === 'owner';
    list.replaceChildren(
      ...ctx.state.people.map((p) => {
        let remove: HTMLButtonElement | null = null;
        if (owner && p.role === 'member' && p.id !== me?.id) {
          remove = btn('Remove', () => confirmRemove(ctx, p), 'subtle');
          remove.setAttribute('aria-label', `Remove ${p.name}`);
        }
        return el('li', { class: 'member-row' }, avatar(p.name), it('', el('strong', {}, p.name), txt('muted', roleName(p))), remove);
      }),
    );
  };
  show();
  // The list follows the people the server sends while it is in the dialog; leaving the dialog drops the listener.
  onDialogLeave(list, ctx.state.on('people', show));
  return el(
    'section',
    { class: 'member-panel', 'aria-label': 'Members of this room' },
    it('members-head', el('h3', {}, 'Members'), ctx.state.me?.role === 'owner' ? btn('Invite member', () => invite(ctx), 'button', 'people') : null),
    list,
  );
}

/** Asks first, in the dialog, then removes a member: their sessions end and their sockets close. */
function confirmRemove(ctx: AppContext, p: PublicPerson): void {
  const remove = btn('Remove', async () => {
    remove.disabled = true;
    try {
      await ctx.api.post(`/api/people/${encodeURIComponent(p.id)}/revoke`, {});
      ctx.announce(`${p.name} no longer has access.`);
      openPersonMenu(ctx);
    } catch (e) {
      remove.disabled = false;
      ctx.announce(messageOf(e));
    }
  }, 'button danger');
  modal(
    `Remove ${p.name}?`,
    it(
      'dialogbody',
      el('p', {}, `${p.name} loses access at once, and any tab they have open signs out. Their messages stay in the room.`),
      it('dialog-actions', remove, btn('Cancel', () => openPersonMenu(ctx))),
    ),
  );
}

/** The notice shown while /api/revision or a live revision message says the files changed. */
export function staleNotice(ctx: AppContext): HTMLElement {
  const notice = el('div', { class: 'revision-warning' });
  const show = () => {
    notice.hidden = !ctx.state.stale;
    notice.replaceChildren(ctx.state.stale ? it('wrap', STALE_NOTICE) : '');
  };
  show();
  keep(
    ctx.state.on('stale', () => {
      show();
      if (ctx.state.stale) ctx.announce(STALE_NOTICE);
    }),
  );
  return notice;
}

/** The join page: the name form for an invite token, or, without one, the notice (the server's sign-in copy). */
export function joinPage(ctx: AppContext, token: string | null, notice?: string): HTMLElement {
  document.title = 'Join the room · Glass Factory';
  let form: HTMLFormElement | null = null;
  if (token) {
    const input = el('input', { id: 'display-name', name: 'name', autocomplete: 'name', maxlength: 40, required: true, placeholder: 'Your display name' });
    const submit = el('button', { class: 'button primary', type: 'submit' }, 'Join room', icon('arrow', 16));
    const error = el('p', { id: 'join-error', class: 'form-error', role: 'alert', hidden: true });
    let busy = false;
    form = el(
      'form',
      {
        class: 'join-form',
        onsubmit: async (e: SubmitEvent) => {
          e.preventDefault();
          if (busy) return;
          busy = true;
          submit.disabled = true;
          try {
            await ctx.api.post('/api/join', { token, name: input.value.trim() });
            go('/room', { replace: true });
            (ctx.restart ?? (() => location.reload()))();
          } catch (err) {
            error.textContent = messageOf(err);
            error.hidden = false;
            input.setAttribute('aria-invalid', 'true');
            input.setAttribute('aria-describedby', error.id);
            submit.disabled = false;
            input.focus();
          } finally {
            busy = false;
          }
        },
      },
      el('label', { for: 'display-name' }, 'Name shown to teammates'),
      input,
      error,
      submit,
    );
  }
  const steps: [IconName, string, string][] = [
    ['room', 'Discuss a request', 'People share context in the room.'],
    ['gate', 'Review a decision', 'Read the factory prompt and inspect the run.'],
    ['architecture', 'Trace the evidence', 'Follow the blueprint to its rules and code.'],
  ];
  return it(
    'join-layout',
    it(
      'join-plate',
      mark(),
      el('h1', {}, 'Join the shared room'),
      el('p', {}, token ? 'Your invitation opens a local factory workspace. Use a name your teammates will recognize.' : (notice ?? 'Open an invitation from a room owner in this browser.')),
      form,
    ),
    it(
      'join-guide',
      txt('inspector-type', icon('flow'), 'Review workflow'),
      el('h2', {}, 'Follow a request through the factory'),
      el('ol', { class: 'mini-route' }, steps.map(([k, n, t]) => el('li', {}, txt('step-icon', icon(k)), it('', el('strong', {}, n), el('small', {}, t))))),
      txt('small muted', `Local factory · ${SCRIPTED_LABEL.toLowerCase()}`),
    ),
  );
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What a tab without a screen shows: its heading and an empty state. */
function pending(tab: Tab): HTMLElement {
  const label = nav.find(([id]) => id === tab)![1];
  return it('', title(tab === 'room' ? 'Shared room' : label, SUBTITLES[tab]), empty('Nothing to show here yet.'));
}

/** Renders the main region for a route: the tab's screen, or the not-found state. Returns the cost read it started. */
function render(ctx: AppContext, main: HTMLElement, r: Route): Promise<void> {
  const tab = tabOf(r);
  const screen = tab ? (screens[tab] ?? ((_c: AppContext) => pending(tab))) : null;
  let content: HTMLElement;
  try {
    content = screen ? screen(ctx, r) : empty('This page could not be found.', link('Open the room', '/room'));
  } catch (e) {
    content = errorState(messageOf(e), () => render(ctx, main, route()));
  }
  main.replaceChildren(content);
  document.title = `${tab === 'room' ? 'Shared room' : tab ? nav.find(([id]) => id === tab)![1] : 'Not found'} · Glass Factory`;
  // The meter's run figure is for the open run.
  const run = r.path.startsWith('/runs/:id') ? (r.params.id ?? null) : null;
  if (run === ctx.state.costRun && ctx.state.cost) return Promise.resolve();
  return ctx.state.load('cost', run).catch((e: unknown) => ctx.announce(messageOf(e)));
}

const offline: Live = {
  connected: false,
  subscribe: () => () => undefined,
  onReconnect: () => () => undefined,
  onStatus: () => () => undefined,
  onSignedOut: () => () => undefined,
  close: () => undefined,
};

const navigating = new WeakSet<HTMLElement>();

/** In-app links go through the router; a link inside the dialog closes it. */
function interceptLinks(root: HTMLElement): void {
  if (navigating.has(root)) return;
  navigating.add(root);
  root.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a[href]');
    if (!(a instanceof HTMLAnchorElement) || a.target || a.hasAttribute('download')) return;
    const href = a.getAttribute('href') ?? '';
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) return;
    e.preventDefault();
    if (a.closest('dialog')) dialog().close();
    go(href);
  });
}

/**
 * Boots the app into `root`: a join link shows the join page; otherwise /api/me decides between the sign-in prompt
 * (401) and the shell. Parts of the context may be given (tests pass fakes); the rest are the real ones.
 */
export async function boot(root: HTMLElement, given: Partial<AppContext> = {}): Promise<AppContext> {
  for (const off of scope) off();
  scope = [];
  const client = given.api ?? defaultApi;
  const state = given.state ?? new SurfaceState(client);
  const ctx: AppContext = {
    api: client,
    live: offline,
    state,
    announce: given.announce ?? announceLive,
    restart: given.restart ?? (() => void boot(root, { ...given, state: undefined })),
  };
  interceptLinks(root);

  const header = el('header', { id: 'header' });
  const main = el('main', { id: 'main', tabindex: -1 }, loading('Opening the workspace…'));
  root.replaceChildren(el('a', { class: 'skip', href: '#main' }, 'Skip to content'), header, main);
  liveRegion();
  dialog();

  const r = route();
  if (r.path === '/join/:token') {
    header.replaceChildren(it('topbar', it('wrap top-inner', brand())));
    main.replaceChildren(joinPage(ctx, r.params.token ?? null));
    return ctx;
  }

  try {
    await state.load('me');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      header.replaceChildren(it('topbar', it('wrap top-inner', brand())));
      main.replaceChildren(joinPage(ctx, null, e.message));
      return ctx;
    }
    main.replaceChildren(errorState(messageOf(e), () => void boot(root, given)));
    return ctx;
  }

  const live = given.live ?? connectLive();
  ctx.live = live;
  keep(() => live.close());
  keep(state.connect(live, (e) => ctx.announce(messageOf(e))));
  keep(
    live.onSignedOut(() => {
      live.close();
      ctx.restart?.();
    }),
  );

  header.replaceChildren(topBar(ctx), contextBar(ctx));
  header.after(staleNotice(ctx));
  const reads = Promise.allSettled([render(ctx, main, route()), state.load('people'), state.load('runs'), state.load('stale')]);
  keep(
    onRoute((next) => {
      if (dialog().open) dialog().close();
      liveRegion().textContent = '';
      void render(ctx, main, next);
      // As Codex's hashchange handler did: a new view starts at the top, with focus on the main region.
      document.documentElement.scrollTop = 0;
      main.focus({ preventScroll: true });
    }),
  );
  for (const result of await reads) if (result.status === 'rejected') ctx.announce(messageOf(result.reason));
  return ctx;
}

