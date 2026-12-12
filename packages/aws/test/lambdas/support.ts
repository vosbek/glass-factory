// Shared parts of the Lambda tests: an invented tree written to a temporary folder, run states, and HTTP API events.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GateRecord, RunState } from '@glass-factory/runtime';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import type { HttpEvent } from '../../src/lambdas/common.ts';

/** The files of `acme-tree` (path to text). */
export const ACME_FILES: Readonly<Record<string, string>> = {
  'factory.yaml': `schemaVersion: "0.1"
name: acme-tree
repositories:
  - owner: example
    name: acme
workerDefaults:
  model: claude-haiku-5-5
blueprint:
  worker: boss
  start:
    to: draft
  stages:
    draft:
      worker: boss
      prompt: Draft the change.
      gates:
        approval:
          prompt: Show the draft.
          outputs: approve or reject
        notes:
          prompt: Any notes on the draft?
          outputs: Notes in plain words.
      to: review
    review:
      worker: builder
      prompt: Review the change.
      gates:
        signoff:
          prompt: Sign off.
          outputs: yes / no
      to: end
`,
  'workers/boss/worker.md': '---\ndescription: Routes the work.\nworkerRole: foreman\n---\nYou are the boss.\n',
  'workers/builder/worker.md': '---\ndescription: Builds things.\nrunner: big\n---\nYou build.\n',
  'runners/big.yaml': 'platform:\n  os: linux\n',
  'runners/gpu.yaml': 'platform:\n  os: linux\n',
  'automations/ship/automation.md': '---\ntriggers:\n  - provider: chat\n    event: command\n    filter:\n      command: ship\n---\nShip the change.\n',
  'automations/build/automation.md':
    '---\ntriggers:\n  - provider: chat\n    event: command\n    filter:\n      command: build\nworker: builder\nrunner: gpu\n---\nBuild it on the big machine.\n',
  // Two automations on one trigger: a mention starts both.
  'automations/audit/automation.md': '---\ntriggers:\n  - provider: chat\n    event: mention\n---\nAudit the change.\n',
  'automations/tally/automation.md': '---\ntriggers:\n  - provider: chat\n    event: mention\n---\nTally the work.\n',
};

/** A tree of these files (path to text), written to a temporary folder and loaded. */
export function writeTree(files: Record<string, string>): Tree {
  const dir = mkdtempSync(join(tmpdir(), 'gf-lambda-tree-'));
  for (const [path, text] of Object.entries(files)) {
    const file = join(dir, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return loadTree(dir);
}

/** The invented tree `acme-tree`: a foreman `boss` (no runner) and `builder` on runner `big`; automation `build` moves it to `gpu`. */
export function acmeTree(): Tree {
  return writeTree(ACME_FILES);
}

/** A run of `acme-tree` waiting on the given open gates. */
export function waitingRun(id: string, open: Array<Pick<GateRecord, 'stage' | 'gate'> & { openedAt?: string }>): RunState {
  return {
    id, tree: 'acme-tree', treeCommit: 'c0ffee', automation: 'ship', mode: null, status: 'waiting',
    scopes: { '': { scope: '', current: 'draft', done: false, dispatched: true } },
    gates: open.map((g) => ({ stage: g.stage, gate: g.gate, status: 'open' as const, openedAt: g.openedAt ?? '2026-12-11T10:00:00.000Z' })),
    sessions: {}, outputs: {}, driver: { worker: 'boss', scope: '' }, inbox: {}, seq: 7, version: 3, startedAt: '2026-12-11T09:00:00.000Z',
  };
}

export const CALLER = 'arn:aws:sts::000000000000:assumed-role/gf-approvers/dana.lee';

/** An HTTP API (payload 2.0) request, signed by `CALLER` through the IAM authorizer unless `caller` is null. */
export function httpEvent(
  routeKey: string,
  o: { path?: Record<string, string>; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown; caller?: string | null } = {},
): HttpEvent {
  const caller = o.caller === undefined ? CALLER : o.caller;
  return {
    routeKey,
    pathParameters: o.path,
    queryStringParameters: o.query,
    headers: o.headers,
    body: o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body),
    isBase64Encoded: false,
    requestContext: caller === null ? {} : { authorizer: { iam: { userArn: caller } } },
  };
}

/** A collecting logger, and every line it got as one string (to prove what was never logged). */
export function logs() {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: (r: Record<string, unknown>) => void lines.push(r), text: () => JSON.stringify(lines) };
}
