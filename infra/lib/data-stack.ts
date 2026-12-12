// The data stack: the data key, the buckets (trees, sessions, events, and their access logs), the tables (runs,
// ledger, events, deliveries, shaped by packages/aws TABLES), the SQS FIFO events queue and its DLQ, the events-ingest
// Lambda, and the monthly cost budget.
// @anchor support: the data stack: key, buckets, tables, events queue and ingest, and the cost budget
import { dlqAlarm } from './alarms.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABLES } from '@glass-factory/aws';
import type { TableShape } from '@glass-factory/aws';
import { Aws, CfnOutput, Duration, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { AttributeType, BillingMode, ProjectionType, Table, TableEncryption } from 'aws-cdk-lib/aws-dynamodb';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Key } from 'aws-cdk-lib/aws-kms';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, CfnBucket, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { DeadLetterQueue, Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { anchor } from './anchors.ts';
import type { DeployConfig } from './config.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
/** The Lambda runtime of the functions this app bundles (esbuild targets the same Node line). */
export const LAMBDA_RUNTIME = Runtime.NODEJS_22_X;
export const LAMBDA_TARGET = 'node22';

/**
 * The name of a data bucket, `<prefix>-<kind>-<account>-<region>`: fixed by the config, so the deploy steps and the
 * other stacks name it without a lookup (and cdk-nag findings on it read the same in every synth).
 */
export const dataBucketName = (prefix: string, kind: 'trees' | 'sessions' | 'events', region: string): string => `${prefix}-${kind}-${Aws.ACCOUNT_ID}-${region}`;

export interface DataStackProps extends StackProps {
  config: DeployConfig;
}

/**
 * A Lambda function bundled with esbuild from a TypeScript handler in this repo (ESM, ARM64, the AWS SDK bundled at
 * the version this checkout pins), with its own log group and a role that may only write to it. Callers grant the rest.
 */
export function repoFunction(scope: Construct, id: string, entry: string, environment: Record<string, string>, timeout = Duration.seconds(60)): NodejsFunction {
  const logGroup = new LogGroup(scope, `${id}Logs`, { retention: RetentionDays.ONE_YEAR, removalPolicy: RemovalPolicy.RETAIN });
  const role = new Role(scope, `${id}Role`, { assumedBy: new ServicePrincipal('lambda.amazonaws.com'), description: `${id}: its own log group, plus the grants its stack adds` });
  role.addToPolicy(new PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }));
  return new NodejsFunction(scope, id, {
    entry: join(REPO, entry), handler: 'handler', runtime: LAMBDA_RUNTIME, architecture: Architecture.ARM_64, timeout, memorySize: 512,
    logGroup, role, environment, projectRoot: REPO, depsLockFilePath: join(REPO, 'package-lock.json'),
    bundling: {
      format: OutputFormat.ESM, target: LAMBDA_TARGET, bundleAwsSDK: true, sourceMap: false, minify: false,
      // Bundled CommonJS packages (the AWS SDK's) call require; ESM has none of its own.
      banner: "import { createRequire as __gfCreateRequire } from 'node:module'; const require = __gfCreateRequire(import.meta.url);",
    },
  });
}

/** Why every function of this app stays on Node 22 (cdk-nag AwsSolutions-L1). */
export const NODE22_REASON = 'The functions run on Node 22, the line the whole runtime is built and tested for (engines >=22, esbuild target node22, the agent images); a newer Lambda runtime moves with that line, not alone.';

/**
 * Acknowledges a `repoFunction`'s cdk-nag findings where they arise: its runtime line (L1) on the function, and each
 * `[id, reason]` on its role's policy.
 */
export function acknowledgeFunction(fn: NodejsFunction, policyAcks: [string, string][]): void {
  Validations.of(fn.node.defaultChild!).acknowledge({ id: 'AwsSolutions-L1', reason: NODE22_REASON });
  if (policyAcks.length === 0) return;
  const policy = fn.role!.node.tryFindChild('DefaultPolicy');
  if (policy === undefined) throw new Error(`${fn.node.path}: no role policy to acknowledge on`);
  for (const [id, reason] of policyAcks) Validations.of(policy).acknowledge({ id, reason });
}

