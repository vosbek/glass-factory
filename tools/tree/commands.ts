// @anchor support: the check-tree command over the tree package's checks
import { parseArgs } from 'node:util';
import { checkTree, loadVocabulary } from '@glass-factory/tree';
import type { Finding } from '@glass-factory/tree';
import { register } from '../gf.ts';

/** `<level> <rule> <file>[<path>]: <message> (<spec>)` */
export const formatFinding = (f: Finding): string =>
  `${f.level} ${f.rule} ${f.file}${f.path !== undefined ? `[${f.path}]` : ''}: ${f.message} (${f.spec})`;

register('check-tree', async (args) => {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { vocabulary: { type: 'string' } } });
  if (positionals.length === 0) {
    process.stderr.write('usage: gf check-tree [--vocabulary <file>] <dir...>\n');
    return 2;
  }
  const vocabulary = loadVocabulary(values.vocabulary);
  let allOk = true;
  for (const dir of positionals) {
    let findings: Finding[];
    let ok: boolean;
    try {
      ({ findings, ok } = checkTree(dir, vocabulary));
    } catch (e) {
      process.stdout.write(`error tree ${dir}: ${e instanceof Error ? e.message : String(e)}\n`);
      allOk = false;
      continue;
    }
    for (const f of findings) process.stdout.write(`${formatFinding(f)}\n`);
    const errors = findings.filter((f) => f.level === 'error').length;
    process.stdout.write(`${dir}: ${ok ? 'ok' : 'not ok'} (${errors} errors, ${findings.length - errors} warnings)\n`);
    allOk &&= ok;
  }
  return allOk ? 0 : 1;
});
