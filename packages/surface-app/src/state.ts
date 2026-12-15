// The app's cache of what the server sent, replacing Codex's global `state` (R-14). An api response or a Live message
// is the only thing that changes it; `on(key, fn)` reports each change, so screens patch only the nodes a change
// touches. It holds no record the server did not send: no draft, no derived run, no drawing.
// @anchor support: the surface app's cache of server reads and live changes, with per-key change listeners
import type { CommandInfo, CostMeter, Person, RoomMessage, RunDetail, RunFilter, RunSummary, RunTotals } from '@glass-factory/surface';
import { runMatches, runTotals } from '@glass-factory/surface/browser';
import type { GraphLike } from '@glass-factory/surface/browser';
import type { Api } from './api.ts';
import type { Live, LiveMessage } from './live.ts';

/** A person as /api/me and /api/people send one. */
export type PublicPerson = Pick<Person, 'id' | 'handle' | 'name' | 'role'>;

/** One loaded tree as /api/factory lists it. */
export interface FactoryTree {
  name: string;
  commit: string;
  check: { ok: boolean; findings: string[] };
  files: { path: string; kind: string }[];
  /** The room commands of the tree by mode (R-5), as the core's automationsByMode lists them. */
  automations: Record<'supervised' | 'twilight' | 'dark' | 'none', CommandInfo[]>;
  /** `file` is the repo path, or, with `outside`, only the file name of a script outside the repository. */
  scripts: { key: string; file: string; outside?: boolean }[];
}

/** A statement's status in the register, as the conformance scorecard counts it. */
export type Status = 'carried' | 'planned' | 'limit' | 'gap-fill' | 'extension' | 'deviation';

/** GET /api/architecture: both committed graphs and what the server computed from them once, at start (Task 6). */
export interface ArchitectureData {
  view: { keys: Record<string, string> };
  spec: GraphLike & { pin?: string };
  runtime: GraphLike;
  /** Statement id (`S-079`) to its section in the register (`5.3`). */
  sections: Record<string, string>;
  scorecard: Record<Status, number>;
  deviations: { id: string; label: string; class: string[]; status: string }[];
  /** The runtime modules behind each event `component`. */
  componentNodes: Record<string, string[]>;
  /** The build the server runs on: HEAD of this repository and the pinned spec commit. */
  commits: { runtime: string; spec: string };
  /** Statement id to the line of each test file that names it. */
  testLines: Record<string, Record<string, number>>;
}

export interface StateData {
  me: PublicPerson | null;
  people: PublicPerson[];
  commands: CommandInfo[];
  cost: CostMeter | null;
  /** The run the cost meter's run figure is for: the open run, or null. */
  costRun: string | null;
  stale: boolean;
  room: RoomMessage[] | null;
  /** The filtered list and its totals; `anyScripted` is over every run, whatever the filter. */
  runs: { runs: RunSummary[]; totals: RunTotals; anyScripted?: boolean } | null;
  runFilter: RunFilter;
  run: RunDetail | null;
  /** GET /api/architecture: about 900 KB, read once per session. */
  architecture: ArchitectureData | null;
  factory: FactoryTree[] | null;
}

type Key = keyof StateData;

const initial = (): StateData => ({
  me: null, people: [], commands: [], cost: null, costRun: null, stale: false, room: null, runs: null, runFilter: {}, run: null, architecture: null, factory: null,
});

/** The query of /api/runs for a filter (mode `null` is `none`). */
export function runsQuery(filter: RunFilter): string {
  const q = new URLSearchParams();
  for (const k of ['tree', 'workflow', 'status', 'requester'] as const) if (filter[k]) q.set(k, filter[k]!);
  if (filter.mode !== undefined) q.set('mode', filter.mode ?? 'none');
  if (filter.text) q.set('q', filter.text);
  const s = q.toString();
  return s ? `/api/runs?${s}` : '/api/runs';
}

export class SurfaceState {
  private data: StateData = initial();
  private readonly listeners = new Map<Key, Set<() => void>>();
  private offLive: (() => void)[] = [];
  /** The number of the newest runs read, and the filter it asked for. */
  private runsRead = 0;
  private askedFilter: RunFilter = {};
  /** The newest runs read: an older one that it replaced settles as this one does. */
  private runsLatest: Promise<void> = Promise.resolve();
  /** The architecture read in flight: every screen that asks while it runs waits on the same one. */
  private architectureRead: Promise<void> | null = null;

