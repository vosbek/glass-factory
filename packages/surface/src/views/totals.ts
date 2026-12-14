// The runs list's filter and totals, over run summaries the server already built. Only types are imported, so the
// browser imports this too and applies a live run change to the list and its totals without fetching them again.
// @anchor support: run summary type, the runs filter and the totals that follow it, shared by server and browser
import type { RunState } from '@glass-factory/runtime';

/** Every view of a dark run says this (design §5.4). Defined here, beside the types, so the browser can import it. */
export const DARK_NOTICE = 'This run is dark: no gate on its route can open.';
/** The run timeline renders this many events at a time (Review Focus 4). */
export const TIMELINE_PAGE = 200;

/** An answer step's label is cut to this many characters: the run page has the whole answer. */
export const ANSWER_STEP_MAX = 40;
/** The path label of an accepted answer: its first line, cut to ANSWER_STEP_MAX; '' when it says nothing. */
export function answerStep(answer: unknown): string {
  const said = typeof answer === 'string' ? (answer.split('\n')[0] ?? '').trim() : '';
  return said.length <= ANSWER_STEP_MAX ? said : `${said.slice(0, ANSWER_STEP_MAX - 1)}…`;
}

/** One run as the runs list shows it. Every person is a handle; the surface turns handles into names when it renders. */
export interface RunSummary {
  id: string;
  tree: string;
  automation: string;
  displayName: string;
  workflow: string | null;
  mode: RunState['mode'];
  status: RunState['status'];
  startedAt: string;
  updatedAt: string;
  costUsd: number;
  openGates: number;
  scripted: boolean;
  /** A handle. */
  requester: string | null;
  /** The entry text, already in handles. */
  request: string;
  events: number;
  /** The run's tree commit is not the one now loaded. */
  historical: boolean;
  /** The spec and runtime commits the run started on: the build its events were recorded by. */
  build: { spec: string; runtime: string };
  answers: { stage: string; gate: string; /** A handle. */ by: string; at: string; decision: string; reason: string }[];
  /** The observed path's labels in order (request, stages, gates, end), as the run page's strip shows them. */
  path: string[];
}

export type RunFilter = Partial<Pick<RunSummary, 'tree' | 'workflow' | 'mode' | 'status' | 'requester'>> & { text?: string };

const FIELDS = ['tree', 'workflow', 'mode', 'status', 'requester'] as const;

/** Every field the filter sets must equal the summary's; `text` matches the request or the run id, case-insensitive. */
export function runMatches(s: RunSummary, filter: RunFilter): boolean {
  for (const f of FIELDS) if (filter[f] !== undefined && filter[f] !== s[f]) return false;
  const text = filter.text?.trim().toLowerCase();
  return !text || s.request.toLowerCase().includes(text) || s.id.toLowerCase().includes(text);
}

export interface RunTotals {
  runs: number;
  costUsd: number;
  openGates: number;
  byStatus: Record<RunState['status'], number>;
  byTree: { tree: string; runs: number; costUsd: number }[];
}

/** Totals over the runs given, so they follow whatever filter chose them. `byTree` is sorted by tree name. */
export function runTotals(runs: RunSummary[]): RunTotals {
  const byStatus: Record<RunState['status'], number> = { running: 0, waiting: 0, completed: 0, stopped: 0 };
  const trees = new Map<string, { tree: string; runs: number; costUsd: number }>();
  let costUsd = 0;
  let openGates = 0;
  for (const r of runs) {
    byStatus[r.status]++;
    costUsd += r.costUsd;
    openGates += r.openGates;
    const t = trees.get(r.tree) ?? { tree: r.tree, runs: 0, costUsd: 0 };
    t.runs++;
    t.costUsd += r.costUsd;
    trees.set(r.tree, t);
  }
  const byTree = [...trees.values()].sort((a, b) => (a.tree < b.tree ? -1 : a.tree > b.tree ? 1 : 0));
  return { runs: runs.length, costUsd, openGates, byStatus, byTree };
}
