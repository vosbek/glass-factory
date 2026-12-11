// Skills (S-127): each skill a worker can see is copied into its session's user-level skills directory,
// `<CLAUDE_CONFIG_DIR>/skills/<name>/` (the documented `~/.claude/skills/`, moved by CLAUDE_CONFIG_DIR), where Claude
// Code lists it by its description and loads its body on demand, when the task matches.
// @anchor support: places a worker's skills where Claude Code loads them on demand by description
import { cp } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { SkillRef } from '@glass-factory/runtime';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when `child` is `parent` or inside it. */
const inside = (parent: string, child: string): boolean => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r) && !r.split(sep).includes('..'));
};

/**
 * Copies every skill's directory (the directory of its `SKILL.md`, a tree-relative path) to `<skillsDir>/<name>/`. A name that is not a plain directory name, or a path that is not a `SKILL.md` inside
 * the tree, is refused (`skill.path`).
 */
export async function placeSkills(skills: SkillRef[], treeDir: string, skillsDir: string): Promise<void> {
  const root = resolve(treeDir);
  for (const s of skills) {
    if (!NAME.test(s.name)) throw new Error(`skill.path: skill name "${s.name}" is not a directory name`);
    const file = resolve(root, s.path);
    if (posix.basename(s.path.replaceAll('\\', '/')) !== 'SKILL.md' || isAbsolute(s.path) || !inside(root, file) || dirname(file) === root) {
      throw new Error(`skill.path: skill "${s.name}" has path "${s.path}", which is not a SKILL.md inside the tree`);
    }
    await cp(dirname(file), join(skillsDir, s.name), { recursive: true });
  }
}
