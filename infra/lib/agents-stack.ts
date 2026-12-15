// The agents stack: the driver's AgentCore runtime and one runner runtime per planned runtime (InfraPlan.runtimes), each
// with its image, network mode, execution role and the environment `loadConfig` reads; the driver gets the runtime map
// (`GF_RUNTIME_MAP`), keyed by the plan's runtime keys, and the same map is the SSM parameter `/<prefix>/runtime-map` the
// entry Lambdas read (no cross-stack export: a runner a tree change replaces blocks no deploy).
// @anchor deviation D-22 D-25 D-31 L-13 L-20: the AgentCore runtimes of the driver and the runners, their images, networks, roles (no model grant on the runners) and environment; a shape sets memory only; the model-only role the runners' sessions sign model calls with, directly or through the gateway; each runner's run files (D-31) under its own tree's prefix
import { createHash } from 'node:crypto';
import { ArnFormat, Aws, CfnElement, CfnOutput, Duration, Lazy, Size, Stack, Stage, Validations } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import { AgentRuntimeArtifact, PlatformVersion, ProtocolType, Runtime, RuntimeNetworkConfiguration } from 'aws-cdk-lib/aws-bedrockagentcore';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { CompositePrincipal, PolicyDocument, PolicyStatement, Role } from 'aws-cdk-lib/aws-iam';
import { ParameterTier, StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { MODEL_GATEWAY_ACTIONS } from '@glass-factory/agent-host';
import { deployedParameter, FILES_PREFIX, scheduleKey, sessionTagValue, SPILL_PREFIX, TRANSCRIPTS_PREFIX, webhookKey } from '@glass-factory/aws';
import type { Deployed } from '@glass-factory/aws';
import type { InfraPlan, PlannedRuntime } from '../../tools/infra/plan.ts';
import { anchor } from './anchors.ts';
import { azIdsFor } from './config.ts';
import type { DeployConfig } from './config.ts';
import { dataBucketName } from './data-stack.ts';
import type { DataStack } from './data-stack.ts';
import { stageDriverContext, stageRunnerContext } from './images.ts';
import { gatewayArnPattern } from './models-stack.ts';
import type { ModelsStack } from './models-stack.ts';
import { EgressVpc, enforced } from './network.ts';

/** AgentCore's runtime name rule (aws-bedrockagentcore RuntimeProps.runtimeName, and the CloudFormation schema). */
export const RUNTIME_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
/** AgentCore takes an environment variable value of at most this many characters. */
export const ENV_VALUE_MAX = 2048;
/** The SSM parameter holding the runtime map, which the entry, webhook and schedule Lambdas read (`GF_RUNTIME_MAP_PARAM`). */
export const runtimeMapParameter = (prefix: string): string => `/${prefix}/runtime-map`;
/** A standard SSM parameter's largest value. */
const DEPLOYED_MAX = 4096;
/** Sessions idle this long end; no session lives longer than the maximum. */
export const IDLE_TIMEOUT = Duration.minutes(15);
export const MAX_LIFETIME = Duration.hours(8);
/**
 * At most this many VPCs (one per distinct enforced egress policy) per deployment: each takes a VPC, a NAT gateway and
 * an Elastic IP, of which a region has 5 by default, and one is left for the account's own use.
 */
export const MAX_VPCS = 4;
/** The tag a role must carry for a runner to assume it (S-046). */
export const WORKER_ROLE_TAG = 'glass-factory:worker-role';
/** The session tags a runner sets when it assumes a worker role (packages/aws sts.ts), and the only ones it may set. */
export const WORKER_SESSION_TAGS = ['gf-tree', 'gf-run', 'gf-worker'] as const;

/**
 * The AgentCore name of a runtime: `<prefix>_<key>_<hash>`, every character AgentCore refuses (a runtime key has
 * hyphens) as `_`, the key cut to fit 48 characters, and the first 8 hex characters of the key's sha256 last, so two
 * keys that read alike (`a-b`, `a_b`) or share a long beginning still get two names. The same key always gets the same
 * name. The runtime map stays keyed by the runtime key itself.
 */
export function runtimeName(prefix: string, key: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const head = safe(prefix);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 8);
  const room = 48 - head.length - hash.length - 2;
  const body = safe(key).slice(0, Math.max(0, room)).replace(/_+$/, '');
  const name = body === '' ? `${head}_${hash}` : `${head}_${body}_${hash}`;
  if (!RUNTIME_NAME.test(name)) throw new Error(`agents: no AgentCore runtime name for prefix "${prefix}" and key "${key}" (got "${name}")`);
  return name;
}