export class DataStack extends Stack {
  readonly key: Key;
  readonly treesBucket: Bucket;
  readonly sessionsBucket: Bucket;
  readonly eventsBucket: Bucket;
  readonly accessLogsBucket: Bucket;
  readonly runsTable: Table;
  readonly ledgerTable: Table;
  readonly eventsTable: Table;
  readonly deliveriesTable: Table;
  readonly eventsQueue: Queue;
  readonly eventsDlq: Queue;
  readonly eventsIngest: NodejsFunction;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { config } = props;
    anchor(this, 'support');

    this.key = new Key(this, 'DataKey', { enableKeyRotation: true, alias: `alias/${config.prefix}-data`, description: `${config.prefix}: tables, buckets and the events queue` });

    // Server access logs of the data buckets. A log target takes SSE-S3 only (no KMS), and logs nowhere itself.
    this.accessLogsBucket = new Bucket(this, 'AccessLogs', {
      encryption: BucketEncryption.S3_MANAGED, enforceSSL: true, blockPublicAccess: BlockPublicAccess.BLOCK_ALL, versioned: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED, lifecycleRules: [{ expiration: Duration.days(365), noncurrentVersionExpiration: Duration.days(30) }],
    });
    Validations.of(this.accessLogsBucket).acknowledge({
      id: 'AwsSolutions-S1', reason: 'This is the server access log target of the data buckets; logging its own access would loop the logs into themselves.',
    });
    const bucket = (bid: string, prefix: 'trees' | 'sessions' | 'events', extra: Partial<ConstructorParameters<typeof Bucket>[2]> = {}) =>
      new Bucket(this, bid, {
        bucketName: dataBucketName(config.prefix, prefix, config.region),
        encryption: BucketEncryption.KMS, encryptionKey: this.key, bucketKeyEnabled: true, enforceSSL: true, blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
        versioned: true, objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED, serverAccessLogsBucket: this.accessLogsBucket, serverAccessLogsPrefix: `${prefix}/`,
        removalPolicy: RemovalPolicy.RETAIN, ...extra,
      });
    this.treesBucket = bucket('TreesBucket', 'trees');
    this.sessionsBucket = bucket('SessionsBucket', 'sessions', { lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(30) }] });
    this.eventsBucket = bucket('EventsBucket', 'events', { lifecycleRules: [{ expiration: Duration.days(365), noncurrentVersionExpiration: Duration.days(30) }] });

    const table = (tid: string, shape: TableShape): Table => {
      const t = new Table(this, tid, {
        partitionKey: { name: shape.partitionKey.name, type: shape.partitionKey.type === 'S' ? AttributeType.STRING : AttributeType.NUMBER },
        ...(shape.sortKey ? { sortKey: { name: shape.sortKey.name, type: shape.sortKey.type === 'S' ? AttributeType.STRING : AttributeType.NUMBER } } : {}),
        billingMode: BillingMode.PAY_PER_REQUEST, encryption: TableEncryption.CUSTOMER_MANAGED, encryptionKey: this.key,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true }, removalPolicy: RemovalPolicy.RETAIN,
        ...(shape.ttl !== null ? { timeToLiveAttribute: shape.ttl } : {}),
      });
      for (const ix of shape.indexes) {
        t.addGlobalSecondaryIndex({
          indexName: ix.name,
          partitionKey: { name: ix.partitionKey.name, type: ix.partitionKey.type === 'S' ? AttributeType.STRING : AttributeType.NUMBER },
          sortKey: { name: ix.sortKey.name, type: ix.sortKey.type === 'S' ? AttributeType.STRING : AttributeType.NUMBER },
          ...(ix.projection === 'ALL' ? { projectionType: ProjectionType.ALL } : { projectionType: ProjectionType.INCLUDE, nonKeyAttributes: [...(ix.include ?? [])] }),
        });
      }
      return t;
    };
    this.runsTable = table('Runs', TABLES.runs);
    this.ledgerTable = anchor(table('Ledger', TABLES.ledger), ['D-1']);
    this.eventsTable = table('Events', TABLES.events);
    this.deliveriesTable = anchor(table('Deliveries', TABLES.deliveries), ['S-110']);

    // The events queue: one message group per run (SqsFifoSink), deduplicated by run#seq.
    this.eventsDlq = new Queue(this, 'EventsDlq', {
      fifo: true, encryption: QueueEncryption.KMS, encryptionMasterKey: this.key, enforceSSL: true, retentionPeriod: Duration.days(14),
    });
    const dlq: DeadLetterQueue = { queue: this.eventsDlq, maxReceiveCount: 5 };
    dlqAlarm(this, 'EventsDlqAlarm', this.eventsDlq, 'A run event the ingest could not store');
    this.eventsQueue = new Queue(this, 'EventsQueue', {
      fifo: true, contentBasedDeduplication: false, encryption: QueueEncryption.KMS, encryptionMasterKey: this.key, enforceSSL: true,
      // Six times the ingest's timeout, as the Lambda event source asks.
      visibilityTimeout: Duration.seconds(360), retentionPeriod: Duration.days(4), deadLetterQueue: dlq,
    });

    this.eventsIngest = repoFunction(this, 'EventsIngest', 'packages/aws/src/lambdas/events-ingest.ts', {
      GF_EVENTS_TABLE: this.eventsTable.tableName, GF_EVENTS_BUCKET: this.eventsBucket.bucketName,
    });
    this.eventsIngest.addEventSource(new SqsEventSource(this.eventsQueue, { batchSize: 10, reportBatchItemFailures: true }));
    this.eventsIngest.addToRolePolicy(new PolicyStatement({ actions: ['dynamodb:PutItem'], resources: [this.eventsTable.tableArn] }));
    this.eventsIngest.addToRolePolicy(new PolicyStatement({ actions: ['s3:PutObject'], resources: [this.eventsBucket.arnForObjects('*')] }));
    this.eventsIngest.addToRolePolicy(new PolicyStatement({ actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [this.key.keyArn] }));
    Validations.of(this.eventsIngest.node.defaultChild!).acknowledge({
      id: 'AwsSolutions-L1',
      reason: 'The functions run on Node 22, the line the whole runtime is built and tested for (engines >=22, esbuild target node22, the agent images); a newer Lambda runtime moves with that line, not alone.',
    });
    Validations.of(this.eventsIngest.role!.node.tryFindChild('DefaultPolicy')!).acknowledge({
      id: `AwsSolutions-IAM5[Resource::<${this.getLogicalId(this.eventsBucket.node.defaultChild as CfnBucket)}.Arn>/*]`,
      reason: 'The events ingest writes one archive object per run and batch, keyed by date, tree, run and seq range, so it needs PutObject on every key of the events bucket (this bucket only).',
    });

    // Budgets are account-wide: this one watches all of the account's cost (no filter), so give the deployment an account
    // of its own. Its name carries the region, since budget names are unique per account, not per region.
    new CfnBudget(this, 'MonthlyBudget', {
      budget: { budgetName: `${config.prefix}-${config.region}-monthly`, budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: config.budget.monthlyUsd, unit: 'USD' } },
      notificationsWithSubscribers: [80, 100].map((threshold) => ({
        notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold, thresholdType: 'PERCENTAGE' },
        subscribers: [{ subscriptionType: 'EMAIL', address: config.budget.email }],
      })),
    });

    new CfnOutput(this, 'TreesBucketName', { value: this.treesBucket.bucketName, description: 'aws s3 sync the published trees here (gf publish-tree)' });
    new CfnOutput(this, 'SessionsBucketName', { value: this.sessionsBucket.bucketName });
    new CfnOutput(this, 'EventsBucketName', { value: this.eventsBucket.bucketName });
    new CfnOutput(this, 'RunsTableName', { value: this.runsTable.tableName });
    new CfnOutput(this, 'EventsQueueUrl', { value: this.eventsQueue.queueUrl });
    new CfnOutput(this, 'EventsDlqUrl', { value: this.eventsDlq.queueUrl });
  }
}

