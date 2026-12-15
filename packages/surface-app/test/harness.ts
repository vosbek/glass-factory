// Test harness for the app's DOM modules: a fake Api answering from a route table, a FakeLive the test drives, and
// mount, which puts one screen on a fresh document.body. jsdom has no <dialog> methods, so they are filled in here.
import { ApiError } from '../src/api.ts';
import type { Api } from '../src/api.ts';
import type { AppContext } from '../src/app.ts';
import type { Live, LiveMessage } from '../src/live.ts';
import { SurfaceState } from '../src/state.ts';

if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.show = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

export interface Call {
  method: 'GET' | 'POST';
  path: string;
  body: unknown;
}

type Answer = unknown | ((body: unknown) => unknown);

/**
 * An Api over a route table. A key is `METHOD /path` or just `/path` (any method), the query included. A value is the
 * response, or a function of the request body returning it (or a promise of it); an ApiError, returned or thrown, is
 * the refusal. A path not in the table is a 404.
 */
export function fakeApi(routes: Record<string, Answer>): Api & { calls: Call[] } {
  const calls: Call[] = [];
  async function answer<T>(method: 'GET' | 'POST', path: string, body: unknown): Promise<T> {
    calls.push({ method, path, body });
    const key = Object.hasOwn(routes, `${method} ${path}`) ? `${method} ${path}` : Object.hasOwn(routes, path) ? path : null;
    if (key === null) throw new ApiError(404, `No fake route for ${method} ${path}`);
    const value = routes[key];
    const out = typeof value === 'function' ? await (value as (b: unknown) => unknown)(body) : value;
    if (out instanceof ApiError) throw out;
    return structuredClone(out) as T;
  }
  return {
    calls,
    get: <T>(path: string) => answer<T>('GET', path, undefined),
    post: <T>(path: string, body: unknown) => answer<T>('POST', path, body),
  };
}

/** A Live the test drives: `open()` connects (again), `emit` delivers a message, `drop(code)` closes the socket. */
export class FakeLive implements Live {
  connected = false;
  closed = false;
  private opens = 0;
  private readonly subs = new Map<string, Set<(m: LiveMessage) => void>>();
  private readonly reconnects = new Set<() => void>();
  private readonly statuses = new Set<(connected: boolean) => void>();
  private readonly signOuts = new Set<() => void>();

  subscribe<K extends LiveMessage['type']>(type: K, fn: (m: Extract<LiveMessage, { type: K }>) => void): () => void {
    const set = this.subs.get(type) ?? new Set();
    this.subs.set(type, set);
    const f = fn as (m: LiveMessage) => void;
    set.add(f);
    return () => set.delete(f);
  }
  onReconnect(fn: () => void): () => void {
    this.reconnects.add(fn);
    return () => this.reconnects.delete(fn);
  }
  onStatus(fn: (connected: boolean) => void): () => void {
    this.statuses.add(fn);
    return () => this.statuses.delete(fn);
  }
  onSignedOut(fn: () => void): () => void {
    this.signOuts.add(fn);
    return () => this.signOuts.delete(fn);
  }
  close(): void {
    this.closed = true;
    this.connected = false;
  }

  open(): void {
    this.connected = true;
    for (const fn of this.statuses) fn(true);
    if (++this.opens > 1) for (const fn of this.reconnects) fn();
  }
  emit(message: LiveMessage): void {
    for (const fn of this.subs.get(message.type) ?? []) fn(message);
  }
  drop(code: number): void {
    this.connected = false;
    for (const fn of this.statuses) fn(false);
    if (code === 4401) for (const fn of this.signOuts) fn();
  }
}

/** A context of fakes; anything given replaces its part. */
export function makeCtx(partial: Partial<AppContext> = {}): AppContext {
  const api = partial.api ?? fakeApi({});
  const ctx: AppContext = {
    api,
    live: partial.live ?? new FakeLive(),
    state: partial.state ?? new SurfaceState(api),
    announce: partial.announce ?? (() => undefined),
    ...(partial.restart ? { restart: partial.restart } : {}),
  };
  return ctx;
}

/** Mounts `screen` alone on a fresh document.body. */
export function mount(screen: (ctx: AppContext) => HTMLElement, ctx?: Partial<AppContext>): { root: HTMLElement; ctx: AppContext } {
  document.body.replaceChildren();
  const full = makeCtx(ctx);
  const root = screen(full);
  document.body.append(root);
  return { root, ctx: full };
}

/** A person as /api/me and /api/people send one. */
export const ana = { id: 'p-ana', handle: 'member-aaaaaa', name: 'Ana Lima', role: 'owner' as const };
export const sam = { id: 'p-sam', handle: 'member-bbbbbb', name: 'Sam Ortiz', role: 'member' as const };
