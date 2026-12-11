// Skills a worker can see (SPEC.md §4 Skills Precedence): factory skills plus the worker's own;
// the worker's wins on a name clash; another worker's skills are never visible.
import type { Skill, Tree } from '@glass-factory/tree';

export interface SkillRef {
  name: string;
  description: string;
  /** Tree-relative path to the skill's SKILL.md. */
  path: string;
  scope: 'factory' | 'worker';
}

const ref = (s: Skill, scope: SkillRef['scope']): SkillRef => ({
  name: s.name,
  description: typeof s.meta.description === 'string' ? s.meta.description : '',
  path: `${s.dir}/SKILL.md`,
  scope,
});

export function skillsFor(tree: Tree, worker: string): SkillRef[] {
  if (!Object.hasOwn(tree.workers, worker)) throw new Error(`unknown worker ${worker}`);
  const out = new Map<string, SkillRef>();
  for (const s of tree.skills) out.set(s.name, ref(s, 'factory'));
  for (const s of tree.workers[worker]!.skills) out.set(s.name, ref(s, 'worker'));
  return [...out.values()];
}
