// The app: the data, models, agents, carrier and API stacks of one deployment (`<prefix>-data`, `<prefix>-models`,
// `<prefix>-agents`, `<prefix>-carrier`, `<prefix>-api`), every resource anchored, and the AWS Solutions checks of
// cdk-nag on synthesis.
// @anchor support: builds the deployment's stacks from the deploy config and the infra plan, with anchors and cdk-nag
import { join } from 'node:path';
import { checkTree, loadVocabulary } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { Aspects, Validations } from 'aws-cdk-lib';
import type { App } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { planInfra, withRefusals } from '../../tools/infra/plan.ts';
import type { InfraPlan } from '../../tools/infra/plan.ts';
import { AgentsStack } from './agents-stack.ts';
import { AnchorAspect } from './anchors.ts';
import { ApiStack } from './api-stack.ts';
import { CarrierStack } from './carrier-stack.ts';
import { checkoutCommits, conformanceJson } from './conformance.ts';
import type { Commits } from './conformance.ts';
import type { DeployConfig } from './config.ts';
import { DataStack } from './data-stack.ts';
import { ModelsStack } from './models-stack.ts';

/**
 * Feature flags the stacks are written for, set on the app before any stack exists (so tests, the synth script and the
 * CDK CLI build the same templates): access-log delivery by bucket policy rather than ACLs.
 */
export const FEATURE_FLAGS: Readonly<Record<string, boolean>> = { '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true };

export interface BuildOptions {
  config: DeployConfig;
  plan: InfraPlan;
  driverDockerfile: string;
  agentHostDist: string;
  /** Run cdk-nag's AWS Solutions checks at synthesis (default true). */
  nag?: boolean;
  /** The commits `GET /conformance` names (default: this checkout's, `checkoutCommits`). */
  commits?: Commits;
}

export interface GlassFactoryStacks {
  data: DataStack;
  models: ModelsStack;
  agents: AgentsStack;
  carrier: CarrierStack;
  api: ApiStack;
}

/**
 * The plan of the config's trees (`trees.dir/<name>` each), as `gf infra-plan` makes it: a tree that fails validation
 * adds each error as a refusal, and a folder holding another tree than its name says is refused.
 */
export function planFromConfig(config: DeployConfig): InfraPlan {
  const vocabulary = loadVocabulary();
  const trees: Tree[] = [];
  const more: InfraPlan['refusals'] = [];
  for (const name of config.trees.names) {
    const { tree, findings } = checkTree(join(config.trees.dir, name), vocabulary);
    trees.push(tree);
    if (tree.name !== name) more.push({ rule: 'config.tree-name', where: `${name}/factory.yaml`, message: `trees.names lists "${name}", but that folder holds tree "${tree.name}"` });
    for (const f of findings.filter((x) => x.level === 'error')) {
      more.push({ rule: f.rule, where: `${tree.name}/${f.file}`, message: `${f.message} (the tree fails validation; see gf check-tree)` });
    }
  }
  return withRefusals(planInfra(trees), more);
}

/**
 * Adds the five stacks to `app`. A plan with refusals is refused here too: the trees ask for something this
 * deployment cannot provide (`gf infra-plan` lists them). Stacks name their region from the config and leave the
 * account to the deploy credentials, so synthesis needs no credentials and makes no lookup.
 */
export function buildApp(app: App, opts: BuildOptions): GlassFactoryStacks {
  const { config, plan } = opts;
  if (plan.runtimes.length === 0) {
    throw new Error('plan.empty: the trees plan no runtime; the driver refuses an empty GF_RUNTIME_MAP at boot (config.bad-runtime-map), so there is nothing to deploy');
  }
  if (plan.refusals.length > 0) {
    throw new Error(`plan.refused: the trees ask for what this deployment cannot provide:\n${plan.refusals.map((r) => `  ${r.where}: ${r.message}`).join('\n')}`);
  }
  for (const [flag, value] of Object.entries(FEATURE_FLAGS)) app.node.setContext(flag, value);
  const env = { region: config.region };
  const data = new DataStack(app, `${config.prefix}-data`, { env, config, description: `${config.prefix}: data (tables, buckets, events queue and ingest, budget)` });
  const models = new ModelsStack(app, `${config.prefix}-models`, {
    env, config, used: plan.models, data,
    description: `${config.prefix}: application inference profiles and model parameters${config.modelRoute === 'gateway' ? ', and the model gateway' : ''}`,
  });
  const agents = new AgentsStack(app, `${config.prefix}-agents`, {
    env, config, plan, data, models, driverDockerfile: opts.driverDockerfile, agentHostDist: opts.agentHostDist,
    description: `${config.prefix}: AgentCore runtimes of the driver and the runners`,
  });
  const carrier = new CarrierStack(app, `${config.prefix}-carrier`, {
    env, config, data, agents, description: `${config.prefix}: the Step Functions carrier of runs and its Lambdas`,
  });
  const api = new ApiStack(app, `${config.prefix}-api`, {
    env, config, plan, data, agents, carrier, conformance: conformanceJson(opts.commits ?? checkoutCommits()),
    description: `${config.prefix}: the runs and webhooks HTTP API, and the schedules of cron triggers`,
  });
  Aspects.of(app).add(new AnchorAspect());
  if (opts.nag !== false) Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return { data, models, agents, carrier, api };
}
