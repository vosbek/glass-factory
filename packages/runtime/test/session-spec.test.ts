import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { sessionSpecFor, skillsFor } from '../src/index.ts';

function tree(factoryExtra = '', autoExtra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'gf-session-'));
  const put = (p: string, c: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  };
  put('factory.yaml', `name: acmecorp\n${factoryExtra}`);
  put('workers/boss/worker.md', '---\nworkerRole: foreman\nsecrets: [TOKEN_A]\nmcpServers:\n  alpha: {url: "https://a.example"}\nrequiredRepos:\n  - {owner: acme, name: base}\n---\nYou are boss.\n\nSecond paragraph.\n');
  put('workers/cook/worker.md', '---\nworkerRole: regular\n---\nYou are cook.\n');
  put('workers/boss/skills/shared/SKILL.md', '---\nname: shared\ndescription: boss version\n---\nboss body\n');
  put('workers/boss/skills/bossonly/SKILL.md', '---\nname: bossonly\ndescription: only boss\n---\nx\n');
  put('skills/shared/SKILL.md', '---\nname: shared\ndescription: factory version\n---\nf\n');
  put('skills/common/SKILL.md', '---\nname: common\n---\nc\n');
  put('automations/nightly/automation.md', `---\nmodel: sonnet-x\n${autoExtra}---\nRun nightly.\n`);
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
    expect(sessionSpecFor(t, 'boss').systemPrompt).toBe('You are boss.\n\nSecond paragraph.\n');
  });
  it('carries resolved secrets names, skills and required repos', () => {
    const s = sessionSpecFor(tree(), 'boss');
    expect(s.worker).toBe('boss');
    expect(s.secrets).toEqual(['TOKEN_A']);
    expect(s.skills).toHaveLength(3);
    expect(s.requiredRepos).toEqual([{ owner: 'acme', name: 'base' }]);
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
  it('networkPolicy is null when none resolves', () => {
    const s = sessionSpecFor(tree(), 'boss');
    expect(s.networkPolicy).toBeNull();
    expect(s.sources.networkPolicy).toBe('default');
  });
  it('automation secrets: [] clears inherited secrets', () => {
    const s = sessionSpecFor(tree('', 'secrets: []\n'), 'boss', 'nightly');
    expect(s.secrets).toEqual([]);
    expect(s.sources.secrets).toBe('automation');
  });
  it('automation mcpServers replaces inherited map', () => {
    const s = sessionSpecFor(tree('', "mcpServers:\n  beta: {url: 'https://b.example'}\n"), 'boss', 'nightly');
    expect(Object.keys(s.mcpServers)).toEqual(['beta']);
    expect(s.sources.mcpServers).toBe('automation');
  });
  it('automation requiredRepos add to the worker\'s', () => {
    const s = sessionSpecFor(tree('', 'requiredRepos:\n  - {owner: acme, name: extra}\n'), 'boss', 'nightly');
    expect(s.requiredRepos).toEqual([{ owner: 'acme', name: 'base' }, { owner: 'acme', name: 'extra' }]);
    expect(s.sources.requiredRepos).toBe('automation');
  });
  it('returned collections are copies; mutating them leaves the tree intact', () => {
    const t = tree();
    const s = sessionSpecFor(t, 'boss');
    (s.mcpServers.alpha as Record<string, unknown>).url = 'x';
    (s.requiredRepos[0] as Record<string, unknown>).name = 'x';
    const again = sessionSpecFor(t, 'boss');
    expect(again.mcpServers.alpha).toEqual({ url: 'https://a.example' });
    expect(again.requiredRepos).toEqual([{ owner: 'acme', name: 'base' }]);
  });
  it('unknown worker throws', () => {
    expect(() => sessionSpecFor(tree(), 'nobody')).toThrow(/unknown worker/);
  });
});
