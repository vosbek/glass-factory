// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKOFF_S, parseLive, SocketLive } from '../src/live.ts';

/** A WebSocket stand-in: the test opens it, sends it messages and closes it with a code. */
class FakeSocket extends EventTarget {
  static made: FakeSocket[] = [];
  closedWith: number | null = null;
  constructor(readonly url: string) {
    super();
    FakeSocket.made.push(this);
  }
  open() {
    this.dispatchEvent(new Event('open'));
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) }));
  }
  drop(code: number) {
    this.dispatchEvent(new CloseEvent('close', { code }));
  }
  close(code: number) {
    this.closedWith = code;
  }
}

const last = () => FakeSocket.made.at(-1)!;
const make = (url: string) => new FakeSocket(url) as unknown as WebSocket;

describe('live', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.made = [];
  });
  afterEach(() => vi.useRealTimers());

  it('delivers typed messages to their subscribers only', () => {
    const live = new SocketLive('ws://127.0.0.1:4317/api/live', make);
    const rooms: unknown[] = [];
    const stale: boolean[] = [];
    live.subscribe('room', (m) => rooms.push(m.message.text));
    const off = live.subscribe('revision', (m) => stale.push(m.stale));
    last().open();
    last().message({ type: 'room', message: { id: 'msg-1', seq: 1, time: '', author: { kind: 'system' }, text: 'hi' } });
    last().message({ type: 'revision', stale: true });
    last().message('not json');
    last().message({ type: 'unknown' });
    off();
    last().message({ type: 'revision', stale: false });
    expect(rooms).toEqual(['hi']);
    expect(stale).toEqual([true]);
    expect(parseLive('{"type":"people"}')).toEqual({ type: 'people' });
    // The --api server's notice about its deployment (aws-tailer.ts) is a typed message too.
    expect(parseLive('{"type":"deployment","reachable":false,"message":"Can\'t reach the deployment. Retrying."}')).toEqual({ type: 'deployment', reachable: false, message: "Can't reach the deployment. Retrying." });
    expect(parseLive('[]')).toBeNull();
  });

  it('reconnects with backoff 1, 2, 5, 10 s and catches up after each reconnect', () => {
    const live = new SocketLive('ws://x/api/live', make);
    const statuses: boolean[] = [];
    const reconnects = vi.fn();
    live.onStatus((c) => statuses.push(c));
    live.onReconnect(reconnects);
    last().open();
    expect(live.connected).toBe(true);
    expect(reconnects).not.toHaveBeenCalled();
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const before = FakeSocket.made.length;
      last().drop(1006);
      let waited = 0;
      while (FakeSocket.made.length === before) {
        vi.advanceTimersByTime(500);
        waited += 0.5;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([...BACKOFF_S, 10]);
    expect(BACKOFF_S).toEqual([1, 2, 5, 10]);
    last().open();
    expect(reconnects).toHaveBeenCalledOnce();
    expect(statuses).toEqual([true, false, true]);
    // A good connection resets the backoff.
    const before = FakeSocket.made.length;
    last().drop(1006);
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.made.length).toBe(before + 1);
  });

  it('a close with 4401 signs out and never reconnects', () => {
    const live = new SocketLive('ws://x/api/live', make);
    const signedOut = vi.fn();
    live.onSignedOut(signedOut);
    last().open();
    last().drop(4401);
    expect(signedOut).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.made).toHaveLength(1);
    expect(live.connected).toBe(false);
  });

  it('close stops reconnecting', () => {
    const live = new SocketLive('ws://x/api/live', make);
    last().open();
    live.close();
    expect(last().closedWith).toBe(1000);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.made).toHaveLength(1);
  });
});
