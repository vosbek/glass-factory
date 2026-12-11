import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding } from '@glass-factory/tree';
import { PIN_FILE, listFiles, readPin, sha256 } from './pin.ts';

export const PIN_SPEC = 'vendor/open-factory-spec/PINNED.yaml';

/** Compare the vendored files against PINNED.yaml. One finding per changed, missing or extra file. */
export function checkIntegrity(vendorDir: string): Finding[] {
  const pin = readPin(vendorDir);
  const finding = (file: string, kind: string): Finding => ({
    rule: 'spec.integrity', file, message: `vendored spec file ${kind}: ${file}`, spec: PIN_SPEC, level: 'error',
  });
  const out: Finding[] = [];
  const present = new Set(listFiles(vendorDir).filter((f) => f !== PIN_FILE));
  for (const [file, hash] of Object.entries(pin.files)) {
    if (!present.has(file)) out.push(finding(file, 'missing'));
    else if (sha256(readFileSync(join(vendorDir, file))) !== hash) out.push(finding(file, 'changed'));
  }
  for (const file of present) if (!(file in pin.files)) out.push(finding(file, 'extra'));
  return out;
}
