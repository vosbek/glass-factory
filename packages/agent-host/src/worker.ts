// The worker host: the runner side of the step protocol. It holds live sessions in memory, steps them on each request,
// and runs their own tools behind the hooks; the events of those hooks go back to the driver in the step's response.
// @anchor deviation D-2 D-1 L-19 L-20 D-31: a session's own tool calls on its worker host pass the leak, fence and egress hooks (D-2) and the ledger's per-session turn count (D-1); a newer engine's step takes a session over by its epoch (L-19); each session gets model-only credentials, renewed before each step and, for the session's whole life, every 15 minutes or when due (L-20); the run's files go into a session's gf-in/ before each turn and what it wrote to gf-out/ is published after each step (D-31)
import { leakHook, ledgerHook, redact, STEP_TIMEOUT_MS, StepFailed, tapHook, wrapHost } from '@glass-factory/runtime';
import type { EventInput, Hook, HookContext, LedgerPort, RunFiles, SessionSpec, StepRequest, StepResponse, ToolCall, ToolHost, ToolResult } from '@glass-factory/runtime';
import { collectRunFiles, placeRunFiles } from './run-files.ts';
import type { PlaceWarning } from './run-files.ts';
import type { LiveSession, SessionDriver } from './session-driver.ts';

const NO_SANDBOX = 'not executed: this worker host has no tool sandbox';
/** The tool error a runtime call gets when its input holds a secret value: it names the rule, never the value. */
export const SECRET_IN_INPUT = "secret.in-output: the call's input contains a secret value; remove it and call again";
/** AgentCore Runtime ends a session after 15 idle minutes; a session waiting that long for its next turn is dropped too. */
const IDLE_MS = 15 * 60 * 1000;
/**
 * How long a session paused on a runtime tool call is kept: the driver may be running a child run in that call, which
 * takes many steps of other sessions. Four step timeouts; after that its driver is taken to be gone.
 */
export const PAUSED_SESSION_MS = 4 * STEP_TIMEOUT_MS;
/**
 * The most steps one turn may take on this host: the message and the tool results after it. A turn that would take
 * more fails with `step.cap` (a harness error for the run), so a session cannot keep its driver busy step after step.
 */
export const TURN_STEP_CAP = 64;

/**
 * A session's model-only credentials (`ModelCredentials`): asked when the session opens, before each step, and, while
 * the host holds the session, every `MODEL_RENEW_MS` or when due. `AWS_CREDENTIAL_EXPIRATION`, when given, is when they
 * expire (ISO 8601).
 */
export interface ModelCredentialsLike {
  env(): Promise<Record<string, string>>;
}

/**
 * How often a held session's model credentials are renewed (L-20), from its open to its close: a turn, or a pause on a
 * runtime tool call, can outlast them, and Claude Code's AWS SDK reads the renewed ones from the session's
 * credential_process file. Sooner when those the session holds are due for renewal first (5 minutes before they
 * expire, as `ModelCredentials` hands out new ones).
 */
export const MODEL_RENEW_MS = 15 * 60 * 1000;
/** The least wait between two renewals: credentials already due are not asked for in a loop. */
const MODEL_RENEW_MIN_MS = 30 * 1000;
/** How long before their expiration credentials are due for renewal (`ModelCredentials` hands out none older). */
const MODEL_DUE_MS = 5 * 60 * 1000;

/** The variables of model credentials that are secret: the region is not. */
const MODEL_SECRET_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'];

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
  /**
   * The model-only credentials of a session, by its id (L-20): its agent signs model calls with them, and they are
   * redacted like secrets. Default: none (the agent uses the ambient credentials).
   */
  modelCredentials?: (session: string) => ModelCredentialsLike;
  /**
   * A run's files (D-31), by its id: before each turn of a session that has files (`LiveSession.files`) they are placed
   * read-only in its `gf-in/`, and after each step what it wrote to its `gf-out/` is published to them, with its
   * `file.published` and `file.refused` events in the step's response. Default: none (no run files).
   */
  runFiles?: (run: string) => RunFiles;
  /** A warning the host logs and goes on: a run file it could not place (D-31). Default: written to stderr as JSON. */
  warn?: (w: PlaceWarning) => void;
}

