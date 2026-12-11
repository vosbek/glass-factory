// The runtime's published vocabulary: the names SPEC.md leaves to the runtime (harness types, trigger providers,
// events and filter keys, webhook signature schemes, logical model names, x- extension keys). Read from
// conformance/vocabulary.yaml.
// @anchor support: loads conformance/vocabulary.yaml, the names the runtime.* rules check trees against
import fs from 'node:fs';
import YAML from 'yaml';
import { findUp } from './repo.ts';
import { isObj } from './values.ts';

export interface Vocabulary {
  harnessTypes: string[];
  providers: Record<string, { events: string[]; filterKeys: string[] }>;
  signatureSchemes: string[];
  /** Logical model names a tree may use in `model` and `harness.model` (never an ARN or an account number). */
  models: string[];
  /** x- key -> the sub-keys allowed under it. */
  extensions: Record<string, string[]>;
}

/** Load and check a vocabulary file; by default this checkout's conformance/vocabulary.yaml. Throws naming the bad field. */
export function loadVocabulary(file: string = findUp('conformance/vocabulary.yaml')): Vocabulary {
  const fail = (msg: string): never => {
    throw new Error(`${file}: ${msg}`);
  };
  let doc: unknown;
  try {
    doc = YAML.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), { uniqueKeys: true });
  } catch (e) {
    fail((e instanceof Error ? e.message : String(e)).split('\n')[0]!);
  }
  if (!isObj(doc)) return fail('must be a YAML mapping');
  const strings = (v: unknown, field: string): string[] =>
    Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '') ? v : fail(`${field} must be a list of non-empty strings`);
  const mapping = (v: unknown, field: string): Record<string, unknown> => (isObj(v) ? v : fail(`${field} must be a mapping`));

  const providers: Vocabulary['providers'] = {};
  for (const [name, p] of Object.entries(mapping(doc.providers, 'providers'))) {
    const m = mapping(p, `providers.${name}`);
    providers[name] = { events: strings(m.events, `providers.${name}.events`), filterKeys: strings(m.filterKeys, `providers.${name}.filterKeys`) };
  }
  const extensions: Vocabulary['extensions'] = {};
  for (const [key, subKeys] of Object.entries(mapping(doc.extensions, 'extensions'))) {
    if (!key.startsWith('x-')) fail(`extensions key "${key}" must start with x-`);
    extensions[key] = strings(subKeys, `extensions.${key}`);
  }
  return {
    harnessTypes: strings(doc.harnessTypes, 'harnessTypes'),
    providers,
    signatureSchemes: strings(doc.signatureSchemes, 'signatureSchemes'),
    models: strings(doc.models, 'models'),
    extensions,
  };
}
