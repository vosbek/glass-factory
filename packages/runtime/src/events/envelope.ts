// @anchor support: the run event envelope and the event kinds every runtime component writes
export const EVENT_KINDS = [
  'entry.received', 'automation.matched', 'run.started', 'runner.started', 'runner.setup',
  'session.started', 'session.resumed', 'skills.indexed', 'turn', 'skill.loaded',
  'tool.call', 'tool.result', 'mcp.call', 'egress.allowed', 'egress.denied',
  'dispatch.validated', 'stage.inline', 'child.completed', 'transition.judged',
  'transition.validated', 'transition.rejected', 'gate.opened', 'gate.answered',
  'spawn.validated', 'spawn.refused', 'cost.reserved', 'cost.settled', 'run.completed',
  'run.stopped', 'scorer.sampled', 'scorer.verdict', 'benchmark.trial',
  'improvement.proposed', 'tree.changed', 'infra.state',
  'move.rejected', 'scope.entered', 'gate.skipped', 'requester.asked',
  // A session's model call, as its harness reports it (D-25): model, profile and tokens.
  'model.call',
  // A file a session published for its run, or one it was refused (D-31): `file.refused` gives a reason of `name`,
  // `type`, `size`, `count`, `not-regular` or `store` (the run's files could not be read or written just then).
  'file.published', 'file.refused',
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

export interface RunEvent {
  schemaVersion: 1;
  run: string;
  seq: number;
  time: string;
  tree: string;
  treeCommit: string;
  runtimeCommit: string;
  specCommit: string;
  mode: string | null;
  workflow: string | null;
  scope: string | null;
  stage: string | null;
  worker: string | null;
  session: string | null;
  harness: string | null;
  model: string | null;
  kind: EventKind;
  source: 'runtime' | 'harness' | 'scripted' | 'person';
  spec: string[];
  treeRef: { file: string; lines?: [number, number] } | null;
  component: string;
  payload: Record<string, unknown>;
  cost: { usd: number; inputTokens: number; outputTokens: number } | null;
  durationMs: number | null;
  outcome: string | null;
  redactions: number;
}

/**
 * Where events go, one at a time in seq order. The engine writes an event only after the state that lists it in its
 * outbox is saved, and writes it again after a crash before the outbox is cleared. A repeat carries the same run#seq
 * and content, but may come late (days later, when a waiting run is next answered) and after higher seqs, so SQS FIFO
 * deduplication (5 minutes) is not enough: consumers dedupe on run#seq.
 */
export interface EventSink {
  write(e: RunEvent): Promise<void>;
}

type Omitted =
  | 'schemaVersion' | 'run' | 'seq' | 'time' | 'tree' | 'treeCommit'
  | 'runtimeCommit' | 'specCommit' | 'redactions';
type Required3 = 'kind' | 'source' | 'component';

export type EventInput = Pick<RunEvent, Required3> &
  Partial<Omit<RunEvent, Omitted | Required3>>;
