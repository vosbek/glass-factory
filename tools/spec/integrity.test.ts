import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSchemaVersion, readPin, sha256, vendorPath, writePin } from './pin.ts';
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

describe('carried from the Task 2 review', () => {
  const realVendor = join(__dirname, '..', '..', 'vendor', 'open-factory-spec');

  it('checkIntegrity passes against the real vendor dir', () => {
    expect(checkIntegrity(realVendor)).toEqual([]);
  });

  it('catches a same-length byte flip in a vendored file', () => {
    const dir = freshVendor();
    const file = join(dir, 'docs', 'a.md');
    const bytes = readFileSync(file);
    bytes[0] = bytes[0]! ^ 0x01;
    writeFileSync(file, bytes);
    expect(readFileSync(file).length).toBe(readFileSync(join(upstream, 'docs', 'a.md')).length);
    const f = checkIntegrity(dir);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'spec.integrity', file: 'docs/a.md' });
    expect(f[0]!.message).toContain('changed');
  });

  it('writePin computes schemaVersion before deleting the vendor dir: a failure leaves it intact', () => {
    const dir = freshVendor();
    const bad = join(root, 'upstream-no-version');
    mkdirSync(bad);
    writeFileSync(join(bad, 'SPEC.md'), '# Spec without a version statement\n');
    git(bad, 'init', '-q');
    git(bad, 'add', '-A');
    git(bad, 'commit', '-q', '-m', 'no version');
    expect(() => writePin(dir, bad, 'HEAD')).toThrow(/schemaVersion/);
    expect(checkIntegrity(dir)).toEqual([]);
    expect(readPin(dir).commit).toBe(commit);
  });

  it('readPin rejects a duplicate key in PINNED.yaml and names the file', () => {
    const dir = freshVendor();
    appendFileSync(join(dir, 'PINNED.yaml'), 'commit: "0000000000000000000000000000000000000000"\n');
    expect(() => readPin(dir)).toThrow(/PINNED\.yaml.*unique/s);
  });

  it('readPin names the file when a field has the wrong type', () => {
    const dir = freshVendor();
    const text = readFileSync(join(dir, 'PINNED.yaml'), 'utf8').replace(/^schemaVersion: .*$/m, 'schemaVersion: 0.1');
    writeFileSync(join(dir, 'PINNED.yaml'), text);
    expect(() => readPin(dir)).toThrow(/PINNED\.yaml.*schemaVersion/);
  });

  it('a vendored file named like an Object prototype key is still "extra"', () => {
    const dir = freshVendor();
    writeFileSync(join(dir, 'constructor'), 'x');
    writeFileSync(join(dir, 'toString'), 'x');
    const f = checkIntegrity(dir);
    expect(f.map((x) => x.file).sort()).toEqual(['constructor', 'toString']);
    expect(f.every((x) => x.message.includes('extra'))).toBe(true);
  });

  it('a missing PINNED.yaml is a spec.integrity finding, not a throw', () => {
    const dir = freshVendor();
    rmSync(join(dir, 'PINNED.yaml'));
    const f = checkIntegrity(dir);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'spec.integrity', file: 'PINNED.yaml', level: 'error' });
    expect(f[0]!.message).toContain('missing');
  });

  it('a malformed PINNED.yaml is a spec.integrity finding naming the problem', () => {
    const dir = freshVendor();
    writeFileSync(join(dir, 'PINNED.yaml'), 'a: 1\na: 2\n');
    const f = checkIntegrity(dir);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'spec.integrity', file: 'PINNED.yaml' });
    expect(f[0]!.message).toMatch(/PINNED\.yaml/);
  });

  it('vendorPath rejects git paths that would escape the vendor dir', () => {
    const dir = join(root, 'guard');
    for (const bad of ['../x', 'docs/../../x', '/etc/passwd', 'C:/x', 'C:x', 'docs\\..\\..\\x', '', 'a//b', './a']) {
      expect(() => vendorPath(dir, bad), bad).toThrow(/outside|not a safe/);
    }
    expect(vendorPath(dir, 'docs/assets/x.png')).toBe(join(dir, 'docs', 'assets', 'x.png'));
  });
});

describe('parseSchemaVersion', () => {
  const V01 = '- Every Factory tree MUST declare `schemaVersion: "0.1"` in `factory.yaml`.';
  // SPEC.md §1 at upstream cc7327b (v0.2.0), verbatim: it also names the historical "0.1", which is not the statement.
  const V020 = '- Public revisions use [Semantic Versioning](https://semver.org/) starting with `0.2.0`. Every Factory tree that uses this revision MUST declare `schemaVersion: "0.2.0"` in `factory.yaml`. Tools MUST select the schema for the declared version. The historical [v0.1 specification and schemas](https://github.com/warpdotdev/open-factory-spec/tree/a2e08ab586c0c962b19a74cec89781c8bd6f88fa) use `"0.1"` and do not accept `hooks`.';

  it('reads the v0.1 wording', () => {
    expect(parseSchemaVersion(`# Spec\n\n## 1. Versioning\n\n${V01}\n`)).toBe('0.1');
  });

  it('reads the v0.2.0 wording, not the historical "0.1" on the same line', () => {
    expect(parseSchemaVersion(`# Spec\n\n## 1. Versioning\n\n${V020}\n`)).toBe('0.2.0');
  });

  it('throws when there is no statement, including when only the historical mention is left', () => {
    const none = /SPEC\.md has no `schemaVersion: "<version>"` statement/;
    expect(() => parseSchemaVersion('# Spec\n\nNothing about versions here.\n')).toThrow(none);
    expect(() => parseSchemaVersion('The historical v0.1 schemas use `"0.1"` and do not accept `hooks`.\n')).toThrow(none);
    expect(() => parseSchemaVersion('Every Factory tree SHOULD declare `schemaVersion: "0.3"`.\n')).toThrow(none);
  });
});
