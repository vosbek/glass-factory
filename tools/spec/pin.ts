import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface Pin {
  upstream: string;
  commit: string;
  date: string;
  schemaVersion: string;
  files: Record<string, string>;
}

export const PIN_FILE = 'PINNED.yaml';
export const UPSTREAM_URL = 'https://github.com/warpdotdev/open-factory-spec';
const VENDORED = ['SPEC.md', 'LICENSE', 'docs', 'schemas'];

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

function git(clone: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', clone, ...args], { maxBuffer: 256 * 1024 * 1024 });
}

/** Parse the `schemaVersion: "x"` statement SPEC.md makes about factory.yaml. */
export function parseSchemaVersion(spec: string): string {
  const m = /Every Factory tree MUST declare `schemaVersion: "([^"]+)"`/.exec(spec);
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

/** Parse PINNED.yaml. Handles only the shape `serialize` writes. */
export function readPin(vendorDir: string): Pin {
  const text = readFileSync(join(vendorDir, PIN_FILE), 'utf8');
  const top: Record<string, string> = {};
  const files: Record<string, string> = {};
  let inFiles = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const indented = /^\s/.test(line);
    const m = /^\s*("(?:[^"\\]|\\.)*"|[^:\s]+)\s*:\s*(.*)$/.exec(line);
    if (!m) throw new Error(`${PIN_FILE}: cannot parse line: ${line}`);
    const key = m[1]!.startsWith('"') ? (JSON.parse(m[1]!) as string) : m[1]!;
    const raw = m[2]!;
    if (indented) {
      if (!inFiles) throw new Error(`${PIN_FILE}: unexpected indented line: ${line}`);
      files[key] = JSON.parse(raw) as string;
    } else if (key === 'files') {
      inFiles = true;
    } else {
      inFiles = false;
      top[key] = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
    }
  }
  for (const k of ['upstream', 'commit', 'date', 'schemaVersion']) {
    if (top[k] === undefined) throw new Error(`${PIN_FILE}: missing "${k}"`);
  }
  return { upstream: top.upstream!, commit: top.commit!, date: top.date!, schemaVersion: top.schemaVersion!, files };
}

/**
 * Replace the vendored spec with upstream's bytes at `commit`, read from git
 * objects (never a working tree), and record sha256 hashes in PINNED.yaml.
 */
export function writePin(vendorDir: string, upstreamClone: string, commit: string): Pin {
  const sha = git(upstreamClone, ['rev-parse', '--verify', `${commit}^{commit}`]).toString('utf8').trim();
  const date = git(upstreamClone, ['show', '-s', '--format=%cI', sha]).toString('utf8').trim();
  const names = git(upstreamClone, ['ls-tree', '-r', '-z', '--name-only', sha, '--', ...VENDORED])
    .toString('utf8').split('\0').filter(Boolean).sort();
  if (!names.includes('SPEC.md')) throw new Error(`SPEC.md not found at ${sha}`);

  const blobs = new Map<string, Buffer>();
  for (const name of names) blobs.set(name, git(upstreamClone, ['cat-file', 'blob', `${sha}:${name}`]));

  rmSync(vendorDir, { recursive: true, force: true });
  const files: Record<string, string> = {};
  for (const [name, bytes] of blobs) {
    const dest = join(vendorDir, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    files[name] = sha256(bytes);
  }
  const pin: Pin = {
    upstream: UPSTREAM_URL,
    commit: sha,
    date,
    schemaVersion: parseSchemaVersion(blobs.get('SPEC.md')!.toString('utf8')),
    files,
  };
  writeFileSync(join(vendorDir, PIN_FILE), serialize(pin));
  return pin;
}
