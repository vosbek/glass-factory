import { parseConformance } from '../../packages/aws/src/lambdas/runs-api.ts';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { deviationStatuses } from '../../tools/conformance/deviations.ts';
import { ANCHOR_TAG } from '../lib/anchors.ts';
import { API_THROTTLE, HOOKS_THROTTLE, LAMBDA_ENV_MAX } from '../lib/api-stack.ts';
import { build, minimalPlan, ofType, resources, TEST_COMMITS } from './support.ts';
import type { InfraPlan } from '../../tools/infra/plan.ts';

type Props = Record<string, unknown>;

/** The minimal plan, with three cron triggers (two named on one automation, one unnamed) and two webhooks. */
const plan = (): InfraPlan => ({
  ...minimalPlan(),
  schedules: [
    { tree: 'minimal', automation: 'nightly', schedule: 'early', cron: '0 5 * * 1-5', timezone: 'UTC' },
    { tree: 'minimal', automation: 'nightly', schedule: 'late', cron: '30 22 * * *', timezone: 'UTC' },
    { tree: 'minimal', automation: 'weekly', schedule: null, cron: '@weekly', timezone: 'UTC' },
  ],
  webhooks: [
    { tree: 'minimal', name: 'alerts', authMode: 'token', secretName: 'alerts-token', enabled: true },
    { tree: 'minimal', name: 'off', authMode: 'url-token', secretName: 'off-token', enabled: false },
  ],
});

/** A function's properties, found by the start of its logical id (`Entry`, `RunsApi`, ...). */
function fn(t: ReturnType<typeof build>['api'], prefix: string): Props {
  const hit = ofType(t, 'AWS::Lambda::Function').filter(([id]) => id.startsWith(prefix) && !id.startsWith(`${prefix}Logs`));
  expect(hit, prefix).toHaveLength(1);
  return hit[0]![1].Properties!;
}
const envOf = (p: Props) => (p.Environment as { Variables: Record<string, unknown> }).Variables;

