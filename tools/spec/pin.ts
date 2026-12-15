// @anchor support: vendors the upstream spec files and writes PINNED.yaml
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import YAML from 'yaml';

export interface Pin {
  upstream: string;
  commit: string;
  date: string;
  schemaVersion: string;
  files: Record<string, string>;
}

export const PIN_FILE = 'PINNED.yaml';
export const UPSTREAM_URL = 'https://github.com/warpdotdev/open-factory-spec';
/** The upstream paths vendored: everything else in the upstream repo is left out. */
export const VENDORED = ['SPEC.md', 'LICENSE', 'docs', 'schemas'];

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every file under `dir`, as forward-slash paths relative to it, sorted. */
export function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, rel));
    else out.push(rel);
  }
  return out.sort();
}

export function git(clone: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', clone, ...args], { maxBuffer: 256 * 1024 * 1024 });
}

/**
 * Parse the `schemaVersion: "x"` statement SPEC.md makes about factory.yaml. v0.1 says "Every Factory tree MUST
 * declare"; v0.2.0 says "Every Factory tree that uses this revision MUST declare". Only those two forms match, so
 * the historical "use `"0.1"`" mention in v0.2.0 is never read as the version.
 */
export function parseSchemaVersion(spec: string): string {
  const m = /Every Factory tree (?:that uses this revision )?MUST declare `schemaVersion: "([^"]+)"`/.exec(spec);
  if (!m) throw new Error('SPEC.md has no `schemaVersion: "<version>"` statement');
  return m[1]!;
}

function serialize(pin: Pin): string {
  const q = JSON.stringify; // JSON strings are valid YAML double-quoted scalars
  const lines = [
    `upstream: ${q(pin.upstream)}`,
    `commit: ${q(pin.commit)}`,
    `date: ${q(pin.date)}`,
    `schemaVersion: ${q(pin.schemaVersion)}`,
    'files:',
    ...Object.keys(pin.files).sort().map((k) => `  ${q(k)}: ${q(pin.files[k])}`),
  ];
  return `${lines.join('\n')}\n`;
}

const isMapping = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Parse PINNED.yaml with a YAML parser that rejects duplicate keys. Every error names the file. */
export function readPin(vendorDir: string): Pin {
  const file = join(vendorDir, PIN_FILE);
  let doc: unknown;
  try {
    doc = YAML.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), { uniqueKeys: true });
  } catch (e) {
    throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isMapping(doc)) throw new Error(`${file}: must be a YAML mapping`);
  for (const k of ['upstream', 'commit', 'date', 'schemaVersion']) {
    if (typeof doc[k] !== 'string') throw new Error(`${file}: "${k}" must be a string`);
  }
  if (!isMapping(doc.files)) throw new Error(`${file}: "files" must be a mapping of path to sha256`);
  // A null-prototype table: a vendored file named "constructor" or "toString" is never mistaken for a pinned one.
  const files = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(doc.files)) {
    if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw new Error(`${file}: files["${k}"] must be a sha256 hex string`);
    files[k] = v;
  }
  return { upstream: doc.upstream as string, commit: doc.commit as string, date: doc.date as string, schemaVersion: doc.schemaVersion as string, files };
}

/**
 * The absolute path for a git tree-entry `name` inside `vendorDir`. Throws when the name is empty, absolute,
 * has a drive letter or backslash, or has an empty, `.` or `..` segment: such a path could land outside the dir.
 */
export function vendorPath(vendorDir: string, name: string): string {
  const segments = name.split('/');
  if (name === '' || name.includes('\\') || /^[A-Za-z]:/.test(name) || segments.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`${JSON.stringify(name)} is not a safe vendored path: it could land outside ${vendorDir}`);
  }
  return join(vendorDir, ...segments);
}

/** The vendored files (VENDORED) at commit `sha`, read from git objects: path → bytes, sorted by path. */
export function readUpstreamFiles(upstreamClone: string, sha: string): Map<string, Buffer> {
  const names = git(upstreamClone, ['ls-tree', '-r', '-z', '--name-only', sha, '--', ...VENDORED])
    .toString('utf8').split('\0').filter(Boolean).sort();
  const blobs = new Map<string, Buffer>();
  for (const name of names) {
    vendorPath('.', name); // reject an unsafe path before reading anything
    blobs.set(name, git(upstreamClone, ['cat-file', 'blob', `${sha}:${name}`]));
  }
  return blobs;
}

/** Resolve `ref` in the clone to a full commit sha. */
export function resolveCommit(upstreamClone: string, ref: string): string {
  try {
    return git(upstreamClone, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).toString('utf8').trim();
  } catch {
    throw new Error(`${ref} is not a commit in ${upstreamClone}`);
  }
}

/**
 * Replace the vendored spec with upstream's bytes at `commit`, read from git objects (never a working tree), and
 * record sha256 hashes in PINNED.yaml. Everything that can fail (the commit, the paths, the schemaVersion
 * statement) is checked before the old vendor dir is removed.
 */
export function writePin(vendorDir: string, upstreamClone: string, commit: string): Pin {
  const sha = resolveCommit(upstreamClone, commit);
  const date = git(upstreamClone, ['show', '-s', '--format=%cI', sha]).toString('utf8').trim();
  const blobs = readUpstreamFiles(upstreamClone, sha);
  const spec = blobs.get('SPEC.md');
  if (!spec) throw new Error(`SPEC.md not found at ${sha}`);
  const schemaVersion = parseSchemaVersion(spec.toString('utf8'));
  const dests = new Map([...blobs.keys()].map((name) => [name, vendorPath(vendorDir, name)]));

  rmSync(vendorDir, { recursive: true, force: true });
  const files = Object.create(null) as Record<string, string>;
  for (const [name, bytes] of blobs) {
    const dest = dests.get(name)!;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    files[name] = sha256(bytes);
  }
  const pin: Pin = { upstream: UPSTREAM_URL, commit: sha, date, schemaVersion, files };
  writeFileSync(join(vendorDir, PIN_FILE), serialize(pin));
  return pin;
}
