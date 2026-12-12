// Skills (S-127): each skill a worker can see is copied into its session's own local plugin,
// `<workdir>/.gf-plugins/<session>/skills/<name>/`, which the session loads with `plugins` (no filesystem setting source
// is read). Claude Code lists each by its description and loads its body on demand, when the task matches.
// @anchor deviation D-28: places a worker's skills in the session's own plugin, where Claude Code loads them on demand by description
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { SkillRef } from '@glass-factory/runtime';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The name of the session's skills plugin (its manifest's `name`): each skill is enabled as `<SKILLS_PLUGIN>:<name>`. */
export const SKILLS_PLUGIN = 'gf-skills';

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

/**
 * Rebuilds `pluginDir` as a local plugin holding exactly these skills: `.claude-plugin/plugin.json` naming it
 * `SKILLS_PLUGIN`, and `skills/<name>/` for each. Whatever was there before (an earlier run's, or an agent's) is removed.
 * Returns the names to enable (`<SKILLS_PLUGIN>:<name>`).
 */
export async function placeSkillsPlugin(skills: SkillRef[], treeDir: string, pluginDir: string): Promise<string[]> {
  await rm(pluginDir, { recursive: true, force: true });
  await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true });
  await writeFile(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: SKILLS_PLUGIN }));
  await mkdir(join(pluginDir, 'skills'), { recursive: true });
  await placeSkills(skills, treeDir, join(pluginDir, 'skills'));
  return skills.map((s) => `${SKILLS_PLUGIN}:${s.name}`);
}
