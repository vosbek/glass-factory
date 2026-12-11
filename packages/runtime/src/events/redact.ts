const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
export const REDACTED = '[redacted]';

/** Replace secrets (length >= 4) and email addresses in every string value, deeply. Keys are left alone. */
export function redact(value: unknown, secrets: string[]): { value: unknown; count: number } {
  const usable = [...new Set(secrets.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
  let count = 0;
  const str = (s: string): string => {
    let out = s;
    for (const secret of usable) {
      const parts = out.split(secret);
      if (parts.length > 1) {
        count += parts.length - 1;
        out = parts.join(REDACTED);
      }
    }
    return out.replace(EMAIL, () => {
      count += 1;
      return REDACTED;
    });
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return str(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x);
      return o;
    }
    return v;
  };
  const result = walk(value);
  return { value: result, count };
}
