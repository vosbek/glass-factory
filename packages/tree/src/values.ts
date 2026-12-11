// Tolerant readers for tree data. Tree files are read before (and regardless of) validation, so a field of the
// wrong type is treated as absent rather than trusted or thrown on.
// @anchor support: tolerant readers for tree values that may not have passed validation

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
/** `v` if it is a mapping, else an empty one. */
export const obj = (v: unknown): Obj => (isObj(v) ? v : {});
/** `v` if it is a list, else an empty one. */
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** A non-blank string. */
export const str = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
/** Own keys only: a name like "constructor" must never resolve through the prototype. */
export const has = (o: unknown, k: string): boolean => isObj(o) && Object.hasOwn(o, k);
