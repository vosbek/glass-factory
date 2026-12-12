import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PKG = fileURLToPath(new URL('..', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : []));
}

describe('aws package layering', () => {
  it('the adapters never import the containers package (agent-host builds on aws, not the other way round)', () => {
    const offenders = files(join(PKG, 'src')).filter((f) => /from\s+['"]@glass-factory\/agent-host(?:\/[^'"]*)?['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
    const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('@glass-factory/agent-host');
    const tsconfig = readFileSync(join(PKG, 'tsconfig.json'), 'utf8');
    expect(tsconfig).not.toContain('../agent-host');
  });
});