  constructor(private readonly api: Api) {}

  get me() { return this.data.me; }
  get people() { return this.data.people; }
  get commands() { return this.data.commands; }
  get cost() { return this.data.cost; }
  get costRun() { return this.data.costRun; }
  get stale() { return this.data.stale; }
  get room() { return this.data.room; }
  get runs() { return this.data.runs; }
  get runFilter() { return this.data.runFilter; }
  get run() { return this.data.run; }
  get architecture() { return this.data.architecture; }
  get factory() { return this.data.factory; }

  /**
   * True once any run the server listed was scripted (the "not spec semantics" label). It stays true when a filter
   * later lists none: the label is about this room's workers, not the filtered list, and the bar must not change
   * height under the tabs when the filter does.
   */
  get anyScripted(): boolean {
    if (this.data.runs?.anyScripted || this.data.runs?.runs.some((r) => r.scripted)) this.sawScripted = true;
    return this.sawScripted;
  }
  private sawScripted = false;

  /** Calls `fn` after each change of `key`. */
  on(key: Key, fn: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  }

  private put<K extends Key>(key: K, value: StateData[K]): void {
    // A plain value that has not changed is not news: a reconnect while stale must not re-announce the stale notice.
    if ((value === null || typeof value !== 'object') && Object.is(this.data[key], value)) return;
    this.data[key] = value;
    for (const fn of [...(this.listeners.get(key) ?? [])]) fn();
  }

  /** Reads one key from the server. `arg` is the run id for `cost` and `run`, or the filter for `runs`. */
  async load(key: 'me' | 'people' | 'commands' | 'stale' | 'room' | 'architecture' | 'factory'): Promise<void>;
  async load(key: 'cost' | 'run', run?: string | null): Promise<void>;
  async load(key: 'runs', filter?: RunFilter): Promise<void>;
  async load(key: Key, arg?: string | null | RunFilter): Promise<void> {
    const api = this.api;
    switch (key) {
      case 'me':
        return this.put('me', (await api.get<{ person: PublicPerson }>('/api/me')).person);
      case 'people':
        return this.put('people', await api.get<PublicPerson[]>('/api/people'));
      case 'commands':
        return this.put('commands', await api.get<CommandInfo[]>('/api/commands'));
      case 'stale':
        return this.put('stale', (await api.get<{ stale: boolean }>('/api/revision')).stale);
      case 'room': {
        // The first read takes every message; a later one only those after the last held.
        const held = this.data.room;
        const after = held?.at(-1)?.seq ?? 0;
        const more = await api.get<RoomMessage[]>(`/api/room?after=${after}`);
        return this.put('room', this.mergeRoom(this.data.room ?? [], more));
      }
      case 'runs': {
        // A read without a filter (the shell's, a reconnect's) asks for the filter last asked for, even one still in
        // flight; only the newest read is kept, so an older answer never lands over a newer one. `runFilter` is always
        // the filter of the list held.
        // A read that a newer one replaced settles as the newest settles: with its data, or with its error, so a screen
        // waiting on the older promise always learns the real outcome.
        const filter = (arg as RunFilter | undefined) ?? this.askedFilter;
        this.askedFilter = filter;
        const mine = ++this.runsRead;
        const read = (async (): Promise<void> => {
          let runs: { runs: RunSummary[]; totals: RunTotals; anyScripted?: boolean };
          try {
            runs = await api.get<{ runs: RunSummary[]; totals: RunTotals; anyScripted?: boolean }>(runsQuery(filter));
          } catch (e) {
            if (mine === this.runsRead) throw e;
            return this.runsLatest;
          }
          if (mine !== this.runsRead) return this.runsLatest;
          this.data.runFilter = filter;
          this.put('runs', runs);
        })();
        this.runsLatest = read;
        return read;
      }
      case 'run': {
        const id = arg as string | null | undefined;
        if (!id) return this.put('run', null);
        return this.put('run', await api.get<RunDetail>(`/api/runs/${encodeURIComponent(id)}`));
      }
      case 'cost': {
        const run = (arg as string | null | undefined) ?? null;
        const meter = await api.get<CostMeter>(run ? `/api/cost?run=${encodeURIComponent(run)}` : '/api/cost');
        this.data.costRun = run;
        return this.put('cost', meter);
      }
      case 'architecture': {
        // Read once per session: a held copy is kept, and a read in flight is shared. A failed read is dropped, so
        // Try again reads again.
        if (this.data.architecture) return;
        this.architectureRead ??= api.get<ArchitectureData>('/api/architecture').then(
          (data) => {
            this.architectureRead = null;
            this.put('architecture', data);
          },
          (e: unknown) => {
            this.architectureRead = null;
            throw e;
          },
        );
        return this.architectureRead;
      }
      case 'factory':
        return this.put('factory', await api.get<FactoryTree[]>('/api/factory'));
      default:
        throw new Error(`state cannot load ${key}`);
    }
  }

