// The engine's dependencies for a local run: the scripted harness, the file run store and ledger under the state
// directory, and the engine's own JSONL sink at <state-dir>/runs/<id>/events.jsonl. `gf run`, `gf answer` and
// `gf resume` build them here, and so does the surface's local launcher, so both write runs the same way. A script's
// file steps publish run files to <state-dir>/runs/<id>/files/ (D-31).
// @anchor support: the engine dependencies of a local scripted run, shared by gf run and the surface's local launcher
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tree } from '@glass-factory/tree';
import { FileLedgerStore, FileRunStore, JsonlSink, Ledger, limitsFor, LocalRunFileStore, ScriptedHarness } from '@glass-factory/runtime';
import type { EngineDeps, EventSink, LedgerPort, LedgerScope, Limits, Script } from '@glass-factory/runtime';
import { parse } from 'yaml';
import { treeCommitOf, git } from './tree-pin.ts';

export { newRunId, RUN_ID } from './run-id.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The engine asks for the run id first (startRun), then for session ids. */
function idSource(first?: string): () => string {
  let pending = first;
  return () => {
    if (pending !== undefined) {
      const id = pending;
      pending = undefined;
      return id;
    }
    return `s-${randomBytes(4).toString('hex')}`;
  };
}

function gitHead(dir: string): string | null {
  const out = git(dir, 'rev-parse', 'HEAD')?.trim() ?? '';
  return /^[0-9a-f]{40}$/.test(out) ? out : null;
}

function specCommit(): string {
  const doc: unknown = parse(readFileSync(path.join(ROOT, 'vendor', 'open-factory-spec', 'PINNED.yaml'), 'utf8'));
  const c = typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>).commit : undefined;
  return typeof c === 'string' ? c : 'unknown';
}

/** `<state-dir>/runs/<id>/meta.json`: where a local run's tree and script are kept, so `gf answer` and `gf resume` find them. */
export interface RunMeta {
  /** Absolute tree directory: `gf answer` finds the tree again from it. */
  tree: string;
  script: string;
}

export const metaPath = (stateDir: string, id: string): string => path.join(stateDir, 'runs', id, 'meta.json');

/** The tail of the operations on each ledger file in this process, by resolved path. */
const ledgerTails = new Map<string, Promise<unknown>>();

/**
 * A `Ledger` over `<stateDir>/ledger.json` whose operations wait for every operation on that file in this process that
 * started before them, whichever run (and so whichever `Ledger`, with its tree's limits) made it. A `Ledger` serialises
 * only its own operations, and the surface drives several runs at once in one process, each with its own; without
 * this, two load-modify-saves interleave and one overwrites the other. Across processes the store's compare-and-set
 * still stands.
 */
function sharedLedger(stateDir: string, limits: Limits): LedgerPort {
  const file = path.resolve(stateDir, 'ledger.json');
  const ledger = new Ledger(new FileLedgerStore(file), limits, () => new Date());
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = (ledgerTails.get(file) ?? Promise.resolve()).then(fn);
    const tail = next.catch(() => undefined);
    ledgerTails.set(file, tail);
    // The last operation to finish drops the entry, so the map holds only files with operations in flight.
    void tail.then(() => {
      if (ledgerTails.get(file) === tail) ledgerTails.delete(file);
    });
    return next;
  };
  return {
    reserve: (run: string, usd: number) => serial(() => ledger.reserve(run, usd)),
    settle: (run: string, reservedUsd: number, actualUsd: number) => serial(() => ledger.settle(run, reservedUsd, actualUsd)),
    turn: (session: string, maxTurns?: number) => serial(() => ledger.turn(session, maxTurns)),
    settleStale: (run: string) => serial(() => ledger.settleStale(run)),
    snapshot: (scope?: LedgerScope) => serial(() => ledger.snapshot(scope)),
  };
}

export interface LocalDepsOptions {
  /** Sinks besides the run's events.jsonl (gf run prints each event). Default: none. */
  sinks?: EventSink[];
  /** Told each warning of `limitsFor` (an x-glass-factory limit it could not use). Default: dropped. */
  warn?: (warning: string) => void;
}

/**
 * The engine's dependencies for run `runId` of `tree` (read from `treeDir`) driven by `script`, with its state under
 * `stateDir`. `id`, when given, is the id the engine's first `newId` call returns (startRun asks for the run id first).
 * The tree commit is computed from `treeDir` now, so a tree changed since the run started is refused by the engine
 * (run.tree-changed).
 */
export function depsFor(tree: Tree, treeDir: string, script: Script, stateDir: string, id: string | undefined, runId: string, opts: LocalDepsOptions = {}): EngineDeps {
  const { limits, warnings } = limitsFor(tree);
  for (const w of warnings) opts.warn?.(w);
  return {
    tree,
    treeCommit: treeCommitOf(treeDir),
    runtimeCommit: gitHead(ROOT) ?? 'local',
    specCommit: specCommit(),
    // A script's file steps publish to <stateDir>/runs/<id>/files/ (D-31).
    harness: (host, ctx) => new ScriptedHarness(script, host, { tree: tree.name, run: ctx.run, store: new LocalRunFileStore(stateDir), emit: ctx.emit }),
    store: new FileRunStore(path.join(stateDir, 'runs')),
    ledger: sharedLedger(stateDir, limits),
    limits,
    sinks: [new JsonlSink(path.join(stateDir, 'runs', runId, 'events.jsonl')), ...(opts.sinks ?? [])],
    clock: () => new Date(),
    newId: idSource(id),
  };
}
