// The saved state of one run: what the foreman tools read and the run engine writes. Types only.
import type { ScopeState } from './carrier/carrier.ts';
import type { SessionState } from './harness/port.ts';

/**
 * What the run knows about one scope: the carrier's `ScopeState` plus whether the current stage was dispatched. The
 * engine sets `current` from an accepted `enter` action or a stage-targeted entry, sets `dispatched` to true on an
 * accepted dispatch, and back to false whenever `current` changes.
 */
export interface ScopeRunState extends ScopeState {
  dispatched: boolean;
}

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
  scopes: Record<string, ScopeRunState>;
  /**
   * The gates of the stages the run is at. Invariant kept by the engine: when the engine carries out a transition or
   * enter into stage X, it drops the gates entries for X and, if X opens a nested scope, resets state.scopes[X] and the
   * gate entries of that scope's stages; the event stream keeps history. An opened gate gets an entry with status
   * `open` (the `gate.opened` event comes from `interpret`, not the engine).
   */
  gates: GateRecord[];
  /** One saved session per worker in this run. */
  sessions: Record<string, SessionState>;
  outputs: Record<string, unknown>;
  stopReason?: string;
  startedAt: string;
  endedAt?: string;
}
