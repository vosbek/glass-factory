// Live run events from a deployment, with the listener API of the local EventTailer: every 2 s it reads again each
// run that may still change (aws-reader.ts `open`), and every 30 s the list of runs, and pushes each event above the
// highest seq it pushed for that run. What the deployment holds when the tailer starts is not news: the first read
// that succeeds only learns each open run's highest seq. A run that appears later is pushed from its first event.
// When a read fails (no answer, a time-out, a 5xx), what was read last stands and one `deployment.unreachable` notice
// is given; the first tick that reads everything again gives one `deployment.reachable` (Review Focus 5).
// @anchor support: polls a deployment's runs for the surface's live updates, and says when it cannot reach it
import type { RunEvent } from '@glass-factory/runtime';
import { Unreachable } from './aws-api.ts';
import type { AwsReader } from './aws-reader.ts';

/** How often the runs that may still change are read. */
export const RUN_POLL_MS = 2_000;
/** How often the list of runs is read. */
export const LIST_POLL_MS = 30_000;

/** The plain copy of the notices. */
export const DEPLOYMENT_NOTICES = {
  unreachable: "Can't reach the deployment. Retrying.",
  reachable: 'The deployment answers again.',
} as const;

export interface DeploymentNotice {
  kind: 'deployment.unreachable' | 'deployment.reachable';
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
  private reachable = true;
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

  /** Reads what is there now (pushing nothing), then polls every interval. A second call does nothing. */
  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.runMs);
    this.timer.unref?.();
  }

  /**
   * Stops polling, once any read in progress has finished. A tick after this reads nothing: unlike the local files, a
   * last read of a deployment that does not answer would hold the server's close for each request's time limit; the
   * room's foreman posts of what it missed are caught up on the next start.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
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
    let failed = false;
    const attempt = async <T>(work: () => Promise<T>): Promise<T | null> => {
      try {
        return await work();
      } catch (e) {
        if (!(e instanceof Unreachable)) throw e;
        failed = true;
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
      if (!failed) {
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

  private settle(failed: boolean): void {
    if (failed === !this.reachable) return;
    this.reachable = !failed;
    if (failed) console.warn('the deployment could not be reached; retrying');
    const notice: DeploymentNotice = failed
      ? { kind: 'deployment.unreachable', reachable: false, message: DEPLOYMENT_NOTICES.unreachable }
      : { kind: 'deployment.reachable', reachable: true, message: DEPLOYMENT_NOTICES.reachable };
    for (const fn of this.noticeListeners) {
      try {
        fn(notice);
      } catch (err) {
        console.warn(`a notice listener failed (${(err as Error)?.name ?? typeof err})`);
      }
    }
  }
}
