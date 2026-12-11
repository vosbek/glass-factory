// Everything a worker session is given. The run engine starts each session from one of these;
// a harness maps it onto its own runtime. Settings come from resolveWorker (SPEC.md §4); this file adds none.
import { DEFAULT_HARNESS, resolveWorker } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { skillsFor } from './skills.ts';
import type { SkillRef } from './skills.ts';

export interface SessionSpec {
  worker: string;
  /** The worker.md body, exactly. */
  systemPrompt: string;
  /**
   * `model` is "" when nothing resolved it, which is indistinguishable from an explicit "harness default" ("").
   * To tell them apart check `sources['harness.model'] === 'default'`.
   */
  harness: { type: string; model: string; reasoningLevel: string | null; auth: unknown };
  runner: string | null;
  networkPolicy: Record<string, unknown> | null;
  /** Secret names only, never values. */
  secrets: string[];
  mcpServers: Record<string, unknown>;
  skills: SkillRef[];
  requiredRepos: unknown[];
  /** Setting -> the level it came from, as resolveWorker reports it. */
  sources: Record<string, string>;
}

export function sessionSpecFor(tree: Tree, worker: string, automation?: string): SessionSpec {
  const r = resolveWorker(tree, worker, automation ?? null); // throws on unknown worker / automation
  const np = r.networkPolicy;
  return {
    worker,
    systemPrompt: tree.workers[worker]!.body,
    harness: {
      type: r.harness.type ?? DEFAULT_HARNESS,
      model: r.harness.model ?? '',
      reasoningLevel: r.harness.reasoningLevel,
      auth: structuredClone(r.harness.auth),
    },
    runner: r.runner,
    networkPolicy: np !== null && typeof np === 'object' && !Array.isArray(np) ? (structuredClone(np) as Record<string, unknown>) : null,
    secrets: r.secrets,
    mcpServers: structuredClone(r.mcpServers),
    skills: skillsFor(tree, worker),
    requiredRepos: structuredClone(r.requiredRepos),
    sources: r.sources,
  };
}
