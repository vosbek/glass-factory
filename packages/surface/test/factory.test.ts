import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadTree } from '@glass-factory/tree';
import { annotate, automationsByMode, modeOf, OBJECT_ID, treeFiles, treeHistory, walkthrough } from '../src/index.ts';
import type { GraphLike, TreeFile } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..');
const DEMO = path.join(ROOT, 'examples', 'trees', 'gate-demo');
const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'architecture', 'spec.graph.json'), 'utf8')) as GraphLike;

const temps: string[] = [];
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-surface-factory-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A copy of gate-demo under a temp dir, with `edit` applied to each file's text. */
function copyDemo(edit: (file: string, text: string) => string = (_f, t) => t): string {
  const dir = temp();
  for (const f of loadTree(DEMO).files) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), edit(f, fs.readFileSync(path.join(DEMO, f), 'utf8')));
  }
  return dir;
}

const lineOf = (text: string, pred: (l: string) => boolean, from = 0): number => text.split(/\r?\n/).findIndex((l, i) => i >= from && pred(l)) + 1;

describe('factory model', () => {
  it('annotates factory.yaml keys with spec fields', () => {
    const files = treeFiles(DEMO);
    const factory = files.find((f) => f.path === 'factory.yaml')!;
    expect(factory.kind).toBe('factory');
    const notes = annotate(factory, spec);
    const blueprint = lineOf(factory.text, (l) => l.startsWith('blueprint:'));
    expect(notes).toContainEqual({ line: blueprint, keyPath: 'blueprint', node: 'spec:field:factory#/properties/blueprint', label: 'blueprint' });
    // $defs are followed the way the spec graph names them: a stage, its gate and its edges.
    const byPath = new Map(notes.map((n) => [n.keyPath, n.node]));
    expect(byPath.get('blueprint.worker')).toBe('spec:field:factory#/$defs/blueprint/properties/worker');
    expect(byPath.get('blueprint.stages.draft')).toBe('spec:field:factory#/$defs/blueprintStages/additionalProperties');
    expect(byPath.get('blueprint.stages.draft.gates.approval.prompt')).toBe('spec:field:factory#/$defs/blueprintGate/properties/prompt');
    expect(byPath.get('blueprint.stages.draft.to[0].when')).toBe('spec:field:factory#/$defs/blueprintEdges/oneOf/1/items/properties/when');
    expect(byPath.get('workerDefaults.model')).toBe('spec:field:factory#/properties/workerDefaults/properties/model');
    expect(byPath.get('repositories[0].owner')).toBe('spec:field:factory#/properties/repositories/items/properties/owner');
    // A leading byte-order mark is dropped before parsing, so lines and keys still line up.
    const bom: TreeFile = { path: 'factory.yaml', kind: 'factory', text: '\uFEFFname: case\r\nblueprint:\r\n  worker: foreman\r\n' };
    expect(annotate(bom, spec).map((n) => [n.line, n.keyPath])).toEqual([[1, 'name'], [2, 'blueprint'], [3, 'blueprint.worker']]);
    // Every node is a field of the committed spec graph.
    const fields = new Set(spec.nodes.filter((n) => n.kind === 'field').map((n) => n.id));
    for (const n of notes) expect(fields.has(n.node)).toBe(true);
  });

  it('annotates automation front matter', () => {
    const file = treeFiles(DEMO).find((f) => f.path === 'automations/review/automation.md')!;
    expect(file.kind).toBe('automation');
    const notes = annotate(file, spec);
    const triggers = lineOf(file.text, (l) => l.startsWith('triggers:'));
    expect(notes).toContainEqual({ line: triggers, keyPath: 'triggers', node: 'spec:field:automation#/properties/triggers', label: 'triggers' });
    expect(notes.find((n) => n.keyPath === 'triggers[0].provider')?.node).toBe('spec:field:automation#/$defs/trigger/properties/provider');
    // A key with no field node (filter.command is runtime-defined) is left out, and so is the body.
    expect(notes.some((n) => n.keyPath === 'triggers[0].filter.command')).toBe(false);
    expect(notes.every((n) => n.line > 1 && n.line < lineOf(file.text, (l) => l === '---', 1))).toBe(true);
    // A file without a schema has no annotations.
    const loose: TreeFile = { path: 'notes.md', kind: 'other', text: '---\ntriggers: []\n---\n' };
    expect(annotate(loose, spec)).toEqual([]);
  });

  it('history parses PR numbers', () => {
    const dir = temp();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana Lima', '-c', 'user.email=ana@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'factory.yaml'), 'name: a\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Start the tree');
    fs.writeFileSync(path.join(dir, 'factory.yaml'), 'name: b\n');
    git('commit', '-q', '-am', 'Tighten review gate (#12)', '-m', 'The gate now asks for a reason.\nPaired-by: Kim Moss', '-m', 'Co-authored-by: Sam\n  Ortiz\nSigned-off-by: Ana Lima <ana@example.test>\nReviewed-by : Lee Park\nAcked-by:Jo Dee');
    const h = treeHistory(dir);
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({ subject: 'Tighten review gate (#12)', body: 'The gate now asks for a reason.', pr: 12 });
    // No git author name is read or sent (R-4, owner's Q5): the room shows its own names, never git's.
    expect(Object.keys(h[0]!).sort()).toEqual(['body', 'date', 'pr', 'sha', 'subject']);
    // Nor do the body's trailers, which carry names and emails.
    for (const gone of ['Ana Lima', 'Sam', 'Ortiz', 'ana@example.test', 'Lee Park', 'Jo Dee', 'Kim Moss', 'Co-authored-by', 'Signed-off-by']) expect(JSON.stringify(h)).not.toContain(gone);
    expect(h[0]!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(h[0]!.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(h[1]).toMatchObject({ subject: 'Start the tree', body: '', pr: null });
    // Not a repository: no history, no error.
    expect(treeHistory(temp())).toEqual([]);
  });

  it('history skips a malformed record: a body holding the record separator yields no record with a bad sha', () => {
    const dir = temp();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana Lima', '-c', 'user.email=ana@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'factory.yaml'), 'name: a\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Start the tree');
    fs.writeFileSync(path.join(dir, 'factory.yaml'), 'name: b\n');
    git('commit', '-q', '-am', 'Odd body', '-m', 'before\x1eafter\x1ftext');
    const h = treeHistory(dir);
    expect(h.map((c) => c.subject)).toEqual(['Odd body', 'Start the tree']);
    for (const c of h) expect(c.sha).toMatch(OBJECT_ID);
  });

  it('skips hidden files and folders, which every member could otherwise read', () => {
    const dir = copyDemo();
    fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=not-for-members');
    fs.writeFileSync(path.join(dir, 'workers', 'foreman', '.worker.md.swp'), 'swap');
    fs.mkdirSync(path.join(dir, '.vscode'));
    fs.writeFileSync(path.join(dir, '.vscode', 'settings.json'), '{}');
    const files = treeFiles(dir);
    expect(files.filter((f) => f.path.split('/').some((part) => part.startsWith('.')))).toEqual([]);
    expect(files.some((f) => f.text.includes('not-for-members'))).toBe(false);
    expect(files.find((f) => f.path === 'factory.yaml')?.kind).toBe('factory');
  });

  it('refuses symlinks', () => {
    const dir = copyDemo();
    const outside = temp();
    fs.writeFileSync(path.join(outside, 'secret.md'), 'outside the tree');
    fs.symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]');
    const files = treeFiles(dir);
    expect(files.some((f) => f.path.startsWith('linked'))).toBe(false);
    expect(files.some((f) => f.path.startsWith('.git'))).toBe(false);
    expect(files.some((f) => f.text.includes('outside the tree'))).toBe(false);
    expect(files.map((f) => f.path)).toEqual([...files.map((f) => f.path)].sort());
    expect(files.find((f) => f.path === 'workers/foreman/worker.md')?.kind).toBe('worker');
  });

  it('shows a file too large to read as a note', () => {
    const dir = copyDemo();
    fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(300 * 1024));
    expect(treeFiles(dir).find((f) => f.path === 'big.txt')).toEqual({ path: 'big.txt', kind: 'other', text: '(file too large to show: 300 KB)', tooLarge: 300 });
    // The flag, not the note's text, says a file was too large: a small file holding that text is read as it is.
    fs.writeFileSync(path.join(dir, 'note.txt'), '(file too large to show: 300 KB)');
    expect(treeFiles(dir).find((f) => f.path === 'note.txt')).toEqual({ path: 'note.txt', kind: 'other', text: '(file too large to show: 300 KB)' });
  });

  it('modeOf', () => {
    expect(modeOf('Improve · supervised')).toBe('supervised');
    expect(modeOf('Improve · Dark')).toBe('dark');
    expect(modeOf('Improve · Twilight')).toBe('twilight');
    expect(modeOf('Review')).toBeNull();
    expect(modeOf('Improve · later')).toBeNull();
  });

  it('groups enabled chat-command automations by mode', () => {
    const dir = copyDemo();
    const add = (name: string, meta: string) => {
      fs.mkdirSync(path.join(dir, 'automations', name), { recursive: true });
      fs.writeFileSync(path.join(dir, 'automations', name, 'automation.md'), `---\n${meta}---\nDo it.\n`);
    };
    add('improve', 'displayName: Improve · Dark\ntriggers:\n  - provider: chat\n    event: command\n    filter:\n      command: improve\n');
    add('off', 'displayName: Off · supervised\nenabled: false\ntriggers:\n  - provider: chat\n    event: command\n    filter:\n      command: off\n');
    add('nightly', 'displayName: Nightly · supervised\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      cron: "0 1 * * *"\n');
    const groups = automationsByMode(loadTree(dir));
    expect(groups.dark).toEqual([{ command: 'improve', tree: 'case', automation: 'improve', displayName: 'Improve · Dark', mode: 'dark' }]);
    expect(groups.none).toEqual([{ command: 'review', tree: 'case', automation: 'review', displayName: 'Review', mode: null }]);
    expect(groups.supervised).toEqual([]);
    expect(groups.twilight).toEqual([]);
  });

  it('walkthrough lists stages, gates and routes with their lines', () => {
    const tree = loadTree(DEMO);
    const files = treeFiles(DEMO);
    const text = files.find((f) => f.path === 'factory.yaml')!.text;
    const [w, ...rest] = walkthrough(tree, files);
    expect(rest).toEqual([]);
    expect(w!.trigger).toEqual({ automation: 'review', command: 'review', file: 'automations/review/automation.md' });
    expect(w!.start).toBe('draft');
    expect(w!.stages.map((s) => s.key)).toEqual(['draft', 'ship']);
    const draft = w!.stages[0]!;
    const approval = lineOf(text, (l) => l.trim() === 'approval:');
    expect(draft).toMatchObject({ key: 'draft', label: 'draft', worker: 'foreman', prompt: 'Draft the change.', line: lineOf(text, (l) => l.trim() === 'prompt: Draft the change.') });
    expect(draft.gates).toEqual([{ name: 'approval', prompt: 'Show the draft.', alternatives: ['approve', 'reject'], line: lineOf(text, (l) => l.trim().startsWith('prompt:'), approval) }]);
    expect(draft.to).toEqual([
      { when: 'the approval gate answered approve', to: 'ship', line: lineOf(text, (l) => l.trim() === '- stage: ship') },
      { when: 'the approval gate answered reject', to: 'end', line: lineOf(text, (l) => l.trim() === '- stage: end') },
    ]);
    expect(w!.stages[1]!.to).toEqual([{ when: null, to: 'end', line: lineOf(text, (l) => l.trim() === 'to: end') }]);
  });

  it('walkthrough uses display names but keeps keys', () => {
    const dir = copyDemo((f, t) => (f === 'factory.yaml' ? t.replace('    draft:\n', '    draft:\n      displayName: Write the draft\n      description: A first version for review.\n') : t));
    const [w] = walkthrough(loadTree(dir), treeFiles(dir));
    expect(w!.stages[0]).toMatchObject({ key: 'draft', label: 'Write the draft', description: 'A first version for review.' });
    expect(w!.start).toBe('draft');
    expect(w!.stages[0]!.to[0]!.to).toBe('ship');
  });
});
