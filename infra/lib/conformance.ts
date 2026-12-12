// The runtime's self-description for `GET /conformance` (design §8.2), built at synth time into the runs API's
// environment (`GF_CONFORMANCE`): the pinned spec commit, the runtime commit, the published vocabulary, the D-1
// limits, and each DEVIATIONS.md entry with its status (the function serves the approved ones).
// @anchor support: builds GF_CONFORMANCE, the runtime's self-description, from the checkout at synth time
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import { loadVocabulary } from '@glass-factory/tree';
import { deviationStatuses } from '../../tools/conformance/deviations.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** The commits a build describes: the pinned Open Factory Spec and the runtime's own. */
export interface Commits {
  specCommit: string;
  runtimeCommit: string;
}

/** The commits of this checkout: the spec pin in vendor/open-factory-spec/PINNED.yaml, and git HEAD (`unknown` outside git). */
export function checkoutCommits(): Commits {
  const pinned = /commit:\s*"([0-9a-f]{40})"/.exec(readFileSync(`${REPO}vendor/open-factory-spec/PINNED.yaml`, 'utf8'));
  let runtimeCommit = 'unknown';
  try {
    runtimeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim() || 'unknown';
  } catch {
    // Not a git checkout: the conformance answer says so.
  }
  return { specCommit: pinned?.[1] ?? 'unknown', runtimeCommit };
}

/**
 * `GF_CONFORMANCE`, as runs-api's `parseConformance` reads it. Only approved entries are listed (the function would
 * drop the others anyway), which keeps the variable small: Lambda takes 4 KB for all of a function's variables.
 */
export function conformanceJson(commits: Commits): string {
  const deviations = [...deviationStatuses()].filter(([, status]) => status === 'approved').map(([id, status]) => ({ id, status }));
  return JSON.stringify({ ...commits, vocabulary: loadVocabulary(), limits: DEFAULT_LIMITS, deviations });
}
