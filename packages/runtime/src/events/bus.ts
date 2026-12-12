// @anchor deviation D-2: the run event bus writes every event, redacts secret values from each one, and bounds its size
import { mkdirSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { EVENT_KINDS, type EventInput, type EventSink, type RunEvent } from './envelope.ts';
import { boundPayload } from './bound.ts';
import { redact } from './redact.ts';

export class MemorySink implements EventSink {
  events: RunEvent[] = [];
  async write(e: RunEvent): Promise<void> {
    this.events.push(e);
  }
}

export class JsonlSink implements EventSink {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }
  async write(e: RunEvent): Promise<void> {
    await appendFile(this.path, `${JSON.stringify(e)}\n`);
  }
}

type Base = Pick<RunEvent, 'run' | 'tree' | 'treeCommit' | 'runtimeCommit' | 'specCommit'>;

/**
 * Gives each event its seq and envelope, redacts it, and bounds its payload (`boundPayload`, I-5). `emit` is synchronous and only queues. Either `flush` writes
 * the queue to the bus's own sinks, one event at a time in seq order, or `take` hands the queue to a caller (the
 * engine moves it into the run's outbox and writes its sinks itself, after the save). Use one or the other: a `take`
 * during a `flush` would drop an event the flush has not written.
 */
export class EventBus {
  private seq = 0;
  private readonly queue: RunEvent[] = [];
  private tail: Promise<void> = Promise.resolve();
  private secrets: string[];
  private readonly clock: () => Date;

  constructor(
    private readonly base: Base,
    private readonly sinks: EventSink[],
    opts: { secrets?: string[]; clock?: () => Date; seq?: number } = {},
  ) {
    this.seq = opts.seq ?? 0;
    this.secrets = opts.secrets ?? [];
    this.clock = opts.clock ?? (() => new Date());
  }

  /** The seq of the last event emitted (or the `seq` the bus was started from). */
  get lastSeq(): number {
    return this.seq;
  }

  setSecrets(values: string[]): void {
    this.secrets = values;
  }

  emit(e: EventInput): RunEvent {
    if (!(EVENT_KINDS as readonly string[]).includes(e.kind)) throw new Error(`unknown event kind: ${String(e.kind)}`);
    const { value, count } = redact(
      {
        mode: e.mode ?? null, workflow: e.workflow ?? null, scope: e.scope ?? null, stage: e.stage ?? null,
        worker: e.worker ?? null, session: e.session ?? null, harness: e.harness ?? null, model: e.model ?? null,
        spec: e.spec ?? [], treeRef: e.treeRef ?? null, component: e.component, payload: e.payload ?? {},
        outcome: e.outcome ?? null,
      },
      this.secrets,
    );
    const r = value as Pick<RunEvent, 'mode' | 'workflow' | 'scope' | 'stage' | 'worker' | 'session' | 'harness' | 'model' | 'spec' | 'treeRef' | 'component' | 'payload' | 'outcome'>;
    this.seq += 1;
    const event: RunEvent = {
      schemaVersion: 1,
      run: this.base.run,
      seq: this.seq,
      time: this.clock().toISOString(),
      tree: this.base.tree,
      treeCommit: this.base.treeCommit,
      runtimeCommit: this.base.runtimeCommit,
      specCommit: this.base.specCommit,
      ...r,
      // Redacted first, so a cut string's hash is of what the event would have carried (I-5).
      payload: boundPayload(r.payload),
      kind: e.kind,
      source: e.source,
      cost: e.cost ?? null,
      durationMs: e.durationMs ?? null,
      redactions: count,
    };
    this.queue.push(event);
    return event;
  }

  /** Removes the queued events and returns them, oldest first, without writing them (the engine's outbox takes them). */
  take(): RunEvent[] {
    return this.queue.splice(0);
  }

  /**
   * Writes every queued event, oldest first, waiting for each sink write. Calls run one after another. When a sink
   * throws, the event it failed on and every later one stay queued (sinks that took it may get it again) and the
   * flush rejects.
   */
  flush(): Promise<void> {
    const next = this.tail.then(() => this.drain());
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const e = this.queue[0]!;
      for (const s of this.sinks) await s.write(e);
      this.queue.shift();
    }
  }
}