interface Slot {
  live: LiveSession | null;
  /** The epoch of the engine that opened it (`StepRequest.epoch`): a step with a higher one takes the session over. */
  epoch: number;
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
  /** Steps taken in the current turn, its message included. */
  steps: number;
  /**
   * Where a runtime call refused for a secret in its input goes: the leak, tap and ledger hooks, so it is a turn of the
   * session like any call (D-1) and its events are the usual ones, then a refusal in place of the tool.
   */
  refuse: ToolHost | null;
  /** The session's model-only credentials; null when the host has none. */
  model: ModelCredentialsLike | null;
  /** The model credentials the session holds now (the last renewal's). */
  held: Record<string, string> | undefined;
  /** The renewals in order: one at a time, whoever starts them (a step, the timer). */
  queue: Promise<void>;
  /** The renewal timer of the session's life (L-20); null without model credentials. */
  renewal: { stop(): Promise<void> } | null;
  /** What the session's run files have said so far (`collectRunFiles`): a file is published, or refused, once. */
  filesSeen: Set<string>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The lock of a session's step in progress: the epoch of the engine whose step holds it. */
interface Lock {
  epoch: number;
}

const stale = (session: string, epoch: number, current: number): StepFailed =>
  new StepFailed(`step.stale-epoch: session "${session}" belongs to a newer engine of its run (epoch ${current}); this step's engine (epoch ${epoch}) has lost the run`, []);

/** Adds the values the session injected that the slot's redaction list lacks, in place: the hooks read this same array. */
function syncSecrets(slot: Slot): void {
  for (const v of slot.live?.secretValues?.() ?? []) if (!slot.secrets.includes(v)) slot.secrets.push(v);
}

/** The wait before the next renewal: `MODEL_RENEW_MS`, or until the credentials are due, whichever is sooner. */
function nextRenewal(model: Record<string, string> | undefined, now: number): number {
  const exp = Date.parse(model?.AWS_CREDENTIAL_EXPIRATION ?? '');
  if (Number.isNaN(exp)) return MODEL_RENEW_MS;
  return Math.min(MODEL_RENEW_MS, Math.max(MODEL_RENEW_MIN_MS, exp - MODEL_DUE_MS - now + 1000));
}

/** Adds model credentials to a redaction list, in place: the key id, the secret and the token, never the region. */
function addModelSecrets(secrets: string[], model: Record<string, string>): void {
  for (const k of MODEL_SECRET_KEYS) {
    const v = model[k];
    if (v !== undefined && v !== '' && !secrets.includes(v)) secrets.push(v);
  }
}

export class WorkerHost {
  private readonly sessions = new Map<string, Slot>();
  /** Sessions with a step in progress, and whose step holds each: one request at a time per session. */
  private readonly stepping = new Map<string, Lock>();
  /** The close of a dropped session, by id: a new open of the same session waits for it (it resets the session's files). */
  private readonly closing = new Map<string, Promise<void>>();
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
   * True while a step runs or a session waits for a runtime tool result (its driver may be running a child run): the
   * host's `/ping` reports HealthyBusy then, so the platform keeps it. Sweeps first, so an abandoned pause ends it.
   */
  get busy(): boolean {
    this.sweep();
    return this.stepping.size > 0 || [...this.sessions.values()].some((s) => s.paused);
  }

  /**
   * One step, by the epoch of the engine that sends it (`StepRequest.epoch`, the run version it loaded):
   * - a lower epoch than the session's (the epoch of its slot, or of the step in progress) is an engine that has lost
   *   the run: refused with `step.stale-epoch`, and the session is kept;
   * - a higher one is a newer engine of the run (the carrier resumed it after its driver died): the session held here is
   *   closed, whether it waits for a message, is paused on a runtime tool call, or is in a step (that step then ends
   *   with `step.stale-epoch`), and the step reopens it from `req.state`. The run's version check still decides which
   *   engine wins the run at its next save; this only lets the newer one reach its sessions;
   * - the same epoch is the same engine: a step for a session that is handling another request is refused with
   *   `step.busy`, and so is a message to a session paused on a runtime tool call (that pause waits for this engine's
   *   result). The paused turn is never dropped or replayed for it.
   *
   * Every failure is a `StepFailed`: a step that failed after own tools ran carries their hook events, redacted, so the
   * driver records what ran; a refused step carries none.
   */
  async handle(req: StepRequest): Promise<StepResponse> {
    // Sweep before taking the lock, so this session's own expired pause is dropped too (a retry after a lost response).
    this.sweep();
    const epoch = req.epoch;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
      throw new StepFailed(`step.bad-request: the step for session "${req.session}" has no epoch (a whole number from 0)`, []);
    }
    const held = this.stepping.get(req.session);
    const slot = this.sessions.get(req.session);
    const current = Math.max(held?.epoch ?? -1, slot?.epoch ?? -1);
    if (epoch < current) throw stale(req.session, epoch, current);
    if (epoch === current && held !== undefined) throw new StepFailed(`step.busy: session "${req.session}" is handling another step`, []);
    // A newer engine: the session's slot is closed here, and a step still running on it loses its lock below.
    if (slot !== undefined && epoch > slot.epoch) this.drop(req.session, slot);
    const lock: Lock = { epoch };
    this.stepping.set(req.session, lock);
    try {
      return await this.locked(req, lock);
    } catch (err) {
      throw err instanceof StepFailed ? err : new StepFailed(messageOf(err), []);
    } finally {
      if (this.stepping.get(req.session) === lock) this.stepping.delete(req.session);
    }
  }

