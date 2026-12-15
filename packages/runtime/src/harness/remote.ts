// The step protocol between the driver's engine and a worker session hosted elsewhere (docs/adr/0001-run-topology.md).
// The driver steps the session one runtime tool call at a time; the session's own tools run where it is hosted.
// @anchor deviation D-22: the step protocol and the remote harness that drives a session hosted on another runtime
import type { EventInput, EventKind } from '../events/envelope.ts';
import type { SessionSpec } from '../session-spec.ts';
import type { Harness, Session, SessionState, ToolCall, ToolDef, ToolHost, ToolResult, TurnOutcome } from './port.ts';

export interface StepRequest {
  op: 'session.step';
  run: string; worker: string; session: string;            // session = engine session id (also the AgentCore runtimeSessionId, ≥33 chars)
  epoch: number;                                           // the run version the stepping engine loaded (0 for a start): a newer engine takes the session over
  spec: SessionSpec;                                       // first step of a session, and every resume
  state?: SessionState;                                    // when resuming from a saved session
  input:
    | { kind: 'message'; text: string; tools: ToolDef[] }  // starts a turn
    | { kind: 'tool-result'; result: ToolResult; hold?: string }; // answers the runtime tool call the previous step paused on
}
export type StepResponse =
  | { kind: 'tool-call'; call: ToolCall; events: EventInput[] }          // a runtime tool: the driver runs it via its ToolHost, then steps again
  | { kind: 'turn-end'; outcome: TurnOutcome; state: SessionState; events: EventInput[] };
export interface AgentInvoker { invoke(target: { runtime: string; session: string }, body: StepRequest, signal?: AbortSignal): Promise<StepResponse> }

// `signal` (an addition to the plan's types): aborts the call in flight, so a step the driver gave up on (its timeout)
// stops waiting on the transport too.

// `epoch` (an addition to the plan's types, I-1 of the plan 4 review): the run version the engine that sends the step
// loaded (0 for the engine that started the run). An engine that loads the run later loads a higher version, because the
// engine before it saved before its first step. The worker host keeps the epoch of each session it holds: a step with
// a higher epoch closes the session it holds (stepping or paused) and reopens it from `state`; a step with a lower one is
// refused with `step.stale-epoch`. The run's own version check still decides which engine wins the run at its next save.

/**
 * A step that failed on the worker, with the events its hooks wrote before it failed (an own tool that ran, then a
 * timeout or the turn's step cap): the driver puts them into the run, then fails the turn with the message. On the wire
 * it is a `StepErrorBody`; an invoker turns that back into this error.
 */
export class StepFailed extends Error {
  constructor(
    message: string,
    readonly events: EventInput[],
  ) {
    super(message);
    this.name = 'StepFailed';
  }
}

/** The response body of a failed step (an addition to the plan's types, D-22 in Task 11). */
export interface StepErrorBody {
  kind: 'step-error';
  message: string;
  events: EventInput[];
}

// `hold` (an addition to the plan's types): the run stopped running during the runtime tool call this result answers
// (a gate opened, a cap or a finish). The worker refuses every further tool call of the turn with that message, as the
// engine refuses every tool while a run is not running.

/**
 * The event kinds a worker may return in a step. Everything else (run, gate, cost, carrier events) is the driver's own:
 * a step that returns one fails, so a session cannot forge the run's history.
 */
export const WORKER_EVENT_KINDS: readonly EventKind[] = [
  'tool.call', 'tool.result', 'egress.allowed', 'egress.denied', 'move.rejected', 'skill.loaded', 'mcp.call', 'model.call',
  'file.published', 'file.refused',
];

/**
 * How long one step may take before the driver gives up on it (`step.timeout`): the default of `stepTimeoutMs`. A step
 * is the worker's own work between two runtime tool calls; the driver's work on a call (a child run) is not in it.
 */
export const STEP_TIMEOUT_MS = 14 * 60 * 1000;

/** What the engine gives a harness besides its tool host (EngineDeps.harness). */
export interface HarnessContext {
  run: string;
  /** Puts an event through the run's bus: it gets the run's next seq and goes into the outbox with the others. */
  emit: (e: EventInput) => void;
  /** Null while the run runs; else the message every further tool call gets. */
  held: () => string | null;
  /** The run version this engine call loaded (0 for a start): every step it sends carries it (`StepRequest.epoch`). */
  epoch: number;
}

export interface RemoteHarnessOptions {
  invoker: AgentInvoker;
  /** The runtime that hosts a worker's sessions (one per runner). */
  runtimeFor: (spec: SessionSpec) => string;
  /** The driver's host: every runtime tool call goes through it. */
  host: ToolHost;
  source: 'harness' | 'scripted';
  emit: (e: EventInput) => void;
  type: string;
  run: string;
  held?: () => string | null;
  /** The engine call's epoch (`HarnessContext.epoch`), sent with every step. Default: 0. */
  epoch?: number;
  /** A step with no response after this long fails the turn (`step.timeout`). Default: `STEP_TIMEOUT_MS`. */
  stepTimeoutMs?: number;
}

/** A harness whose sessions live on another runtime, driven through the step protocol. */
export class RemoteHarness implements Harness {
  readonly type: string;
  readonly source: 'harness' | 'scripted';

  constructor(private readonly o: RemoteHarnessOptions) {
    this.type = o.type;
    this.source = o.source;
  }

  async start(spec: SessionSpec, id: string): Promise<Session> {
    return new RemoteSession(this.o, spec, id, null);
  }

