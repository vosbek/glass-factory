// Untrusted text (Global Constraints): the app builds its DOM with createElement and textContent only. This test lives
// in test/, so it never finds itself.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const FORBIDDEN = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'window.confirm', 'eval(', 'new Function', 'javascript:'];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

describe('no inner html', () => {
  it('no file under src uses a markup sink, confirm or eval', () => {
    const all = files(SRC);
    expect(all.some((f) => f.endsWith('app.ts'))).toBe(true);
    const hits = all.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      return FORBIDDEN.filter((word) => text.includes(word)).map((word) => `${path.relative(SRC, f)}: ${word}`);
    });
    expect(hits).toEqual([]);
  });

  it('no file under src calls a bare confirm or alert', () => {
    const hits = files(SRC)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => /(^|[^.\w])(confirm|alert)\(/m.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});
