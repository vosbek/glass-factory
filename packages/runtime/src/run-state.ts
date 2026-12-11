// The saved state of one run: what the foreman tools read and the run engine writes. Types only.
import type { ScopeState } from './carrier/carrier.ts';
import type { SessionState } from './harness/port.ts';

/** One gate of one stage as the run met it. `skipped` means its `when` was judged not to hold. */
export interface GateRecord {
  stage: string;
  gate: string;
  status: 'open' | 'answered' | 'skipped';
  answer?: string;
  /** Who answered (D-7). */
  approver?: { id: string; name: string };
  reason?: string;
  at?: string;
}

export interface RunState {
  id: string;
  tree: string;
  treeCommit: string;
  automation: string;
  mode: string | null;
  status: 'running' | 'waiting' | 'completed' | 'stopped';
  /** Keyed by scope key (`ROOT_SCOPE`, the empty string, for the root). */
  scopes: Record<string, ScopeState>;
  gates: GateRecord[];
  /** One saved session per worker in this run. */
  sessions: Record<string, SessionState>;
  outputs: Record<string, unknown>;
  stopReason?: string;
  startedAt: string;
  endedAt?: string;
}
