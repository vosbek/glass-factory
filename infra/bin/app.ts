// The CDK app's entry: reads the deploy config (`--config`, default deploy.config.json), plans its trees, and
// synthesizes the data, models, agents, carrier and API stacks into `--out` (or wherever the CDK CLI says), with
// GET /conformance naming this checkout's commits. It needs no AWS credentials and makes no AWS call; the agent-host
// bundle must be built first (npm run build -w @glass-factory/agent-host).
// @anchor support: the CDK app entry: deploy config and trees in, the synthesized stacks out
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { App } from 'aws-cdk-lib';
import { buildApp, planFromConfig } from '../lib/app.ts';
import { loadDeployConfig } from '../lib/config.ts';
import { checkoutCommits } from '../lib/conformance.ts';

const AGENT_HOST = fileURLToPath(new URL('../../packages/agent-host/', import.meta.url));

const { values } = parseArgs({ options: { config: { type: 'string', default: 'deploy.config.json' }, out: { type: 'string' } } });
try {
  const config = loadDeployConfig(values.config!);
  const app = new App({ ...(values.out !== undefined ? { outdir: values.out } : {}), analyticsReporting: false });
  buildApp(app, {
    config, plan: planFromConfig(config), driverDockerfile: `${AGENT_HOST}Dockerfile.driver`, agentHostDist: `${AGENT_HOST}dist`, commits: checkoutCommits(),
  });
  const assembly = app.synth();
  process.stdout.write(`synthesized ${assembly.stacks.map((s) => s.stackName).join(', ')} into ${assembly.directory}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
