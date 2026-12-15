// The models stack: one application inference profile per logical model in the config (AWS's cost-attribution unit,
// copied from a system-defined profile), its ARN in SSM at /<prefix>/models/<logical>, and the model route at
// /<prefix>/models/route. The runtime maps logical names to ARNs only through these parameters (SsmModelResolver).
//
// On the gateway route (D-25, the default) the stack adds the one AgentCore Gateway every model call goes through: IAM
// (SigV4) inbound auth, ONE provider inference target in front of Bedrock runtime whose models are this deployment's
// profile ARNs (no name mapping, no second target, so no cross-model routing or fallback), a token-per-minute limit on
// that target, and a response interceptor Lambda that sends a `model.call` record per call to the events queue. The
// route parameter then holds the gateway's URL. Property names: CloudFormation's AWS::BedrockAgentCore::GatewayTarget
// `TargetConfiguration.Inference.Provider` (docs/sandbox/spike-01-report.md), typed in this aws-cdk-lib's L1.
// @anchor support: the application inference profiles of the logical models, their SSM parameters, and the model gateway of the gateway route
import { Aws, Duration, Fn, Stack, Validations } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import { CfnApplicationInferenceProfile } from 'aws-cdk-lib/aws-bedrock';
import { CfnGateway, CfnGatewayRateLimit, CfnGatewayTarget } from 'aws-cdk-lib/aws-bedrockagentcore';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { ParameterTier, StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { MODEL_ONLY_ACTIONS } from '@glass-factory/agent-host';
import { anchor } from './anchors.ts';
import type { DeployConfig } from './config.ts';
import { acknowledgeFunction, repoFunction } from './data-stack.ts';
import type { DataStack } from './data-stack.ts';

export interface ModelsStackProps extends StackProps {
  config: DeployConfig;
  /** The logical models the trees use (`InfraPlan.models`): each must be in the config. */
  used: string[];
  /** The events queue and its key: the gateway's interceptor sends its records there. */
  data: DataStack;
}

/** The model gateway's name. */
export const gatewayName = (prefix: string): string => `${prefix}-models`;
/**
 * IAM resource pattern of the model gateway's ARN, built from its name: a gateway id is its name, a hyphen and 10
 * lower-case characters (CloudFormation's `GatewayIdentifier` pattern `^([0-9a-z][-]?){1,100}-[0-9a-z]{10}$`, on
 * AWS::BedrockAgentCore::GatewayRateLimit and GatewayTarget). Another stack scopes a grant by it without importing the
 * gateway's ARN, so switching the model route never meets an export in use.
 */
export const gatewayArnPattern = (prefix: string, region: string, partition: string, account: string): string =>
  `arn:${partition}:bedrock-agentcore:${region}:${account}:gateway/${gatewayName(prefix)}-${'?'.repeat(10)}`;
/** The name of the gateway's one inference target: a client may pin it as `<target>/<model>`. */
export const GATEWAY_TARGET = 'bedrock-profiles';
/** The target's token limit when the config sets none (`modelGateway.tokensPerMinute`): input and output tokens together. */
export const GATEWAY_TOKENS_PER_MINUTE = 1_000_000;
/** How many streamed events the interceptor gets per invocation: each batch reaches the caller after it returns. */
export const GATEWAY_MAX_EVENTS = 200;
/**
 * The target's operations: Bedrock InvokeModel and its stream (Claude Code's Bedrock client), and the Anthropic
 * messages API, which on a bedrock-runtime target needs the provider path (without it a call answers 200 with an
 * UnknownOperationException body, spike 1). Converse is not offered: the gateway refuses it (400, spike 1).
 */
export const GATEWAY_OPERATIONS: readonly { path: string; providerPath?: string }[] = [
  { path: '/model/{model}/invoke' },
  { path: '/model/{model}/invoke-with-response-stream' },
  { path: '/v1/messages', providerPath: '/anthropic/v1/messages' },
];

/** A construct id from a logical model name: `claude-haiku-5-5` → `ClaudeHaiku55`. */
const idOf = (logical: string): string => logical.split(/[^A-Za-z0-9]+/).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');

export class ModelsStack extends Stack {
  /** Logical model name to its application inference profile. */
  readonly profiles: Record<string, CfnApplicationInferenceProfile> = {};
  /** The id of each profile's source, the system-defined profile (`copyFrom`), by logical name. */
  readonly sources: Record<string, string> = {};
  /** The model gateway, on the gateway route only. */
  readonly gateway?: CfnGateway;
  /** The interceptor of the gateway's responses, on the gateway route only. */
  readonly interceptor?: NodejsFunction;

  constructor(scope: Construct, id: string, props: ModelsStackProps) {
    super(scope, id, props);
    const { config } = props;
    anchor(this, 'support');
    const missing = props.used.filter((m) => !Object.hasOwn(config.models, m)).sort();
    if (missing.length > 0) {
      throw new Error(`config.models: the trees use ${missing.join(', ')}, which deploy.config.json does not provision; add each with its copyFrom`);
    }
    for (const logical of Object.keys(config.models).sort()) {
      const copyFrom = config.models[logical]!.copyFrom;
      const profile = new CfnApplicationInferenceProfile(this, `${idOf(logical)}Profile`, {
        inferenceProfileName: `${config.prefix}-${logical}`,
        description: `${config.prefix}: logical model ${logical}`,
        modelSource: { copyFrom: this.formatArn({ service: 'bedrock', resource: 'inference-profile', resourceName: copyFrom }) },
      });
      this.profiles[logical] = profile;
      this.sources[logical] = copyFrom;
      new StringParameter(this, `${idOf(logical)}Parameter`, {
        parameterName: `/${config.prefix}/models/${logical}`, stringValue: profile.attrInferenceProfileArn, tier: ParameterTier.STANDARD,
        description: `The application inference profile of ${logical}`,
      });
    }
    let route: string = config.modelRoute;
    if (config.modelRoute === 'gateway') {
      const made = this.modelGateway(config, props.data);
      this.gateway = made.gateway;
      if (made.interceptor !== undefined) this.interceptor = made.interceptor;
      // The gateway's URL is `https://<host>/<protocol path>`: the route holds scheme and host, and the harness adds /inference.
      route = `https://${Fn.select(2, Fn.split('/', made.gateway.attrGatewayUrl))}`;
    }
    new StringParameter(this, 'RouteParameter', {
      parameterName: `/${config.prefix}/models/route`, stringValue: route, tier: ParameterTier.STANDARD,
      description: 'How sessions reach Bedrock: direct, or the URL of the model gateway',
    });
  }

  /** The ARNs of every profile (tokens). */
  get profileArns(): string[] {
    return Object.values(this.profiles).map((p) => p.attrInferenceProfileArn);
  }

  /**
   * The statements that let a role invoke the deployment's profiles and nothing else: the profiles themselves, and the
   * models and source system profiles behind them only through those profiles (an application profile routes each call
   * to its source's models in any region that source serves).
   */
  profileStatements(): PolicyStatement[] {
    const profiles = this.profileArns;
    return [
      new PolicyStatement({ sid: 'ModelProfiles', actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], resources: profiles }),
      new PolicyStatement({
        sid: 'ModelsThroughProfiles', actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:${Aws.PARTITION}:bedrock:*::foundation-model/*`,
          ...Object.values(this.sources).sort().map((src) => `arn:${Aws.PARTITION}:bedrock:*:${Aws.ACCOUNT_ID}:inference-profile/${src}`),
        ],
        conditions: { StringEquals: { 'bedrock:InferenceProfileArn': profiles } },
      }),
    ];
  }

  /**
   * The model-only role's statements (L-20): `MODEL_ONLY_ACTIONS` on the deployment's profiles, and the invoke actions
   * on the models and source profiles behind them only through those profiles, as `profileStatements` grants them.
   * Nothing else: a session signs its model calls with this role, and its tools hold the same credentials.
   */
  modelOnlyStatements(): PolicyStatement[] {
    const [, through] = this.profileStatements();
    return [new PolicyStatement({ sid: 'ModelProfiles', actions: [...MODEL_ONLY_ACTIONS], resources: this.profileArns }), through!];
  }

  /** cdk-nag's findings on `profileStatements`, each with its reason. */
  profileAcks(): [string, string][] {
    return [
      ['AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:bedrock:*::foundation-model/*]',
        'An application inference profile routes each call to its source profile\'s models in any region that profile serves; the statement applies only when bedrock:InferenceProfileArn is one of this deployment\'s own profiles.'],
      ...Object.values(this.sources).sort().map((src): [string, string] => [
        `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:bedrock:*:<AWS::AccountId>:inference-profile/${src}]`,
        `The system-defined profile ${src}, which one of this deployment's application profiles copies, serves from any of its regions; it is usable only through this deployment's own profiles (condition on bedrock:InferenceProfileArn).`,
      ]),
    ];
  }

  private modelGateway(config: DeployConfig, data: DataStack): { gateway: CfnGateway; interceptor?: NodejsFunction } {
    // Off unless asked for: the gateway passes the interceptor every request body (the prompt), and a request near
    // Lambda's 6 MB invoke limit may not reach it. The harness reports model calls itself (model.call events).
    const interceptor = config.modelGateway?.interceptor === true ? this.modelCallInterceptor(data) : undefined;

    // The gateway's own role: it signs the target's calls to Bedrock (outbound GATEWAY_IAM_ROLE) and invokes the
    // interceptor. The target's model list is not an allowlist (spike 1), so this policy is the real limit on models.
    const role = new Role(this, 'ModelGatewayRole', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID } } }),
      description: `${config.prefix}: the model gateway; invokes this deployment's inference profiles only, and its interceptor`,
    });
    for (const s of this.profileStatements()) role.addToPolicy(s);
    if (interceptor !== undefined) role.addToPolicy(new PolicyStatement({ sid: 'Interceptor', actions: ['lambda:InvokeFunction'], resources: [interceptor.functionArn] }));
    const policy = role.node.tryFindChild('DefaultPolicy')!;
    for (const [id, reason] of this.profileAcks()) Validations.of(policy).acknowledge({ id, reason });

    const gateway = new CfnGateway(this, 'ModelGateway', {
      name: gatewayName(config.prefix),
      description: `${config.prefix}: every model call of the deployment's sessions, to its inference profiles (D-25)`,
      authorizerType: 'AWS_IAM',
      roleArn: role.roleArn,
      ...(interceptor === undefined ? {} : {
        interceptorConfigurations: [{
          interceptor: { lambda: { arn: interceptor.functionArn } },
          interceptionPoints: ['RESPONSE'],
          // No request headers: they hold the caller's SigV4 signature and session token, and nothing the record needs.
          // The request body (the prompt) still comes: the only payload filter the gateway offers is RESPONSE_BODY,
          // which STREAM mode does not take.
          inputConfiguration: { passRequestHeaders: false },
          // A streamed response reaches the interceptor in batches and the caller after each one, never held to its end.
          responseInterceptionMode: 'STREAM',
          responseStreamingConfiguration: { maxEventsPerInvocation: GATEWAY_MAX_EVENTS },
        }],
      }),
    });
    gateway.node.addDependency(role);
    if (interceptor !== undefined) {
      // The L1 types both properties and the AgentCore guide documents them ("Types of interceptors": STREAM mode for
      // HTTP and inference targets), but the CloudFormation schema this CDK validates against predates them. Whether a
      // deploy accepts them is a sandbox check (Task 12); if it refuses, set modelGateway.interceptor to false (never
      // BUFFERED: it would hold every stream to its end, past the harness's API_TIMEOUT_MS on long answers).
      Validations.of(gateway).acknowledge({
        id: 'CloudFormation-Validate::F3002',
        reason: 'ResponseInterceptionMode and ResponseStreamingConfiguration are typed by this aws-cdk-lib L1 and documented for inference targets; the bundled validation schema predates them (sandbox check, Task 12).',
      });
    }
    const models = this.profileArns.map((model) => ({ model }));
    const target = new CfnGatewayTarget(this, 'ModelGatewayTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: GATEWAY_TARGET,
      description: `Bedrock runtime in ${config.region}, for this deployment's application inference profiles only`,
      credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
      targetConfiguration: {
        inference: {
          provider: {
            endpoint: `https://bedrock-runtime.${config.region}.${Aws.URL_SUFFIX}`,
            operations: GATEWAY_OPERATIONS.map((o) => ({ path: o.path, ...(o.providerPath === undefined ? {} : { providerPath: o.providerPath }), models })),
          },
        },
      },
    });
    const limit = new CfnGatewayRateLimit(this, 'ModelGatewayTokenLimit', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      description: `At most ${config.modelGateway?.tokensPerMinute ?? GATEWAY_TOKENS_PER_MINUTE} tokens per minute (input and output) through ${GATEWAY_TARGET}`,
      dimensionKeys: ['targetName'],
      entries: [{ dimensions: { targetName: GATEWAY_TARGET }, tokens: [{ rate: config.modelGateway?.tokensPerMinute ?? GATEWAY_TOKENS_PER_MINUTE, period: 'minute' }] }],
    });
    limit.node.addDependency(target);
    for (const r of [gateway, target, limit]) anchor(r, ['D-25']);
    return interceptor === undefined ? { gateway } : { gateway, interceptor };
  }

  /** The response interceptor: one `model.call` record per call to the events queue. */
  private modelCallInterceptor(data: DataStack): NodejsFunction {
    const fn = repoFunction(this, 'ModelCallInterceptor', 'packages/aws/src/lambdas/model-call.ts', { GF_EVENTS_QUEUE_URL: data.eventsQueue.queueUrl }, Duration.seconds(10));
    anchor(fn, 'support');
    fn.addToRolePolicy(new PolicyStatement({ sid: 'ModelCallRecords', actions: ['sqs:SendMessage'], resources: [data.eventsQueue.queueArn] }));
    fn.addToRolePolicy(new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [data.key.keyArn] }));
    acknowledgeFunction(fn, []);
    return fn;
  }
}