/**
 * About how many characters `GF_RUNTIME_MAP` takes once deployed: each entry's key, its ARN (at most ~80 characters
 * plus the runtime name) and the JSON around it.
 */
export function runtimeMapSize(prefix: string, plan: InfraPlan): number {
  return 2 + plan.runtimes.reduce((n, rt) => n + rt.key.length + runtimeName(prefix, rt.key).length + 90, 0);
}

export interface AgentsStackProps extends StackProps {
  config: DeployConfig;
  plan: InfraPlan;
  data: DataStack;
  models: ModelsStack;
  /** packages/agent-host/Dockerfile.driver. */
  driverDockerfile: string;
  /** The agent-host bundle (`npm run build -w @glass-factory/agent-host` writes packages/agent-host/dist). */
  agentHostDist: string;
}

export class AgentsStack extends Stack {
  readonly driver: Runtime;
  /** Runtime key (`InfraPlan.runtimes[].key`) to its runner runtime. */
  readonly runners: Record<string, Runtime> = {};
  /** Runtime key to runtime ARN (tokens): the driver's `GF_RUNTIME_MAP`, and the entry Lambdas' parameter (Task 10, R4). */
  readonly runtimeMap: Record<string, string> = {};
  /** The JSON of `runtimeMap` (a token), as the driver gets it. */
  readonly runtimeMapJson: string;
  /** The staged build context of each image: `driver`, and each runner by runtime key. */
  readonly imageContexts: Record<string, string> = {};
  /**
   * The export name of the driver's runtime ARN (`<prefix>-driver-runtime-arn`): the carrier imports it by this name,
   * so the carrier's IAM finding on the driver's endpoints reads the same in every synth.
   */
  readonly driverArnExport: string;
  /** One VPC per egress policy that needs enforcing, by policy key. */
  readonly networks: Record<string, EgressVpc> = {};
  /**
   * The model-only role (L-20): trusted by the runner roles only; its policy allows model calls and nothing else. Each
   * runner's sessions sign their model calls with a role session of it (`GF_MODEL_ROLE_ARN`), never with the runner's.
   */
  readonly modelRole: Role;

