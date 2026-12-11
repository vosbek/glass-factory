import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { sessionSpecFor, skillsFor } from '../src/index.ts';

function tree(factoryExtra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'gf-session-'));
  const put = (p: string, c: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  };
  put('factory.yaml', `name: acmecorp\n${factoryExtra}`);
  put('workers/boss/worker.md', '---\nworkerRole: foreman\nsecrets: [TOKEN_A]\n---\nYou are boss.\n\nSecond paragraph.\n');
  put('workers/cook/worker.md', '---\nworkerRole: regular\n---\nYou are cook.\n');
  put('workers/boss/skills/shared/SKILL.md', '---\nname: shared\ndescription: boss version\n---\nboss body\n');
  put('workers/boss/skills/bossonly/SKILL.md', '---\nname: bossonly\ndescription: only boss\n---\nx\n');
  put('skills/shared/SKILL.md', '---\nname: shared\ndescription: factory version\n---\nf\n');
  put('skills/common/SKILL.md', '---\nname: common\n---\nc\n');
  put('automations/nightly/automation.md', '---\nmodel: sonnet-x\n---\nRun nightly.\n');
  return loadTree(dir);
}

describe('skillsFor', () => {
  it('worker skill wins a name clash; factory skills included; paths point at SKILL.md', () => {
    const refs = skillsFor(tree(), 'boss');
    const byName = Object.fromEntries(refs.map((r) => [r.name, r]));
    expect(Object.keys(byName).sort()).toEqual(['bossonly', 'common', 'shared']);
    expect(byName.shared).toMatchObject({ scope: 'worker', description: 'boss version', path: 'workers/boss/skills/shared/SKILL.md' });
    expect(byName.common).toMatchObject({ scope: 'factory', description: '', path: 'skills/common/SKILL.md' });
  });
  it('never shows another worker\'s skills', () => {
    expect(skillsFor(tree(), 'cook').map((r) => r.name).sort()).toEqual(['common', 'shared']);
  });
});

describe('sessionSpecFor', () => {
  it('system prompt is the worker body exactly', () => {
    const t = tree();
    expect(sessionSpecFor(t, 'boss').systemPrompt).toBe(t.workers.boss!.body);
  });
  it('carries resolved secrets names, skills and required repos', () => {
    const s = sessionSpecFor(tree(), 'boss');
    expect(s.worker).toBe('boss');
    expect(s.secrets).toEqual(['TOKEN_A']);
    expect(s.skills).toHaveLength(3);
    expect(s.requiredRepos).toEqual([]);
    expect(s.harness.type).toBe('claude-code');
  });
  it('automation model override reaches the spec', () => {
    const s = sessionSpecFor(tree(), 'boss', 'nightly');
    expect(s.harness.model).toBe('sonnet-x');
    expect(s.sources['harness.model']).toBe('automation');
  });
  it('factory networkPolicy {} reaches the spec as {} with source factory', () => {
    const s = sessionSpecFor(tree('networkPolicy: {}\n'), 'boss');
    expect(s.networkPolicy).toEqual({});
    expect(s.sources.networkPolicy).toBe('factory');
  });
  it('unknown worker throws', () => {
    expect(() => sessionSpecFor(tree(), 'nobody')).toThrow(/unknown worker/);
  });
});