  private mergeRoom(held: RoomMessage[], more: RoomMessage[]): RoomMessage[] {
    const seen = new Set(held.map((m) => m.seq));
    return [...held, ...more.filter((m) => !seen.has(m.seq))].sort((a, b) => a.seq - b.seq);
  }

  /** Applies one live message. A `people` message is a nudge: the list is read again. */
  apply(m: LiveMessage): void | Promise<void> {
    switch (m.type) {
      case 'room':
        // Held messages only grow by live pushes once the room has been read; before that the read will bring it.
        if (this.data.room) this.put('room', this.mergeRoom(this.data.room, [m.message]));
        return;
      case 'run': {
        // Applied to the list as the server would filter it, and the totals follow (the core's runMatches and runTotals).
        const held = this.data.runs;
        if (!held) return;
        const others = held.runs.filter((r) => r.id !== m.summary.id);
        const runs = !runMatches(m.summary, this.data.runFilter) ? others
          : others.length < held.runs.length ? held.runs.map((r) => (r.id === m.summary.id ? m.summary : r)) : [m.summary, ...held.runs];
        // `anyScripted` is over every run, whatever the filter: it carries over, and a scripted run makes it true.
        return this.put('runs', { runs, totals: runTotals(runs), anyScripted: !!held.anyScripted || m.summary.scripted });
      }
      case 'cost':
        // The pushed meter has no run figure; the open run's is read again, by its id.
        if (this.data.costRun) return this.load('cost', this.data.costRun);
        this.data.costRun = null;
        return this.put('cost', m.meter);
      case 'revision':
        return this.put('stale', m.stale);
      case 'people':
        return this.load('people');
      case 'event':
        // The open run's detail is patched by the run screen (Task 10); the summary follows as a `run` message.
        return;
    }
  }

  /** Feeds every live message into the cache, and catches up after a reconnect. Returns the unsubscribe. */
  connect(live: Live, onError: (e: unknown) => void = () => undefined): () => void {
    this.disconnect();
    const run = (p: void | Promise<void>) => void Promise.resolve(p).catch(onError);
    this.offLive = [
      live.subscribe('room', (m) => run(this.apply(m))),
      live.subscribe('run', (m) => run(this.apply(m))),
      live.subscribe('cost', (m) => run(this.apply(m))),
      live.subscribe('revision', (m) => run(this.apply(m))),
      live.subscribe('people', (m) => run(this.apply(m))),
      live.subscribe('event', (m) => run(this.apply(m))),
      live.onReconnect(() => run(this.catchUp())),
    ];
    return () => this.disconnect();
  }

  disconnect(): void {
    for (const off of this.offLive) off();
    this.offLive = [];
  }

  /**
   * After a reconnect, what may have been missed is read again by typed reads: the room after its last seq, the runs
   * list with its filter, the open run, the cost meter, the people and the stale flag. It never reads everything again.
   */
  async catchUp(): Promise<void> {
    const reads: Promise<void>[] = [this.load('cost', this.data.costRun), this.load('people'), this.load('stale')];
    if (this.data.room) reads.push(this.load('room'));
    if (this.data.runs) reads.push(this.load('runs'));
    if (this.data.run) reads.push(this.load('run', this.data.run.summary.id));
    await Promise.all(reads);
  }
}
