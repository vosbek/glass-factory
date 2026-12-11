// The worker host: the runner side of the step protocol. It holds live sessions in memory, steps them on each request,
// and runs their own tools behind the hooks; the events of those hooks go back to the driver in the step's response.
// @anchor deviation D-2 D-1: a session's own tool calls on its worker host pass the leak, fence and egress hooks (D-2) and the ledger's per-session turn count (D-1)
import { leakHook, ledgerHook, redact, STEP_TIMEOUT_MS, tapHook, wrapHost } from '@glass-factory/runtime';
import type { EventInput, Hook, HookContext, LedgerPort, SessionSpec, StepRequest, StepResponse, ToolCall, ToolHost, ToolResult } from '@glass-factory/runtime';
import type { LiveSession, SessionDriver } from './session-driver.ts';

const NO_SANDBOX = 'not executed: this worker host has no tool sandbox';
/** AgentCore Runtime ends a session after 15 idle minutes; a session waiting that long for its next turn is dropped too. */
const IDLE_MS = 15 * 60 * 1000;
/**
 * How long a session paused on a runtime tool call is kept: the driver may be running a child run in that call, which
 * takes many steps of other sessions. Four step timeouts; after that its driver is taken to be gone.
 */
export const PAUSED_SESSION_MS = 4 * STEP_TIMEOUT_MS;

export interface WorkerHostOptions {
  driver: SessionDriver;
  /** The tree's policy hooks for a session (fences, egress): they run after the host's leak, tap and ledger hooks. */
  hooks: (spec: SessionSpec) => Hook[];
  /** Counts each own tool call as a turn of its session; the cap is the ledger's own `maxTurns`. */
  ledger: LedgerPort;
  /** Secret values: redacted from tool results and from every event before it leaves the host. Read once per session. */
  secrets: () => Promise<string[]>;
  clock: () => Date;
  /** Runs a session's own tools. Default: the driver's `ownTools`, else nothing runs. Not with a driver that has `ownTools`. */
  sandbox?: ToolHost;
  /** A session waiting this long for its next turn is dropped from memory; that turn resumes it from `req.state`. Default: 15 minutes. */
  idleMs?: number;
  /** A session paused this long on a runtime tool call is dropped. Default: `PAUSED_SESSION_MS`. */
  pausedMs?: number;
}

interface Slot {
  live: LiveSession | null;
  run: string;
  worker: string;
  spec: SessionSpec;
  secrets: string[];
  /** The hook events not yet sent: those of the step in progress, and any since the last step returned. */
  events: EventInput[];
  /** The last step returned a runtime tool call: the next step must be its result. */
  paused: boolean;
  /** Set when the run stopped running in this turn: every further tool call is refused with it. */
  hold: string | null;
  /** When the last step ended: the start of the wait for a message, or for a tool result when paused. */
  lastUsed: number;
}

export class WorkerHost {
  private readonly sessions = new Map<string, Slot>();
  /** Sessions with a step in progress: one request at a time per session. */
  private readonly busy = new Set<string>();
  private readonly sandbox: ToolHost;

  constructor(private readonly o: WorkerHostOptions) {
    if (o.sandbox !== undefined && o.driver.ownTools !== undefined) {
      throw new Error('agent-host.config: this driver runs its own tools in its agent; the worker host takes no sandbox for it');
    }
    this.sandbox = o.sandbox ?? o.driver.ownTools ?? { call: async (_s, c) => ({ id: c.id, ok: true, content: NO_SANDBOX }) };
  }

