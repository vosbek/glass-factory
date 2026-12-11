// The worker-side port behind the step protocol: a session driver runs one kind of agent session (the Claude Agent SDK,
// a scripted replay) and pauses it on every runtime tool call until the driver's result comes back.
// @anchor support: the worker-side session driver port behind the step protocol
import type { SessionSpec, SessionState, StepRequest, StepResponse, ToolHost } from '@glass-factory/runtime';

export type StepInput = StepRequest['input'];

/** A session held in memory on the worker host. One step runs until the next runtime tool call or the end of the turn. */
export interface LiveSession {
  readonly id: string;
  /**
   * A `message` starts a turn; a `tool-result` answers the runtime tool call the last step paused on. The response's
   * `events` are the driver's own (the host adds its hooks' events before them).
   */
  step(input: StepInput): Promise<StepResponse>;
  save(): Promise<SessionState>;
}

export interface SessionDriver {
  /** `sandboxHost` runs the session's own tools, behind the worker host's hooks. */
  start(spec: SessionSpec, sessionId: string, sandboxHost: ToolHost): Promise<LiveSession>;
  resume(spec: SessionSpec, state: SessionState, sandboxHost: ToolHost): Promise<LiveSession>;
}