  /** False once a newer engine took the session over while this step ran. */
  private holds(session: string, lock: Lock): boolean {
    return this.stepping.get(session) === lock;
  }

  private async locked(req: StepRequest, lock: Lock): Promise<StepResponse> {
    let slot = this.sessions.get(req.session);
    if (req.input.kind === 'message') {
      if (slot?.paused) throw new Error(`step.busy: session "${req.session}" is paused on a runtime tool call and waits for its result`);
      if (slot === undefined) {
        await this.closing.get(req.session);
        slot = await this.open(req, lock);
      }
      slot.hold = null;
      slot.steps = 0;
    } else {
      if (!slot?.paused)
        throw new Error(`step.no-session: session "${req.session}" has no tool call waiting on this host; a paused step cannot go on elsewhere`);
      if (req.input.hold !== undefined) slot.hold = req.input.hold;
    }
    slot.steps += 1;
    if (slot.steps > TURN_STEP_CAP) {
      this.drop(req.session, slot);
      throw new StepFailed(`step.cap: session "${req.session}" took ${TURN_STEP_CAP} steps in one turn; its turn ends here`, this.take(slot, []));
    }
    // slot.events may already hold events of an own tool that ran on after the last step returned (an agent's
    // parallel tool calls): they go out with this step.
    let res: StepResponse;
    try {
      // What expires is renewed first (the model credentials, role credentials), and its new values are redacted before
      // any tool runs. The session's renewal timer goes on renewing them while it runs, and between its steps.
      await this.renewNow(slot);
      // A turn starts with the run's files as they are now in gf-in/ (D-31).
      if (req.input.kind === 'message') await this.placeFiles(slot);
      res = await slot.live!.step(req.input);
      // A runtime call whose input holds a secret value is refused here and never forwarded: its arguments are what
      // the driver would run, so they are never rewritten. The session gets a tool error and goes on in this step.
      // It is a turn of the session all the same: it passes the ledger hook like an own tool, and a refusal there (the
      // session's turns used up) reaches the engine in its tool.result verdicts and stops the run, as for any call.
      while (res.kind === 'tool-call' && redact(res.call.args, slot.secrets, { emails: false }).count > 0) {
        slot.events.push(...res.events, {
          kind: 'move.rejected', source: 'runtime', component: 'agent-host', spec: ['DEVIATIONS.md D-2'],
          payload: { tool: res.call.name, call: res.call.id, rule: 'secret.in-output', message: SECRET_IN_INPUT },
        });
        const answer = await slot.refuse!.call(req.session, res.call);
        slot.steps += 1;
        if (slot.steps > TURN_STEP_CAP) throw new Error(`step.cap: session "${req.session}" took ${TURN_STEP_CAP} steps in one turn; its turn ends here`);
        res = await slot.live!.step({ kind: 'tool-result', result: { id: res.call.id, ok: false, content: answer.content } });
      }
      // What the step left in gf-out/ is published now, its events after the step's own (D-31).
      res = { ...res, events: [...res.events, ...(await this.collectFiles(slot))] };
    } catch (err) {
      // It drops the slot it stepped, never a newer one.
      if (this.sessions.get(req.session) === slot) this.drop(req.session, slot);
      // A driver's own events on a failed step (the model calls before it) go out with the error, redacted like any.
      const events = this.take(slot, err instanceof StepFailed ? err.events : []);
      if (!this.holds(req.session, lock)) throw new StepFailed(stale(req.session, lock.epoch, this.stepping.get(req.session)?.epoch ?? lock.epoch + 1).message, events);
      throw new StepFailed(redact(messageOf(err), slot.secrets).value as string, events);
    }
    // A newer engine took the session over during this step: the step's result is not this engine's to act on.
    if (!this.holds(req.session, lock)) throw new StepFailed(stale(req.session, lock.epoch, this.stepping.get(req.session)?.epoch ?? lock.epoch + 1).message, this.take(slot, res.events));
    slot.paused = res.kind === 'tool-call';
    slot.lastUsed = this.o.clock().getTime();
    return { ...this.scrub(slot, res), events: this.take(slot, res.events) };
  }

