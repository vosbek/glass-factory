// The surface's RunReader over a deployment's runs API: `GET /runs` (page by page with its `next` cursor), `GET
// /runs/{run}` and `GET /runs/{run}/events?after=<seq>`, held in memory. What the surface asks of a run is answered from
// what was read last; a run never read is read once, on demand, a few at a time (the Runs list does not wait for it:
// `peek` answers with the run's list line and reads it in the background). The tailer (aws-tailer.ts) reads again
// what can still change. A read that fails keeps everything held as it was (Review Focus 5): a run is never shown as ended, or as
// gone, because the deployment did not answer. A run file is read through on every request, never held.
// @anchor support: the surface's AWS RunReader: a deployment's runs, events and run files over its signed API
import { runFileType } from '@glass-factory/runtime';
import type { RunEvent, RunState } from '@glass-factory/runtime';
import type { RunReader } from '@glass-factory/surface';
import { isObj, Unreachable } from './aws-api.ts';
import type { DeploymentApi } from './aws-api.ts';
import { eventOf, RUN_DIR } from './file-reader.ts';
import type { QuickRunReader, RunFileSource } from './server.ts';

/** How many pages of `GET /runs` (100 runs each, newest first) the list holds. */
export const LIST_PAGES = 3;
/**
 * How many runs never read before may be read on demand at once. A first look at the Runs tab asks for every listed run:
 * they are read a few at a time, so the tailer's and the launcher's requests still get a turn (I-1).
 */
export const FIRST_LOADS = 2;
/** How many pages of events one read follows. */
const EVENT_PAGES = 50;
/** The most bytes of a run file the proxy takes (the runtime's limit, 4 MiB). */
const FILE_MAX = 4_194_304;
/**
 * Reads of an ended run after its state said it ended, waiting for its last events to arrive (they come through a
 * queue, so they may land after the state): then it is settled all the same.
 */
export const SETTLE_READS = 30;

const ENDED = new Set(['completed', 'stopped']);
const NAME = /^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$/;

/** One line of `GET /runs`. */
interface Listed {
  status: string;
  tree: string;
  automation: string | null;
  stopReason: string | null;
  startedAt: string;
}

interface Held {
  events: Map<number, RunEvent>;
  state: RunState | null;
  /** Reads since the state said the run ended. */
  endedReads: number;
}

export class AwsReader implements QuickRunReader, RunFileSource {
  private readonly api: DeploymentApi;
  private readonly pages: number;
  private readonly ids = new Set<string>();
  /** Each run as `GET /runs` last listed it. */
  private readonly listed = new Map<string, Listed>();
  private readonly held = new Map<string, Held>();
  private readonly reading = new Map<string, Promise<RunEvent[]>>();
  private listedOnce = false;
  private loading = 0;
  private readonly loadQueue: (() => void)[] = [];
  private readonly firstReads = new Map<string, Promise<void>>();
  private readonly loadListeners = new Set<(run: string) => void>();

  constructor(api: DeploymentApi, opts: { listPages?: number } = {}) {
    this.api = api;
    this.pages = opts.listPages ?? LIST_PAGES;
  }

  /** Every run known: listed by the deployment, or started from here since. Read from the deployment the first time. */
  async list(): Promise<string[]> {
    if (!this.listedOnce) await this.refreshList().catch(quiet);
    return [...this.ids].sort();
  }

  /** The run's events from `fromSeq` on, in seq order: as last read, or read now for a run never read. */
  async events(run: string, fromSeq = 0): Promise<RunEvent[]> {
    const h = await this.ensure(run);
    if (!h) return [];
    return [...h.events.values()].filter((e) => e.seq >= fromSeq).sort((a, b) => a.seq - b.seq);
  }

  /**
   * The run's state as last read. A run never read successfully (its first read failed) is given the state its list
   * line says, so it never drops out of the Runs list because a read timed out (I-1). Null for a run the deployment
   * has not stored yet and does not list.
   */
  async state(run: string): Promise<RunState | null> {
    const h = await this.ensure(run);
    return h ? h.state : this.fromList(run);
  }

