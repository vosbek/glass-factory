// Shared parts of the infra tests: the example config, a stand-in agent-host bundle, infra plans, and an app built
// from them in a temporary cloud assembly folder. Nothing here calls AWS: templates come from Template.fromStack.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { policyKey, runtimeKey } from '@glass-factory/aws';
import { loadTree } from '@glass-factory/tree';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app.ts';
import type { BuildOptions } from '../lib/app.ts';
import { loadDeployConfig } from '../lib/config.ts';
import type { DeployConfig } from '../lib/config.ts';
import { planInfra } from '../../tools/infra/plan.ts';
import type { InfraPlan, PlannedRuntime } from '../../tools/infra/plan.ts';

export const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const INFRA = join(REPO, 'infra');
export const EXAMPLE = join(INFRA, 'deploy.config.example.json');
export const DRIVER_DOCKERFILE = join(REPO, 'packages', 'agent-host', 'Dockerfile.driver');

export const exampleConfig = (): DeployConfig => loadDeployConfig(EXAMPLE);

/** A stand-in for the agent-host bundle (`dist/`): the files the images copy, without building the real bundle. */
export function fakeDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gf-dist-'));
  mkdirSync(join(dir, 'chunks'));
  writeFileSync(join(dir, 'main.js'), 'export {};\n');
  writeFileSync(join(dir, 'package.json'), '{"name":"gf-agent-host","private":true,"dependencies":{}}\n');
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"gf-agent-host","lockfileVersion":3,"packages":{}}\n');
  return dir;
}

/** The plan of the minimal tree fixture (one runner, `networkPolicy: {}`). */
export const minimalPlan = (): InfraPlan => planInfra([loadTree(join(REPO, 'tools', 'infra', 'fixtures', 'minimal'))]);

/** A planned runtime keyed as the plan keys it (`runtimeKey`), for a tree and runner of the test's choosing. */
export function runtime(o: {
  tree?: string; runner?: string; arch?: PlannedRuntime['arch']; shape?: PlannedRuntime['shape']; setupCommands?: string[];
  policy?: Record<string, unknown> | null; dockerImage?: string;
}): PlannedRuntime {
  const tree = o.tree ?? 'acme-tree';
  const runner = o.runner ?? 'big-box';
  const np = o.policy === undefined ? {} : o.policy;
  const allowed = np !== null && Array.isArray(np.allowedHosts) ? (np.allowedHosts as string[]) : [];
  const denied = np !== null && Array.isArray(np.deniedHosts) ? (np.deniedHosts as string[]) : [];
  const mode: PlannedRuntime['policy']['mode'] = np === null ? 'open' : Object.keys(np).length === 0 ? 'deny-all' : np.allowedHosts !== undefined ? 'allow-list' : denied.length > 0 ? 'deny-list' : 'open';
  return {
    key: runtimeKey(tree, runner, np), tree, runner, workers: ['boss'], dockerImage: o.dockerImage ?? 'node:22-bookworm-slim', arch: o.arch ?? 'aarch64',
    setupCommands: o.setupCommands ?? [], shape: o.shape ?? null, policy: { key: policyKey(np), mode, allowedHosts: allowed, deniedHosts: denied },
  };
}

export const planOf = (runtimes: PlannedRuntime[], models = ['claude-haiku-5-5']): InfraPlan => ({ runtimes, schedules: [], webhooks: [], secrets: [], models, refusals: [] });

export interface Built {
  app: App;
  outdir: string;
  stacks: ReturnType<typeof buildApp>;
  data: Template;
  models: Template;
  agents: Template;
}

/** The three stacks for a plan, synthesized into a temporary folder. Lambda bundling is skipped (`aws:cdk:bundling-stacks`). */
export function build(plan: InfraPlan, over: Partial<DeployConfig> = {}, opts: Partial<BuildOptions> = {}): Built {
  const outdir = mkdtempSync(join(tmpdir(), 'gf-cdk-'));
  const app = new App({ outdir, analyticsReporting: false, context: { 'aws:cdk:bundling-stacks': [] } });
  const stacks = buildApp(app, { config: { ...exampleConfig(), ...over }, plan, driverDockerfile: DRIVER_DOCKERFILE, agentHostDist: fakeDist(), nag: false, ...opts });
  return {
    app, outdir, stacks,
    data: Template.fromStack(stacks.data), models: Template.fromStack(stacks.models), agents: Template.fromStack(stacks.agents),
  };
}

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown>; Metadata?: Record<string, unknown> }>;
export const resources = (t: Template): Resources => t.toJSON().Resources as Resources;
export const ofType = (t: Template, type: string) => Object.entries(resources(t)).filter(([, r]) => r.Type === type);
