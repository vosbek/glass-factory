import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { assumeWorkerRole, parseDeployed, parseRuntimeMap, runtimeKey, SsmModelResolver } from '@glass-factory/aws';
import { loadConfig, MANAGED_SETTINGS, MANAGED_SETTINGS_PATH, MODEL_GATEWAY_ACTIONS, MODEL_ONLY_ACTIONS, parseModels, renderRunnerDockerfile } from '@glass-factory/agent-host';
import { claudeSessionEnv, tierRoutes } from '@glass-factory/harness-claude';
import type { SessionSpec } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { RUNTIME_NAME, runtimeName } from '../lib/agents-stack.ts';
import { build, DRIVER_DOCKERFILE, exampleConfig, minimalPlan, ofType, planOf, runtime } from './support.ts';
import type { Built } from './support.ts';

type Props = Record<string, unknown>;
const runtimes = (b: Built): (Props & { id: string })[] => ofType(b.agents, 'AWS::BedrockAgentCore::Runtime').map(([id, r]) => ({ ...(r.Properties as Props), id }));
const runtimeNamed = (b: Built, name: string) => {
  const r = runtimes(b).find((x) => x.AgentRuntimeName === name);
  expect(r, `runtime ${name}`).toBeDefined();
  return r!;
};
const rulesOf = (b: Built) => ofType(b.agents, 'AWS::Route53Resolver::FirewallRuleGroup').map(([, r]) => r.Properties!.FirewallRules as Props[]);
/** A template value as text: `Ref`s of pseudo parameters as `<AWS::...>`, `Fn::Join` joined, anything else as JSON. */
const text = (v: unknown): string => {
  if (typeof v === 'string') return v;
  const o = v as Record<string, unknown>;
  if (typeof o?.Ref === 'string' && o.Ref.startsWith('AWS::')) return `<${o.Ref}>`;
  if (Array.isArray(o?.['Fn::Join'])) {
    const [sep, parts] = o['Fn::Join'] as [string, unknown[]];
    return parts.map(text).join(sep);
  }
  return JSON.stringify(v);
};
const domainLists = (b: Built) => Object.fromEntries(ofType(b.agents, 'AWS::Route53Resolver::FirewallDomainList').map(([id, r]) => [id, ((r.Properties!.Domains as unknown[]) ?? []).map(text)]));
/**
 * The names a VPC runner may resolve besides its policy's hosts: the regional endpoints of the services it calls. On the
 * gateway route (the example's) Bedrock runtime is not one of them; the direct route adds it (`PLATFORM_DIRECT`).
 */
const PLATFORM = [
  'bedrock.us-east-1.amazonaws.com',
  'bedrock-agentcore.us-east-1.amazonaws.com', '*.gateway.bedrock-agentcore.us-east-1.amazonaws.com',
  'dynamodb.us-east-1.amazonaws.com', 'ssm.us-east-1.amazonaws.com', 'secretsmanager.us-east-1.amazonaws.com',
  'sts.us-east-1.amazonaws.com', 'sts.amazonaws.com', 'logs.us-east-1.amazonaws.com',
  's3.us-east-1.amazonaws.com', '*.s3.us-east-1.amazonaws.com',
  'api.ecr.us-east-1.amazonaws.com', '<AWS::AccountId>.dkr.ecr.us-east-1.amazonaws.com',
].sort();
const PLATFORM_DIRECT = [...PLATFORM, 'bedrock-runtime.us-east-1.amazonaws.com'].sort();
const sorted = (xs: string[]): string[] => [...xs].sort();
const endpoints = (b: Built) => ofType(b.agents, 'AWS::EC2::VPCEndpoint').map(([, r]) => r.Properties as Props);
const endpointOf = (b: Built, service: string): Props => {
  const e = endpoints(b).find((x) => text(x.ServiceName).endsWith(`.${service}`));
  expect(e, `${service} endpoint`).toBeDefined();
  return e!;
};
const policyResources = (e: Props): string[] => ((e.PolicyDocument as { Statement: Props[] }).Statement).flatMap((st) => [st.Resource].flat().map(text));
/** A rule's domains: its list's `Domains`, by the list's logical id in `FirewallDomainListId`. */
const domainsOf = (b: Built, rule: Props): string[] => domainLists(b)[((rule.FirewallDomainListId as { 'Fn::GetAtt': string[] })['Fn::GetAtt'])[0]!]!;
type ModelRole = { id: string; trust: Props[]; statements: Props[] };
/** The model-only role (L-20): its trust and its inline statements. */
const modelRoles = (b: Built): ModelRole[] => ofType(b.agents, 'AWS::IAM::Role').filter(([id]) => id.startsWith('ModelOnlyRole')).map(([id, r]) => {
  const p = r.Properties as { AssumeRolePolicyDocument: { Statement: Props[] }; Policies?: Array<{ PolicyDocument: { Statement: Props[] } }> };
  return { id, trust: p.AssumeRolePolicyDocument.Statement, statements: (p.Policies ?? []).flatMap((x) => x.PolicyDocument.Statement) };
});
const policies = (b: Built) => ofType(b.agents, 'AWS::IAM::Policy').map(([, r]) => r.Properties as { Roles: { Ref: string }[]; PolicyDocument: { Statement: Props[] } });
/** Every statement of the policies attached to a runtime's role. */
const statementsOf = (b: Built, rt: Props): Props[] => {
  const role = (rt.RoleArn as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0];
  return policies(b).filter((p) => p.Roles.some((r) => r.Ref === role)).flatMap((p) => p.PolicyDocument.Statement);
};
const actionsOf = (s: Props): string[] => [s.Action].flat() as string[];

