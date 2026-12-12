import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRuntimeMap } from '@glass-factory/aws';
import { loadConfig, MANAGED_SETTINGS, MANAGED_SETTINGS_PATH, renderRunnerDockerfile } from '@glass-factory/agent-host';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { RUNTIME_NAME, runtimeName } from '../lib/agents-stack.ts';
import { build, DRIVER_DOCKERFILE, minimalPlan, ofType, planOf, runtime } from './support.ts';
import type { Built } from './support.ts';

type Props = Record<string, unknown>;
const runtimes = (b: Built): (Props & { id: string })[] => ofType(b.agents, 'AWS::BedrockAgentCore::Runtime').map(([id, r]) => ({ ...(r.Properties as Props), id }));
const runtimeNamed = (b: Built, name: string) => {
  const r = runtimes(b).find((x) => x.AgentRuntimeName === name);
  expect(r, `runtime ${name}`).toBeDefined();
  return r!;
};
const rulesOf = (b: Built) => ofType(b.agents, 'AWS::Route53Resolver::FirewallRuleGroup').map(([, r]) => r.Properties!.FirewallRules as Props[]);
const domainLists = (b: Built) => Object.fromEntries(ofType(b.agents, 'AWS::Route53Resolver::FirewallDomainList').map(([id, r]) => [id, (r.Properties!.Domains as string[]) ?? []]));
/** A rule's domains: its list's `Domains`, by the list's logical id in `FirewallDomainListId`. */
const domainsOf = (b: Built, rule: Props): string[] => domainLists(b)[((rule.FirewallDomainListId as { 'Fn::GetAtt': string[] })['Fn::GetAtt'])[0]!]!;
const policies = (b: Built) => ofType(b.agents, 'AWS::IAM::Policy').map(([, r]) => r.Properties as { Roles: { Ref: string }[]; PolicyDocument: { Statement: Props[] } });
/** Every statement of the policies attached to a runtime's role. */
const statementsOf = (b: Built, rt: Props): Props[] => {
  const role = (rt.RoleArn as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0];
  return policies(b).filter((p) => p.Roles.some((r) => r.Ref === role)).flatMap((p) => p.PolicyDocument.Statement);
};
const actionsOf = (s: Props): string[] => [s.Action].flat() as string[];