  constructor(scope: Construct, id: string, props: AgentsStackProps) {
    super(scope, id, props);
    const { config, plan, data, models } = props;
    anchor(this, 'support');
    const outdir = Stage.of(this)!.outdir;
    const common = {
      GF_PREFIX: config.prefix, AWS_REGION: Aws.REGION, GF_RUNS_TABLE: data.runsTable.tableName, GF_LEDGER_TABLE: data.ledgerTable.tableName,
      GF_TREES_BUCKET: data.treesBucket.bucketName, GF_SESSIONS_BUCKET: data.sessionsBucket.bucketName,
      // The deployment's cost caps: both hosts' ledgers apply them under each tree's own limits (M-14).
      GF_CAPS: JSON.stringify({ runUsd: config.caps.runUsd, dayUsd: config.caps.dayUsd, totalUsd: config.caps.totalUsd }),
      // The provisioned logical models: both roles may read only their parameters (modelParameters), so the hosts never
      // ask SSM for another; a tree naming one is refused as model.unknown (I-3).
      GF_MODELS: Object.keys(config.models).sort().join(','),
    };

    for (const rt of plan.runtimes) {
      const name = runtimeName(config.prefix, rt.key);
      const dir = stageRunnerContext(outdir, name, { dockerImage: rt.dockerImage, arch: rt.arch, setupCommands: rt.setupCommands }, props.agentHostDist);
      this.imageContexts[rt.key] = dir;
      const runner = new Runtime(this, `Runner${name}`, {
        runtimeName: name,
        description: `Runner ${rt.runner} of tree ${rt.tree} (egress ${rt.policy.mode}); workers ${rt.workers.join(', ')}`.slice(0, 1200),
        agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(dir, { platform: rt.arch === 'x86_64' ? Platform.LINUX_AMD64 : Platform.LINUX_ARM64 }),
        networkConfiguration: this.networkFor(rt, config, data),
        protocolConfiguration: ProtocolType.HTTP,
        // AgentCore runs x86_64 images on platform V2 only; aarch64 keeps the service default.
        ...(rt.arch === 'x86_64' ? { platformVersion: PlatformVersion.V2 } : {}),
        // AgentCore sizes a session by memory only (S-097, L-13): instanceShape.vcpus has no setting here.
        ...(rt.shape !== null ? { minimumMemory: Size.gibibytes(rt.shape.memoryGb) } : {}),
        lifecycleConfiguration: { idleRuntimeSessionTimeout: IDLE_TIMEOUT, maxLifetime: MAX_LIFETIME },
        // The model-only role is made once every runner role exists (it trusts them all): its ARN is resolved at synth.
        environmentVariables: { ...common, GF_ROLE: 'runner', GF_MODEL_ROLE_ARN: Lazy.string({ produce: () => this.modelRole.roleArn }) },
      });
      anchor(runner, ['S-069', 'S-092', 'S-093', 'S-096', 'S-098', 'D-22', 'L-13']);
      anchor(runner.role, ['S-041', 'S-046']);
      this.runnerPolicy(runner, rt, config, data);
      this.runners[rt.key] = runner;
      this.runtimeMap[rt.key] = runner.agentRuntimeArn;
    }

    this.modelRole = this.modelOnlyRole(config, models);

    // One ARN is at most ~80 characters plus the runtime name: refuse a map AgentCore would refuse at deploy.
    const estimate = runtimeMapSize(config.prefix, plan);
    if (estimate > ENV_VALUE_MAX) {
      throw new Error(`agents: GF_RUNTIME_MAP for ${plan.runtimes.length} runtimes would be about ${estimate} characters, over AgentCore's ${ENV_VALUE_MAX} per variable; deploy fewer runtimes per stack`);
    }
    this.runtimeMapJson = this.toJsonString(this.runtimeMap);
    // Standard tier: the map is held to ENV_VALUE_MAX (2048) characters above, well inside the tier's 4 KB.
    new StringParameter(this, 'RuntimeMapParameter', {
      parameterName: runtimeMapParameter(config.prefix), stringValue: this.runtimeMapJson, tier: ParameterTier.STANDARD,
      description: 'GF_RUNTIME_MAP: runtime key to runner runtime ARN, for the entry, webhook and schedule Lambdas',
    });
    // What this deployment provisions, so the entry and webhook Lambdas refuse a tree republished without a redeploy
    // (run.infra-stale) and gf publish-tree --deployed warns before publishing one (M-2).
    const deployed: Deployed = {
      runtimes: plan.runtimes.map((r) => r.key).sort(),
      models: Object.keys(config.models).sort(),
      webhooks: [...new Set(plan.webhooks.map((w) => webhookKey(w.tree, w.name)))].sort(),
      schedules: [...new Set(plan.schedules.map((s) => scheduleKey(s.tree, s.automation)))].sort(),
    };
    const deployedJson = JSON.stringify(deployed);
    if (deployedJson.length > DEPLOYED_MAX) {
      throw new Error(`agents: the deployed list is ${deployedJson.length} characters, over the ${DEPLOYED_MAX} of a standard SSM parameter; deploy fewer trees per deployment`);
    }
    new StringParameter(this, 'DeployedParameter', {
      parameterName: deployedParameter(config.prefix), stringValue: deployedJson, tier: ParameterTier.STANDARD,
      description: 'What this deployment provisions: runtime keys, models, webhooks and schedules (run.infra-stale)',
    });

    const driverName = runtimeName(config.prefix, 'driver');
    this.imageContexts.driver = stageDriverContext(outdir, props.driverDockerfile, props.agentHostDist);
    this.driver = new Runtime(this, 'Driver', {
      runtimeName: driverName,
      description: `${config.prefix}: the run driver (engine and carrier ops)`,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(this.imageContexts.driver, { file: 'Dockerfile.driver', platform: Platform.LINUX_ARM64 }),
      networkConfiguration: RuntimeNetworkConfiguration.usingPublicNetwork(),
      protocolConfiguration: ProtocolType.HTTP,
      lifecycleConfiguration: { idleRuntimeSessionTimeout: IDLE_TIMEOUT, maxLifetime: MAX_LIFETIME },
      environmentVariables: { ...common, GF_ROLE: 'driver', GF_EVENTS_QUEUE_URL: data.eventsQueue.queueUrl, GF_RUNTIME_MAP: this.runtimeMapJson },
    });
    anchor(this.driver, ['D-1', 'D-22']);
    this.driverPolicy(this.driver, config, data);

    this.driverArnExport = `${config.prefix}-driver-runtime-arn`;
    new CfnOutput(this, 'DriverRuntimeArn', { value: this.driver.agentRuntimeArn, exportName: this.driverArnExport, description: 'GF_DRIVER_RUNTIME_ARN of the invoke-driver Lambda' });
    new CfnOutput(this, 'RuntimeMap', { value: this.runtimeMapJson, description: 'GF_RUNTIME_MAP: runtime key to runner runtime ARN' });
  }

