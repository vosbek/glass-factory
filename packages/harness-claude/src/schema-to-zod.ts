// The runtime tools' JSON Schemas as Zod shapes: the Agent SDK's in-process `tool()` takes a Zod raw shape only.
// It covers the subset `ToolDef.inputSchema` uses and refuses everything else, so no schema is silently loosened.
// @anchor support: converts the runtime tools' JSON Schema subset to the Zod shapes the Agent SDK's in-process tools take
import { z } from 'zod';
import type { ZodRawShape, ZodType } from 'zod';

type Json = Record<string, unknown>;

/** The keywords each kind of schema may carry; any other keyword is `schema.unsupported`. */
const COMMON = ['type', 'description'];
const ALLOWED: Record<string, string[]> = {
  object: [...COMMON, 'properties', 'required', 'additionalProperties'],
  string: [...COMMON, 'minLength', 'maxLength'],
  number: [...COMMON, 'minimum', 'maximum'],
  integer: [...COMMON, 'minimum', 'maximum'],
  boolean: COMMON,
  array: [...COMMON, 'items', 'minItems', 'maxItems'],
  enum: ['enum', 'type', 'description'],
};

const unsupported = (at: string, why: string): Error => new Error(`schema.unsupported: ${at}: ${why}`);
const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (s: Json, k: string, at: string): number | undefined => {
  if (s[k] === undefined) return undefined;
  if (typeof s[k] !== 'number') throw unsupported(at, `${k} must be a number`);
  return s[k];
};

function kindOf(s: Json, at: string): string {
  if (s.enum !== undefined) return 'enum';
  if (typeof s.type !== 'string') throw unsupported(at, s.type === undefined ? 'no type' : 'a type list');
  if (!Object.hasOwn(ALLOWED, s.type) || s.type === 'enum') throw unsupported(at, `type "${s.type}"`);
  return s.type;
}

function convert(s: unknown, at: string): ZodType {
  if (!isObj(s)) throw unsupported(at, 'not a schema object');
  const kind = kindOf(s, at);
  const extra = Object.keys(s).filter((k) => !ALLOWED[kind]!.includes(k));
  if (extra.length > 0) throw unsupported(at, `keyword ${extra.join(', ')}`);
  let out: ZodType;
  switch (kind) {
    case 'enum': {
      const values = s.enum;
      if (!Array.isArray(values) || values.length === 0 || !values.every((v) => typeof v === 'string')) throw unsupported(at, 'enum must list strings');
      if (s.type !== undefined && s.type !== 'string') throw unsupported(at, 'an enum of strings must have type string');
      out = z.enum(values as [string, ...string[]]);
      break;
    }
    case 'string': {
      let t = z.string();
      const min = num(s, 'minLength', at);
      const max = num(s, 'maxLength', at);
      if (min !== undefined) t = t.min(min);
      if (max !== undefined) t = t.max(max);
      out = t;
      break;
    }
    case 'number':
    case 'integer': {
      let t = kind === 'integer' ? z.number().int() : z.number();
      const min = num(s, 'minimum', at);
      const max = num(s, 'maximum', at);
      if (min !== undefined) t = t.min(min);
      if (max !== undefined) t = t.max(max);
      out = t;
      break;
    }
    case 'boolean':
      out = z.boolean();
      break;
    case 'array': {
      let t = z.array(convert(s.items, `${at}.items`));
      const min = num(s, 'minItems', at);
      const max = num(s, 'maxItems', at);
      if (min !== undefined) t = t.min(min);
      if (max !== undefined) t = t.max(max);
      out = t;
      break;
    }
    default: {
      const obj = z.object(shapeOf(s, at));
      out = s.additionalProperties === false ? obj.strict() : obj;
    }
  }
  return typeof s.description === 'string' ? out.describe(s.description) : out;
}

function shapeOf(s: Json, at: string): ZodRawShape {
  if (!isObj(s.properties)) throw unsupported(at, 'an object needs properties');
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') throw unsupported(at, 'additionalProperties must be a boolean');
  const required = s.required ?? [];
  if (!Array.isArray(required) || !required.every((r) => typeof r === 'string')) throw unsupported(at, 'required must list names');
  const missing = required.filter((r) => !Object.hasOwn(s.properties as Json, r));
  if (missing.length > 0) throw unsupported(at, `required names no property: ${missing.join(', ')}`);
  const shape: Record<string, ZodType> = {};
  for (const [k, p] of Object.entries(s.properties)) {
    const t = convert(p, `${at}.${k}`);
    shape[k] = required.includes(k) ? t : t.optional();
  }
  return shape;
}

/**
 * The Zod raw shape of a tool's input schema: an object with properties, whose fields are strings, numbers, integers,
 * booleans, string enums, objects or arrays of those, each required or optional and described. Anything else throws
 * `schema.unsupported`. A top-level `additionalProperties: false` cannot be carried by a raw shape (the SDK wraps it);
 * the runtime checks a tool's arguments again on its side.
 */
export function jsonSchemaToZod(schema: object): ZodRawShape {
  const s = schema as Json;
  if (!isObj(s) || s.type !== 'object') throw unsupported('$', 'the top level must be an object schema');
  const extra = Object.keys(s).filter((k) => !ALLOWED.object!.includes(k));
  if (extra.length > 0) throw unsupported('$', `keyword ${extra.join(', ')}`);
  return shapeOf(s, '$');
}
