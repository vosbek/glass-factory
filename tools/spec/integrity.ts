// @anchor support: checks the vendored spec against the hashes in PINNED.yaml
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding } from '@glass-factory/tree';
import { PIN_FILE, listFiles, readPin, sha256 } from './pin.ts';
import type { Pin } from './pin.ts';

export const PIN_SPEC = 'vendor/open-factory-spec/PINNED.yaml';

/**
 * Compare the vendored files against PINNED.yaml. One finding per changed, missing or extra file; a missing or
 * unreadable PINNED.yaml is itself one finding.
 */
export function checkIntegrity(vendorDir: string): Finding[] {
  const finding = (file: string, message: string): Finding => ({ rule: 'spec.integrity', file, message, spec: PIN_SPEC, level: 'error' });
  if (!existsSync(join(vendorDir, PIN_FILE))) return [finding(PIN_FILE, `${PIN_FILE} is missing from ${vendorDir}: re-pin with gf spec-pin`)];
  let pin: Pin;
  try {
    pin = readPin(vendorDir);
  } catch (e) {
    return [finding(PIN_FILE, e instanceof Error ? e.message : String(e))];
  }
  const out: Finding[] = [];
  const present = new Set(listFiles(vendorDir).filter((f) => f !== PIN_FILE));
  for (const [file, hash] of Object.entries(pin.files)) {
    if (!present.has(file)) out.push(finding(file, `vendored spec file missing: ${file}`));
    else if (sha256(readFileSync(join(vendorDir, file))) !== hash) out.push(finding(file, `vendored spec file changed: ${file}`));
  }
  for (const file of present) if (!Object.hasOwn(pin.files, file)) out.push(finding(file, `vendored spec file extra: ${file}`));
  return out;
}