  /**
   * The model-only role (L-20), one per deployment: trusted by the runner roles alone. Its inline policy allows, on the
   * direct route, exactly `MODEL_ONLY_ACTIONS` on the deployment's profiles and the models behind them; on the gateway
   * route, exactly `MODEL_GATEWAY_ACTIONS`: `InvokeGateway` on the deployment's gateway and `GetInferenceProfile` on its
   * profiles, and no `InvokeModel*` (D-25: every model call goes through the gateway). Each runner role may assume it
   * (`ModelOnlyRole`), and nothing else is granted for it. A runner assumes it per session (chained, so for an hour at
   * most) and keeps the credentials in the session's credential_process file; the runner's own role, which makes no
   * model call, stays with the host, which a session's tools cannot read.
   */
  private modelOnlyRole(config: DeployConfig, models: ModelsStack): Role {
    const runners = Object.values(this.runners);
    if (runners.length === 0) throw new Error('agents: the model-only role needs at least one runner to trust');
    const viaGateway = config.modelRoute === 'gateway';
    const statements = viaGateway
      ? [
        // Claude Code reads its profiles' details from the Bedrock control plane, and invokes them through the gateway,
        // by the gateway's ARN pattern, never its export (a route switch then never meets an export in use).
        new PolicyStatement({ sid: 'ModelProfiles', actions: MODEL_GATEWAY_ACTIONS.filter((a) => a.startsWith('bedrock:')), resources: models.profileArns }),
        new PolicyStatement({
          sid: 'ModelGateway', actions: MODEL_GATEWAY_ACTIONS.filter((a) => a.startsWith('bedrock-agentcore:')),
          resources: [gatewayArnPattern(config.prefix, config.region, Aws.PARTITION, Aws.ACCOUNT_ID)],
        }),
      ]
      : models.modelOnlyStatements();
    const role = new Role(this, 'ModelOnlyRole', {
      assumedBy: new CompositePrincipal(...runners.map((r) => r.role)),
      description: `${config.prefix}: the model-only role a runner's sessions sign model calls with (L-20); model calls only`,
      maxSessionDuration: Duration.hours(1),
      inlinePolicies: { ModelsOnly: new PolicyDocument({ statements }) },
    });
    anchor(role, ['L-20']);
    for (const r of runners) r.role.addToPrincipalPolicy(new PolicyStatement({ sid: 'ModelOnlyRole', actions: ['sts:AssumeRole'], resources: [role.roleArn] }));
    if (!viaGateway) Validations.of(role).acknowledge(...models.profileAcks().map(([id, reason]) => ({ id, reason })));
    return role;
  }

