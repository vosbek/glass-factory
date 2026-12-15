import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanArtifacts, scanCommand } from './artifact-scan.ts';

// Shaped like the real thing (32 random bytes in base64url), but made up.
const TOKEN = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5';
const dir = (files: Record<string, string | Buffer>): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'gf-scan-'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), body);
  }
  return root;
};
const capture = () => {
  let out = '';
  let err = '';
  return { io: { out: (s: string) => void (out += s), err: (s: string) => void (err += s) }, said: () => out + err };
};

describe('scanArtifacts: the CI failure upload holds no credential', () => {
  it('passes the list output and screenshots of a failed run', () => {
    const root = dir({
      'list.txt': '  1) e2e/surface.spec.ts:177:1 › a member answers a gate\n    Error: opening /join/<redacted> failed\n    at /runs/r-1/12\n',
      'shots/owner.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
    });
    expect(scanArtifacts(root)).toEqual([]);
  });

  it('finds a join link, plain, percent-encoded or in UTF-16, and a session cookie, in any file', () => {
    const root = dir({
      'a.txt': `navigated to "http://127.0.0.1:5000/join/${TOKEN}"`,
      'b.json': JSON.stringify({ url: `http%3A%2F%2F127.0.0.1%2Fjoin%2F${TOKEN}` }),
      'c.log': Buffer.from(`GET /join/${TOKEN}`, 'utf16le'),
      'd/e.txt': 'cookie: gf_session_5000=abc',
    });
    expect(scanArtifacts(root)).toEqual([
      { file: 'a.txt', kind: 'join link' },
      { file: 'b.json', kind: 'join link' },
      { file: 'c.log', kind: 'join link' },
      { file: 'd/e.txt', kind: 'session cookie' },
    ]);
  });

  it('a cookie name in a code frame or a redacted cookie is not a credential; a cookie value is', () => {
    const root = dir({
      'frame.txt': "  > 390 |   expect((await memberContext.cookies()).some((c) => c.name === `gf_session_${port}`)).toBe(true);\n",
      'redacted.txt': 'Cookie: gf_session_5000=<redacted>; Path=/',
      'value.txt': 'set-cookie: gf_session_5000=Zm9vYmFy; HttpOnly',
      'plain.txt': 'Cookie: gf_session=Zm9vYmFy',
    });
    expect(scanArtifacts(root)).toEqual([
      { file: 'plain.txt', kind: 'session cookie' },
      { file: 'value.txt', kind: 'session cookie' },
    ]);
  });

  it('refuses an archive or compressed file, which it cannot read through', () => {
    const root = dir({ 'trace.zip': Buffer.from('PK\x03\x04'), 'report.gz': Buffer.from([0x1f, 0x8b]) });
    expect(scanArtifacts(root).map((f) => f.kind)).toEqual(['compressed file', 'compressed file']);
  });

  it('a missing directory holds nothing', () => {
    expect(scanArtifacts(path.join(tmpdir(), 'gf-scan-missing-dir'))).toEqual([]);
  });
});

describe('gf surface scan-artifacts', () => {
  it('exits 0 when clean, 1 on a finding (naming the file and kind, never the value), 2 on bad usage', async () => {
    const clean = capture();
    expect(await scanCommand([dir({ 'list.txt': 'ok' })], clean.io)).toBe(0);
    const dirty = capture();
    expect(await scanCommand([dir({ 'list.txt': `/join/${TOKEN}` })], dirty.io)).toBe(1);
    expect(dirty.said()).toContain('list.txt: join link');
    expect(dirty.said()).not.toContain(TOKEN);
    const usage = capture();
    expect(await scanCommand([], usage.io)).toBe(2);
    expect(usage.said()).toContain('usage: gf surface scan-artifacts <dir>');
  });
});
