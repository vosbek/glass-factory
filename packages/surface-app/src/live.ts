// The live connection (R-7): one WebSocket on /api/live carrying the Task 6 server's typed changes. It replaces Codex's
// empty server-sent event and the full /api/state refetch it triggered. It reconnects with backoff (1, 2, 5, 10 s);
// after a reconnect each listener of onReconnect catches its own screen up with a typed read. A close with 4401 means
// the session ended: it does not reconnect, and onSignedOut routes to the sign-in prompt.
// @anchor support: the surface app's live WebSocket client: typed change messages, backoff reconnects, sign-out on 4401
import type { CostMeter, LiveEvent, RoomMessage, RunSummary, TimelineItem } from '@glass-factory/surface';

/** The messages the Task 6 server pushes on /api/live. */
export type LiveMessage =
  | { type: 'room'; message: RoomMessage }
  | { type: 'event'; event: LiveEvent; item: TimelineItem }
  | { type: 'run'; summary: RunSummary }
  | { type: 'cost'; meter: CostMeter }
  | { type: 'revision'; stale: boolean }
  | { type: 'people' }
  /** `gf surface serve --api` only: whether the deployment answers, in the tailer's plain copy (aws-tailer.ts). */
  | { type: 'deployment'; reachable: boolean; message: string };

export const LIVE_TYPES: readonly LiveMessage['type'][] = ['room', 'event', 'run', 'cost', 'revision', 'people', 'deployment'];
/** The server's close code for a session that ended (tools/surface/server.ts SIGNED_OUT). */
export const SIGNED_OUT = 4401;
/** Seconds to wait before each reconnect; the last repeats. */
export const BACKOFF_S = [1, 2, 5, 10] as const;

/** The live connection every screen shares. The instance is called `live` everywhere. */
export interface Live {
  /** True while the socket is open. */
  readonly connected: boolean;
  subscribe<K extends LiveMessage['type']>(type: K, fn: (m: Extract<LiveMessage, { type: K }>) => void): () => void;
  /** Called on every open after the first: the moment to catch up with a typed read. */
  onReconnect(fn: () => void): () => void;
  /** Called with true on open and false on close: the context bar's Live or Connecting. */
  onStatus(fn: (connected: boolean) => void): () => void;
  /** Called once when the server closes the socket with 4401. */
  onSignedOut(fn: () => void): () => void;
  close(): void;
}

/** One message from the server, or null for anything that is not one of the seven shapes. */
export function parseLive(text: string): LiveMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && (LIVE_TYPES as readonly string[]).includes(type) ? (value as LiveMessage) : null;
}

class Listeners<F extends (...args: never[]) => void> {
  private readonly set = new Set<F>();
  add(fn: F): () => void {
    this.set.add(fn);
    return () => void this.set.delete(fn);
  }
  each(call: (fn: F) => void): void {
    for (const fn of [...this.set]) {
      try {
        call(fn);
      } catch (e) {
        console.warn(`a live listener failed (${(e as Error)?.name ?? typeof e})`);
      }
    }
  }
}

/** The WebSocket Live. `timers` is for tests; the browser's are used otherwise. */
export class SocketLive implements Live {
  connected = false;
  private socket: WebSocket | null = null;
  private opens = 0;
  private attempt = 0;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly subs = new Map<string, Listeners<(m: LiveMessage) => void>>();
  private readonly reconnects = new Listeners<() => void>();
  private readonly statuses = new Listeners<(connected: boolean) => void>();
  private readonly signOuts = new Listeners<() => void>();

  constructor(
    private readonly url: string,
    private readonly make: (url: string) => WebSocket = (u) => new WebSocket(u),
  ) {
    this.connect();
  }

  subscribe<K extends LiveMessage['type']>(type: K, fn: (m: Extract<LiveMessage, { type: K }>) => void): () => void {
    let set = this.subs.get(type);
    if (!set) this.subs.set(type, (set = new Listeners()));
    return set.add(fn as (m: LiveMessage) => void);
  }
  onReconnect(fn: () => void): () => void {
    return this.reconnects.add(fn);
  }
  onStatus(fn: (connected: boolean) => void): () => void {
    return this.statuses.add(fn);
  }
  onSignedOut(fn: () => void): () => void {
    return this.signOuts.add(fn);
  }
  close(): void {
    this.stopped = true;
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    this.socket?.close(1000);
    this.socket = null;
    this.setStatus(false);
  }

  private setStatus(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.statuses.each((fn) => fn(connected));
  }

  private connect(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = this.make(this.url);
    } catch {
      this.schedule();
      return;
    }
    this.socket = ws;
    ws.addEventListener('open', () => {
      if (ws !== this.socket) return;
      this.attempt = 0;
      this.setStatus(true);
      if (++this.opens > 1) this.reconnects.each((fn) => fn());
    });
    ws.addEventListener('message', (e: MessageEvent) => {
      if (ws !== this.socket || typeof e.data !== 'string') return;
      const m = parseLive(e.data);
      if (m) this.subs.get(m.type)?.each((fn) => fn(m));
    });
    ws.addEventListener('close', (e: CloseEvent) => {
      if (ws !== this.socket) return;
      this.socket = null;
      this.setStatus(false);
      if (e.code === SIGNED_OUT) {
        this.stopped = true;
        this.signOuts.each((fn) => fn());
        return;
      }
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.stopped) return;
    const wait = BACKOFF_S[Math.min(this.attempt, BACKOFF_S.length - 1)]!;
    this.attempt++;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, wait * 1000);
  }
}

/** The live connection for this page: `ws(s)://<this host>/api/live` unless a URL is given. */
export function connectLive(url?: string): Live {
  const target = url ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live`;
  return new SocketLive(target);
}
