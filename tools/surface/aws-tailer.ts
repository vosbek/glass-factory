// Live run events from a deployment, with the listener API of the local EventTailer: every 2 s it reads again each
// run that may still change (aws-reader.ts `open`), and every 30 s the list of runs, and pushes each event above the
// highest seq it pushed for that run. What the deployment holds when the tailer starts is not news: the first read
// that succeeds only learns each open run's highest seq. A run that appears later is pushed from its first event.
// When a read fails (no answer, a time-out, a 5xx), what was read last stands. After two failed ticks in a row one
// `deployment.unreachable` notice is given (a 401 or 403: `deployment.credentials` instead), and the poll backs off,
// 2 s, 4, 8, up to 30 s; the first tick that reads everything again gives one `deployment.reachable` and the poll
// goes back to every 2 s (Review Focus 5).
// @anchor support: polls a deployment's runs for the surface's live updates, and says when it cannot reach it
import type { RunEvent } from '@glass-factory/runtime';
import { CredentialsRefused, Unreachable } from './aws-api.ts';
import type { AwsReader } from './aws-reader.ts';

/** How often the runs that may still change are read. */
export const RUN_POLL_MS = 2_000;
/** How often the list of runs is read. */
export const LIST_POLL_MS = 30_000;
/** The longest pause between polls while the deployment does not answer. */
export const BACKOFF_MAX_MS = 30_000;
/** Failed ticks in a row before a notice is given: one failed read is not an outage. */
export const NOTICE_AFTER = 2;

/** The plain copy of the notices. */
export const DEPLOYMENT_NOTICES = {
  unreachable: "Can't reach the deployment. Retrying.",
  reachable: 'The deployment answers again.',
  credentials: "The deployment refused this machine's credentials. Refresh them, then the room retries.",
} as const;

type Shown = 'reachable' | 'unreachable' | 'credentials';

export interface DeploymentNotice {
  kind: 'deployment.unreachable' | 'deployment.credentials' | 'deployment.reachable';
  reachable: boolean;
  message: string;
}

export class AwsTailer {
  private readonly reader: AwsReader;
  private readonly runMs: number;
  private readonly listMs: number;
  private readonly now: () => number;
  /** The highest seq pushed (or learned at start) for each run. */
  private readonly last = new Map<string, number>();
  private readonly listeners = new Set<(e: RunEvent) => void>();
  private readonly noticeListeners = new Set<(n: DeploymentNotice) => void>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private primed = false;
  private listedAt = -Infinity;
  /** What the room was last told. */
  private shown: Shown = 'reachable';
  /** Failed ticks in a row. */
  private failures = 0;
  private stopped = false;

