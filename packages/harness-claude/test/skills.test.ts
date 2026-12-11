import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillRef } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { placeSkills } from '../src/index.ts';

async function treeWithSkills(): Promise<string> {
  const tree = await mkdtemp(join(tmpdir(), 'gf-tree-'));
  await mkdir(join(tree, 'skills', 'release-notes', 'templates'), { recursive: true });
  await writeFile(join(tree, 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: Write release notes.\n---\nSteps.\n');
  await writeFile(join(tree, 'skills', 'release-notes', 'templates', 'note.md'), 'template\n');
  await mkdir(join(tree, 'workers', 'builder', 'skills', 'lint'), { recursive: true });
  await writeFile(join(tree, 'workers', 'builder', 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: Lint the code.\n---\nRun the linter.\n');
  return tree;
}

const refs: SkillRef[] = [
  { name: 'release-notes', description: 'Write release notes.', path: 'skills/release-notes/SKILL.md', scope: 'factory' },
  { name: 'lint', description: 'Lint the code.', path: 'workers/builder/skills/lint/SKILL.md', scope: 'worker' },
];

describe('placeSkills', () => {
  it('skills are placed under .claude/skills', async () => {
    const tree = await treeWithSkills();
    // The user-level skills directory: `<CLAUDE_CONFIG_DIR>/skills`, which is `~/.claude/skills` moved.
    const dir = join(await mkdtemp(join(tmpdir(), 'gf-config-')), 'skills');
    await placeSkills(refs, tree, dir);
    expect(await readFile(join(dir, 'release-notes', 'SKILL.md'), 'utf8')).toContain('description: Write release notes.');
    expect(await readFile(join(dir, 'release-notes', 'templates', 'note.md'), 'utf8')).toBe('template\n');
    expect(await readFile(join(dir, 'lint', 'SKILL.md'), 'utf8')).toContain('Run the linter.');
  });

  it('refuses a skill name or path that would leave its directory', async () => {
    const tree = await treeWithSkills();
    const cwd = await mkdtemp(join(tmpdir(), 'gf-cwd-'));
    await expect(placeSkills([{ ...refs[0]!, name: '../escape' }], tree, cwd)).rejects.toThrow(/^skill\.path/);
    await expect(placeSkills([{ ...refs[0]!, path: '../outside/SKILL.md' }], tree, cwd)).rejects.toThrow(/^skill\.path/);
    await expect(placeSkills([{ ...refs[0]!, path: 'skills/release-notes/README.md' }], tree, cwd)).rejects.toThrow(/^skill\.path/);
  });
});
