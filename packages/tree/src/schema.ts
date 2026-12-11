// Validate every file of a Tree against the vendored OFS v0.1 JSON Schemas (SPEC.md §3).
// A file that already has a 'parse' finding is skipped: its meta is {} and would only add noise.
// A 'tree.symlink' warning does not skip validation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020Module from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';
import type { Finding, Tree } from './types.ts';

/** Walk up from this module to the repo root and return `vendor/open-factory-spec/schemas`. */
function defaultSchemaDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, 'vendor', 'open-factory-spec', 'schemas');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('vendor/open-factory-spec/schemas not found above ' + path.dirname(fileURLToPath(import.meta.url)));
    dir = parent;
  }
}

type Validator = (data: unknown) => boolean;
interface Compiled {
  get(schema: string): { validate: Validator; errors: () => ErrorObject[] };
}

// CJS default interop: under NodeNext the module namespace is typed as the CJS exports object.
const Ajv2020 = ((Ajv2020Module as unknown as { default?: unknown }).default ?? Ajv2020Module) as typeof Ajv2020Module.default;

const cache = new Map<string, Compiled>();

function compiled(schemaDir: string): Compiled {
  const key = path.resolve(schemaDir);
  const hit = cache.get(key);
  if (hit) return hit;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const f of fs.readdirSync(key).filter((n) => n.endsWith('.json')).sort()) {
    // Schemas cross-reference by relative name ("common.schema.json#/..."), so register by file name.
    ajv.addSchema(JSON.parse(fs.readFileSync(path.join(key, f), 'utf8')), f);
  }
  const c: Compiled = {
    get(schema) {
      const v = ajv.getSchema(`${schema}.schema.json`);
      if (!v) throw new Error(`schema ${schema}.schema.json not found in ${key}`);
      return { validate: (d) => v(d) as boolean, errors: () => v.errors ?? [] };
    },
  };
  cache.set(key, c);
  return c;
}

const unesc = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');
const fieldOf = (instancePath: string, fallback: string) => unesc(instancePath.split('/').filter(Boolean).pop() ?? '') || fallback;
const list = (v: unknown[]) => {
  const rest = v.filter((x) => x !== null).map((x) => String(x)).join(', ');
  return v.includes(null) ? `${rest}, or null` : rest;
};
const where = (p: string) => (p === '' ? '/' : p);

/** Plain-English message from one Ajv error. */
function describe(e: ErrorObject, label: string): string {
  const field = fieldOf(e.instancePath, label);
  const at = where(e.instancePath);
  const p = e.params as Record<string, any>;
  switch (e.keyword) {
    case 'enum': return `${field} must be one of: ${list(p.allowedValues)}`;
    case 'const': return `${field} must be ${JSON.stringify(p.allowedValue)}`;
    case 'additionalProperties': return `unknown field "${p.additionalProperty}" at ${at}`;
    case 'unevaluatedProperties': return `unknown field "${p.unevaluatedProperty}" at ${at}`;
    case 'required': return `"${p.missingProperty}" is required at ${at}`;
    case 'type': return `${field} must be of type ${([] as string[]).concat(p.type).join(' or ')}`;
    case 'minLength': return `${field} must not be shorter than ${p.limit} characters`;
    case 'minItems': return `${field} must have at least ${p.limit} items`;
    case 'pattern': return `${field} must match the pattern ${p.pattern}`;
    default: return `${field} ${e.message}`;
  }
}

/** True when path q is p itself or below it ('' is the root, the ancestor of every path). */
const isWithin = (q: string, p: string) => q === p || q.startsWith(p === '' ? '/' : `${p}/`);

/** Drop the generic wrapper errors when a more specific error sits at the same or a deeper path. */
export function pruneErrors(errors: ErrorObject[]): ErrorObject[] {
  const generic = new Set(['oneOf', 'anyOf', 'if', 'allOf', 'not']);
  return errors.filter((e) => !generic.has(e.keyword) || !errors.some((o) => o !== e && !generic.has(o.keyword) && isWithin(o.instancePath, e.instancePath)));
}

interface Job { file: string; schema: string; data: unknown }

/** Every (file, schema, instance) the tree holds, in a stable order. */
function jobs(tree: Tree): Job[] {
  const out: Job[] = [{ file: 'factory.yaml', schema: 'factory', data: tree.factory }];
  for (const w of Object.values(tree.workers)) out.push({ file: `${w.dir}/worker.md`, schema: 'worker', data: w.meta });
  for (const [n, a] of Object.entries(tree.automations)) out.push({ file: `automations/${n}/automation.md`, schema: 'automation', data: a.meta });
  for (const [n, r] of Object.entries(tree.runners)) out.push({ file: `runners/${n}.yaml`, schema: 'runner', data: r });
  for (const [n, s] of Object.entries(tree.scorers)) out.push({ file: `scorers/${n}/scorer.md`, schema: 'scorer', data: s.meta });
  for (const [n, b] of Object.entries(tree.benchmarks)) {
    out.push({ file: `benchmarks/${n}/suite.yaml`, schema: 'benchmark-suite', data: b.suite });
    for (const [t, d] of Object.entries(b.tasks)) out.push({ file: `benchmarks/${n}/tasks/${t}.yaml`, schema: 'benchmark-task', data: d });
  }
  for (const [n, w] of Object.entries(tree.webhooks)) out.push({ file: `webhooks/${n}.yaml`, schema: 'webhook', data: w });
  return out;
}

/** Validate every tree file; `schemaDir` defaults to the vendored v0.1 schemas. */
export function validateSchemas(tree: Tree, schemaDir: string = defaultSchemaDir()): Finding[] {
  const skip = new Set(tree.parseErrors.filter((f) => f.rule === 'parse').map((f) => f.file));
  const c = compiled(schemaDir);
  const findings: Finding[] = [];
  for (const j of jobs(tree)) {
    if (skip.has(j.file)) continue;
    const v = c.get(j.schema);
    if (v.validate(j.data)) continue;
    for (const e of pruneErrors(v.errors())) {
      findings.push({ rule: 'schema', file: j.file, path: e.instancePath, message: describe(e, 'the file'), spec: `schemas/${j.schema}.schema.json`, level: 'error' });
    }
  }
  return findings;
}