  /** Public mode for an open policy; otherwise the VPC of the runtime's policy (made once per policy key). */
  private networkFor(rt: PlannedRuntime, config: DeployConfig, data: DataStack): RuntimeNetworkConfiguration {
    if (!enforced(rt.policy)) return RuntimeNetworkConfiguration.usingPublicNetwork();
    let net = this.networks[rt.policy.key];
    if (net === undefined) {
      const count = Object.keys(this.networks).length + 1;
      if (count > MAX_VPCS) {
        throw new Error(`agents: the trees need ${count} or more distinct enforced egress policies, each a VPC with a NAT gateway and an Elastic IP; at most ${MAX_VPCS} fit the default quota of 5 per region; share network policies between runners`);
      }
      net = anchor(new EgressVpc(this, `Egress${rt.policy.key}`, {
        prefix: config.prefix, region: config.region, policy: rt.policy, azIds: azIdsFor(config), modelRoute: config.modelRoute,
        // What a runner reads and writes (runnerPolicy): the runner role still limits each runner to its own tree.
        buckets: [
          { name: dataBucketName(config.prefix, 'trees', config.region), keys: ['*'] },
          { name: dataBucketName(config.prefix, 'sessions', config.region), keys: [`${SPILL_PREFIX}/*`, `${TRANSCRIPTS_PREFIX}/*`, `${FILES_PREFIX}/*`], deletes: [`${FILES_PREFIX}/*`] },
        ],
        tables: [data.runsTable.tableArn, data.ledgerTable.tableArn],
      }), ['S-042', 'S-044', 'L-12']);
      this.networks[rt.policy.key] = net;
    }
    return RuntimeNetworkConfiguration.usingVpc(this, { vpc: net.vpc, vpcSubnets: net.subnets, securityGroups: [net.securityGroup] });
  }

  /** An object ARN in a data bucket, from the bucket's fixed name (no cross-stack import, so its cdk-nag finding reads the same every synth). */
  private objects(config: DeployConfig, kind: 'trees' | 'sessions', keys: string): string {
    return `arn:${Aws.PARTITION}:s3:::${dataBucketName(config.prefix, kind, config.region)}/${keys}`;
  }

  /** How cdk-nag prints such an ARN in a finding id. */
  private static nagObjects(config: DeployConfig, kind: 'trees' | 'sessions', keys: string): string {
    return `arn:<AWS::Partition>:s3:::${config.prefix}-${kind}-<AWS::AccountId>-${config.region}/${keys}`;
  }

