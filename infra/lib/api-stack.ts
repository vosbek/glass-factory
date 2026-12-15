// The API stack: the HTTP API of the runs (IAM auth: start, list, read, events, files, gate answers, conformance) and of the
// webhooks (no gateway auth: the Lambda authenticates each delivery, throttled at the stage), the Lambdas behind it,
// and one EventBridge Scheduler schedule per cron trigger of the planned trees, which starts runs through the schedule
// Lambda.
// @anchor support: the runs and webhooks HTTP API, its Lambdas, and the schedules of the trees' cron triggers
import { dlqAlarm } from './alarms.ts';
import { ArnFormat, Aws, CfnOutput, Duration, RemovalPolicy, Stack, Token, Validations } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import { CfnStage, HttpApi, HttpMethod, HttpNoneAuthorizer, HttpStage, LogGroupLogDestination } from 'aws-cdk-lib/aws-apigatewayv2';
import type { HttpRoute } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpIamAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { SqsDestination } from 'aws-cdk-lib/aws-lambda-destinations';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnSchedule } from 'aws-cdk-lib/aws-scheduler';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { BY_START_SUMMARY_INDEX, deployedParameter, FILES_PREFIX } from '@glass-factory/aws';
import type { InfraPlan } from '../../tools/infra/plan.ts';
import { runtimeMapParameter } from './agents-stack.ts';
import type { AgentsStack } from './agents-stack.ts';
import { anchor } from './anchors.ts';
import { nagSpillObjects, SPILL_ACK_REASON, spillObjects } from './carrier-stack.ts';
import type { CarrierStack } from './carrier-stack.ts';
import type { DeployConfig } from './config.ts';
import { acknowledgeFunction, dataBucketName, repoFunction } from './data-stack.ts';
import type { DataStack } from './data-stack.ts';
import { scheduleName, toScheduleExpression } from './schedules.ts';

/** Lambda takes at most 4 KB for all of a function's environment variables, names and values together. */
export const LAMBDA_ENV_MAX = 4096;
/** What synth assumes for a value it only knows at deploy (a table name, an ARN): more than any of them takes. */
const TOKEN_ESTIMATE = 256;
/** The webhook route: no gateway auth (the Lambda authenticates each delivery), and its own throttle. */
export const HOOKS_ROUTE = 'POST /hooks/{tree}/{webhook}';
export const HOOKS_THROTTLE = { rateLimit: 10, burstLimit: 20 };
/** The stage's default throttle, for the IAM routes: a signed caller is held well below the account's own limit (M-8). */
export const API_THROTTLE = { rateLimit: 50, burstLimit: 100 };
/** How Scheduler retries a firing the schedule Lambda could not take, and how long a firing stays worth delivering. */
const SCHEDULE_RETRIES = 3;
const SCHEDULE_EVENT_AGE = Duration.hours(1);

export interface ApiStackProps extends StackProps {
  config: DeployConfig;
  plan: InfraPlan;
  data: DataStack;
  agents: AgentsStack;
  carrier: CarrierStack;
  /** `GF_CONFORMANCE` (conformance.ts). */
  conformance: string;
}

export class ApiStack extends Stack {
  readonly api: HttpApi;
  readonly entry: NodejsFunction;
  readonly webhook: NodejsFunction;
  readonly schedule: NodejsFunction;
  readonly runsApi: NodejsFunction;
  readonly answerGate: NodejsFunction;
  readonly scheduleDlq: Queue;
  readonly schedules: CfnSchedule[] = [];

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { config, plan, data, agents, carrier } = props;
    anchor(this, 'support');
    const fn = (fid: string, file: string, env: Record<string, string>) => {
      checkEnvironment(fid, env);
      return repoFunction(this, fid, `packages/aws/src/lambdas/${file}`, env);
    };
    const add = (f: NodejsFunction, s: PolicyStatement) => f.addToRolePolicy(s);

