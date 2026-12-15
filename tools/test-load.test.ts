// `vitest list` (which tools/conformance/statements.test.ts runs) crashes when a test file writes to the console while
// it is collected. So no test file calls console at its top level: a notice goes inside a test.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'dist', 'fixtures', 'cdk.out', '.git']);

function testFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) testFiles(p, out);
    else if (e.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

/** Lines at the top level (no indent) that call console, alone or after an `if` / `else`. */
export const topLevelConsole = (source: string): string[] =>
  source.split('\n').filter((l) => /^(?:(?:if|else)\b[^\n]*)?console\.\w+\(/.test(l));

describe('test files at load', () => {
  it('finds a top-level console call, and leaves an indented one alone', () => {
    expect(topLevelConsole("console.warn('x');\nif (a) console.log(1);\nelse if (b) console.error(2);")).toHaveLength(3);
    expect(topLevelConsole("  it('x', () => {\n    if (a) console.warn('x');\n  });\n// console.warn in a comment")).toEqual([]);
  });

  it('no test file calls console at its top level', () => {
    const files = ['packages', 'tools', 'infra'].flatMap((d) => testFiles(path.join(ROOT, d)));
    expect(files.length).toBeGreaterThan(50);
    const found = files.flatMap((f) => topLevelConsole(readFileSync(f, 'utf8')).map((l) => `${path.relative(ROOT, f)}: ${l.trim()}`));
    expect(found).toEqual([]);
  });
});
