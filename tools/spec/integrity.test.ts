import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readPin, sha256, writePin } from './pin.ts';
import { checkIntegrity } from './integrity.ts';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' }).trim();

let root: string;
let upstream: string;
let commit: string;
let n = 0;

function freshVendor(): string {
  const dir = join(root, `vendor-${n++}`);
  writePin(dir, upstream, commit);
  return dir;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gf-spec-'));
  upstream = join(root, 'upstream');
  mkdirSync(join(upstream, 'docs', 'assets'), { recursive: true });
  mkdirSync(join(upstream, 'schemas'));
  writeFileSync(join(upstream, 'SPEC.md'), '# Spec\n\n- Every Factory tree MUST declare `schemaVersion: "0.1"` in `factory.yaml`.\n');
  writeFileSync(join(upstream, 'LICENSE'), 'MIT\r\n');
  writeFileSync(join(upstream, 'README.md'), 'not vendored\n');
  writeFileSync(join(upstream, 'docs', 'a.md'), 'doc\n');
  writeFileSync(join(upstream, 'docs', 'assets', 'x.png'), Buffer.from([0x89, 0x50, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]));
  writeFileSync(join(upstream, 'schemas', 'runner.schema.json'), '{}\n');
  git(upstream, 'init', '-q');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'init');
  commit = git(upstream, 'rev-parse', 'HEAD');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('spec pin and integrity', () => {
  it('a fresh pin has no findings and records the pin fields', () => {
    const dir = freshVendor();
    expect(checkIntegrity(dir)).toEqual([]);
    const pin = readPin(dir);
    expect(pin.commit).toBe(commit);
    expect(pin.upstream).toBe('https://github.com/warpdotdev/open-factory-spec');
    expect(pin.date).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Object.keys(pin.files)).toEqual([
      'LICENSE', 'SPEC.md', 'docs/a.md', 'docs/assets/x.png', 'schemas/runner.schema.json',
    ]);
  });

  it('reads schemaVersion from the statement in SPEC.md', () => {
    expect(readPin(freshVendor()).schemaVersion).toBe('0.1');
  });

  it('copies the git blob bytes exactly (binary included) and skips unlisted files', () => {
    const dir = freshVendor();
    for (const f of ['LICENSE', 'docs/assets/x.png']) {
      const blob = execFileSync('git', ['-C', upstream, 'cat-file', 'blob', `${commit}:${f}`]);
      expect(readFileSync(join(dir, f)).equals(blob)).toBe(true);
      expect(readPin(dir).files[f]).toBe(sha256(blob));
    }
    expect(existsSync(join(dir, 'README.md'))).toBe(false);
  });

  it('flags one changed byte as a single "changed" finding', () => {
    const dir = freshVendor();
    appendFileSync(join(dir, 'SPEC.md'), 'x');
    const f = checkIntegrity(dir);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      rule: 'spec.integrity', file: 'SPEC.md', level: 'error', spec: 'vendor/open-factory-spec/PINNED.yaml',
    });
    expect(f[0]!.message).toContain('changed');
  });

  it('flags a deleted file as "missing"', () => {
    const dir = freshVendor();
    rmSync(join(dir, 'schemas', 'runner.schema.json'));
    const f = checkIntegrity(dir);
    expect(f).toHaveLength(1);
    expect(f[0]!.file).toBe('schemas/runner.schema.json');
    expect(f[0]!.message).toContain('missing');
  });

  it('flags an added file as "extra", but not PINNED.yaml', () => {
    const dir = freshVendor();
    writeFileSync(join(dir, 'notes.md'), 'hi');
    const f = checkIntegrity(dir);
    expect(f).toHaveLength(1);
    expect(f[0]!.file).toBe('notes.md');
    expect(f[0]!.message).toContain('extra');
  });

  it('re-pinning replaces stale files', () => {
    const dir = freshVendor();
    writeFileSync(join(dir, 'notes.md'), 'hi');
    writePin(dir, upstream, commit);
    expect(checkIntegrity(dir)).toEqual([]);
    expect(existsSync(join(dir, 'notes.md'))).toBe(false);
  });
});
