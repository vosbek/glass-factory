// The surface's RunLauncher over a deployment's API. Its commands are the chat-command automations of the trees loaded
// here, as the local launcher's are; the deployment runs its own published copy of each. A room command is `POST /runs`
// with the D-6 chat entry (every person a handle) and an `Idempotency-Key` made from the room message, tried again on
// no answer or a 5xx with the same key, so a retry never starts a second run (the deployment derives the run id from
// the key, D-29). A gate answer is `POST /runs/{run}/gates/{stage}/{gate}` with the answerer's handle as `for` (P5-5),
// one answer at a time per run, after a read of the run says the gate opening the room saw is still the open one.
// @anchor support: the surface's AWS RunLauncher: room commands and gate answers through the deployment's signed API
import { randomUUID } from 'node:crypto';
import { automationsByMode, HANDLE, Mutex } from '@glass-factory/surface';
import type { AnswerRequest, AnswerResult, CommandInfo, RunLauncher, StartRequest } from '@glass-factory/surface';
import type { Tree } from '@glass-factory/tree';
import { CredentialsRefused, isObj, REQUEST_MS, Unreachable } from './aws-api.ts';
import type { ApiReply, DeploymentApi } from './aws-api.ts';
import { RUN_DIR } from './file-reader.ts';
import { LAUNCHER_COPY } from './local-launcher.ts';

/** How often `POST /runs` is tried again after no answer or a 5xx, with the same key (as `gf smoke` does). */
export const START_RETRIES = 3;
/** The pause before each retry, times the retry's number. */
export const RETRY_MS = 2_000;
/** The most a start may take, every try and pause included: past it the room is told the deployment cannot be reached. */
export const START_DEADLINE_MS = 45_000;

/** The plain copy of this launcher's own refusals; the rest are the local launcher's (LAUNCHER_COPY). */
export const AWS_LAUNCHER_COPY = {
  unreachable: "Can't reach the deployment. Try again.",
  credentials: "The deployment refused this machine's credentials. Refresh them, then try again.",
  refused: (command: string, rule: string) => `The deployment did not start /${command} (${rule}).`,
  answerRefused: (rule: string) => `The deployment did not take the answer (${rule}).`,
} as const;

/** The room's approver name on a deployment answer: `<handle> via <principal>` (answer-gate.ts, P5-5). */
const VIA = /^(member-[a-z2-7]{6}) via /;
/** A rule the API answers with: a dotted word, shown as it is. */
const RULE = /^[a-z][a-z0-9.-]{0,63}$/;

/**
 * The idempotency key of a start asked for by room message `id`, posted at `time`: `room-<id>-<time digits>`. The time
 * keeps two rooms (or a room started again on a new state directory), whose message ids both count from 1, from
 * sharing a key and so a run.
 */
export function idempotencyKey(message: { id: string; time: string }): string {
  return `room-${message.id}-${message.time.replace(/[^0-9A-Za-z]/g, '')}`.slice(0, 200);
}

export interface AwsLauncherOptions {
  api: DeploymentApi;
  /** The trees loaded here, by name: the commands the room offers. */
  trees: Record<string, Tree>;
  /** Told the runs each start began, so the reader knows them before the list is read again. */
  onStarted?: (runs: string[]) => void;
  /** Trees that failed their local checks: their commands are listed, and refused, as the local launcher does. */
  failed?: Iterable<string>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const ruleOf = (r: ApiReply): string => (typeof r.body?.error === 'string' && RULE.test(r.body.error) ? r.body.error : `status ${r.status}`);
const refused = (message: string, rule?: string): AnswerResult => ({ ok: false, reason: 'refused', message, ...(rule !== undefined ? { rule } : {}) });
const notOpen = (message: string): AnswerResult => ({ ok: false, reason: 'not-open', message });

interface GateView {
  stage?: unknown;
  gate?: unknown;
  status?: unknown;
  openedAt?: unknown;
  at?: unknown;
  approver?: { name?: unknown };
}

export class AwsLauncher implements RunLauncher {
  private readonly api: DeploymentApi;
  private readonly trees: Record<string, Tree>;
  private readonly onStarted: (runs: string[]) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly failed: Set<string>;
  private readonly locks = new Map<string, { mutex: Mutex; users: number }>();

