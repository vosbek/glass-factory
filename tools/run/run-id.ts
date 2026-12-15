// Local run ids: what `gf run` mints, and the one pattern every reader of a run id checks against, so the two cannot
// drift (ruling T6-1).
// @anchor support: the local run id format, minted by gf run and checked by the surface's references
import { randomBytes } from 'node:crypto';

/** `r-` + UTC `YYYYMMDDHHmmss` + `-` + 4 lowercase hex: exactly what `newRunId` mints. */
export const RUN_ID = /^r-\d{14}-[0-9a-f]{4}$/;

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
/** `r-` + UTC `YYYYMMDDHHmmss` + `-` + 4 random hex. */
export function newRunId(now: Date = new Date()): string {
  const t = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `r-${t}-${randomBytes(2).toString('hex')}`;
}
