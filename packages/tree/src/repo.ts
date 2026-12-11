// Locating files of the glass-factory checkout this module runs from.
// @anchor support: finds files of this checkout, such as the vendored schemas and the published vocabulary
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Walk up from this module to the first directory holding `rel` (a '/' path) and return its absolute path. */
export function findUp(rel: string): string {
  const from = path.dirname(fileURLToPath(import.meta.url));
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, ...rel.split('/'));
    if (fs.existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) throw new Error(`${rel} not found above ${from}`);
  }
}
