// @anchor deviation D-2: the redaction the leak hook and the event bus apply to tool results and events
// An address starts only where a run of local-part characters starts (the lookbehind): the same matches as without it,
// but a long run with no @ (a minified file, a base64 blob) is scanned once, not once per position (quadratic, I-5).
const EMAIL_SRC = '(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}';
export const REDACTED = '[redacted]';
export const CIRCULAR = '[circular]';

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isPlain = (v: object): boolean => {
  const p = Object.getPrototypeOf(v) as unknown;
  return p === Object.prototype || p === null;
};

/** Non-plain objects (Date, Error, Map, class instances) become plain data through a JSON round-trip. */
function plainify(v: object): unknown {
  try {
    if (v instanceof Error) return JSON.parse(JSON.stringify({ ...v, name: v.name, message: v.message }));
    return JSON.parse(JSON.stringify(v));
  } catch {
    return CIRCULAR;
  }
}

/**
 * Replace secrets (length >= 4) and email addresses (unless `emails: false`) in every string value, deeply. Keys are left alone.
 * One pass per string: a single alternation of the secrets (longest first) and the email pattern, so a later
 * secret cannot match inside an earlier `[redacted]` marker. A revisited ancestor object becomes `[circular]`.
 */
export function redact(value: unknown, secrets: string[], opts: { emails?: boolean } = {}): { value: unknown; count: number } {
  const usable = [...new Set(secrets.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
  const parts = [...usable.map(escapeRe), ...(opts.emails === false ? [] : [EMAIL_SRC])];
  // `(?!)` never matches: with no secret and no email pattern, strings pass through unchanged.
  const re = new RegExp(parts.length > 0 ? parts.join('|') : '(?!)', 'g');
  let count = 0;
  const str = (s: string): string =>
    s.replace(re, () => {
      count += 1;
      return REDACTED;
    });
  const ancestors = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return str(v);
    if (v === null || typeof v !== 'object') return v;
    if (ancestors.has(v)) return CIRCULAR;
    ancestors.add(v);
    try {
      if (Array.isArray(v)) return v.map(walk);
      const src = isPlain(v) ? v : plainify(v);
      if (src === null || typeof src !== 'object') return walk(src);
      if (Array.isArray(src)) return src.map(walk);
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(src)) o[k] = walk(x);
      return o;
    } finally {
      ancestors.delete(v);
    }
  };
  const result = walk(value);
  return { value: result, count };
}
