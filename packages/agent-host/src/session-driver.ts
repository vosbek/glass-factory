// The worker-side port behind the step protocol: a session driver runs one kind of agent session (the Claude Agent SDK,
// a scripted replay) and pauses it on every runtime tool call until the driver's result comes back.
// @anchor support: the worker-side session driver port behind the step protocol
import type { Hook, SessionSpec, SessionState, StepRequest, StepResponse, ToolHost } from '@glass-factory/runtime';
import type { SessionFiles } from './run-files.ts';

export type StepInput = StepRequest['input'];

/** What the worker host knows of a session beyond its spec: the run it is in, and its model credentials. */
export interface SessionContext {
  run: string;
  /**
   * The model-only credentials the session's agent signs its model calls with (L-20), by the names of the AWS
   * variables (`ModelEnv`, with `AWS_CREDENTIAL_EXPIRATION`); the harness keeps them where the agent's AWS SDK reads
   * them (a credential_process file), never in its environment. None: the agent uses the ambient credentials (a local run).
   */
  model?: Record<string, string>;
}

/** A session held in memory on the worker host. One step runs until the next runtime tool call or the end of the turn. */
export interface LiveSession {
  readonly id: string;
  /**
   * A `message` starts a turn; a `tool-result` answers the runtime tool call the last step paused on. The response's
   * `events` are the driver's own (the host adds its hooks' events before them).
   */
  step(input: StepInput): Promise<StepResponse>;
  save(): Promise<SessionState>;
  /**
   * The secret values the session put where its tools can read them (its environment: declared secrets, role
   * credentials). The host redacts them like its own secrets.
   */
  secretValues?(): string[];
  /**
   * Renews what the session holds that expires (role credentials, model credentials). The host calls it before each
   * step, and every `MODEL_RENEW_MS` (sooner when due) for as long as it holds the session, one call at a time, with the
   * session's model credentials as they are now when it has them (`SessionContext.model`), then reads `secretValues()`
   * again, so renewed values are redacted from then on. A failure before a step fails the step; one between leaves the
   * session on what it holds until the next renewal. A close waits for a renewal in flight; nothing is written after it.
   */
  renew?(model?: Record<string, string>): Promise<void>;
  /** Policy hooks the session brings (a fence on its own config): the host runs them after the tree's hooks. */
  policyHooks?(): Hook[];
  /**
   * The session's working dir, and how the host reads and writes in it (D-31): a host with run files publishes what the
   * session wrote to its `gf-out/` after each step, and places the run's files in its `gf-in/` before each turn. None:
   * the session has no files of its own (a scripted replay).
   */
  files?(): SessionFiles;
  /** Frees what the session holds (an agent process). The host calls it when it drops the session. */
  close?(): Promise<void>;
}

export interface SessionDriver {
  /**
   * For a driver whose agent runs the session's own tools itself (Claude Code): the host calls this last, in place of
   * its sandbox, once every pre hook allowed the call; it returns the output the agent reports. Such a host takes no
   * `sandbox`.
   */
  readonly ownTools?: ToolHost;
  /** `sandboxHost` runs the session's own tools, behind the worker host's hooks. `ctx` names the run the session is in. */
  start(spec: SessionSpec, sessionId: string, sandboxHost: ToolHost, ctx?: SessionContext): Promise<LiveSession>;
  resume(spec: SessionSpec, state: SessionState, sandboxHost: ToolHost, ctx?: SessionContext): Promise<LiveSession>;
}