  /** The number of sessions held in memory. */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * One step. A step for a session that is handling another request is refused with `step.busy`, and so is a message to
   * a session paused on a runtime tool call: that pause belongs to the driver that will send its result (a second driver
   * for the run loses at the run's version check anyway). The paused turn is never dropped or replayed here.
   */
  async handle(req: StepRequest): Promise<StepResponse> {
    // Sweep before taking the lock, so this session's own expired pause is dropped too (a retry after a lost response).
    this.sweep();
    if (this.busy.has(req.session)) throw new Error(`step.busy: session "${req.session}" is handling another step`);
    this.busy.add(req.session);
    try {
      return await this.locked(req);
    } finally {
      this.busy.delete(req.session);
    }
  }

  private async locked(req: StepRequest): Promise<StepResponse> {
    let slot = this.sessions.get(req.session);
    if (req.input.kind === 'message') {
      if (slot?.paused) throw new Error(`step.busy: session "${req.session}" is paused on a runtime tool call and waits for its result`);
      slot ??= await this.open(req);
      slot.hold = null;
    } else {
      if (!slot?.paused)
        throw new Error(`step.no-session: session "${req.session}" has no tool call waiting on this host; a paused step cannot go on elsewhere`);
      if (req.input.hold !== undefined) slot.hold = req.input.hold;
    }
    // slot.events may already hold events of an own tool that ran on after the last step returned (an agent's
    // parallel tool calls): they go out with this step.
    let res: StepResponse;
    try {
      res = await slot.live!.step(req.input);
    } catch (err) {
      // Only the request holding the session's lock gets here: it drops the slot it stepped, never a newer one.
      if (this.sessions.get(req.session) === slot) this.drop(req.session, slot);
      throw err;
    }
    slot.paused = res.kind === 'tool-call';
    slot.lastUsed = this.o.clock().getTime();
    const events = [...slot.events, ...res.events].map((e) => redact(e, slot.secrets).value as EventInput);
    slot.events = [];
    return { ...res, events };
  }

  /** Starts the session, or resumes it from `req.state`, with its own tools behind the hooks. */
  private async open(req: StepRequest): Promise<Slot> {
    const secrets = [...(await this.o.secrets())];
    const slot: Slot = {
      live: null, run: req.run, worker: req.worker, spec: req.spec, secrets, events: [], paused: false, hold: null,
      lastUsed: this.o.clock().getTime(),
    };
    const bus = { emit: (e: EventInput) => void slot.events.push(e) };
    const ctx = (session: string): HookContext => ({ run: slot.run, session, worker: slot.worker, spec: slot.spec, bus });
    const inner: ToolHost = { call: (s, c) => (slot.hold === null ? this.sandbox.call(s, c) : Promise.resolve(this.refuse(slot, c))) };
    // The leak hook only has a post, so it comes first and the tap reports the redacted result (as runHooks orders them).
    const hooks = [leakHook(secrets), tapHook(), ledgerHook(this.o.ledger, Number.POSITIVE_INFINITY), ...this.o.hooks(req.spec)];
    const host = wrapHost(inner, hooks, ctx);
    slot.live = req.state ? await this.o.driver.resume(req.spec, req.state, host) : await this.o.driver.start(req.spec, req.session, host);
    // The same array the leak hook and the event redaction read: the session's own injected values join the host's.
    secrets.push(...(slot.live.secretValues?.() ?? []));
    // The same array the wrapped host reads at each call.
    hooks.push(...(slot.live.policyHooks?.() ?? []));
    this.sessions.set(req.session, slot);
    return slot;
  }

  /** The run is not running: the tool is held, as the engine holds every tool while a gate is open (SPEC.md §5.3). */
  private refuse(slot: Slot, c: ToolCall): ToolResult {
    const message = slot.hold!;
    slot.events.push({
      kind: 'move.rejected', source: 'runtime', component: 'agent-host', spec: ['SPEC.md §5.3'],
      payload: { tool: c.name, call: c.id, rule: 'run.not-running', message },
    });
    return { id: c.id, ok: false, content: message };
  }

  /** Drops sessions waiting too long: `idleMs` for a new message, `pausedMs` for a tool result. Never one mid-step. */
  private sweep(): void {
    const now = this.o.clock().getTime();
    const idle = this.o.idleMs ?? IDLE_MS;
    const paused = this.o.pausedMs ?? PAUSED_SESSION_MS;
    for (const [id, s] of this.sessions) {
      if (!this.busy.has(id) && now - s.lastUsed > (s.paused ? paused : idle)) this.drop(id, s);
    }
  }

  /** Forgets a session and closes it; a close that fails cannot keep it. */
  private drop(id: string, s: Slot): void {
    this.sessions.delete(id);
    void s.live?.close?.().catch(() => undefined);
  }
}
