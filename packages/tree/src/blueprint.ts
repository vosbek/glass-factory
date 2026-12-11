// Walking a blueprint (SPEC.md §5.3): every scope and every stage, at any depth, and the edges between them.
// @anchor support: walks a blueprint's scopes, stages and edges for the cross-file rules and the runtime
import { arr, obj } from './values.ts';
import type { Obj } from './values.ts';

/** A scope: the root blueprint or a nested scope. `chain` = workers staffing this scope and every scope around it. */
export interface Scope {
  path: string;
  node: Obj;
  worker: unknown;
  depth: number;
  chain: unknown[];
  /** Names of the stages directly in this scope. */
  names: Set<string>;
}

/** A stage, with the scope it sits in. */
export interface Stage {
  name: string;
  stage: Obj;
  path: string;
  scope: Scope;
}

/** A stage with a `start` or `stages` is (meant to be) a nested scope. */
export const hasNested = (s: Obj): boolean => s.start !== undefined || s.stages !== undefined;

export function walkBlueprint(bp: Obj): { scopes: Scope[]; stages: Stage[] } {
  const scopes: Scope[] = [];
  const stages: Stage[] = [];
  (function visit(node: Obj, worker: unknown, p: string, chain: unknown[], depth: number) {
    const scope: Scope = { path: p, node, worker, depth, chain, names: new Set(Object.keys(obj(node.stages))) };
    scopes.push(scope);
    for (const [name, raw] of Object.entries(obj(node.stages))) {
      const stage = obj(raw);
      const sp = `${p}.stages.${name}`;
      stages.push({ name, stage, path: sp, scope });
      if (hasNested(stage)) visit(stage, stage.worker, sp, [...chain, stage.worker], depth + 1);
    }
  })(bp, bp.worker, 'blueprint', [bp.worker], 0);
  return { scopes, stages };
}

/** Edge targets of a `to`: a name, or a list of `{stage, when}`. Each carries the path it was read from. */
export const targets = (to: unknown, base: string): Array<{ name: string; path: string }> =>
  typeof to === 'string'
    ? [{ name: to, path: base }]
    : arr(to)
        .map((e, i) => ({ name: obj(e).stage, path: `${base}[${i}]` }))
        .filter((t): t is { name: string; path: string } => typeof t.name === 'string');

/** Whether following `to` edges from the scope's `start` reaches `end`. */
export function endReachable(scope: Scope): boolean {
  const seen = new Set<string>();
  const queue = targets(obj(scope.node.start).to, '').map((t) => t.name);
  while (queue.length) {
    const name = queue.shift()!;
    if (name === 'end') return true;
    if (seen.has(name) || !scope.names.has(name)) continue;
    seen.add(name);
    queue.push(...targets(obj(obj(scope.node.stages)[name]).to, '').map((t) => t.name));
  }
  return false;
}
