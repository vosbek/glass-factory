// `gf surface scan-artifacts <dir>`: the check CI runs on the end-to-end suite's failure output before it uploads it.
// The upload is public, so it may hold no join link (an invite token) and no session cookie. Every file is read as
// bytes, decoded as latin1 and as UTF-16LE; an archive or compressed file cannot be read through and is refused. A
// finding names the file and the kind of credential, never the value.
// @anchor support: the scan that keeps join links and session cookies out of the end-to-end failure upload
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ServeIo } from './commands.ts';

const USAGE = 'usage: gf surface scan-artifacts <dir>\n';

/**
 * What a credential looks like in an artifact: an invite token (32 bytes in base64url), or a session cookie with a
 * value (`gf_session_<port>=` or `gf_session=`, then anything but the `<` of `<redacted>`). The cookie's name alone, as
 * a test's own source shows it in a code frame, is not a credential.
 */
const KINDS: readonly [string, RegExp][] = [
  ['join link', /\/join\/[A-Za-z0-9_-]{8,}|%2Fjoin%2F[A-Za-z0-9_-]{8,}/i],
  ['session cookie', /gf_session(?:_\d+)?=[^<;\s"']/],
];
const COMPRESSED = /\.(zip|gz|tgz|br|zst|7z|xz|bz2)$/i;

export interface Finding {
  /** Relative to the scanned directory, with forward slashes. */
  file: string;
  kind: string;
}

function walk(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return names.flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Every credential in the files under `dir`: at most one finding per file. */
export function scanArtifacts(dir: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of walk(dir)) {
    const rel = path.relative(dir, file).split(path.sep).join('/');
    if (COMPRESSED.test(file)) {
      findings.push({ file: rel, kind: 'compressed file' });
      continue;
    }
    const bytes = readFileSync(file);
    const texts = [bytes.toString('latin1'), bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le')];
    const kind = KINDS.find(([, re]) => texts.some((t) => re.test(t)));
    if (kind) findings.push({ file: rel, kind: kind[0] });
  }
  return findings;
}

/** Runs `gf surface scan-artifacts <dir>`: 0 clean, 1 a finding, 2 bad usage. */
export async function scanCommand(args: string[], io: ServeIo = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) }): Promise<number> {
  if (args.length !== 1 || args[0]!.startsWith('-')) {
    io.err(USAGE);
    return 2;
  }
  const findings = scanArtifacts(args[0]!);
  for (const f of findings) io.err(`${f.file}: ${f.kind}\n`);
  io.out(`${findings.length} credential findings\n`);
  return findings.length === 0 ? 0 : 1;
}
