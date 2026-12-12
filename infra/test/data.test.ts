import { TABLES } from '@glass-factory/aws';
import type { TableShape } from '@glass-factory/aws';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { build, minimalPlan, ofType } from './support.ts';

type Props = Record<string, unknown>;

describe('data stack', () => {
  const { data, stacks } = build(minimalPlan());

  /** The table resource whose logical id starts with `id` (the construct ids are the table names: Runs, Ledger, …). */
  const table = (name: keyof typeof TABLES): Props => {
    const hit = ofType(data, 'AWS::DynamoDB::Table').filter(([id]) => id.toLowerCase().startsWith(name));
    expect(hit, `one ${name} table`).toHaveLength(1);
    return hit[0]![1].Properties!;
  };

  it('every table and index has the key names, types, projections and TTL the adapters read and write (packages/aws TABLES)', () => {
    for (const [name, shape] of Object.entries(TABLES) as [keyof typeof TABLES, TableShape][]) {
      const t = table(name);
      const keys = [{ AttributeName: shape.partitionKey.name, KeyType: 'HASH' }, ...(shape.sortKey ? [{ AttributeName: shape.sortKey.name, KeyType: 'RANGE' }] : [])];
      expect(t.KeySchema, name).toEqual(keys);
      const defs = t.AttributeDefinitions as { AttributeName: string; AttributeType: string }[];
      const want = [shape.partitionKey, ...(shape.sortKey ? [shape.sortKey] : []), ...shape.indexes.flatMap((i) => [i.partitionKey, i.sortKey])];
      for (const k of want) expect(defs, `${name}.${k.name}`).toContainEqual({ AttributeName: k.name, AttributeType: k.type });
      if (shape.ttl === null) expect(t.TimeToLiveSpecification, name).toBeUndefined();
      else expect(t.TimeToLiveSpecification, name).toEqual({ AttributeName: shape.ttl, Enabled: true });
      const gsis = (t.GlobalSecondaryIndexes ?? []) as Props[];
      expect(gsis.map((g) => g.IndexName).sort(), name).toEqual(shape.indexes.map((i) => i.name).sort());
      for (const ix of shape.indexes) {
        const g = gsis.find((x) => x.IndexName === ix.name)!;
        expect(g.KeySchema).toEqual([{ AttributeName: ix.partitionKey.name, KeyType: 'HASH' }, { AttributeName: ix.sortKey.name, KeyType: 'RANGE' }]);
        expect(g.Projection).toEqual(ix.projection === 'ALL' ? { ProjectionType: 'ALL' } : { ProjectionType: 'INCLUDE', NonKeyAttributes: [...ix.include!] });
      }
      expect(t.BillingMode, name).toBe('PAY_PER_REQUEST');
      expect(t.PointInTimeRecoverySpecification, name).toEqual({ PointInTimeRecoveryEnabled: true });
      expect(t.SSESpecification, name).toMatchObject({ SSEEnabled: true, SSEType: 'KMS' });
      expect((t.SSESpecification as Props).KMSMasterKeyId, name).toBeDefined();
    }
    expect(table('runs').GlobalSecondaryIndexes).toBeDefined();
  });

  it('the trees, sessions and events buckets are KMS-encrypted, TLS-only, private and versioned; events expire after 365 days', () => {
    expect(stacks.data.stackName).toBe('gf-data');
    for (const b of [stacks.data.treesBucket, stacks.data.sessionsBucket, stacks.data.eventsBucket]) {
      const id = stacks.data.getLogicalId(b.node.defaultChild as never);
      const props = data.toJSON().Resources[id].Properties as Props;
      expect(props.BucketEncryption).toMatchObject({ ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } }] });
      expect(props.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
      expect(props.VersioningConfiguration).toEqual({ Status: 'Enabled' });
      data.hasResourceProperties('AWS::S3::BucketPolicy', {
        Bucket: { Ref: id },
        PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) },
      });
    }
    const events = data.toJSON().Resources[stacks.data.getLogicalId(stacks.data.eventsBucket.node.defaultChild as never)].Properties as Props;
    expect(JSON.stringify(events.LifecycleConfiguration)).toContain('"ExpirationInDays":365');
  });

  it('a FIFO events queue with a FIFO DLQ feeds the events-ingest Lambda with partial batch responses', () => {
    const queues = ofType(data, 'AWS::SQS::Queue').map(([, r]) => r.Properties!);
    expect(queues.every((q) => q.FifoQueue === true)).toBe(true);
    const main = queues.find((q) => q.RedrivePolicy !== undefined)!;
    expect(main.RedrivePolicy).toMatchObject({ maxReceiveCount: 5 });
    expect(main.KmsMasterKeyId).toBeDefined();
    data.hasResourceProperties('AWS::Lambda::EventSourceMapping', { FunctionResponseTypes: ['ReportBatchItemFailures'], BatchSize: 10 });
    data.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'index.handler', Architectures: ['arm64'],
      Environment: { Variables: Match.objectLike({ GF_EVENTS_TABLE: Match.anyValue(), GF_EVENTS_BUCKET: Match.anyValue() }) },
    });
    // The ingest may only put events and write the bucket's objects.
    const actions = JSON.stringify(ofType(data, 'AWS::IAM::Policy').map(([, r]) => r.Properties!.PolicyDocument));
    expect(actions).toContain('dynamodb:PutItem');
    expect(actions).not.toMatch(/dynamodb:\*|s3:\*|"dynamodb:DeleteItem"/);
  });

  it('an alarm watches the events DLQ: one message there is a permanent gap in a run\'s events (final review M-9)', () => {
    const [dlqId] = ofType(data, 'AWS::SQS::Queue').find(([, r]) => r.Properties!.RedrivePolicy === undefined)!;
    data.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'ApproximateNumberOfMessagesVisible', Namespace: 'AWS/SQS', Statistic: 'Maximum', Threshold: 0,
      ComparisonOperator: 'GreaterThanThreshold', EvaluationPeriods: 1, TreatMissingData: 'notBreaching',
      Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [dlqId, 'QueueName'] } }],
    });
  });

  it('a monthly cost budget mails the owner at 80% and 100%', () => {
    data.hasResourceProperties('AWS::Budgets::Budget', {
      // Named per prefix and region: budget names are account-wide, and two regions may share a prefix.
      Budget: { BudgetName: 'gf-us-east-1-monthly', BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 200, Unit: 'USD' } },
      NotificationsWithSubscribers: [
        { Notification: { NotificationType: 'ACTUAL', ComparisonOperator: 'GREATER_THAN', Threshold: 80, ThresholdType: 'PERCENTAGE' }, Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'owner@example.com' }] },
        { Notification: { NotificationType: 'ACTUAL', ComparisonOperator: 'GREATER_THAN', Threshold: 100, ThresholdType: 'PERCENTAGE' }, Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'owner@example.com' }] },
      ],
    });
  });
});
