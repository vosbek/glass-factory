// One call that answers "is this tree valid?": read findings (parse errors, symlink warnings), then schema
// findings, then cross-file rules.
// @anchor support: checkTree, one call for parse, schema and cross-file findings (its statements name the tree package as carrier)
import { checkCrossFile } from './crossfile.ts';
import { loadTree } from './load.ts';
import { validateSchemas } from './schema.ts';
import type { Finding, Tree } from './types.ts';
import type { Vocabulary } from './vocabulary.ts';

/** Check the tree at `dir`. runtime.* rules run only when `vocabulary` is given. `ok` means no finding at level error. */
export function checkTree(dir: string, vocabulary?: Vocabulary): { tree: Tree; findings: Finding[]; ok: boolean } {
  const tree = loadTree(dir);
  const findings = [...tree.parseErrors, ...validateSchemas(tree), ...checkCrossFile(tree, vocabulary)];
  return { tree, findings, ok: !findings.some((f) => f.level === 'error') };
}
