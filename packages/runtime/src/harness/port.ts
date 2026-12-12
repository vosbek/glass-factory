// The port every agent harness implements. The run engine talks only to this; a harness maps it onto its runtime.
// @anchor support: the port every agent harness implements; the engine talks only to it
import type { SessionSpec } from '../session-spec.ts';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  ok: boolean;
  content: unknown;
}

/** A session makes one call at a time: the engine's host is not reentrant (its saves and outbox are sequential). */
export interface ToolHost {
  call(session: string, c: ToolCall): Promise<ToolResult>;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TurnOutcome {
  text: string;
  toolCalls: number;
  usage: { usd: number; inputTokens: number; outputTokens: number };
  final: unknown | null;
}

export type SessionState = { id: string; worker: string; harnessType: string; data: unknown };

export interface Session {
  id: string;
  worker: string;
  send(message: string, tools: ToolDef[]): Promise<TurnOutcome>;
  /** What resumes this session later; a harness may archive the transcript here. */
  save(): Promise<SessionState>;
}

export interface Harness {
  type: string;
  /** 'scripted' output is not spec semantics. */
  source: 'harness' | 'scripted';
  start(spec: SessionSpec, id: string): Promise<Session>;
  resume(spec: SessionSpec, state: SessionState): Promise<Session>;
}