  /**
   * Renews what the session holds that expires (L-20): asks its model credentials, adds them to the redaction list,
   * then has the session renew (its role credentials, its credential_process file) with them. One renewal at a time per
   * session, in the order asked. A failure rejects this call only: the next renewal runs all the same.
   */
  private renewNow(slot: Slot): Promise<void> {
    const run = slot.queue.then(async () => {
      const model = slot.model === null ? undefined : await slot.model.env();
      if (model !== undefined) {
        addModelSecrets(slot.secrets, model);
        slot.held = model;
      }
      if (slot.live?.renew !== undefined) {
        await slot.live.renew(model);
        syncSecrets(slot);
      }
    });
    slot.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * The session's renewal timer (L-20), from its open to its close, whether it is in a step, paused on a runtime tool
   * call or waiting for its next turn: every `MODEL_RENEW_MS`, or sooner when the credentials it holds are due. A
   * renewal that fails leaves the session on what it holds (they last 5 minutes past their due time at least) and is
   * tried again at the next tick, or by the next step's renewal, which fails that step if it fails too. `stop` ends it,
   * after any renewal in flight.
   */
  private renewLoop(slot: Slot): { stop(): Promise<void> } | null {
    if (slot.model === null || slot.live?.renew === undefined) return null;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let inflight: Promise<void> = Promise.resolve();
    const schedule = (): void => {
      if (stopped) return;
      timer = setTimeout(() => {
        inflight = this.renewNow(slot).catch(() => undefined).then(schedule);
      }, nextRenewal(slot.held, this.o.clock().getTime()));
      timer.unref?.();
    };
    schedule();
    return {
      stop: async () => {
        stopped = true;
        clearTimeout(timer);
        await inflight;
      },
    };
  }

  /**
   * A turn's outcome (its text and final, which are shown, never run) with the secret values the slot knows replaced:
   * a value the model repeats (one a failed tool showed it unredacted, L-17) never reaches the driver, its events or the
   * run state. Only exact values, not email addresses. A runtime call is never rewritten (one with a secret value is
   * refused before it gets here), and the saved state is the harness's own, kept as is so a resume still finds its
   * transcript.
   */
  private scrub(slot: Slot, res: StepResponse): StepResponse {
    return res.kind === 'tool-call' ? res : { ...res, outcome: redact(res.outcome, slot.secrets, { emails: false }).value as typeof res.outcome };
  }

  /** The hook events not yet sent, then `more`, redacted; the slot keeps none. */
  private take(slot: Slot, more: EventInput[]): EventInput[] {
    const events = [...slot.events, ...more].map((e) => redact(e, slot.secrets).value as EventInput);
    slot.events = [];
    return events;
  }

  /**
   * Starts the session, or resumes it from `req.state`, with its own tools behind the hooks. A newer engine that took
   * the session over while it opened gets it: this open closes what it opened and fails with `step.stale-epoch`.
   */
  private async open(req: StepRequest, lock: Lock): Promise<Slot> {
    const secrets = [...(await this.o.secrets())];
    // The session's model credentials (L-20), redacted from its first tool call on.
    const modelCreds = this.o.modelCredentials?.(req.session) ?? null;
    const model = modelCreds === null ? undefined : await modelCreds.env();
    if (model !== undefined) addModelSecrets(secrets, model);
    const slot: Slot = {
      live: null, epoch: lock.epoch, run: req.run, worker: req.worker, spec: req.spec, secrets, events: [], paused: false, hold: null,
      lastUsed: this.o.clock().getTime(), steps: 0, refuse: null, model: modelCreds, held: model, queue: Promise.resolve(), renewal: null, filesSeen: new Set(),
    };
    const bus = { emit: (e: EventInput) => void slot.events.push(e) };
    const ctx = (session: string): HookContext => ({ run: slot.run, session, worker: slot.worker, spec: slot.spec, bus });
    const inner: ToolHost = { call: (s, c) => (slot.hold === null ? this.sandbox.call(s, c) : Promise.resolve(this.refuse(slot, c))) };
    // The leak hook only has a post, so it comes first and the tap reports the redacted result (as runHooks orders them).
    const hooks = [leakHook(secrets), tapHook(), ledgerHook(this.o.ledger, Number.POSITIVE_INFINITY), ...this.o.hooks(req.spec)];
    const host = wrapHost(inner, hooks, ctx);
    const refusal: ToolHost = { call: async (_s, c) => ({ id: c.id, ok: false, content: SECRET_IN_INPUT }) };
    slot.refuse = wrapHost(refusal, [leakHook(secrets), tapHook(), ledgerHook(this.o.ledger, Number.POSITIVE_INFINITY)], ctx);
    const sc = model === undefined ? { run: req.run } : { run: req.run, model };
    slot.live = req.state ? await this.o.driver.resume(req.spec, req.state, host, sc) : await this.o.driver.start(req.spec, req.session, host, sc);
    // The same array the leak hook and the event redaction read: the session's own injected values join the host's.
    syncSecrets(slot);
    // The same array the wrapped host reads at each call.
    hooks.push(...(slot.live.policyHooks?.() ?? []));
    if (!this.holds(req.session, lock)) {
      await slot.live.close?.().catch(() => undefined);
      throw stale(req.session, lock.epoch, this.stepping.get(req.session)?.epoch ?? lock.epoch + 1);
    }
    this.sessions.set(req.session, slot);
    slot.renewal = this.renewLoop(slot);
    return slot;
  }

  /** The run's files, in the session's gf-in/ (D-31): when the host keeps run files and the session has a working dir. */
  private async placeFiles(slot: Slot): Promise<void> {
    const dir = slot.live?.files?.();
    if (dir === undefined || this.o.runFiles === undefined) return;
    const files = this.o.runFiles(slot.run);
    const warn = this.o.warn ?? ((w: PlaceWarning) => void process.stderr.write(`${JSON.stringify(w)}\n`));
    // A store that is down never fails the turn: the session goes on without the run's files this time.
    let names: string[];
    try {
      names = await files.list();
    } catch (err) {
      return warn({ event: 'files.place-skipped', name: null, error: err instanceof Error ? err.name : 'Error' });
    }
    await placeRunFiles(dir.workdir, names, files, dir.fs, warn);
  }

  /** What the session wrote to its gf-out/, published (D-31): the `file.published` and `file.refused` events. */
  private async collectFiles(slot: Slot): Promise<EventInput[]> {
    const dir = slot.live?.files?.();
    if (dir === undefined || this.o.runFiles === undefined) return [];
    const events: EventInput[] = [];
    await collectRunFiles(dir.workdir, slot.filesSeen, this.o.runFiles(slot.run), (e) => events.push(e), { worker: slot.worker, uid: dir.uid });
    return events;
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
      if (!this.stepping.has(id) && now - s.lastUsed > (s.paused ? paused : idle)) this.drop(id, s);
    }
  }

  /**
   * Forgets a session and closes it; a close that fails cannot keep it. The close is kept until it ends: a new open of
   * the same session waits for it, so a close still deleting the session's files never runs over the new open's.
   */
  private drop(id: string, s: Slot): void {
    if (this.sessions.get(id) === s) this.sessions.delete(id);
    // The renewal timer stops now; the close waits for a renewal in flight.
    const renewal = s.renewal?.stop();
    s.renewal = null;
    const before = this.closing.get(id) ?? Promise.resolve();
    const done: Promise<void> = before
      .then(() => renewal)
      .then(() => s.live?.close?.())
      .catch(() => undefined)
      .then(() => {
        if (this.closing.get(id) === done) this.closing.delete(id);
      });
    this.closing.set(id, done);
  }
}