  /** A saved session that never ended a turn (`data` null) has nothing to resume: it starts afresh under its id. */
  async resume(spec: SessionSpec, state: SessionState): Promise<Session> {
    return new RemoteSession(this.o, spec, state.id, state.data === null ? null : state);
  }
}

class RemoteSession implements Session {
  readonly worker: string;

  constructor(
    private readonly o: RemoteHarnessOptions,
    private readonly spec: SessionSpec,
    readonly id: string,
    /** The state of the last turn the worker ended (or the one resumed from): sent with every new turn. */
    private state: SessionState | null,
  ) {
    this.worker = spec.worker;
  }

  /**
   * A response the driver cannot act on fails the turn before anything runs: an unknown kind, a usage that is not a
   * finite amount of at least 0, an event kind only the runtime writes, or a tool call for a tool that is not one of the
   * runtime tools sent with the message (`step.forbidden-tool`: a session's own tools never run on the driver).
   */
  async send(message: string, tools: ToolDef[]): Promise<TurnOutcome> {
    const runtime = new Set(tools.map((t) => t.name));
    let res = await this.step({ kind: 'message', text: message, tools }, true);
    for (;;) {
      if (res.kind === 'tool-call' && !runtime.has(res.call?.name))
        throw new Error(`step.forbidden-tool: session "${this.id}" asked the driver to run "${String(res.call?.name)}", which is not one of its runtime tools`);
      if (res.kind === 'turn-end' && !(Number.isFinite(res.outcome?.usage?.usd) && res.outcome.usage.usd >= 0))
        throw new Error(`step.bad-response: session "${this.id}" ended a turn with usage ${JSON.stringify(res.outcome?.usage)}`);
      if (res.kind !== 'tool-call' && res.kind !== 'turn-end')
        throw new Error(`step.bad-response: session "${this.id}" returned a step of kind "${String((res as { kind?: unknown }).kind)}"`);
      this.emitAll(res.events);
      if (res.kind === 'turn-end') {
        this.state = res.state;
        return res.outcome;
      }
      const result = await this.o.host.call(this.id, res.call);
      const hold = this.o.held?.() ?? null;
      res = await this.step(hold === null ? { kind: 'tool-result', result } : { kind: 'tool-result', result, hold }, false);
    }
  }

  async save(): Promise<SessionState> {
    return this.state ?? { id: this.id, worker: this.worker, harnessType: this.o.type, data: null };
  }

  private emitAll(events: EventInput[]): void {
    for (const e of events) {
      if (!WORKER_EVENT_KINDS.includes(e.kind)) throw new Error(`step.event-refused: a worker session may not write a "${String(e.kind)}" event`);
    }
    // The envelope is the driver's: the worker gives kind, payload and outcome; it cannot claim a person, a cost or a mode.
    for (const e of events) {
      const { cost: _cost, mode: _mode, ...rest } = e;
      this.o.emit({ ...rest, source: 'runtime', session: this.id, worker: this.worker });
    }
  }

  /**
   * One step, bounded by `stepTimeoutMs`: past it the step fails with `step.timeout` and its invoke is aborted. A step
   * that failed on the worker (`StepFailed`) has its events put into the run before its error goes on.
   */
  private async step(input: StepRequest['input'], first: boolean): Promise<StepResponse> {
    const body: StepRequest = { op: 'session.step', run: this.o.run, worker: this.worker, session: this.id, epoch: this.o.epoch ?? 0, spec: this.spec, input };
    if (first && this.state !== null) body.state = this.state;
    // The runtime lookup can throw (`run.infra-stale`): it runs before the timer exists, so no timer outlives it.
    const runtime = this.o.runtimeFor(this.spec);
    const abort = new AbortController();
    const ms = this.o.stepTimeoutMs ?? STEP_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`step.timeout: no response from session "${this.id}" within ${ms} ms`));
        abort.abort();
      }, ms);
      // An abandoned invoke must not keep the process alive for the timer's sake.
      timer.unref?.();
    });
    try {
      // Inside the try: an invoker that throws at once still reaches the `finally` that clears the timer.
      const call = this.o.invoker.invoke({ runtime, session: this.id }, body, abort.signal);
      // The race below may settle on the timer first: the invoke's own later rejection (its abort) is handled here.
      call.catch(() => undefined);
      return await Promise.race([call, late]);
    } catch (err) {
      if (err instanceof StepFailed) this.emitAll(err.events);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Whatever answers steps in process: the agent host's `WorkerHost`. */
export interface StepHandler {
  handle(req: StepRequest): Promise<StepResponse>;
}

/**
 * An in-process `AgentInvoker` for tests and local runs. Each request and response is copied as JSON, as a network hop
 * would, so neither side shares an object with the other.
 */
export class LocalInvoker implements AgentInvoker {
  readonly calls: Array<{ runtime: string; session: string }> = [];

  constructor(private readonly handler: StepHandler) {}

  async invoke(target: { runtime: string; session: string }, body: StepRequest): Promise<StepResponse> {
    this.calls.push({ ...target });
    let res: StepResponse;
    try {
      res = await this.handler.handle(JSON.parse(JSON.stringify(body)) as StepRequest);
    } catch (err) {
      if (err instanceof StepFailed) throw new StepFailed(err.message, JSON.parse(JSON.stringify(err.events)) as EventInput[]);
      throw err;
    }
    return JSON.parse(JSON.stringify(res)) as StepResponse;
  }
}
