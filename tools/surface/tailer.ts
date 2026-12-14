// Live run events for the surface (Review Focus 3): polls every `<stateDir>/runs/<id>/events.jsonl`, keeps a byte
// offset per file, and pushes only lines that end in `\n`, so a line the engine is half-way through writing waits for
// its end. The engine writes an event again after a crash (same run#seq, maybe much later and after higher seqs), and
// a run's new events always carry a higher seq than any before them, so only an event above the highest seq pushed
// for its run is pushed: one number per run, however long it runs. What is already in the files when the tailer
// starts is not news: it is read to learn the offsets and each run's highest seq, and pushed to nobody; a run
// directory that appears later is read from its first byte.
// @anchor support: tails the runs' event files, pushing each complete new event once, for the surface's live updates
import { open, readdir, stat } from 'node:fs/promises';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RunEvent } from '@glass-factory/runtime';
import { eventsIn, RUN_DIR } from './file-reader.ts';

const NEWLINE = 0x0a;

export class EventTailer {
  private readonly runs: string;
  private readonly intervalMs: number;
  private readonly offsets = new Map<string, number>();
  /** The highest seq read for each run. */
  private readonly last = new Map<string, number>();
  private readonly listeners = new Set<(e: RunEvent) => void>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(stateDir: string, opts: { intervalMs?: number } = {}) {
    this.runs = path.join(path.resolve(stateDir), 'runs');
    this.intervalMs = opts.intervalMs ?? 400;
  }

  /** Calls `fn` with every new event, in file order per run; the function returned stops it. */
  on(fn: (e: RunEvent) => void): () => void {
    const entry = (e: RunEvent) => fn(e);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /** Reads what is there now (pushing nothing), then polls every interval. A second call does nothing. */
  start(): void {
    if (this.timer) return;
    this.prime();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  /** Stops polling, once any read in progress has finished. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One poll: reads every file's new complete lines and pushes their new events. Polls never overlap. */
  tick(): Promise<void> {
    this.running ??= this.poll()
      .catch((e: unknown) => console.warn(`the event tailer could not read the runs (${(e as Error)?.name ?? typeof e})`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private file(run: string): string {
    return path.join(this.runs, run, 'events.jsonl');
  }

  private prime(): void {
    let runs: string[];
    try {
      runs = readdirSync(this.runs, { withFileTypes: true }).filter((d) => d.isDirectory() && RUN_DIR.test(d.name)).map((d) => d.name);
    } catch {
      return;
    }
    for (const run of runs) {
      let bytes: Buffer;
      try {
        if (!statSync(this.file(run)).isFile()) continue;
        bytes = readFileSync(this.file(run));
      } catch {
        continue;
      }
      const end = bytes.lastIndexOf(NEWLINE) + 1;
      this.offsets.set(run, end);
      for (const e of eventsIn(bytes.subarray(0, end).toString('utf8'), run)) this.last.set(run, Math.max(this.last.get(run) ?? 0, e.seq));
    }
  }

  private async poll(): Promise<void> {
    let runs: string[];
    try {
      runs = (await readdir(this.runs, { withFileTypes: true })).filter((d) => d.isDirectory() && RUN_DIR.test(d.name)).map((d) => d.name).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const run of runs) await this.read(run);
  }

  private async read(run: string): Promise<void> {
    const file = this.file(run);
    let size: number;
    try {
      const s = await stat(file);
      if (!s.isFile()) return;
      size = s.size;
    } catch {
      return;
    }
    let from = this.offsets.get(run) ?? 0;
    // A file shorter than what was read is a new file: read it again from the start; the highest seq keeps repeats out.
    if (size < from) from = 0;
    if (size === from) {
      this.offsets.set(run, from);
      return;
    }
    const fh = await open(file, 'r');
    let bytes: Buffer;
    try {
      bytes = Buffer.alloc(size - from);
      const { bytesRead } = await fh.read(bytes, 0, bytes.length, from);
      bytes = bytes.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    this.offsets.set(run, from + end);
    if (end === 0) return;
    for (const e of eventsIn(bytes.subarray(0, end).toString('utf8'), run)) {
      if (e.seq <= (this.last.get(run) ?? 0)) continue;
      this.last.set(run, e.seq);
      for (const fn of this.listeners) {
        try {
          fn(e);
        } catch (err) {
          console.warn(`an event listener failed (${(err as Error)?.name ?? typeof err})`);
        }
      }
    }
  }
}
