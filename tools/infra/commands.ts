// `gf infra-plan --trees <dirs…> [--json]` prints what a deployment of the trees needs and exits 1 when a tree fails
// validation or the deployment cannot provide some of it; `gf publish-tree --tree <dir> --out <dir>` writes a tree
// snapshot to upload (with `--deployed <file>`, warning when the tree needs a redeploy). Neither makes an AWS call. `gf smoke` (smoke.ts) is the one command that calls a deployment:
// its own signed HTTP API, from the deploy machine.
// @anchor support: the infra-plan, publish-tree and smoke commands over the infra plan, tree snapshots and a deployed API
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseDeployed } from '@glass-factory/aws';
import { defaultCredentials } from '@glass-factory/aws/sigv4';
import { checkTree, loadTree, loadVocabulary } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { register } from '../gf.ts';
import { planInfra, redeployNeeds, withRefusals } from './plan.ts';
import type { InfraPlan } from './plan.ts';
import { publishTree } from './publish.ts';
import { runSmoke } from './smoke.ts';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The plan as text: one section per part, one line per item. */
export function formatPlan(plan: InfraPlan): string {
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    lines.push(`${title} (${items.length})`, ...items.map((i) => `  ${i}`));
  };
  section('runtimes', plan.runtimes.map((r) => {
    const shape = r.shape === null ? 'default shape' : `${r.shape.vcpus} vCPU ${r.shape.memoryGb} GB`;
    const hosts = [r.policy.allowedHosts.length ? `allow ${r.policy.allowedHosts.join(' ')}` : '', r.policy.deniedHosts.length ? `deny ${r.policy.deniedHosts.join(' ')}` : '']
      .filter((s) => s !== '').join('; ');
    return `${r.key}  runner ${r.runner}  ${r.dockerImage} ${r.arch}  ${shape}  ${r.setupCommands.length} setup commands  egress ${r.policy.mode}${hosts ? ` (${hosts})` : ''}  workers ${r.workers.join(', ')}`;
  }));
  section('schedules', plan.schedules.map((s) => `${s.tree}/${s.automation}${s.schedule === null ? '' : ` schedule ${s.schedule}`}  ${s.cron} (${s.timezone})`));
  section('webhooks', plan.webhooks.map((w) => `${w.tree}/${w.name}  ${w.authMode}  secret ${w.secretName}${w.enabled ? '' : '  disabled'}`));
  section('secrets', plan.secrets.map((s) => `${s.tree}/${s.name}`));
  section('models', plan.models);
  section('refusals', plan.refusals.map((r) => `${r.rule} ${r.where}: ${r.message}`));
  return `${lines.join('\n')}\n`;
}

register('infra-plan', async (args) => {
  let values: { trees?: string[]; json?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args, allowPositionals: true, options: { trees: { type: 'string', multiple: true }, json: { type: 'boolean' } } }));
  } catch (e) {
    process.stderr.write(`${message(e)}\n`);
    values = {};
    positionals = [];
  }
  // `--trees a b c`: the first dir is the option's value, the rest arrive as positionals.
  const dirs = [...(values.trees ?? []), ...(values.trees ? positionals : [])];
  if (dirs.length === 0 || (!values.trees && positionals.length > 0)) {
    process.stderr.write('usage: gf infra-plan --trees <dir...> [--json]\n');
    return 2;
  }
  // The deploy check: a tree that fails validation is refused, each error as a refusal.
  const vocabulary = loadVocabulary();
  const trees: Tree[] = [];
  const invalid: InfraPlan['refusals'] = [];
  for (const dir of dirs) {
    try {
      const { tree, findings } = checkTree(dir, vocabulary);
      trees.push(tree);
      for (const f of findings) {
        if (f.level === 'error') invalid.push({ rule: f.rule, where: `${tree.name}/${f.file}`, message: `${f.message}${f.path !== undefined ? ` [${f.path}]` : ''} (the tree fails validation; see gf check-tree)` });
      }
    } catch (e) {
      process.stderr.write(`cannot load tree ${dir}: ${message(e)}\n`);
      return 2;
    }
  }
  const plan = withRefusals(planInfra(trees), invalid);
  process.stdout.write(values.json ? `${JSON.stringify(plan, null, 2)}\n` : formatPlan(plan));
  return plan.refusals.length > 0 ? 1 : 0;
});

register('publish-tree', async (args) => {
  let values: { tree?: string; out?: string; deployed?: string } = {};
  try {
    ({ values } = parseArgs({ args, options: { tree: { type: 'string' }, out: { type: 'string' }, deployed: { type: 'string' } } }));
  } catch (e) {
    process.stderr.write(`${message(e)}\n`);
  }
  if (values.tree === undefined || values.out === undefined) {
    process.stderr.write('usage: gf publish-tree --tree <dir> --out <dir> [--deployed <file>]\n');
    return 2;
  }
  // The deployment's /<prefix>/deployed list, saved by the operator (this tool makes no AWS call): a tree that needs
  // what the deployment lacks is published with a warning to redeploy first (M-2).
  let deployed;
  if (values.deployed !== undefined) {
    try {
      deployed = parseDeployed(readFileSync(values.deployed, 'utf8'));
    } catch (e) {
      process.stderr.write(`cannot read the deployed list ${values.deployed}: ${message(e)}\n`);
      return 2;
    }
  }
  let m;
  try {
    m = publishTree(values.tree, values.out);
  } catch (e) {
    process.stderr.write(`cannot publish ${values.tree}: ${message(e)}\n`);
    return 2;
  }
  process.stdout.write(
    `${m.tree} ${m.treeCommit} ${m.hash} (${m.files.length} files) written to ${values.out}/${m.tree}/${m.treeCommit}/\n`
    + (/^[0-9a-f]{40}$/.test(m.treeCommit) ? '' : 'note: the tree is not committed in git as it is, so its commit names its files\' content\n')
    + 'upload it with: aws s3 sync <out> s3://<trees bucket>/, then set /<prefix>/trees/<tree>/commit to the commit above\n',
  );
  if (deployed !== undefined) {
    const needs = redeployNeeds(planInfra([loadTree(values.tree)]), deployed);
    if (needs.length > 0) {
      process.stderr.write(`warning: tree ${m.tree} needs a redeploy before its runs can start (run.infra-stale):\n${needs.map((n) => `  ${n}\n`).join('')}`);
    }
  }
  return 0;
});

register('smoke', (args) => runSmoke(args, {
  fetch: (url, init) => fetch(url, init),
  credentials: defaultCredentials,
  sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
  now: Date.now,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
}));