    // What startRunFromEntry reads (entryDepsFromEnv), for the entry, webhook and schedule Lambdas (R4).
    const startEnv = {
      GF_PREFIX: config.prefix, GF_TREES_BUCKET: data.treesBucket.bucketName, GF_STATE_MACHINE_ARN: carrier.stateMachine.stateMachineArn,
      // The runtime map by its parameter, read once per container: no export from the agents stack to import (I-3).
      GF_RUNTIME_MAP_PARAM: runtimeMapParameter(config.prefix),
      // What the deployment provisions (models, webhooks), read the same way (M-2).
      GF_DEPLOYED_PARAM: deployedParameter(config.prefix),
    };
    this.addStackDependency(agents, 'the runtime map parameter the entry Lambdas read');
    const runtimeMapArn = this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: runtimeMapParameter(config.prefix).slice(1) });
    const deployedArn = this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: deployedParameter(config.prefix).slice(1) });
    const treeObjects = `arn:${Aws.PARTITION}:s3:::${dataBucketName(config.prefix, 'trees', config.region)}/*`;
    const nagTreeObjects = `arn:<AWS::Partition>:s3:::${config.prefix}-trees-<AWS::AccountId>-${config.region}/*`;
    const commitParameters = this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${config.prefix}/trees/*/commit` });
    const startAcks: [string, string][] = [
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:ssm:${config.region}:<AWS::AccountId>:parameter/${config.prefix}/trees/*/commit]`,
        `A run starts on its tree's published commit, read from /${config.prefix}/trees/<tree>/commit (gf publish-tree writes it); any published tree may be started, so each tree's commit parameter is readable, and nothing else under /${config.prefix}.`],
      [`AwsSolutions-IAM5[Resource::${nagTreeObjects}]`,
        'A run starts on a snapshot read from <tree>/<commit>/ of the trees bucket (published by gf publish-tree); any published tree may be started, so its objects are readable (GetObject only).'],
    ];
    const starts = (f: NodejsFunction) => {
      add(f, new PolicyStatement({ sid: 'TreeCommits', actions: ['ssm:GetParameter'], resources: [commitParameters] }));
      add(f, new PolicyStatement({ sid: 'RuntimeMap', actions: ['ssm:GetParameter'], resources: [runtimeMapArn, deployedArn] }));
      add(f, new PolicyStatement({ sid: 'TreeSnapshots', actions: ['s3:GetObject'], resources: [treeObjects] }));
      carrier.stateMachine.grantStartExecution(f);
    };

    this.entry = fn('Entry', 'entry.ts', startEnv);
    starts(this.entry);
    add(this.entry, new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt'], resources: [data.key.keyArn] }));
    acknowledgeFunction(this.entry, startAcks);

    this.webhook = anchor(fn('Webhook', 'webhook.ts', { ...startEnv, GF_DELIVERIES_TABLE: data.deliveriesTable.tableName }), ['L-15', 'S-110']);
    starts(this.webhook);
    add(this.webhook, new PolicyStatement({ sid: 'Deliveries', actions: ['dynamodb:GetItem', 'dynamodb:PutItem'], resources: [data.deliveriesTable.tableArn] }));
    add(this.webhook, new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [data.key.keyArn] }));
    // Each webhook's own secret, `<prefix>/<tree>/<secretName>` plus the six characters Secrets Manager appends.
    const secrets = [...new Set(plan.webhooks.filter((w) => w.secretName !== '').map((w) => `${config.prefix}/${w.tree}/${w.secretName}`))].sort();
    if (secrets.length > 0) {
      add(this.webhook, new PolicyStatement({
        sid: 'WebhookSecrets', actions: ['secretsmanager:GetSecretValue'],
        resources: secrets.map((s) => this.formatArn({ service: 'secretsmanager', resource: 'secret', resourceName: `${s}-??????`, arnFormat: ArnFormat.COLON_RESOURCE_NAME })),
      }));
    }
    acknowledgeFunction(this.webhook, startAcks);

    this.scheduleDlq = new Queue(this, 'ScheduleDlq', { encryption: QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: Duration.days(14) });
    Validations.of(this.scheduleDlq).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason: 'This queue is itself the dead-letter queue: of the schedules (firings Scheduler could not deliver) and of the schedule Lambda (firings it failed after its retries).',
    });
    this.schedule = anchor(fn('Schedule', 'schedule.ts', startEnv), ['S-089']);
    starts(this.schedule);
    add(this.schedule, new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt'], resources: [data.key.keyArn] }));
    // Scheduler invokes it asynchronously: a firing it fails is retried, then kept on the DLQ.
    dlqAlarm(this, 'ScheduleDlqAlarm', this.scheduleDlq, 'A schedule firing that could not start its run');
    this.schedule.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: SCHEDULE_EVENT_AGE, onFailure: new SqsDestination(this.scheduleDlq) });
    acknowledgeFunction(this.schedule, startAcks);

    this.runsApi = fn('RunsApi', 'runs-api.ts', {
      GF_RUNS_TABLE: data.runsTable.tableName, GF_EVENTS_TABLE: data.eventsTable.tableName, GF_SESSIONS_BUCKET: data.sessionsBucket.bucketName,
      GF_CONFORMANCE: props.conformance,
    });
    add(this.runsApi, new PolicyStatement({ sid: 'Runs', actions: ['dynamodb:GetItem'], resources: [data.runsTable.tableArn] }));
    add(this.runsApi, new PolicyStatement({
      sid: 'Listings', actions: ['dynamodb:Query'], resources: [`${data.runsTable.tableArn}/index/${BY_START_SUMMARY_INDEX}`, data.eventsTable.tableArn],
    }));
    add(this.runsApi, new PolicyStatement({ sid: 'SpilledStates', actions: ['s3:GetObject'], resources: [spillObjects(config)] }));
    // Run files (D-31): every tree's, read only, and listed only under files/.
    const sessionsBucket = `arn:${Aws.PARTITION}:s3:::${dataBucketName(config.prefix, 'sessions', config.region)}`;
    add(this.runsApi, new PolicyStatement({ sid: 'RunFiles', actions: ['s3:GetObject'], resources: [`${sessionsBucket}/${FILES_PREFIX}/*`] }));
    add(this.runsApi, new PolicyStatement({
      sid: 'RunFilesListing', actions: ['s3:ListBucket'], resources: [sessionsBucket], conditions: { StringLike: { 's3:prefix': [`${FILES_PREFIX}/*`] } },
    }));
    add(this.runsApi, new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt'], resources: [data.key.keyArn] }));
    acknowledgeFunction(this.runsApi, [
      [`AwsSolutions-IAM5[Resource::${nagSpillObjects(config)}]`, SPILL_ACK_REASON],
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:s3:::${config.prefix}-sessions-<AWS::AccountId>-${config.region}/${FILES_PREFIX}/*]`,
        `Run files (D-31) are read at ${FILES_PREFIX}/<tree>/<run>/<name> of the sessions bucket, one prefix per run, made at run time; the API serves any run's (GetObject only).`],
    ]);

    this.answerGate = anchor(fn('AnswerGate', 'answer-gate.ts', {
      GF_RUNS_TABLE: data.runsTable.tableName, GF_SESSIONS_BUCKET: data.sessionsBucket.bucketName, GF_TREES_BUCKET: data.treesBucket.bucketName,
    }), ['D-7', 'D-15', 'D-29', 'D-30']);
    add(this.answerGate, new PolicyStatement({ sid: 'RunsAndGateWaits', actions: ['dynamodb:GetItem', 'dynamodb:DeleteItem'], resources: [data.runsTable.tableArn] }));
    add(this.answerGate, new PolicyStatement({ sid: 'SpilledStates', actions: ['s3:GetObject'], resources: [spillObjects(config)] }));
    add(this.answerGate, new PolicyStatement({ sid: 'TreeSnapshots', actions: ['s3:GetObject'], resources: [treeObjects] }));
    add(this.answerGate, new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt'], resources: [data.key.keyArn] }));
    // The one call that answers the carrier: SendTaskSuccess with a gate's token, on this state machine only.
    add(this.answerGate, new PolicyStatement({ sid: 'GateAnswers', actions: ['states:SendTaskSuccess'], resources: [carrier.stateMachine.stateMachineArn] }));
    acknowledgeFunction(this.answerGate, [
      [`AwsSolutions-IAM5[Resource::${nagSpillObjects(config)}]`, SPILL_ACK_REASON],
      [`AwsSolutions-IAM5[Resource::${nagTreeObjects}]`,
        'A gate answer is checked against the gate\'s outputs in the snapshot the run is pinned to, read from <tree>/<commit>/ of the trees bucket (GetObject only).'],
    ]);

    // The HTTP API: IAM auth by default, payload format 2.0, one $default stage with access logs and the hooks throttle.
    this.api = new HttpApi(this, 'Api', {
      apiName: `${config.prefix}-api`, description: `${config.prefix}: runs, gate answers, conformance and webhooks`,
      createDefaultStage: false, defaultAuthorizer: new HttpIamAuthorizer(),
    });
    const routes = (path: string, method: HttpMethod, target: NodejsFunction, extra: { open?: boolean } = {}): HttpRoute[] =>
      this.api.addRoutes({
        path, methods: [method], integration: new HttpLambdaIntegration(`${target.node.id}${method}${path.replace(/[^A-Za-z]/g, '')}`, target),
        ...(extra.open ? { authorizer: new HttpNoneAuthorizer() } : {}),
      });
    routes('/runs', HttpMethod.POST, this.entry);
    routes('/runs', HttpMethod.GET, this.runsApi);
    routes('/runs/{run}', HttpMethod.GET, this.runsApi);
    routes('/runs/{run}/events', HttpMethod.GET, this.runsApi);
    for (const r of [...routes('/runs/{run}/files', HttpMethod.GET, this.runsApi), ...routes('/runs/{run}/files/{name}', HttpMethod.GET, this.runsApi)]) anchor(r, ['D-31']);
    routes('/conformance', HttpMethod.GET, this.runsApi);
    routes('/runs/{run}/gates/{stage}/{gate}', HttpMethod.POST, this.answerGate);
    const [hooks] = routes('/hooks/{tree}/{webhook}', HttpMethod.POST, this.webhook, { open: true });
    anchor(hooks!, ['L-15', 'S-110']);
    Validations.of(hooks!.node.defaultChild!).acknowledge({
      id: 'AwsSolutions-APIG4',
      reason: 'Webhook senders hold no AWS credentials: the webhook Lambda authenticates each delivery itself (bearer token, URL token or signature, from the webhook\'s secret, L-15), and the route is throttled to 10 rps with burst 20.',
    });

    const accessLogs = new LogGroup(this, 'ApiAccessLogs', { retention: RetentionDays.ONE_YEAR, removalPolicy: RemovalPolicy.RETAIN });
    const stage = new HttpStage(this, 'DefaultStage', {
      httpApi: this.api, stageName: '$default', autoDeploy: true, throttle: API_THROTTLE,
      // Ids, the declared route key, status and length only: never the path or query (a url-token sits there), headers or bodies.
      accessLogSettings: {
        destination: new LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.custom(JSON.stringify({
          requestId: '$context.requestId', requestTime: '$context.requestTime', routeKey: '$context.routeKey', status: '$context.status',
          responseLength: '$context.responseLength',
        })),
      },
    });
    // RouteSettings is a JSON property: CloudFormation reads its keys as written.
    (stage.node.defaultChild as CfnStage).routeSettings = {
      [HOOKS_ROUTE]: { ThrottlingRateLimit: HOOKS_THROTTLE.rateLimit, ThrottlingBurstLimit: HOOKS_THROTTLE.burstLimit },
    };
    // Route settings name an existing route.
    stage.node.addDependency(hooks!);

    this.schedulesFor(config, plan);

    new CfnOutput(this, 'ApiUrl', { value: `${this.api.apiEndpoint}/`, description: 'The runs and webhooks API (HTTPS only; every route but the hooks needs SigV4)' });
    new CfnOutput(this, 'ScheduleDlqUrl', { value: this.scheduleDlq.queueUrl, description: 'Schedule firings that could not start a run' });
  }

  /** One Scheduler schedule per cron trigger (`InfraPlan.schedules`), UTC, invoking the schedule Lambda with its trigger. */
  private schedulesFor(config: DeployConfig, plan: InfraPlan): void {
    if (plan.schedules.length === 0) return;
    const role = new Role(this, 'SchedulerRole', {
      assumedBy: new ServicePrincipal('scheduler.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID } } }),
      description: `${config.prefix}: the schedules invoke the schedule Lambda and keep what they could not deliver`,
    });
    role.addToPolicy(new PolicyStatement({ sid: 'Fire', actions: ['lambda:InvokeFunction'], resources: [this.schedule.functionArn] }));
    role.addToPolicy(new PolicyStatement({ sid: 'DeadLetters', actions: ['sqs:SendMessage'], resources: [this.scheduleDlq.queueArn] }));
    for (const s of plan.schedules) {
      let expression: string;
      try {
        expression = toScheduleExpression(s.cron);
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)} (automation ${s.tree}/${s.automation}${s.schedule === null ? '' : `, schedule ${s.schedule}`})`);
      }
      const name = scheduleName(config.prefix, s);
      const input = { tree: s.tree, automation: s.automation, ...(s.schedule === null ? {} : { schedule: s.schedule }), scheduledTime: '<aws.scheduler.scheduled-time>' };
      this.schedules.push(anchor(new CfnSchedule(this, `Fires${name.slice(-8)}`, {
        name, description: `${s.tree}/${s.automation}${s.schedule === null ? '' : ` (${s.schedule})`}: cron ${s.cron}`.slice(0, 512),
        scheduleExpression: expression, scheduleExpressionTimezone: s.timezone, flexibleTimeWindow: { mode: 'OFF' }, state: 'ENABLED',
        target: {
          arn: this.schedule.functionArn, roleArn: role.roleArn, input: JSON.stringify(input),
          retryPolicy: { maximumRetryAttempts: SCHEDULE_RETRIES, maximumEventAgeInSeconds: SCHEDULE_EVENT_AGE.toSeconds() },
          deadLetterConfig: { arn: this.scheduleDlq.queueArn },
        },
      }), ['S-089']));
    }
  }
}

/**
 * Refuses a function environment over Lambda's 4 KB at synth, naming the function: literal values by their length,
 * each deploy-time value by `estimates[name]` or `TOKEN_ESTIMATE`.
 */
export function checkEnvironment(fn: string, env: Record<string, string>, estimates: Record<string, number> = {}): void {
  const size = Object.entries(env).reduce((n, [k, v]) => n + k.length + (Token.isUnresolved(v) ? (estimates[k] ?? TOKEN_ESTIMATE) : Buffer.byteLength(v)), 0);
  if (size > LAMBDA_ENV_MAX) {
    throw new Error(`api: the ${fn} function's environment would be about ${size} bytes, over Lambda's ${LAMBDA_ENV_MAX} for all of its variables; move the largest value (${Object.keys(env).join(', ')}) to SSM or S3`);
  }
}