describe('api stack', () => {
  const built = build(plan());

  it('an alarm watches the schedule DLQ (final review M-9)', () => {
    const [dlqId] = ofType(built.api, 'AWS::SQS::Queue').find(([id]) => id.startsWith('ScheduleDlq'))!;
    built.api.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'ApproximateNumberOfMessagesVisible', Namespace: 'AWS/SQS', Threshold: 0, ComparisonOperator: 'GreaterThanThreshold',
      Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [dlqId, 'QueueName'] } }],
    });
  });
  const { api } = built;
  const policyOf = (prefix: string) => ofType(api, 'AWS::IAM::Policy').filter(([id]) => id.startsWith(prefix)).map(([, r]) => JSON.stringify(r.Properties!.PolicyDocument)).join('\n');

  it('declares exactly the runs, gates, conformance and hooks routes, each a Lambda proxy with payload format 2.0', () => {
    const routes = ofType(api, 'AWS::ApiGatewayV2::Route').map(([, r]) => r.Properties!.RouteKey).sort();
    expect(routes).toEqual([
      'GET /conformance', 'GET /runs', 'GET /runs/{run}', 'GET /runs/{run}/events', 'GET /runs/{run}/files', 'GET /runs/{run}/files/{name}', 'POST /hooks/{tree}/{webhook}',
      'POST /runs', 'POST /runs/{run}/gates/{stage}/{gate}',
    ]);
    for (const [, r] of ofType(api, 'AWS::ApiGatewayV2::Integration')) {
      expect(r.Properties).toMatchObject({ IntegrationType: 'AWS_PROXY', PayloadFormatVersion: '2.0' });
    }
    api.hasResourceProperties('AWS::ApiGatewayV2::Api', { ProtocolType: 'HTTP', DisableExecuteApiEndpoint: Match.absent() });
    api.hasOutput('ApiUrl', {});
  });

  it('hooks route has no IAM authorizer and is throttled', () => {
    for (const [, r] of ofType(api, 'AWS::ApiGatewayV2::Route')) {
      const p = r.Properties!;
      expect(p.AuthorizationType, String(p.RouteKey)).toBe(p.RouteKey === 'POST /hooks/{tree}/{webhook}' ? 'NONE' : 'AWS_IAM');
    }
    const stages = ofType(api, 'AWS::ApiGatewayV2::Stage');
    expect(stages).toHaveLength(1);
    const stage = stages[0]![1].Properties!;
    expect(stage.StageName).toBe('$default');
    expect(stage.AutoDeploy).toBe(true);
    // Every IAM route has the stage's default throttle (M-8); hooks has its own, lower one.
    expect(stage.DefaultRouteSettings).toEqual({ ThrottlingRateLimit: API_THROTTLE.rateLimit, ThrottlingBurstLimit: API_THROTTLE.burstLimit });
    expect(API_THROTTLE.rateLimit).toBeGreaterThan(HOOKS_THROTTLE.rateLimit);
    expect(stage.RouteSettings).toEqual({ 'POST /hooks/{tree}/{webhook}': { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 } });
  });

  it('access logs carry ids, the route key, status and length: never the path, query string, headers or bodies', () => {
    const stage = ofType(api, 'AWS::ApiGatewayV2::Stage')[0]![1].Properties!;
    const settings = stage.AccessLogSettings as { DestinationArn: unknown; Format: string };
    expect(settings.DestinationArn).toBeDefined();
    const format = JSON.parse(settings.Format) as Record<string, string>;
    expect(Object.values(format)).toEqual(expect.arrayContaining(['$context.requestId', '$context.routeKey', '$context.status', '$context.responseLength']));
    expect(settings.Format).not.toMatch(/\$context\.path|requestOverride|querystring|\$input|\$request|header|body|rawPath|identity\.(?!sourceIp)/i);
  });

  it('one schedule per schedule automation with its timezone', () => {
    const schedules = ofType(api, 'AWS::Scheduler::Schedule').map(([, r]) => r.Properties!);
    expect(schedules).toHaveLength(3);
    const byInput = new Map(schedules.map((s) => [(s.Target as Props).Input as string, s]));
    const input = (o: Props) => JSON.stringify(o);
    const early = byInput.get(input({ tree: 'minimal', automation: 'nightly', schedule: 'early', scheduledTime: '<aws.scheduler.scheduled-time>' }))!;
    const late = byInput.get(input({ tree: 'minimal', automation: 'nightly', schedule: 'late', scheduledTime: '<aws.scheduler.scheduled-time>' }))!;
    // The unnamed trigger's input has no schedule.
    const weekly = byInput.get(input({ tree: 'minimal', automation: 'weekly', scheduledTime: '<aws.scheduler.scheduled-time>' }))!;
    expect(early.ScheduleExpression).toBe('cron(0 5 ? * MON-FRI *)');
    expect(late.ScheduleExpression).toBe('cron(30 22 * * ? *)');
    expect(weekly.ScheduleExpression).toBe('cron(0 0 ? * SUN *)');
    for (const s of schedules) {
      expect(s.ScheduleExpressionTimezone).toBe('UTC');
      expect(s.FlexibleTimeWindow).toEqual({ Mode: 'OFF' });
      expect(s.State).toBe('ENABLED');
      const target = s.Target as Props;
      expect(Object.keys(target.RetryPolicy as Props).sort()).toEqual(['MaximumEventAgeInSeconds', 'MaximumRetryAttempts']);
      expect((target.RetryPolicy as Props).MaximumRetryAttempts).toBeGreaterThan(0);
      expect((target.DeadLetterConfig as Props).Arn).toBeDefined();
      expect(target.RoleArn).toBeDefined();
      expect(String(s.Name)).toMatch(/^gf-minimal-/);
    }
    // Scheduler invokes the function asynchronously: its own retries end in a failure destination.
    api.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      MaximumRetryAttempts: Match.anyValue(), DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
    });
    // The schedules' role may invoke only the schedule function, and send only to the DLQ.
    const role = policyOf('SchedulerRole');
    expect(role).toContain('lambda:InvokeFunction');
    expect(role).toContain('sqs:SendMessage');
    expect(role).not.toMatch(/states:|dynamodb|s3:/);
  });

  it('a cron EventBridge cannot express stops synth, naming it', () => {
    const bad = { ...plan(), schedules: [{ tree: 'minimal', automation: 'nightly', schedule: 'odd', cron: '0 9 1 * 1', timezone: 'UTC' }] };
    expect(() => build(bad)).toThrow(/schedule\.cron: .*"0 9 1 \* 1".*minimal\/nightly/);
  });

  it('entry, webhook and schedule get the runtime map\'s parameter and what startRunFromEntry reads (R4)', () => {
    for (const name of ['Entry', 'Webhook', 'Schedule']) {
      const env = envOf(fn(api, name));
      for (const v of ['GF_PREFIX', 'GF_TREES_BUCKET', 'GF_STATE_MACHINE_ARN']) expect(env[v], `${name} ${v}`).toBeDefined();
      // The map is read from SSM once per container, never passed in the environment (I-3).
      expect(env.GF_RUNTIME_MAP_PARAM, name).toBe('/gf/runtime-map');
      // What the deployment provisions, read the same way (M-2).
      expect(env.GF_DEPLOYED_PARAM, name).toBe('/gf/deployed');
      expect(policyOf(`${name}Role`), name).toContain(':parameter/gf/deployed"');
      expect(env.GF_RUNTIME_MAP, name).toBeUndefined();
      expect(env.AWS_REGION, name).toBeUndefined();
      const doc = policyOf(`${name}Role`);
      expect(doc, name).toContain(':parameter/gf/runtime-map"');
    }
    for (const name of ['RunsApiRole', 'AnswerGateRole']) expect(policyOf(name), name).not.toContain('runtime-map');
    // Only the parameter itself: no wildcard reaches it.
    const statements = ofType(api, 'AWS::IAM::Policy').flatMap(([, r]) => (r.Properties!.PolicyDocument as { Statement: { Sid?: string; Action: unknown; Resource: unknown }[] }).Statement);
    for (const st of statements.filter((x) => x.Sid === 'RuntimeMap')) {
      expect(st.Action).toBe('ssm:GetParameter');
      expect(JSON.stringify(st.Resource)).not.toContain('*');
    }
    expect(statements.filter((x) => x.Sid === 'RuntimeMap')).toHaveLength(3);
    expect(envOf(fn(api, 'Webhook')).GF_DELIVERIES_TABLE).toBeDefined();
    for (const name of ['Entry', 'Webhook', 'Schedule']) {
      const doc = policyOf(`${name}Role`);
      expect(doc, name).toContain('states:StartExecution');
      expect(doc, name).toContain('ssm:GetParameter');
      expect(doc, name).toContain('/trees/*/commit');
      expect(doc, name).toContain('kms:Decrypt');
      expect(doc, name).not.toMatch(/states:SendTask|states:\*|"\*"/);
    }
    expect(policyOf('WebhookRole')).toMatch(/dynamodb:PutItem/);
    expect(policyOf('WebhookRole')).toContain('kms:GenerateDataKey');
    // The webhook may read the secrets of the tree's webhooks, and nothing else.
    expect(policyOf('WebhookRole')).toContain('gf/minimal/alerts-token');
    expect(policyOf('WebhookRole')).toContain('gf/minimal/off-token');
    expect(policyOf('EntryRole')).not.toContain('secretsmanager');
  });

  it('imports nothing from the agents stack: a runner runtime replaced by a tree change blocks no deploy (I-3)', () => {
    const text = JSON.stringify(api.toJSON());
    const imports = [...text.matchAll(/"Fn::ImportValue":"([^"]+)"/g)].map((m) => m[1]!);
    expect(imports.filter((i) => /^gf-agents:|AgentRuntimeArn|Runner/.test(i))).toEqual([]);
    expect(text).not.toMatch(/ExportsOutputFnGetAttRunner/);
  });

  it('answer-gate may send only task success to the carrier; nothing else may answer it', () => {
    const doc = policyOf('AnswerGateRole');
    expect(doc).toContain('states:SendTaskSuccess');
    expect(doc).not.toMatch(/SendTaskFailure|SendTaskHeartbeat|StartExecution/);
    for (const a of ['dynamodb:GetItem', 'dynamodb:DeleteItem', 's3:GetObject', 'kms:Decrypt']) expect(doc, a).toContain(a);
    for (const name of ['RunsApiRole', 'EntryRole', 'WebhookRole', 'ScheduleRole']) expect(policyOf(name), name).not.toContain('SendTaskSuccess');
    expect(policyOf('RunsApiRole')).toContain('dynamodb:Query');
    expect(policyOf('RunsApiRole')).toContain('/index/byStartSummary');
    expect(policyOf('RunsApiRole')).not.toMatch(/PutItem|DeleteItem|states:/);
  });

  it('the runs API reads run files (D-31): GetObject on files/* and a listing under files/ only, never a write', () => {
    const doc = JSON.parse(`[${policyOf('RunsApiRole').split('\n').join(',')}]`) as Array<{ Statement: Props[] }>;
    const st = doc.flatMap((d) => d.Statement);
    const files = st.find((s) => s.Sid === 'RunFiles')!;
    expect(files.Action).toBe('s3:GetObject');
    expect(JSON.stringify(files.Resource)).toMatch(/gf-sessions-.*\/files\/\*"/);
    const listing = st.find((s) => s.Sid === 'RunFilesListing')!;
    expect(listing.Action).toBe('s3:ListBucket');
    expect(listing.Condition).toEqual({ StringLike: { 's3:prefix': ['files/*'] } });
    expect(policyOf('RunsApiRole')).not.toMatch(/s3:PutObject|s3:DeleteObject/);
    for (const name of ['AnswerGateRole', 'EntryRole', 'WebhookRole', 'ScheduleRole']) expect(policyOf(name), name).not.toMatch(/\/files\//);
  });

  it('GF_CONFORMANCE reads back with every approved deviation, and every function\'s environment fits Lambda\'s 4 KB', () => {
    const env = envOf(fn(api, 'RunsApi'));
    const c = parseConformance(String(env.GF_CONFORMANCE));
    expect(c.specCommit).toBe(TEST_COMMITS.specCommit);
    expect(c.runtimeCommit).toBe(TEST_COMMITS.runtimeCommit);
    const approved = [...deviationStatuses()].filter(([, s]) => s === 'approved').map(([id]) => id);
    expect(c.deviations).toEqual(approved);
    expect(Object.keys(c.vocabulary)).toEqual(expect.arrayContaining(['harnessTypes', 'providers', 'models']));
    expect(c.limits).toMatchObject({ runUsd: 20, gateWaitDays: 7 });
    expect(LAMBDA_ENV_MAX).toBe(4096);
    // What synth knows of each environment (tokens count at a generous estimate, see envEstimate) fits.
    for (const [id, r] of ofType(api, 'AWS::Lambda::Function')) {
      const vars = (r.Properties!.Environment as { Variables: Record<string, unknown> } | undefined)?.Variables ?? {};
      const literal = Object.entries(vars).reduce((n, [k, v]) => n + k.length + (typeof v === 'string' ? v.length : 0), 0);
      expect(literal, id).toBeLessThan(LAMBDA_ENV_MAX);
    }
  });

  it('every resource anchored', () => {
    for (const [id, r] of Object.entries(resources(api))) {
      expect(r.Metadata?.[ANCHOR_TAG], `${id} (${r.Type})`).toMatch(/^(support|([SDL]-\d+)( [SDL]-\d+)*)$/);
    }
    const route = ofType(api, 'AWS::ApiGatewayV2::Route').find(([, r]) => r.Properties!.RouteKey === 'POST /hooks/{tree}/{webhook}')!;
    expect(String(route[1].Metadata?.[ANCHOR_TAG])).toContain('S-110');
    for (const [, s] of ofType(api, 'AWS::Scheduler::Schedule')) expect(String(s.Metadata?.[ANCHOR_TAG])).toContain('S-089');
  });
});