  constructor(reader: AwsReader, opts: { runMs?: number; listMs?: number; now?: () => number } = {}) {
    this.reader = reader;
    this.runMs = opts.runMs ?? RUN_POLL_MS;
    this.listMs = opts.listMs ?? LIST_POLL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Calls `fn` with every new event, in seq order per run; the function returned stops it. */
  on(fn: (e: RunEvent) => void): () => void {
    const entry = (e: RunEvent) => fn(e);
    this.listeners.add(entry);
    return () => void this.listeners.delete(entry);
  }

  /** Calls `fn` when the deployment stops answering, and when it answers again; the function returned stops it. */
  onNotice(fn: (n: DeploymentNotice) => void): () => void {
    const entry = (n: DeploymentNotice) => fn(n);
    this.noticeListeners.add(entry);
    return () => void this.noticeListeners.delete(entry);
  }

  /** Reads what is there now (pushing nothing), then polls, every interval or backing off. A second call does nothing. */
  start(): void {
    if (this.timer || this.stopped) return;
    const loop = (): void => {
      void this.tick().then(() => {
        if (this.stopped) return;
        this.timer = setTimeout(loop, this.nextDelay());
        this.timer.unref?.();
      });
    };
    this.timer = setTimeout(loop, 0);
    this.timer.unref?.();
  }

  /** The pause before the next poll: the interval, doubled for each failed tick in a row, at most `BACKOFF_MAX_MS`. */
  nextDelay(): number {
    return this.failures === 0 ? this.runMs : Math.min(BACKOFF_MAX_MS, this.runMs * 2 ** this.failures);
  }

  /**
   * Stops polling, once any read in progress has finished. A tick after this reads nothing: unlike the local files, a
   * last read of a deployment that does not answer would hold the server's close for each request's time limit; the
   * room's foreman posts of what it missed are caught up on the next start.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One poll (the first that succeeds only learns where each run is). Polls never overlap. */
  tick(): Promise<void> {
    if (this.stopped) return this.running ?? Promise.resolve();
    this.running ??= this.poll()
      .catch((e: unknown) => console.warn(`the deployment tailer failed (${(e as Error)?.name ?? typeof e})`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async poll(): Promise<void> {
    let failed: Shown | null = null;
    const attempt = async <T>(work: () => Promise<T>): Promise<T | null> => {
      try {
        return await work();
      } catch (e) {
        if (!(e instanceof Unreachable)) throw e;
        // Credentials refused says more than a time-out: it wins within a tick.
        if (failed !== 'credentials') failed = e instanceof CredentialsRefused ? 'credentials' : 'unreachable';
        return null;
      }
    };

    if (!this.primed) {
      const listed = await attempt(() => this.reader.refreshList());
      if (listed !== null) {
        this.listedAt = this.now();
        for (const run of this.reader.open()) {
          if ((await attempt(() => this.reader.refreshRun(run))) === null) break;
        }
      }
      if (failed === null) {
        // What is there now is not news: each run's highest seq is learned, nothing is pushed. A run listed as ended
        // and not read is history: read later (on demand), it is still not news.
        for (const run of await this.reader.list()) {
          this.last.set(run, this.reader.has(run) ? Math.max(0, ...(await this.reader.events(run)).map((e) => e.seq)) : Number.MAX_SAFE_INTEGER);
        }
        this.primed = true;
      }
      return this.settle(failed);
    }

    if (this.now() - this.listedAt >= this.listMs) {
      const fresh = await attempt(() => this.reader.refreshList());
      if (fresh !== null) {
        this.listedAt = this.now();
        // A run that appeared since is read now, ended or not: all of it is news.
        for (const run of fresh) await attempt(() => this.reader.refreshRun(run));
      }
    }
    for (const run of this.reader.open()) await attempt(() => this.reader.refreshRun(run));
    // Pushed from what the reader holds, so a run the surface read on demand before this tick still has its news told.
    for (const run of await this.reader.list()) {
      if (!this.reader.has(run)) continue;
      for (const e of await this.reader.events(run, (this.last.get(run) ?? 0) + 1)) this.push(e);
    }
    this.settle(failed);
  }

  private push(e: RunEvent): void {
    if (e.seq <= (this.last.get(e.run) ?? 0)) return;
    this.last.set(e.run, e.seq);
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch (err) {
        console.warn(`an event listener failed (${(err as Error)?.name ?? typeof err})`);
      }
    }
  }

  private settle(failed: Shown | null): void {
    this.failures = failed === null ? 0 : this.failures + 1;
    // One failed tick is not news; the second in a row is. A change of reason while failing is told too.
    const now: Shown | null = failed === null ? 'reachable' : this.failures >= NOTICE_AFTER ? failed : null;
    if (now === null || now === this.shown) return;
    this.shown = now;
    if (now !== 'reachable') console.warn(now === 'credentials' ? 'the deployment refused the credentials; retrying' : 'the deployment could not be reached; retrying');
    const notice: DeploymentNotice = { kind: `deployment.${now}`, reachable: now === 'reachable', message: DEPLOYMENT_NOTICES[now] };
    for (const fn of this.noticeListeners) {
      try {
        fn(notice);
      } catch (err) {
        console.warn(`a notice listener failed (${(err as Error)?.name ?? typeof err})`);
      }
    }
  }
}