describe('the runner\'s model parameters against its tiers (I-3 seam)', () => {
  it('with two models provisioned, the runner role grants exactly the parameters the runner reads: tiers() never asks for an ungranted one, and every alias is a profile ARN', async () => {
    const ex = exampleConfig().models;
    const two = { 'claude-haiku-5-5': ex['claude-haiku-5-5']!, 'claude-sonnet-5-5': ex['claude-sonnet-5-5']! };
    const b = build(minimalPlan(), { models: two, modelRoute: 'direct' });
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const granted = new Set([statementsOf(b, runner).find((s) => s.Sid === 'ModelParameters')!.Resource].flat().map(text).map((arn) => arn.replace(/^.*:parameter/, '')));
    expect([...granted].sort()).toEqual(['/gf/models/claude-haiku-5-5', '/gf/models/claude-sonnet-5-5', '/gf/models/route']);
    // The runner's GF_MODELS, read as the host reads it.
    const env = runner.EnvironmentVariables as Record<string, unknown>;
    const provisioned = parseModels(String(env.GF_MODELS));
    expect(provisioned).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
    const asked: string[] = [];
    const client = {
      async send(cmd: { input: { Name?: string } }) {
        const name = cmd.input.Name!;
        asked.push(name);
        if (!granted.has(name)) throw Object.assign(new Error(`not authorized to perform ssm:GetParameter on ${name}`), { name: 'AccessDeniedException' });
        return { Parameter: { Name: name, Value: name.endsWith('/route') ? 'direct' : `arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/${name.split('-')[1]}0` } };
      },
    } as unknown as SSMClient;
    const resolver = new SsmModelResolver('gf', client, { provisioned });
    const own = await resolver.route('claude-haiku-5-5');
    const tiers = await tierRoutes(resolver, provisioned);
    expect(asked.filter((n) => !granted.has(n))).toEqual([]);
    expect(Object.keys(tiers).sort()).toEqual(['haiku', 'sonnet']);
    const spec = { harness: { type: 'claude-code', model: 'claude-haiku-5-5', reasoningLevel: null, auth: null }, secrets: [] } as unknown as SessionSpec;
    const vars = claudeSessionEnv(spec, own, {}, undefined, { workdir: '/work', region: 'us-east-1', session: 's'.repeat(33), tiers, base: {} });
    for (const k of Object.keys(vars).filter((x) => /^ANTHROPIC_.*MODEL$|^CLAUDE_CODE_SUBAGENT_MODEL$/.test(x))) expect(vars[k], k).toMatch(/^arn:aws:bedrock:/);
    expect(vars.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(vars.ANTHROPIC_MODEL);
  });
});

describe('agents stack', () => {
  it('minimal gives one runner runtime in VPC mode with a DNS firewall that blocks all but the regional endpoints it calls', () => {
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
    // deny-all: only the listed names resolve; nothing else under amazonaws.com does.
    expect(ordered.map((r) => [r.Action, sorted(domainsOf(b, r))])).toEqual([['ALLOW', PLATFORM], ['BLOCK', ['*']]]);
    // An allowed name may CNAME elsewhere (a CDN, another AWS domain): the chain is trusted, not inspected link by link.
    expect(ordered[0]!.FirewallDomainRedirectionAction).toBe('TRUST_REDIRECTION_DOMAIN');
    expect(ordered[1]!.BlockResponse).toBe('NXDOMAIN');
    // The association ties this rule group to this VPC, and CloudFormation may replace it (no mutation protection).
    const [vpcId] = ofType(b.agents, 'AWS::EC2::VPC')[0]!;
    const [groupId] = ofType(b.agents, 'AWS::Route53Resolver::FirewallRuleGroup')[0]!;
    const assocs = ofType(b.agents, 'AWS::Route53Resolver::FirewallRuleGroupAssociation');
    expect(assocs).toHaveLength(1);
    expect(assocs[0]![1].Properties).toMatchObject({ VpcId: { Ref: vpcId }, FirewallRuleGroupId: { 'Fn::GetAtt': [groupId, 'Id'] }, MutationProtection: 'DISABLED' });
    // Subnets sit in AgentCore's zones by zone id (us-east-1 default), never by the account's AZ names.
    const subnets = ofType(b.agents, 'AWS::EC2::Subnet').map(([, r]) => r.Properties as Props);
    expect(subnets).toHaveLength(4);
    expect(sorted(subnets.map((x) => x.AvailabilityZoneId as string))).toEqual(['use1-az1', 'use1-az1', 'use1-az2', 'use1-az2']);
    expect(subnets.every((x) => x.AvailabilityZone === undefined)).toBe(true);
    expect(JSON.stringify(b.agents.toJSON())).not.toContain('Fn::GetAZs');
    // Gateway endpoints: S3 reaches only this deployment's buckets (and ECR's image layers); DynamoDB only our tables.
    const s3 = endpointOf(b, 's3');
    expect(s3.VpcEndpointType).toBe('Gateway');
    expect(sorted(policyResources(s3))).toEqual(sorted([
      'arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1',
      'arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/runs/*', 'arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/transcripts/*',
      // files/* twice: read and written, and deleted (DeploymentDeletes, below).
      'arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/files/*', 'arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/files/*',
      'arn:<AWS::Partition>:s3:::gf-trees-<AWS::AccountId>-us-east-1/*', 'arn:<AWS::Partition>:s3:::prod-us-east-1-starport-layer-bucket/*',
    ]));
    // A delete reaches only run files (D-31: one put past a run's count in a race is taken back), nothing else.
    const deletes = ((s3.PolicyDocument as { Statement: Props[] }).Statement).filter((st) => [st.Action].flat().includes('s3:DeleteObject'));
    expect(deletes.map((st) => [st.Sid, [st.Action].flat(), [st.Resource].flat().map(text)])).toEqual([
      ['DeploymentDeletes', ['s3:DeleteObject'], ['arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/files/*']],
    ]);
    const ddb = endpointOf(b, 'dynamodb');
    expect(ddb.VpcEndpointType).toBe('Gateway');
    const tables = policyResources(ddb);
    expect(tables).toHaveLength(2);
    expect(tables.every((t) => t.includes('Fn::ImportValue') && /Runs|Ledger/.test(t))).toBe(true);
    expect(tables.some((t) => t.includes('Runs')) && tables.some((t) => t.includes('Ledger'))).toBe(true);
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
    // The same map as /<prefix>/runtime-map, which the entry, webhook and schedule Lambdas read (no cross-stack export).
    const params = ofType(b.agents, 'AWS::SSM::Parameter').filter(([, r]) => r.Properties!.Name === '/gf/runtime-map');
    expect(params).toHaveLength(1);
    const param = params[0]![1].Properties!;
    expect(JSON.stringify(param.Value)).toBe(map);
    // Standard tier (4 KB): the map is held to AgentCore's 2048 characters per variable, as the driver gets it too.
    expect(param.Type).toBe('String');
    expect(param.Tier ?? 'Standard').toBe('Standard');
    expect(ofType(b.agents, 'AWS::SSM::Parameter')[0]![1].Metadata?.['glass-factory:anchor']).toBeDefined();
  });

  it('/<prefix>/deployed lists what the deployment provisions: runtime keys, models, webhooks and schedules (M-2)', () => {
    const rt = runtime({ tree: 'acme-tree', runner: 'big-box' });
    const plan = {
      ...planOf([rt]),
      webhooks: [{ tree: 'acme-tree', name: 'alerts', authMode: 'token', secretName: 'ALERTS_TOKEN', enabled: true }],
      schedules: [{ tree: 'acme-tree', automation: 'nightly', schedule: null, cron: '0 3 * * *', timezone: 'UTC' }],
    };
    const b = build(plan);
    const params = ofType(b.agents, 'AWS::SSM::Parameter').filter(([, r]) => r.Properties!.Name === '/gf/deployed');
    expect(params).toHaveLength(1);
    const value = parseDeployed(params[0]![1].Properties!.Value as string);
    expect(value).toEqual({
      runtimes: [rt.key], models: Object.keys(exampleConfig().models).sort(), webhooks: ['acme-tree/alerts'], schedules: ['acme-tree/nightly'],
    });
    expect(params[0]![1].Properties!.Tier ?? 'Standard').toBe('Standard');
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
    // The deployment caps reach the ledger (M-14).
    expect(cfg.caps).toEqual(exampleConfig().caps);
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
    expect(cfg.caps).toEqual(exampleConfig().caps);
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
    const groups = rulesOf(b).map((rules) => [...rules].sort((x, y) => (x.Priority as number) - (y.Priority as number)).map((r) => [r.Action, sorted(domainsOf(b, r))]));
    expect(groups).toContainEqual([['ALLOW', PLATFORM], ['BLOCK', ['api.github.com']], ['ALLOW', ['api.github.com', 'registry.npmjs.org']], ['BLOCK', ['*']]]);
    // An IP address cannot be blocked at DNS (L-12): only the host name is listed.
    expect(groups).toContainEqual([['ALLOW', PLATFORM], ['BLOCK', ['evil.example']]]);
    // Every ALLOW rule trusts the CNAME chain of the names it allows; BLOCK rules answer NXDOMAIN.
    for (const rule of rulesOf(b).flat()) {
      if (rule.Action === 'ALLOW') expect(rule.FirewallDomainRedirectionAction).toBe('TRUST_REDIRECTION_DOMAIN');
      else expect(rule.BlockResponse).toBe('NXDOMAIN');
    }
  });

  it('runner role may assume only tagged worker roles, in any account, and only as its own tree with the three session tags', () => {
    const b = build(minimalPlan());
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    // The model-only role (L-20) is the one other role a runner assumes: see 'the model-only role' below.
    const sts = statementsOf(b, runner).filter((s) => actionsOf(s).some((a) => a.startsWith('sts:')) && s.Sid !== 'ModelOnlyRole');
    expect(sts.map(actionsOf)).toEqual([['sts:AssumeRole'], ['sts:TagSession']]);
    const [assume, tag] = sts as [Props, Props];
    // AssumeRole: a tagged role, and the session's gf-tree tag is this runner's tree (minimal), so no tree reaches another's role.
    expect(assume.Condition).toEqual({ StringEquals: { 'iam:ResourceTag/glass-factory:worker-role': 'true', 'aws:RequestTag/gf-tree': 'minimal' } });
    // TagSession: the same gf-tree value, and no tag key but the three the runtime sets.
    expect(tag.Condition).toEqual({
      StringEquals: { 'aws:RequestTag/gf-tree': 'minimal' },
      'ForAllValues:StringEquals': { 'aws:TagKeys': ['gf-tree', 'gf-run', 'gf-worker'] },
    });
    // Cross-account roles are allowed when tagged: the account is a wildcard, the partition the stack's own.
    for (const s of sts) expect(s.Resource).toEqual({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::*:role/*']] });
    // The driver assumes no role.
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    expect(statementsOf(b, driver).some((s) => actionsOf(s).some((a) => a.startsWith('sts:')))).toBe(false);
  });

  it('the policy\'s gf-tree value is the tag value assumeWorkerRole sends, for a tree name past the tag\'s 256 characters with every character a tree name may have', async () => {
    // Every class a deployable tree name may hold (deploy.config.schema.json: ^[A-Za-z0-9][A-Za-z0-9._-]*$), 300 long.
    // The plan refuses such a tree when it declares cloudProviders.aws (cloudProviders.aws-tree-name); the stack, given
    // one anyway, still allows only the value a runner sends.
    const tree = `Az09._-${'aZ9.-_'.repeat(49)}`.slice(0, 300);
    expect(tree).toHaveLength(300);
    const b = build(planOf([runtime({ tree })]));
    const rt = runtimeNamed(b, runtimeName('gf', runtimeKey(tree, 'big-box', {})));
    const sts = statementsOf(b, rt).filter((s) => actionsOf(s).some((a) => a.startsWith('sts:')) && s.Sid !== 'ModelOnlyRole');
    const values = sts.map((s) => ((s.Condition as Record<string, Record<string, string>>).StringEquals!)['aws:RequestTag/gf-tree']);
    // What the runner sends, as STS gets it.
    let sent: string | undefined;
    const fake = { send: async (c: { input: { Tags: Array<{ Key: string; Value: string }> } }) => {
      sent = c.input.Tags.find((t) => t.Key === 'gf-tree')!.Value;
      return { Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'k', SessionToken: 't' } };
    } } as unknown as Parameters<typeof assumeWorkerRole>[0];
    await assumeWorkerRole(fake, { roleArn: 'arn:aws:iam::111122223333:role/w', sessionId: 's', tree, worker: 'boss', run: 'r' });
    expect(sent).toHaveLength(256);
    expect(values).toEqual([sent, sent]);
  });

  it('runner roles cannot call bedrock:InvokeModel directly when the route is gateway', () => {
    const b = build(minimalPlan());
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const rst = statementsOf(b, runner);
    expect(rst.flatMap(actionsOf).filter((a) => /^bedrock:Invoke/.test(a) || a === 'bedrock:*' || a === '*')).toEqual([]);
    expect(rst.filter((s) => JSON.stringify(s.Resource).includes('foundation-model'))).toEqual([]);
    // Nor the gateway, nor a profile (T1-3): the host makes no model call; its sessions sign theirs with the model-only role.
    expect(rst.flatMap(actionsOf).filter((a) => a.startsWith('bedrock:') || a === 'bedrock-agentcore:InvokeGateway')).toEqual([]);
    // That role invokes the deployment's one gateway, by an ARN built from its name (a gateway id is its name, a
    // hyphen and 10 characters), never imported from the models stack.
    const gw = modelRoles(b)[0]!.statements.find((s) => s.Sid === 'ModelGateway')!;
    expect(actionsOf(gw)).toEqual(['bedrock-agentcore:InvokeGateway']);
    expect([gw.Resource].flat().map(text)).toEqual(['arn:<AWS::Partition>:bedrock-agentcore:us-east-1:<AWS::AccountId>:gateway/gf-models-??????????']);
    // The DNS firewall resolves the gateway's host, and not Bedrock runtime, which the role can no longer call.
    const ordered = [...rulesOf(b)[0]!].sort((x, y) => (x.Priority as number) - (y.Priority as number));
    expect(sorted(domainsOf(b, ordered[0]!))).toEqual(PLATFORM);
    expect(PLATFORM).toContain('*.gateway.bedrock-agentcore.us-east-1.amazonaws.com');
  });

  it('gf-agents imports nothing of the gateway from gf-models, and the same exports on both routes, so either switch deploys in one go', () => {
    const imports = (b: Built): string[] => [...new Set(JSON.stringify(b.agents.toJSON()).match(/"Fn::ImportValue":"gf-models:[^"]+"/g) ?? [])].sort();
    const gateway = imports(build(minimalPlan()));
    const direct = imports(build(minimalPlan(), { modelRoute: 'direct' }));
    expect(gateway.filter((i) => /Gateway/.test(i))).toEqual([]);
    // What is imported is the profiles' ARNs, which exist on both routes.
    expect(gateway.length).toBeGreaterThan(0);
    for (const i of gateway) expect(i).toMatch(/Profile.*InferenceProfileArn/);
    expect(gateway).toEqual(direct);
  });

  it('on the direct route the runner resolves Bedrock runtime, and no role invokes a gateway', () => {
    const b = build(minimalPlan(), { modelRoute: 'direct' });
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const ordered = [...rulesOf(b)[0]!].sort((x, y) => (x.Priority as number) - (y.Priority as number));
    expect(sorted(domainsOf(b, ordered[0]!))).toEqual(PLATFORM_DIRECT);
    expect(statementsOf(b, runner).flatMap(actionsOf)).not.toContain('bedrock-agentcore:InvokeGateway');
    expect(modelRoles(b)[0]!.statements.flatMap(actionsOf)).not.toContain('bedrock-agentcore:InvokeGateway');
  });

  it('IAM is scoped to the stack resources: spill listing by prefix, secrets by prefix, models by profile; the driver invokes runners and answers task tokens', () => {
    const b = build(minimalPlan(), { modelRoute: 'direct' });
    const runner = runtimeNamed(b, runtimeName('gf', 'minimal-light-44136fa3'));
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    // A runner serves one tree: its secrets and snapshots only. The driver starts runs of every tree.
    for (const [rt, scope] of [[runner, 'minimal/'], [driver, '']] as const) {
      const st = statementsOf(b, rt);
      const list = st.find((s) => actionsOf(s).includes('s3:ListBucket'))!;
      // Spilled run states and transcripts are keyed by tree: a runner reaches its own tree's only (I-2).
      expect(list.Condition).toEqual({ StringLike: { 's3:prefix': [`runs/${scope}`, `runs/${scope}*`] } });
      const spill = st.find((s) => s.Sid === 'SpillObjects')!;
      expect([spill.Resource].flat().map(text)).toEqual([`arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/runs/${scope}*`]);
      expect(st.flatMap(actionsOf).filter((a) => /^(s3|dynamodb|sqs|kms|secretsmanager|bedrock):\*$/.test(a) || a === '*')).toEqual([]);
      const secrets = st.find((s) => actionsOf(s).includes('secretsmanager:GetSecretValue'))!;
      expect([secrets.Resource].flat().map(text)).toEqual([`arn:<AWS::Partition>:secretsmanager:us-east-1:<AWS::AccountId>:secret:gf/${scope}*`]);
      const trees = st.find((s) => s.Sid === 'TreeSnapshots')!;
      expect([trees.Resource].flat().map(text)).toEqual([`arn:<AWS::Partition>:s3:::gf-trees-<AWS::AccountId>-us-east-1/${scope}*`]);
    }
    const rst = statementsOf(b, runner);
    const transcripts = rst.find((s) => s.Sid === 'Transcripts')!;
    expect([transcripts.Resource].flat().map(text)).toEqual(['arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/transcripts/minimal/*']);
    expect(statementsOf(b, driver).find((s) => s.Sid === 'Transcripts')).toBeUndefined();
    // Run files (D-31): a runner puts and gets only its own tree's, files/<tree>/*, and lists only under that prefix.
    const files = rst.find((s) => s.Sid === 'RunFiles')!;
    // DeleteObject: a file put past the run's count in a race is taken back (M-5).
    expect(actionsOf(files).sort()).toEqual(['s3:DeleteObject', 's3:GetObject', 's3:PutObject']);
    expect([files.Resource].flat().map(text)).toEqual(['arn:<AWS::Partition>:s3:::gf-sessions-<AWS::AccountId>-us-east-1/files/minimal/*']);
    const filesListing = rst.find((s) => s.Sid === 'RunFilesListing')!;
    expect(actionsOf(filesListing)).toEqual(['s3:ListBucket']);
    expect(filesListing.Condition).toEqual({ StringLike: { 's3:prefix': ['files/minimal/*'] } });
    expect(rst.filter((s) => JSON.stringify(s.Resource ?? '').includes('/files/')).map((s) => s.Sid)).toEqual(['RunFiles']);
    expect(JSON.stringify(statementsOf(b, driver))).not.toMatch(/files\//);
    // No model grant on the runner (T1-3): the model-only role holds them, by profile (its own test below).
    expect(rst.flatMap(actionsOf).filter((a) => a.startsWith('bedrock:') || a === 'bedrock-agentcore:InvokeGateway')).toEqual([]);
    const mst = modelRoles(b)[0]!.statements;
    const invoke = mst.find((s) => actionsOf(s).includes('bedrock:InvokeModel') && JSON.stringify(s.Resource).includes('Fn::ImportValue'))!;
    expect(actionsOf(invoke).sort()).toEqual(['bedrock:GetInferenceProfile', 'bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
    // Foundation models and the source system profiles only through our own profiles (a single-valued key: StringEquals).
    const through = mst.find((s) => s.Sid === 'ModelsThroughProfiles')!;
    expect([through.Resource].flat().map(text)).toContain('arn:<AWS::Partition>:bedrock:*::foundation-model/*');
    expect(through.Condition).toEqual({ StringEquals: { 'bedrock:InferenceProfileArn': invoke.Resource } });
    expect(rst.filter((s) => JSON.stringify(s.Resource).includes('foundation-model'))).toEqual([]);
    // The model parameters, each by name: no wildcard.
    const params = JSON.stringify(rst.find((s) => actionsOf(s).includes('ssm:GetParameter'))!.Resource);
    for (const p of ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'route']) expect(params).toContain(`:parameter/gf/models/${p}"`);
    expect(params).not.toContain('*');
    const dst = statementsOf(b, driver);
    // The driver maps every model of a tree at run start (L-16): the same parameters, by name.
    expect(JSON.stringify(dst.find((s) => actionsOf(s).includes('ssm:GetParameter') && JSON.stringify(s.Resource).includes('/models/'))?.Resource)).toBe(params);
    const call = dst.find((s) => actionsOf(s).includes('bedrock-agentcore:InvokeAgentRuntime'))!;
    expect(JSON.stringify(call.Resource)).toContain(runner.id);
    // Scoped to the carrier by its name, as answer-gate's SendTaskSuccess is (final review M-3): one grant shape, which
    // every core smoke exercises through the driver's own callbacks.
    const callbacks = dst.find((s) => actionsOf(s).includes('states:SendTaskSuccess'))!;
    expect(actionsOf(callbacks).sort()).toEqual(['states:SendTaskFailure', 'states:SendTaskHeartbeat', 'states:SendTaskSuccess']);
    expect([callbacks.Resource].flat().map(text)).toEqual(['arn:<AWS::Partition>:states:<AWS::Region>:<AWS::AccountId>:stateMachine:gf-carrier']);
    expect(dst.some((s) => actionsOf(s).includes('sqs:SendMessage'))).toBe(true);
    expect(rst.some((s) => actionsOf(s).includes('sqs:SendMessage'))).toBe(false);
  });

  it('network.azIds places the subnets; a region with neither a default nor network.azIds is refused, naming the field', () => {
    const b = build(minimalPlan(), { network: { azIds: ['use1-az4', 'use1-az6'] } });
    expect(sorted(ofType(b.agents, 'AWS::EC2::Subnet').map(([, r]) => r.Properties!.AvailabilityZoneId as string))).toEqual(['use1-az4', 'use1-az4', 'use1-az6', 'use1-az6']);
    expect(() => build(minimalPlan(), { region: 'eu-south-2' })).toThrow(/network\.azIds/);
    // A deployment of open runners only needs no VPC, so no zones either.
    expect(() => build(planOf([runtime({ policy: null })]), { region: 'eu-south-2' })).not.toThrow();
  });

  it('more enforced egress policies than the VPC quota allows are refused at synth; an empty plan too', () => {
    const many = Array.from({ length: 5 }, (_, i) => runtime({ runner: `r${i}`, policy: { deniedHosts: [`h${i}.example`] } }));
    expect(() => build(planOf(many))).toThrow(/VPC/);
    expect(() => build(planOf(many.slice(0, 4)))).not.toThrow();
    expect(() => build(planOf([]))).toThrow(/plan\.empty/);
  });

  it('a runtime map too large for one AgentCore variable is refused at synth', () => {
    const many = Array.from({ length: 20 }, (_, i) => runtime({ runner: `runner-number-${i}`, policy: null }));
    expect(() => build(planOf(many))).toThrow(/GF_RUNTIME_MAP/);
  });
});

describe('the model-only role (L-20)', () => {
  const roleIdOf = (rt: Props): string => (rt.RoleArn as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
  const two = () => planOf([runtime({ runner: 'one', policy: null }), runtime({ runner: 'two', policy: null })]);

  it('one ModelOnlyRole per deployment, trusted only by the runner roles, for sts:AssumeRole alone', () => {
    const plan = two();
    const b = build(plan);
    const roles = modelRoles(b);
    expect(roles).toHaveLength(1);
    const runners = plan.runtimes.map((r) => runtimeNamed(b, runtimeName('gf', r.key)));
    // One statement per runner role: sts:AssumeRole, and that role as the principal. No account root, no service, no condition to widen it.
    expect(roles[0]!.trust).toEqual(runners.map((rt) => ({ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: { 'Fn::GetAtt': [roleIdOf(rt), 'Arn'] } } })));
    // No policy is attached to it but its own inline one: nothing else adds a grant.
    expect(policies(b).filter((p) => p.Roles.some((r) => r.Ref === roles[0]!.id))).toEqual([]);
    expect(ofType(b.agents, 'AWS::IAM::ManagedPolicy')).toEqual([]);
  });

  it('on the direct route its inline policy allows exactly MODEL_ONLY_ACTIONS, on the deployment\'s profiles and the foundation models behind them', () => {
    const b = build(minimalPlan(), { modelRoute: 'direct' });
    const [role] = modelRoles(b);
    const actions = [...new Set(role!.statements.flatMap(actionsOf))].sort();
    expect(actions).toEqual([...MODEL_ONLY_ACTIONS].sort());
    expect(role!.statements.every((s) => s.Effect === 'Allow')).toBe(true);
    const profiles = role!.statements.find((s) => s.Sid === 'ModelProfiles')!;
    expect(actionsOf(profiles).sort()).toEqual([...MODEL_ONLY_ACTIONS].sort());
    // The profiles: the models stack's exports, the same the runner role names.
    for (const r of [profiles.Resource].flat()) expect(JSON.stringify(r)).toMatch(/Fn::ImportValue.*Profile.*InferenceProfileArn/);
    const through = role!.statements.find((s) => s.Sid === 'ModelsThroughProfiles')!;
    expect([through.Resource].flat().map(text)).toContain('arn:<AWS::Partition>:bedrock:*::foundation-model/*');
    expect(through.Condition).toEqual({ StringEquals: { 'bedrock:InferenceProfileArn': profiles.Resource } });
    expect(role!.statements.map((s) => s.Sid).sort()).toEqual(['ModelProfiles', 'ModelsThroughProfiles']);
  });

  it('on the gateway route it allows exactly bedrock-agentcore:InvokeGateway on the deployment\'s gateway and bedrock:GetInferenceProfile on its profiles: no InvokeModel', () => {
    const b = build(minimalPlan());
    const [role] = modelRoles(b);
    const actions = [...new Set(role!.statements.flatMap(actionsOf))].sort();
    expect(actions).toEqual([...MODEL_GATEWAY_ACTIONS].sort());
    expect(MODEL_GATEWAY_ACTIONS).toEqual(['bedrock-agentcore:InvokeGateway', 'bedrock:GetInferenceProfile']);
    expect(actions.filter((a) => a.startsWith('bedrock:Invoke'))).toEqual([]);
    expect(role!.statements.map((s) => s.Sid).sort()).toEqual(['ModelGateway', 'ModelProfiles']);
    const gw = role!.statements.find((s) => s.Sid === 'ModelGateway')!;
    expect(actionsOf(gw)).toEqual(['bedrock-agentcore:InvokeGateway']);
    // By the gateway's ARN pattern (D-25), never an export.
    expect([gw.Resource].flat().map(text)).toEqual(['arn:<AWS::Partition>:bedrock-agentcore:us-east-1:<AWS::AccountId>:gateway/gf-models-??????????']);
    const profiles = role!.statements.find((s) => s.Sid === 'ModelProfiles')!;
    expect(actionsOf(profiles)).toEqual(['bedrock:GetInferenceProfile']);
    for (const r of [profiles.Resource].flat()) expect(JSON.stringify(r)).toMatch(/Fn::ImportValue.*Profile.*InferenceProfileArn/);
    expect(role!.statements.filter((s) => JSON.stringify(s.Resource).includes('foundation-model'))).toEqual([]);
  });

  it('each runner role may sts:AssumeRole on it, and nothing else is new; the runner gets its ARN as GF_MODEL_ROLE_ARN; the driver neither', () => {
    const plan = two();
    const b = build(plan);
    const [role] = modelRoles(b);
    const arn = { 'Fn::GetAtt': [role!.id, 'Arn'] };
    for (const r of plan.runtimes) {
      const rt = runtimeNamed(b, runtimeName('gf', r.key));
      const st = statementsOf(b, rt);
      const grant = st.filter((s) => JSON.stringify(s.Resource).includes(role!.id));
      expect(grant).toEqual([{ Sid: 'ModelOnlyRole', Effect: 'Allow', Action: 'sts:AssumeRole', Resource: arn }]);
      // The runner's statements: the AgentCore construct's, the image pull's, ours, and this one. No model grant (T1-3):
      // no ModelGateway, ModelProfiles or ModelsThroughProfiles.
      expect(st.map((s) => s.Sid ?? `(${actionsOf(s).join(' ')})`).sort()).toEqual([
        '(ecr:BatchCheckLayerAvailability ecr:GetDownloadUrlForLayer ecr:BatchGetImage)', '(ecr:GetAuthorizationToken)', 'CloudWatchMetrics', 'DataKey', 'DescribeLogGroups', 'GetAgentAccessToken', 'LedgerItems', 'LogGroupAccess', 'LogStreamAccess',
        'ModelOnlyRole', 'ModelParameters', 'RunFiles', 'RunFilesListing', 'RunItems', 'SpillListing', 'SpillObjects', 'Transcripts', 'TreeSecrets', 'TreeSecretsBatch',
        'TreeSnapshots', 'WorkerRoleTags', 'WorkerRoles', 'XRayAccess',
      ].sort());
      expect((rt.EnvironmentVariables as Props).GF_MODEL_ROLE_ARN).toEqual(arn);
    }
    const driver = runtimeNamed(b, runtimeName('gf', 'driver'));
    expect(JSON.stringify(statementsOf(b, driver))).not.toContain(role!.id);
    expect((driver.EnvironmentVariables as Props).GF_MODEL_ROLE_ARN).toBeUndefined();
  });
});