  /**
   * The run as held, at once: a run never read gives no events and the state its list line says, and is read in the
   * background (M-1), so the Runs list never waits on first reads.
   */
  peek(run: string): { events: RunEvent[]; state: RunState | null } {
    const h = typeof run === 'string' ? this.held.get(run) : undefined;
    if (h) return { events: [...h.events.values()].sort((a, b) => a.seq - b.seq), state: h.state };
    if (typeof run === 'string' && RUN_DIR.test(run)) void this.load(run).catch(() => undefined);
    return { events: [], state: this.fromList(run) };
  }

  /** Calls `fn` with each run whose first read lands; the function returned stops it. */
  onLoaded(fn: (run: string) => void): () => void {
    const entry = (run: string) => fn(run);
    this.loadListeners.add(entry);
    return () => void this.loadListeners.delete(entry);
  }

  /** A run started from here: known at once, before the list is read again. */
  note(run: string): void {
    if (RUN_DIR.test(run)) this.ids.add(run);
  }

  /** The runs that may still change: known and not settled, except a run listed as ended that was never read. */
  open(): string[] {
    return [...this.ids].sort().filter((run) => {
      const h = this.held.get(run);
      if (!h) return !ENDED.has(this.listed.get(run)?.status ?? '');
      return !this.settled(h);
    });
  }

  /** Whether the run has been read at least once. */
  has(run: string): boolean {
    return this.held.has(run);
  }

  /** Reads `GET /runs` again, page by page. Returns the runs it lists that were not known before. Throws `Unreachable`. */
  async refreshList(): Promise<string[]> {
    const found: ({ run: string } & Listed)[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < this.pages; page++) {
      const r = await this.api.json('GET', cursor === null ? '/runs' : `/runs?cursor=${encodeURIComponent(cursor)}`);
      const body = r.body;
      if (r.status !== 200 || body === null || !Array.isArray(body.runs)) throw new Unreachable(`GET /runs: ${r.status}`);
      for (const item of body.runs) {
        if (!isObj(item) || typeof item.run !== 'string' || !RUN_DIR.test(item.run)) continue;
        const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
        found.push({
          run: item.run, status: text(item.status) ?? '', tree: text(item.tree) ?? '', automation: text(item.automation),
          stopReason: text(item.stopReason), startedAt: text(item.startedAt) ?? '',
        });
      }
      cursor = typeof body.next === 'string' && body.next !== '' ? body.next : null;
      if (cursor === null) break;
    }
    const fresh: string[] = [];
    for (const { run, ...line } of found) {
      if (!this.ids.has(run)) fresh.push(run);
      this.ids.add(run);
      this.listed.set(run, line);
    }
    this.listedOnce = true;
    return fresh;
  }

  /**
   * Reads the run's state, then its events after the last held: all or nothing, so a failed read leaves what was held.
   * Returns the events it read that were not held before, in seq order. Throws `Unreachable`. Reads of one run never overlap.
   */
  refreshRun(run: string): Promise<RunEvent[]> {
    if (!RUN_DIR.test(run)) return Promise.resolve([]);
    let p = this.reading.get(run);
    if (!p) {
      p = this.read(run).finally(() => this.reading.delete(run));
      this.reading.set(run, p);
    }
    return p;
  }

  /** A run file's bytes, read through the deployment; null for a name that is not a run file's or a file that is not there. */
  async file(run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    if (typeof run !== 'string' || !RUN_DIR.test(run) || typeof name !== 'string' || !NAME.test(name)) return null;
    const expected = runFileType(name);
    if (expected === null) return null;
    const r = await this.api.bytes(`/runs/${encodeURIComponent(run)}/files/${encodeURIComponent(name)}`, FILE_MAX);
    if (r.status === 404 || r.status === 400) return null;
    if (r.status !== 200 || r.bytes === null) throw new Unreachable(`GET a run file: ${r.status}`);
    // The type follows the name, as the deployment stores it; a file served as anything else is not passed on.
    const base = (t: string | null) => (t ?? '').split(';')[0]!.trim().toLowerCase();
    if (base(r.contentType) !== base(expected)) throw new Error('the deployment served a run file as another type than its name says');
    return { bytes: r.bytes, contentType: expected };
  }

