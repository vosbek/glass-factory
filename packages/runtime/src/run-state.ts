// The saved state of one run: what the foreman tools read and the run engine writes. Types only.
// @anchor support: the saved state of a run, written by the engine and read by the foreman tools
import type { ScopeState } from './carrier/carrier.ts';
import type { RunEvent } from './events/envelope.ts';
import type { SessionState } from './harness/port.ts';

/**
 * What the run knows about one scope: the carrier's `ScopeState` plus whether the current stage was dispatched. The
 * engine sets `current` from an accepted `enter` action or a stage-targeted entry, sets `dispatched` to true on an
 * accepted dispatch, and resets it to false on every accepted transition or enter (also when a loop leads back into
 * the same stage, so `current` does not change).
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
  /** When the gate opened (for `open` and `answered`); the gate wait limit (D-1) counts from here. */
  openedAt?: string;
  /** When it was answered, or judged not to open. */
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
   * The gates of the stages the run is at. Invariant kept by the engine: whenever the engine carries out a transition
   * or enter into stage X (including a loop from X back into X), it drops the gates entries for X and, if X opens a
   * nested scope, deletes state.scopes[X] (and, deeper, the scopes nested in it) and the gate entries of their stages;
   * it also drops outputs[X] and the outputs of those stages, so a stage revisited by a loop runs afresh. The event
   * stream keeps history.
   * An opened gate gets an entry with status `open` (the `gate.opened` event comes from `interpret`, not the engine).
   */
  gates: GateRecord[];
  /** One saved session per worker in this run. */
  sessions: Record<string, SessionState>;
  /** A child run's result per stage, from the child's final (or its text when it gives no final). */
  outputs: Record<string, unknown>;
  /**
   * Who drives the run at the top: the worker of the run's first session and, with a blueprint, the key of the scope it
   * drives (`ROOT_SCOPE`, or a nested scope when a stage-targeted automation entered one of its stages). The run
   * completes when that scope reaches `end`; without a blueprint, `scope` is null and the run completes on `finish`.
   */
  driver: { worker: string; scope: string | null };
  /**
   * The run's requester payload (D-6), as the first message gave it, so a child stage's brief can carry it (D-32).
   * Absent in a run saved before D-32.
   */
  request?: unknown;
  /** Engine notes waiting for each worker's next message: child results and gate answers since its last turn. */
  inbox: Record<string, string[]>;
  /** The seq of the run's last event, so events keep counting across engine instances. */
  seq: number;
  /**
   * Bumped by the engine before every save; the store accepts a save only over the version before it (optimistic
   * locking: `RunConflict`). A new run is 0 until its first save, which writes 1.
   */
  version: number;
  /** True once run.completed is written. A completed run without it gets its run.completed on resume (once). */
  completionEmitted?: boolean;
  /**
   * Transactional outbox: the events of this run not yet known to be written to the sinks, saved together with the
   * state. The engine writes them after a save succeeds and clears it with a later save; an engine call that finds it
   * non-empty (a crash between a save and its write) writes them first. Empty or absent at rest.
   */
  outbox?: RunEvent[];
  stopReason?: string;
  startedAt: string;
  endedAt?: string;
}
