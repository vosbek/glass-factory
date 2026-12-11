// @anchor support: registers the spec-integrity, spec-pin and spec-watch commands
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { register } from '../gf.ts';
import { checkIntegrity } from './integrity.ts';
import { writePin } from './pin.ts';
import { runSpecWatch } from './watch.ts';

const VENDOR_DIR = fileURLToPath(new URL('../../vendor/open-factory-spec', import.meta.url));

register('spec-integrity', async () => {
  const findings = checkIntegrity(VENDOR_DIR);
  for (const f of findings) process.stderr.write(`${f.level} ${f.rule} ${f.file}: ${f.message}\n`);
  if (findings.length === 0) process.stdout.write('vendored spec matches PINNED.yaml\n');
  return findings.length === 0 ? 0 : 1;
});

register('spec-pin', async (args) => {
  const { values } = parseArgs({ args, options: { upstream: { type: 'string' }, commit: { type: 'string' } } });
  if (!values.upstream || !values.commit) {
    process.stderr.write('usage: gf spec-pin --upstream <clone> --commit <sha>\n');
    return 2;
  }
  const pin = writePin(VENDOR_DIR, values.upstream, values.commit);
  process.stdout.write(`pinned ${pin.commit} (${Object.keys(pin.files).length} files, schemaVersion ${pin.schemaVersion})\n`);
  return 0;
});

register('spec-watch', (args) => runSpecWatch(args));