  constructor(opts: AwsLauncherOptions) {
    this.api = opts.api;
    this.trees = { ...opts.trees };
    this.onStarted = opts.onStarted ?? (() => undefined);
    this.sleep = opts.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)));
    this.now = opts.now ?? Date.now;
    this.failed = new Set(opts.failed ?? []);
  }

  /** Every enabled automation with a chat/command trigger, one entry per command, trees in name order. */
  async commands(): Promise<CommandInfo[]> {
    return Object.keys(this.trees)
      .sort()
      .flatMap((name) => Object.values(automationsByMode(this.trees[name]!)).flat())
      .sort((a, b) => (a.tree < b.tree ? -1 : a.tree > b.tree ? 1 : 0) || (a.automation < b.automation ? -1 : a.automation > b.automation ? 1 : 0));
  }

  /** Starts the automation `req` names on the deployment. */
  async start(req: StartRequest): Promise<{ run: string } | { refused: string }> {
    const info = (await this.commands()).find((c) => c.tree === req.tree && c.automation === req.automation && c.command === req.command);
    if (!info) return { refused: LAUNCHER_COPY.noCommand(req.command) };
    if (this.failed.has(info.tree)) return { refused: LAUNCHER_COPY.failed };
    const entry: Record<string, unknown> = {
      provider: 'chat', event: 'command', fields: { command: info.command }, text: req.text, excerpt: req.excerpt === '' ? [] : [req.excerpt],
    };
    if (HANDLE.test(req.requester)) entry.requester = { id: req.requester, name: req.requester };
    const key = req.message ? idempotencyKey(req.message) : `room-${randomUUID()}`;

    // Every try and pause within one deadline, each request's own time limit cut to what is left of it (M-7).
    const deadline = this.now() + START_DEADLINE_MS;
    let reply: ApiReply | null = null;
    for (let attempt = 0; attempt <= START_RETRIES; attempt++) {
      if (attempt > 0) await this.sleep(Math.min(RETRY_MS * attempt, Math.max(0, deadline - this.now())));
      const left = deadline - this.now();
      if (left <= 0) break;
      try {
        reply = await this.api.json('POST', '/runs', { tree: info.tree, entry }, { 'idempotency-key': key }, Math.min(REQUEST_MS, left));
        break;
      } catch (e) {
        if (e instanceof CredentialsRefused) return { refused: AWS_LAUNCHER_COPY.credentials };
        if (!(e instanceof Unreachable)) throw e;
        reply = null;
      }
    }
    if (reply === null) return { refused: AWS_LAUNCHER_COPY.unreachable };
    const run = reply.body?.run;
    // 409 run.duplicate: an earlier try of this same room message started the run.
    const again = reply.status === 409 && reply.body?.error === 'run.duplicate';
    if ((reply.status === 202 || again) && typeof run === 'string' && RUN_DIR.test(run)) {
      const runs = Array.isArray(reply.body?.runs) ? reply.body.runs.filter((r): r is string => typeof r === 'string' && RUN_DIR.test(r)) : [];
      this.onStarted([run, ...runs.filter((r) => r !== run)]);
      return { run };
    }
    if (reply.body?.error === 'entry.no-match') return { refused: LAUNCHER_COPY.noCommand(req.command) };
    return { refused: AWS_LAUNCHER_COPY.refused(info.command, ruleOf(reply)) };
  }

  /**
   * Answers an open gate, one answer at a time per run. The run is read first: a gate opening the room did not see,
   * or a gate already answered, is told before anything is sent. The deployment's 409 then says the same of a race.
   */
  answer(req: AnswerRequest): Promise<AnswerResult> {
    if (typeof req.run !== 'string' || !RUN_DIR.test(req.run)) return Promise.resolve(notOpen(LAUNCHER_COPY.noRun));
    let lock = this.locks.get(req.run);
    if (!lock) this.locks.set(req.run, (lock = { mutex: new Mutex(), users: 0 }));
    const held = lock;
    held.users++;
    return held.mutex.run(() => this.answerNow(req)).finally(() => {
      if (--held.users === 0 && this.locks.get(req.run) === held) this.locks.delete(req.run);
    });
  }

  private async answerNow(req: AnswerRequest): Promise<AnswerResult> {
    if (typeof req.by !== 'string' || !HANDLE.test(req.by)) return refused(LAUNCHER_COPY.notMember);
    const openedAt = typeof req.openedAt === 'string' && req.openedAt !== '' ? req.openedAt : undefined;
    const runPath = `/runs/${encodeURIComponent(req.run)}`;
    let gates: GateView[] | null;
    try {
      gates = await this.gates(runPath);
    } catch (e) {
      if (e instanceof CredentialsRefused) return refused(AWS_LAUNCHER_COPY.credentials);
      if (e instanceof Unreachable) return refused(AWS_LAUNCHER_COPY.unreachable);
      throw e;
    }
    if (gates === null) return notOpen(LAUNCHER_COPY.noRun);
    const open = gates.find((g) => g.stage === req.stage && g.gate === req.gate && g.status === 'open');
    if (!open || (openedAt !== undefined && open.openedAt !== openedAt)) {
      return this.answeredBefore(gates, req, openedAt) ?? notOpen(open ? LAUNCHER_COPY.reopened : LAUNCHER_COPY.notOpen);
    }

    const body = { answer: req.answer, reason: req.reason, ...(openedAt !== undefined ? { openedAt } : {}), for: req.by };
    let r: ApiReply;
    try {
      r = await this.api.json('POST', `${runPath}/gates/${encodeURIComponent(req.stage)}/${encodeURIComponent(req.gate)}`, body);
    } catch (e) {
      if (e instanceof CredentialsRefused) return refused(AWS_LAUNCHER_COPY.credentials);
      if (e instanceof Unreachable) return refused(AWS_LAUNCHER_COPY.unreachable);
      throw e;
    }
    if (r.status === 202 || r.status === 200) return { ok: true };
    const rule = ruleOf(r);
    if (r.status === 409) {
      const now = await this.gates(runPath).catch(() => null);
      const first = now ? this.answeredBefore(now, req, openedAt) : null;
      return first ?? notOpen(rule === 'gate.answer-stale' ? LAUNCHER_COPY.reopened : LAUNCHER_COPY.notOpen);
    }
    if (r.status === 404) return notOpen(LAUNCHER_COPY.noRun);
    // The carrier's own refusal (an answer outside the gate's outputs, a blank reason): its message and rule.
    if (r.status === 422 && typeof r.body?.message === 'string') return refused(r.body.message, rule);
    return refused(AWS_LAUNCHER_COPY.answerRefused(rule));
  }

  /** The run's gate records, or null for a run the deployment does not hold. Throws `Unreachable`. */
  private async gates(runPath: string): Promise<GateView[] | null> {
    const r = await this.api.json('GET', runPath);
    if (r.status === 404) return null;
    if (r.status !== 200 || r.body === null) throw new Unreachable(`GET /runs/{run}: ${r.status}`);
    return Array.isArray(r.body.gates) ? r.body.gates.filter(isObj) as GateView[] : [];
  }

  /**
   * Who answered this gate opening first, and when: a room member, named by their handle in the approver's name. An
   * answer from outside the room (an operator's own) names no handle, and the principal is never passed on: null.
   */
  private answeredBefore(gates: GateView[], req: AnswerRequest, openedAt: string | undefined): AnswerResult | null {
    const rec = gates.find((g) => g.stage === req.stage && g.gate === req.gate && g.status === 'answered' && (openedAt === undefined || g.openedAt === openedAt));
    const name = rec?.approver?.name;
    const handle = typeof name === 'string' ? VIA.exec(name)?.[1] : undefined;
    return handle !== undefined ? { ok: false, reason: 'already-answered', by: handle, at: typeof rec!.at === 'string' ? rec!.at : '' } : null;
  }
}
