// The ports the surface core talks to the factory through: a launcher that starts runs and answers gates, a reader
// for the runs' events and state, and a resolver for the spec references a room message may carry. The local
// adapter (plan 3, Task 7) drives the engine in this process; the AWS adapter (plan 5) drives the deployed one.
// Every person here is a handle (privacy.ts): no display name ever crosses a port.
// @anchor support: the launcher, run reader and reference resolver ports the surface core is written against
import type { RunEvent, RunState } from '@glass-factory/runtime';

/**
 * A room command and the automation it starts: the automation whose trigger is `{provider: 'chat', event:
 * 'command', filter.command}`. `mode` is the `displayName` suffix after ` · `, lowercased, when it is `supervised`,
 * `twilight` or `dark`, and null otherwise (R-5).
 */
export interface CommandInfo {
  command: string;
  tree: string;
  automation: string;
  displayName: string;
  mode: 'supervised' | 'twilight' | 'dark' | null;
}

/**
 * What a room command asks the launcher to start. `text` (the words after the command) and `excerpt` (the bounded
 * room excerpt) are requester content, with every name replaced by a handle; the run prompt is always the
 * automation's body. `requester` is a handle.
 */
export interface StartRequest {
  tree: string;
  automation: string;
  command: string;
  text: string;
  excerpt: string;
  /** A handle. */
  requester: string;
  mode: CommandInfo['mode'];
  /**
   * The room message that asked: its id and the time it was posted. A launcher that starts runs elsewhere makes the
   * start's idempotency key from it, so a retry of this message never starts a second run (aws-launcher.ts).
   */
  message?: { id: string; time: string };
}

/** A person's answer to an open gate. `by` is the answerer's handle; `openedAt` names the opening it answers. */
export interface AnswerRequest {
  run: string;
  stage: string;
  gate: string;
  answer: string;
  reason: string;
  /** A handle. */
  by: string;
  openedAt: string;
}

/**
 * How an answer went. `already-answered` carries who answered first (a handle) and when; `not-open` and `refused`
 * carry plain copy to show as it is.
 */
export type AnswerResult =
  | { ok: true }
  | { ok: false; reason: 'already-answered'; by: string; at: string }
  | { ok: false; reason: 'not-open' | 'refused'; message: string; rule?: string };

/** The carrier's rule when an answer names none of the gate's alternatives (an AnswerResult refusal's `rule`). */
export const ANSWER_UNMATCHED = 'gate.answer-outside-outputs';

/**
 * Starts runs and answers gates. `start` returns the new run's id, or plain refusal copy. `answer` lets exactly one
 * answer win per gate opening: it serialises per run, as the engine does, so a second answer on a gate already
 * answered returns `already-answered` with the first answerer.
 */
export interface RunLauncher {
  commands(): Promise<CommandInfo[]>;
  start(req: StartRequest): Promise<{ run: string } | { refused: string }>;
  answer(req: AnswerRequest): Promise<AnswerResult>;
}

/** Reads runs: their ids, their events from `fromSeq` on, and their state (null for a run it does not know). */
export interface RunReader {
  list(): Promise<string[]>;
  events(run: string, fromSeq?: number): Promise<RunEvent[]>;
  state(run: string): Promise<RunState | null>;
}

/**
 * A spec reference a room message carries: a rule (`key` is a statement id, `S-079`), an event of a run, or a node of
 * the architecture graph (`key` is the graph node id). The label and the build it was made on always come from the
 * resolver, so a stored reference says which runtime and spec commits it was resolved against.
 */
export type RoomReference = (
  | { kind: 'rule'; key: string }
  | { kind: 'event'; run: string; seq: number }
  | { kind: 'architecture'; key: string; definition?: string; member?: string }
) & { label: string; build: { runtimeCommit: string; specCommit: string } };

/** Turns what a caller sent as a reference into a resolved one, or null for anything it cannot find. */
export interface ReferenceResolver {
  resolve(input: unknown): Promise<RoomReference | null>;
}