describe('agents stack', () => {
  it('minimal gives one runner runtime in VPC mode with a DNS firewall that blocks all but *.amazonaws.com', () => {
    const plan = minimalPlan();
    expect(plan.runtimes.map((r) => [r.key, r.policy.mode])).toEqual([['minimal-light-44136fa3', 'deny-all']]);
    const b = build(plan);
    expect(b.stacks.agents.stackName).toBe('gf-agents');
    const all = runtimes(b);
    expect(all).toHaveLength(2);
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const net = runner.NetworkConfiguration as { NetworkMode: string; NetworkModeConfig: { Subnets: unknown[]; SecurityGroups: unknown[] } };
    expect(net.NetworkMode).toBe('VPC');
    expect([net.NetworkModeConfig.Subnets.length, net.NetworkModeConfig.SecurityGroups.length]).toEqual([2, 1]);
    expect(ofType(b.agents, 'AWS::EC2::VPC')).toHaveLength(1);
    expect(ofType(b.agents, 'AWS::EC2::NatGateway')).toHaveLength(1);
    const [rules] = rulesOf(b);
    expect(rules).toBeDefined();
    const ordered = [...rules!].sort((x, y) => (x.Priority as number) - (y.Priority as number));
    expect(ordered.map((r) => [r.Action, domainsOf(b, r)])).toEqual([['ALLOW', ['*.amazonaws.com']], ['BLOCK', ['*']]]);
    expect(ordered[1]!.BlockResponse).toBe('NXDOMAIN');
    b.agents.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroupAssociation', { VpcId: Match.anyValue(), MutationProtection: 'ENABLED' });
    // The runner's image is ARM64 and its build context staged under the cloud assembly folder.
    expect(runner.PlatformVersion).toBeUndefined();
  });

  it('an x86_64 runner uses platform V2; an aarch64 runner leaves the platform to the service', () => {
    const x86 = runtime({ runner: 'intel', arch: 'x86_64' });
    const arm = runtime({ runner: 'graviton' });
    const b = build(planOf([x86, arm]));
    expect(runtimeNamed(b, runtimeName('gf', x86.key)).PlatformVersion).toBe('V2');
    expect(runtimeNamed(b, runtimeName('gf', arm.key)).PlatformVersion).toBeUndefined();
    const assets = JSON.parse(readFileSync(join(b.outdir, 'gf-agents.assets.json'), 'utf8')) as { dockerImages: Record<string, { source: { directory: string; platform?: string } }> };
    const platforms = Object.values(assets.dockerImages).map((d) => d.source.platform).sort();
    expect(platforms).toEqual(['linux/amd64', 'linux/arm64', 'linux/arm64']);
  });

  it('runtime names follow the AgentCore rule and stay deterministic for keys with hyphens; GF_RUNTIME_MAP stays keyed by the plan keys', () => {
    const key = 'acme-tree-big-box-1a2b3c4d';
    const name = runtimeName('gf', key);
    expect(name).toMatch(RUNTIME_NAME);
    expect(RUNTIME_NAME.source).toBe('^[a-zA-Z][a-zA-Z0-9_]{0,47}$');
    expect(runtimeName('gf', key)).toBe(name);
    expect(runtimeName('gf', 'acme-tree-big_box-1a2b3c4d')).not.toBe(name);
    expect(runtimeName('gf-prod', `${'very-long-tree-name-'.repeat(4)}runner-1a2b3c4d`)).toMatch(RUNTIME_NAME);
    const rt = runtime({ tree: 'acme-tree', runner: 'big-box' });
    const b = build(planOf([rt]));
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    const map = JSON.stringify((driver.EnvironmentVariables as Props).GF_RUNTIME_MAP);
    expect(map).toContain(`\\"${rt.key}\\":\\"`);
    const [runner] = runtimes(b).filter((r) => r.AgentRuntimeName !== driver.AgentRuntimeName);
    expect(map).toContain(runner!.id);
  });

  it('the driver: Dockerfile.driver image on ARM64, public network, idle 15 minutes, life 8 hours, and the variables loadConfig reads', () => {
    const b = build(minimalPlan());
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    expect(driver.NetworkConfiguration).toEqual({ NetworkMode: 'PUBLIC' });
    expect(driver.LifecycleConfiguration).toEqual({ IdleRuntimeSessionTimeout: 900, MaxLifetime: 28800 });
    expect(driver.ProtocolConfiguration).toBe('HTTP');
    const env = driver.EnvironmentVariables as Props;
    expect(env.GF_ROLE).toBe('driver');
    const cfg = loadConfig(Object.fromEntries(Object.entries(env).map(([k, v]) => [k, k === 'GF_RUNTIME_MAP' ? '{"k":"arn"}' : typeof v === 'string' ? v : 'token'])), { parseRuntimeMap });
    expect(cfg.role).toBe('driver');
    const staged = b.stacks.agents.imageContexts.driver!;
    expect(readFileSync(join(staged, 'Dockerfile.driver'), 'utf8')).toBe(readFileSync(DRIVER_DOCKERFILE, 'utf8'));
    expect(existsSync(join(staged, 'dist', 'main.js'))).toBe(true);
    expect(staged.startsWith(b.outdir)).toBe(true);
  });

  it('a runner: the generated Dockerfile with the managed settings, and the npm ci lockfile, in its build context; shape sets memory; loadConfig reads its variables', () => {
    const rt = runtime({ runner: 'big-box', shape: { vcpus: 4, memoryGb: 8 }, setupCommands: ['apt-get update'] });
    const b = build(planOf([rt]));
    const staged = b.stacks.agents.imageContexts[rt.key]!;
    expect(staged.startsWith(b.outdir)).toBe(true);
    const dockerfile = readFileSync(join(staged, 'Dockerfile'), 'utf8');
    expect(dockerfile).toBe(renderRunnerDockerfile({ dockerImage: rt.dockerImage, arch: rt.arch, setupCommands: rt.setupCommands }));
    expect(dockerfile).toContain(MANAGED_SETTINGS_PATH);
    expect(dockerfile).toContain(JSON.stringify(MANAGED_SETTINGS));
    for (const f of ['package.json', 'package-lock.json', 'main.js']) expect(existsSync(join(staged, 'dist', f)), f).toBe(true);
    const runner = runtimeNamed(b, runtimeName('gf', rt.key));
    expect(runner.ResourceConfigurations).toEqual([{ MinimumMemoryInMiB: 8192 }]);
    const env = runner.EnvironmentVariables as Props;
    expect(env.GF_ROLE).toBe('runner');
    expect(env.GF_RUNTIME_MAP).toBeUndefined();
    const cfg = loadConfig(Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === 'string' ? v : 'token'])), { parseRuntimeMap });
    expect(cfg.role).toBe('runner');
  });

  it('open uses public mode; allow-list allows its hosts; deny-list blocks only its hosts (VPC mode, no catch-all)', () => {
    const open = runtime({ runner: 'open', policy: null });
    const allow = runtime({ runner: 'allow', policy: { allowedHosts: ['api.github.com', 'Registry.NPMJS.org.'], deniedHosts: ['api.github.com'] } });
    const deny = runtime({ runner: 'deny', policy: { deniedHosts: ['evil.example', '10.0.0.1'] } });
    const b = build(planOf([open, allow, deny]));
    expect(runtimeNamed(b, runtimeName('gf', open.key)).NetworkConfiguration).toEqual({ NetworkMode: 'PUBLIC' });
    expect((runtimeNamed(b, runtimeName('gf', allow.key)).NetworkConfiguration as Props).NetworkMode).toBe('VPC');
    expect((runtimeNamed(b, runtimeName('gf', deny.key)).NetworkConfiguration as Props).NetworkMode).toBe('VPC');
    // One VPC (and NAT gateway) per network policy that needs enforcing.
    expect(ofType(b.agents, 'AWS::EC2::VPC')).toHaveLength(2);
    const groups = rulesOf(b).map((rules) => [...rules].sort((x, y) => (x.Priority as number) - (y.Priority as number)).map((r) => [r.Action, domainsOf(b, r)]));
    expect(groups).toContainEqual([['ALLOW', ['*.amazonaws.com']], ['BLOCK', ['api.github.com']], ['ALLOW', ['api.github.com', 'registry.npmjs.org']], ['BLOCK', ['*']]]);
    // An IP address cannot be blocked at DNS (L-12): only the host name is listed.
    expect(groups).toContainEqual([['ALLOW', ['*.amazonaws.com']], ['BLOCK', ['evil.example']]]);
  });

  it('runner role may assume only tagged worker roles', () => {
    const b = build(minimalPlan());
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const assume = statementsOf(b, runner).filter((s) => actionsOf(s).some((a) => a.startsWith('sts:')));
    expect(assume).toHaveLength(1);
    expect(actionsOf(assume[0]!)).toEqual(['sts:AssumeRole']);
    expect(assume[0]!.Condition).toEqual({ StringEquals: { 'iam:ResourceTag/glass-factory:worker-role': 'true' } });
    expect(JSON.stringify(assume[0]!.Resource)).toMatch(/:iam::.*:role\/\*/);
    // The driver assumes no role.
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    expect(statementsOf(b, driver).some((s) => actionsOf(s).some((a) => a.startsWith('sts:')))).toBe(false);
  });

  it('IAM is scoped to the stack resources: spill listing by prefix, secrets by prefix, models by profile; the driver invokes runners and answers task tokens', () => {
    const b = build(minimalPlan());
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    for (const rt of [runner, driver]) {
      const st = statementsOf(b, rt);
      const list = st.find((s) => actionsOf(s).includes('s3:ListBucket'))!;
      expect(list.Condition).toEqual({ StringLike: { 's3:prefix': ['runs/', 'runs/*'] } });
      expect(st.flatMap(actionsOf).filter((a) => /^(s3|dynamodb|sqs|kms|secretsmanager|bedrock):\*$/.test(a) || a === '*')).toEqual([]);
      const secrets = st.find((s) => actionsOf(s).includes('secretsmanager:GetSecretValue'))!;
      expect(JSON.stringify(secrets.Resource)).toContain(':secret:gf/*');
    }
    const rst = statementsOf(b, runner);
    const invoke = rst.find((s) => actionsOf(s).includes('bedrock:InvokeModel') && JSON.stringify(s.Resource).includes('Fn::ImportValue'))!;
    expect(actionsOf(invoke).sort()).toEqual(['bedrock:GetInferenceProfile', 'bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
    // The model parameters, each by name: no wildcard.
    const params = JSON.stringify(rst.find((s) => actionsOf(s).includes('ssm:GetParameter'))!.Resource);
    for (const p of ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'route']) expect(params).toContain(`:parameter/gf/models/${p}"`);
    expect(params).not.toContain('*');
    const dst = statementsOf(b, driver);
    const call = dst.find((s) => actionsOf(s).includes('bedrock-agentcore:InvokeAgentRuntime'))!;
    expect(JSON.stringify(call.Resource)).toContain(runner.id);
    expect(dst.some((s) => actionsOf(s).includes('states:SendTaskSuccess') && actionsOf(s).includes('states:SendTaskFailure') && actionsOf(s).includes('states:SendTaskHeartbeat'))).toBe(true);
    expect(dst.some((s) => actionsOf(s).includes('sqs:SendMessage'))).toBe(true);
    expect(rst.some((s) => actionsOf(s).includes('sqs:SendMessage'))).toBe(false);
  });

  it('a runtime map too large for one AgentCore variable is refused at synth', () => {
    const many = Array.from({ length: 20 }, (_, i) => runtime({ runner: `runner-number-${i}`, policy: null }));
    expect(() => build(planOf(many))).toThrow(/GF_RUNTIME_MAP/);
  });
});