  /**
   * What both roles need: the run and ledger items, the spill objects (listed by prefix only), tree snapshots, secrets,
   * the data key. `tree` is the tree a runner serves (its snapshots and secrets only); the driver's is `''` (all trees).
   */
  private shared(rt: Runtime, config: DeployConfig, data: DataStack, runItems: string[], spill: string[], tree: string): void {
    const add = (s: PolicyStatement) => rt.addToRolePolicy(s);
    if (runItems.length > 0) add(new PolicyStatement({ sid: 'RunItems', actions: runItems.map((a) => `dynamodb:${a}`), resources: [data.runsTable.tableArn] }));
    add(new PolicyStatement({ sid: 'LedgerItems', actions: ['dynamodb:BatchGetItem', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem'], resources: [data.ledgerTable.tableArn] }));
    // Spilled states are keyed by tree (runs/<tree>/…): a runner reads only its own tree's, the driver every tree's (I-2).
    add(new PolicyStatement({ sid: 'SpillObjects', actions: spill.map((a) => `s3:${a}`), resources: [this.objects(config, 'sessions', `${SPILL_PREFIX}/${tree}*`)] }));
    // A missing spill object answers 404, not 403, only with ListBucket; it is limited to the spill prefix (Task 4, M-2).
    add(new PolicyStatement({
      sid: 'SpillListing', actions: ['s3:ListBucket'], resources: [data.sessionsBucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [`${SPILL_PREFIX}/${tree}`, `${SPILL_PREFIX}/${tree}*`] } },
    }));
    add(new PolicyStatement({ sid: 'TreeSnapshots', actions: ['s3:GetObject'], resources: [this.objects(config, 'trees', `${tree}*`)] }));
    add(new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'], resources: [data.key.keyArn] }));
    add(new PolicyStatement({
      sid: 'TreeSecrets', actions: ['secretsmanager:GetSecretValue'],
      resources: [this.formatArn({ service: 'secretsmanager', resource: 'secret', resourceName: `${config.prefix}/${tree}*`, arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
    }));
    // BatchGetSecretValue and ListSecrets take no resource (each value read is still checked against TreeSecrets).
    add(new PolicyStatement({ sid: 'TreeSecretsBatch', actions: ['secretsmanager:BatchGetSecretValue', 'secretsmanager:ListSecrets'], resources: ['*'] }));
  }

  /** The findings every runtime role has, each with its reason: the L2 runtime's own grants, and the shared statements above. */
  private static sharedAcks(config: DeployConfig, extraStar: string, tree: string): [string, string][] {
    const which = tree === '' ? 'every tree (the driver starts runs of all of them)' : `tree ${tree.slice(0, -1)}, the one this runner serves`;
    const at = `${config.region}:<AWS::AccountId>`;
    return [
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:logs:${at}:log-group:/aws/bedrock-agentcore/runtimes/*]`,
        'Granted by the AgentCore Runtime construct: the service creates each runtime\'s log groups under /aws/bedrock-agentcore/runtimes/ with names that carry its generated runtime id, unknown at synth.'],
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:logs:${at}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*]`,
        'Granted by the AgentCore Runtime construct: log streams of the runtime\'s own log groups (under /aws/bedrock-agentcore/runtimes/), one per session, named by the service.'],
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:logs:${at}:log-group:*]`,
        'Granted by the AgentCore Runtime construct: logs:DescribeLogGroups is a list call that IAM evaluates against every log group of the account and region; it reads names only.'],
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:bedrock-agentcore:${at}:workload-identity-directory/default/workload-identity/*]`,
        'Granted by the AgentCore Runtime construct: the workload identity of a runtime is created by the service in the default directory under a generated name.'],
      ['AwsSolutions-IAM5[Resource::*]',
        `Actions that take no resource: X-Ray trace writes and cloudwatch:PutMetricData (namespace-conditioned) from the AgentCore Runtime construct, ecr:GetAuthorizationToken for the image pull, and secretsmanager:BatchGetSecretValue and ListSecrets (each value is still checked against the ${config.prefix}/${tree}* GetSecretValue grant)${extraStar}.`],
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:${at}:secret:${config.prefix}/${tree}*]`,
        `Tree secrets are created by the owner at deploy time as ${config.prefix}/<tree>/<name> (with a suffix Secrets Manager adds); the grant names the secrets of ${which}, not each secret.`],
      [`AwsSolutions-IAM5[Resource::${AgentsStack.nagObjects(config, 'trees', `${tree}*`)}]`,
        `Tree snapshots are read-only objects at <tree>/<commit>/… published by gf publish-tree; any published commit may be pinned by a run, so the snapshots of ${which} are readable (GetObject only).`],
      [`AwsSolutions-IAM5[Resource::${AgentsStack.nagObjects(config, 'sessions', `${SPILL_PREFIX}/${tree}*`)}]`,
        `Run states too large for their item spill to content-addressed keys ${SPILL_PREFIX}/<tree>/<run>/v<version>-<sha256>.json.gz of the sessions bucket; only the spilled states of ${which} are granted.`],
    ];
  }

  private runnerPolicy(rt: Runtime, planned: PlannedRuntime, config: DeployConfig, data: DataStack): void {
    const tree = `${planned.tree}/`;
    this.shared(rt, config, data, ['GetItem'], ['GetObject'], tree);
    const add = (s: PolicyStatement) => rt.addToRolePolicy(s);
    // Transcripts are keyed by tree (transcripts/<tree>/…): a runner reaches only its own tree's sessions' (I-2). The runs
    // table's GetItem cannot be narrowed the same way: its key is RUN#<run>, which names no tree (L-20).
    add(new PolicyStatement({ sid: 'Transcripts', actions: ['s3:GetObject', 's3:PutObject'], resources: [this.objects(config, 'sessions', `${TRANSCRIPTS_PREFIX}/${tree}*`)] }));
    // Run files (D-31) are keyed by tree too (files/<tree>/<run>/<name>): a runner publishes and reads only its own
    // tree's, deletes one put past a run's count in a race, and lists them (a run's count, what goes into gf-in/) only under that prefix.
    add(new PolicyStatement({ sid: 'RunFiles', actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], resources: [this.objects(config, 'sessions', `${FILES_PREFIX}/${tree}*`)] }));
    add(new PolicyStatement({
      sid: 'RunFilesListing', actions: ['s3:ListBucket'], resources: [data.sessionsBucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [`${FILES_PREFIX}/${tree}*`] } },
    }));
    // No model grant (L-20): the host makes no model call. Its sessions sign theirs with the model-only role
    // (`ModelOnlyRole` below), on either route.
    add(this.modelParameters(config));
    // Worker runs federate only into roles marked for it, in this account or another (S-046), and only as this
    // runner's own tree: the session's gf-tree tag must be the tree, so a role whose trust policy requires
    // aws:RequestTag/gf-tree is out of every other tree's reach, a worker tool's hand-made AssumeRole included. The
    // session carries only the three tags the runtime sets (gf-tree, gf-run, gf-worker). Two statements: iam:ResourceTag
    // is the documented key for AssumeRole; whether TagSession evaluates it is a sandbox check (Task 12).
    const workerRoles = `arn:${Aws.PARTITION}:iam::*:role/*`;
    // The tree as the runner tags it: the same sanitiser, so the allowed value is the value sent.
    const treeTag = sessionTagValue(planned.tree);
    add(new PolicyStatement({
      sid: 'WorkerRoles', actions: ['sts:AssumeRole'], resources: [workerRoles],
      conditions: { StringEquals: { [`iam:ResourceTag/${WORKER_ROLE_TAG}`]: 'true', 'aws:RequestTag/gf-tree': treeTag } },
    }));
    add(new PolicyStatement({
      sid: 'WorkerRoleTags', actions: ['sts:TagSession'], resources: [workerRoles],
      conditions: {
        StringEquals: { 'aws:RequestTag/gf-tree': treeTag },
        'ForAllValues:StringEquals': { 'aws:TagKeys': [...WORKER_SESSION_TAGS] },
      },
    }));
    this.acknowledgeRuntimeRole(rt, [
      ...AgentsStack.sharedAcks(config, '', tree),
      [`AwsSolutions-IAM5[Resource::${AgentsStack.nagObjects(config, 'sessions', `${TRANSCRIPTS_PREFIX}/${tree}*`)}]`,
        `Session transcripts are written and read at content-addressed keys ${TRANSCRIPTS_PREFIX}/<tree>/<session>/<hash>/<file> of the sessions bucket; only tree ${planned.tree}'s are granted.`],
      [`AwsSolutions-IAM5[Resource::${AgentsStack.nagObjects(config, 'sessions', `${FILES_PREFIX}/${tree}*`)}]`,
        `Run files (D-31) are published and read at ${FILES_PREFIX}/<tree>/<run>/<name> of the sessions bucket, one prefix per run, made at run time; only tree ${planned.tree}'s are granted.`],
      ['AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:iam::*:role/*]',
        `S-046: a runner may assume only roles tagged ${WORKER_ROLE_TAG}=true (condition iam:ResourceTag), in this account or another, and tag the session only with its own tree (aws:RequestTag/gf-tree) and the runtime's three keys (aws:TagKeys); which roles carry the tag, and which trust the runner, is the role owner's choice, so they cannot be listed at synth.`],
    ]);
  }

  private driverPolicy(rt: Runtime, config: DeployConfig, data: DataStack): void {
    this.shared(rt, config, data, ['GetItem', 'PutItem'], ['GetObject', 'PutObject', 'DeleteObject'], '');
    const add = (s: PolicyStatement) => rt.addToRolePolicy(s);
    add(new PolicyStatement({ sid: 'Events', actions: ['sqs:SendMessage'], resources: [data.eventsQueue.queueArn] }));
    // driver.start maps every model of the run's tree before the run starts (L-16).
    add(this.modelParameters(config));
    const runners = Object.values(this.runners);
    if (runners.length > 0) {
      add(new PolicyStatement({
        sid: 'StepSessions', actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: runners.flatMap((r) => [r.agentRuntimeArn, `${r.agentRuntimeArn}/runtime-endpoint/*`]),
      }));
    }
    // The carrier's callbacks, on the carrier by its name (a reference would make the stacks depend on each other in a
    // cycle): the scope answer-gate's SendTaskSuccess has, so every core smoke proves both (final review M-3).
    add(new PolicyStatement({
      sid: 'CarrierCallbacks', actions: ['states:SendTaskSuccess', 'states:SendTaskFailure', 'states:SendTaskHeartbeat'],
      resources: [`arn:${Aws.PARTITION}:states:${Aws.REGION}:${Aws.ACCOUNT_ID}:stateMachine:${config.prefix}-carrier`],
    }));
    this.acknowledgeRuntimeRole(rt, [
      ...AgentsStack.sharedAcks(config, '', ''),
      ...runners.map((r): [string, string] => [
        `AwsSolutions-IAM5[Resource::<${this.getLogicalId(r.node.findChild('Resource') as CfnElement)}.AgentRuntimeArn>/runtime-endpoint/*]`,
        `The driver steps sessions on runner runtime ${r.node.id} through its endpoints, which AgentCore creates (DEFAULT and per version); only that runtime's endpoints are granted.`,
      ]),
    ]);
  }

  /** The model parameters, each by name. A model the deployment does not provision has no parameter (model.unknown); a denied read is a misconfigured role and fails loudly. */
  private modelParameters(config: DeployConfig): PolicyStatement {
    return new PolicyStatement({
      sid: 'ModelParameters', actions: ['ssm:GetParameter'],
      resources: [...Object.keys(config.models).sort(), 'route'].map((m) => this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${config.prefix}/models/${m}` })),
    });
  }

  private acknowledgeRuntimeRole(rt: Runtime, acks: [string, string][]): void {
    const policy = rt.role.node.tryFindChild('DefaultPolicy');
    if (policy === undefined) throw new Error(`agents: ${rt.node.path} has no role policy to acknowledge on`);
    for (const [id, reason] of acks) Validations.of(policy).acknowledge({ id, reason });
  }
}