  private settled(h: Held): boolean {
    if (!h.state || !ENDED.has(h.state.status)) return false;
    const last = Math.max(0, ...h.events.keys());
    return last >= (Number.isSafeInteger(h.state.seq) ? h.state.seq : Infinity) || h.endedReads >= SETTLE_READS;
  }

  private async ensure(run: string): Promise<Held | null> {
    if (typeof run !== 'string' || !RUN_DIR.test(run)) return null;
    if (!this.held.has(run)) await this.load(run);
    return this.held.get(run) ?? null;
  }

  /**
   * The first read of a run, once however many ask for it (its events and its state share it): it waits for a
   * first-load slot only when it is new, and tells `onLoaded` when it lands.
   */
  private load(run: string): Promise<void> {
    let p = this.firstReads.get(run);
    if (!p) {
      p = (async () => {
        await this.firstLoad();
        try {
          if (!this.held.has(run)) await this.refreshRun(run).catch(quiet);
        } finally {
          this.loaded();
        }
        if (this.held.has(run)) {
          for (const fn of this.loadListeners) {
            try {
              fn(run);
            } catch (e) {
              console.warn(`a load listener failed (${(e as Error)?.name ?? typeof e})`);
            }
          }
        }
      })().finally(() => this.firstReads.delete(run));
      this.firstReads.set(run, p);
    }
    return p;
  }

  private firstLoad(): Promise<void> {
    if (this.loading < FIRST_LOADS) {
      this.loading++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.loadQueue.push(resolve));
  }

  private loaded(): void {
    const next = this.loadQueue.shift();
    if (next) next();
    else this.loading--;
  }

  /** The state a run's list line gives, for a run whose own state could not be read. */
  private fromList(run: string): RunState | null {
    const l = typeof run === 'string' ? this.listed.get(run) : undefined;
    if (!l || l.status === '') return null;
    return {
      id: run, tree: l.tree, treeCommit: '', automation: l.automation ?? '', mode: null, status: l.status, scopes: {}, gates: [], sessions: {},
      outputs: {}, driver: { worker: '', scope: null }, inbox: {}, seq: 0, version: 0, startedAt: l.startedAt,
      ...(l.stopReason !== null ? { stopReason: l.stopReason } : {}),
    } as unknown as RunState;
  }

  private async read(run: string): Promise<RunEvent[]> {
    const path = `/runs/${encodeURIComponent(run)}`;
    const s = await this.api.json('GET', path);
    let state: RunState | null;
    if (s.status === 200 && s.body !== null && s.body.id === run) state = s.body as unknown as RunState;
    else if (s.status === 404) state = null;
    else throw new Unreachable(`GET /runs/{run}: ${s.status}`);

    const h = this.held.get(run);
    let after = h ? Math.max(0, ...h.events.keys()) : 0;
    const got: RunEvent[] = [];
    for (let page = 0; page < EVENT_PAGES; page++) {
      const r = await this.api.json('GET', `${path}/events?after=${after}`);
      if (r.status === 404) break;
      const body = r.body;
      if (r.status !== 200 || body === null || !Array.isArray(body.events)) throw new Unreachable(`GET /runs/{run}/events: ${r.status}`);
      const from = after;
      for (const v of body.events) {
        const e = eventOf(v, run);
        if (e && e.seq > after) {
          got.push(e);
          after = e.seq;
        }
      }
      if (typeof body.next !== 'number' || after === from) break;
      after = Math.max(after, body.next);
    }

    // Everything read: now held.
    const next: Held = h ?? { events: new Map(), state: null, endedReads: 0 };
    const fresh = got.filter((e) => !next.events.has(e.seq));
    for (const e of fresh) next.events.set(e.seq, e);
    // A run the deployment does not hold yet keeps a state it was seen with: a 404 never takes a run back.
    if (state !== null || next.state === null) next.state = state;
    if (next.state && ENDED.has(next.state.status)) next.endedReads++;
    this.held.set(run, next);
    this.ids.add(run);
    return fresh.sort((a, b) => a.seq - b.seq);
  }
}

/** A read the caller does not need to succeed: what was held stands. */
const quiet = (e: unknown): void => {
  if (!(e instanceof Unreachable)) throw e;
};
