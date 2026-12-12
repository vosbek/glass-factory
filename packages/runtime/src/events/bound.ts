// Every run event is bounded at the bus, so one large tool call or result cannot exceed what the event pipeline carries
// (an SQS message, a DynamoDB item) and wedge the run's outbox (final review I-5).
// @anchor deviation D-2: bounds every run event at the bus: a long string is cut to a head with a marker that keeps its length and sha256
import { createHash } from 'node:crypto';

/** The most an event may take as JSON, in UTF-8 bytes: well under SQS's 256 KiB message and DynamoDB's 400 KB item. */
export const EVENT_MAX_BYTES = 96 * 1024;
/** The characters a long string keeps at first; halved until the event fits. */
export const EVENT_FIELD_MAX = 16 * 1024;
/** Below this a string is not cut further: the whole payload is replaced by its size and hash. */
const FIELD_MIN = 256;
/** Room for the envelope around the payload (ids, commits, spec). */
const ENVELOPE_ROOM = 8 * 1024;

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** `s` cut to its first `max` characters (never splitting a surrogate pair), with a marker that keeps its length and sha256. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${s.slice(0, end)}… [truncated by the runtime: ${s.length} characters, sha256 ${sha256(s)}]`;
}

function cutAll(v: unknown, max: number): unknown {
  if (typeof v === 'string') return cut(v, max);
  if (Array.isArray(v)) return v.map((x) => cutAll(x, max));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cutAll(x, max)]));
  return v;
}

/**
 * An event payload bounded to fit `EVENT_MAX_BYTES` with its envelope: as it is when it fits; else each string longer
 * than `EVENT_FIELD_MAX` characters is cut (`cut`), halving the length until it fits, and the payload gets
 * `truncated: true`; a payload that still does not fit (thousands of short fields) becomes `{ truncated, rule:
 * 'events.too-large', bytes, sha256 }` of its JSON.
 */
export function boundPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const limit = EVENT_MAX_BYTES - ENVELOPE_ROOM;
  if (bytes(payload) <= limit) return payload;
  for (let max = EVENT_FIELD_MAX; max >= FIELD_MIN; max = Math.floor(max / 2)) {
    const out = { ...(cutAll(payload, max) as Record<string, unknown>), truncated: true };
    if (bytes(out) <= limit) return out;
  }
  const json = JSON.stringify(payload);
  return { truncated: true, rule: 'events.too-large', bytes: Buffer.byteLength(json, 'utf8'), sha256: sha256(json) };
}
