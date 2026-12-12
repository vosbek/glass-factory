import { describe, expect, it } from 'vitest';
import { GATEWAY_MAX_EVENTS, GATEWAY_TARGET, GATEWAY_TOKENS_PER_MINUTE } from '../lib/models-stack.ts';
import { build, exampleConfig, minimalPlan, ofType } from './support.ts';
import type { Built } from './support.ts';

type Props = Record<string, unknown>;
const profileIds = (b: Built) => ofType(b.models, 'AWS::Bedrock::ApplicationInferenceProfile').map(([id]) => id).sort();
const profileArns = (b: Built) => profileIds(b).map((id) => ({ 'Fn::GetAtt': [id, 'InferenceProfileArn'] }));
const parameters = (b: Built) => Object.fromEntries(ofType(b.models, 'AWS::SSM::Parameter').map(([, r]) => [r.Properties!.Name as string, r.Properties!]));
/** Every statement of the policies attached to the role with logical id `role`. */
const statementsOfRole = (b: Built, role: string): Props[] =>
  ofType(b.models, 'AWS::IAM::Policy')
    .map(([, r]) => r.Properties as { Roles: { Ref: string }[]; PolicyDocument: { Statement: Props[] } })
    .filter((p) => p.Roles.some((r) => r.Ref === role))
    .flatMap((p) => p.PolicyDocument.Statement);
const actionsOf = (s: Props): string[] => [s.Action].flat() as string[];
const gatewayOf = (b: Built): [string, Props] => {
  const all = ofType(b.models, 'AWS::BedrockAgentCore::Gateway');
  expect(all).toHaveLength(1);
  return [all[0]![0], all[0]![1].Properties!];
};

describe('models stack', () => {
  it('one inference profile and SSM parameter per configured model, no ARN literal in the template', () => {
    const b = build(minimalPlan(), { modelRoute: 'direct' });
    const { models, stacks } = b;
    expect(stacks.models.stackName).toBe('gf-models');
    const profiles = ofType(models, 'AWS::Bedrock::ApplicationInferenceProfile');
    expect(profiles.map(([, r]) => r.Properties!.InferenceProfileName).sort()).toEqual(['gf-claude-haiku-5-5', 'gf-claude-opus-5-5', 'gf-claude-sonnet-5-5']);
    // copyFrom is the system-defined profile's ARN, built from the stack's partition and account and the config's region.
    models.hasResourceProperties('AWS::Bedrock::ApplicationInferenceProfile', {
      InferenceProfileName: 'gf-claude-sonnet-5-5',
      ModelSource: {
        CopyFrom: {
          'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':bedrock:us-east-1:', { Ref: 'AWS::AccountId' }, `:inference-profile/${exampleConfig().models['claude-sonnet-5-5']!.copyFrom}`]],
        },
      },
    });
    const byName = parameters(b);
    expect(Object.keys(byName).sort()).toEqual(['/gf/models/claude-haiku-5-5', '/gf/models/claude-opus-5-5', '/gf/models/claude-sonnet-5-5', '/gf/models/route']);
    for (const p of Object.values(byName)) expect(p.Type).toBe('String');
    expect(byName['/gf/models/route']!.Value).toBe('direct');
    // Each model parameter holds its profile's ARN, read from the profile, never written out.
    const [haikuId] = profiles.find(([, r]) => r.Properties!.InferenceProfileName === 'gf-claude-haiku-5-5')!;
    expect(byName['/gf/models/claude-haiku-5-5']!.Value).toEqual({ 'Fn::GetAtt': [haikuId, 'InferenceProfileArn'] });
    expect(JSON.stringify(models.toJSON())).not.toMatch(/arn:aws[\w-]*:/);
    // The direct route has no gateway, target, limit or interceptor.
    for (const t of ['AWS::BedrockAgentCore::Gateway', 'AWS::BedrockAgentCore::GatewayTarget', 'AWS::BedrockAgentCore::GatewayRateLimit', 'AWS::Lambda::Function']) {
      expect(ofType(models, t), t).toEqual([]);
    }
  });

  it('a model the trees use but the config does not provision is refused at synth, naming it', () => {
    const plan = { ...minimalPlan(), models: ['claude-haiku-5-5', 'claude-opus-5-5'] };
    expect(() => build(plan, { models: { 'claude-haiku-5-5': exampleConfig().models['claude-haiku-5-5']! } })).toThrow(/claude-opus-5-5/);
  });

  it('the gateway stack has one provider target listing exactly the configured profile ARNs, with the messages ProviderPath and a token limit', () => {
    const b = build(minimalPlan());
    expect(exampleConfig().modelRoute).toBe('gateway');
    const [gwId, gw] = gatewayOf(b);
    // IAM (SigV4) inbound auth: a caller signs for bedrock-agentcore with its own role.
    expect(gw.AuthorizerType).toBe('AWS_IAM');
    expect(gw.AuthorizerConfiguration).toBeUndefined();
    const targets = ofType(b.models, 'AWS::BedrockAgentCore::GatewayTarget');
    expect(targets).toHaveLength(1);
    const target = targets[0]![1].Properties!;
    expect(target.Name).toBe(GATEWAY_TARGET);
    expect(target.GatewayIdentifier).toEqual({ 'Fn::GetAtt': [gwId, 'GatewayIdentifier'] });
    expect(target.CredentialProviderConfigurations).toEqual([{ CredentialProviderType: 'GATEWAY_IAM_ROLE' }]);
    const provider = (target.TargetConfiguration as { Inference: { Provider: Props } }).Inference.Provider;
    expect(provider.Endpoint).toEqual({ 'Fn::Join': ['', ['https://bedrock-runtime.us-east-1.', { Ref: 'AWS::URLSuffix' }]] });
    // No name mapping: the model names are the profile ARNs, and no prefix is stripped.
    expect(provider.ModelMapping).toBeUndefined();
    const models = profileArns(b).map((m) => ({ Model: m }));
    expect(provider.Operations).toEqual([
      { Path: '/model/{model}/invoke', Models: models },
      { Path: '/model/{model}/invoke-with-response-stream', Models: models },
      // Without the provider path the gateway answers 200 with an UnknownOperationException body (spike 1).
      { Path: '/v1/messages', ProviderPath: '/anthropic/v1/messages', Models: models },
    ]);
    // A token-per-minute limit on the target: a runaway stream cannot run without bound.
    const limits = ofType(b.models, 'AWS::BedrockAgentCore::GatewayRateLimit');
    expect(limits).toHaveLength(1);
    expect(limits[0]![1].Properties).toEqual({
      GatewayIdentifier: { 'Fn::GetAtt': [gwId, 'GatewayIdentifier'] }, DimensionKeys: ['targetName'],
      Entries: [{ Dimensions: { targetName: GATEWAY_TARGET }, Tokens: [{ Rate: GATEWAY_TOKENS_PER_MINUTE, Period: 'minute' }] }],
      Description: expect.stringContaining('tokens per minute'),
    });
    const lowered = ofType(build(minimalPlan(), { modelGateway: { tokensPerMinute: 50000 } }).models, 'AWS::BedrockAgentCore::GatewayRateLimit')[0]![1].Properties!;
    expect((lowered.Entries as { Tokens: { Rate: number }[] }[])[0]!.Tokens[0]!.Rate).toBe(50000);
    // No routing rule: one target, nothing to fall back to, so no declared model is ever swapped for another.
    expect(ofType(b.models, 'AWS::BedrockAgentCore::GatewayRule')).toEqual([]);
    // The route parameter is the gateway's URL (scheme and host of its GatewayUrl): the harness adds /inference.
    expect(parameters(b)['/gf/models/route']!.Value).toEqual({
      'Fn::Join': ['', ['https://', { 'Fn::Select': [2, { 'Fn::Split': ['/', { 'Fn::GetAtt': [gwId, 'GatewayUrl'] }] }] }]],
    });
    for (const [, r] of [...ofType(b.models, 'AWS::BedrockAgentCore::Gateway'), ...targets, ...limits]) expect(r.Metadata?.['glass-factory:anchor']).toBe('D-25');
    expect(JSON.stringify(b.models.toJSON())).not.toMatch(/arn:aws[\w-]*:/);
  });

  it('the gateway role may invoke only the configured profile ARNs (and the interceptor, when it is on)', () => {
    const b = build(minimalPlan(), { modelGateway: { interceptor: true } });
    const [, gw] = gatewayOf(b);
    const role = (gw.RoleArn as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
    const trust = ofType(b.models, 'AWS::IAM::Role').find(([id]) => id === role)![1].Properties!.AssumeRolePolicyDocument as { Statement: Props[] };
    expect(trust.Statement).toEqual([{
      Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
      Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
    }]);
    const st = statementsOfRole(b, role);
    const invoking = st.filter((s) => actionsOf(s).some((a) => a.startsWith('bedrock:Invoke') || a === 'bedrock:*' || a === '*'));
    const direct = invoking.find((s) => s.Sid === 'ModelProfiles')!;
    expect(actionsOf(direct).sort()).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
    expect([direct.Resource].flat()).toEqual(profileArns(b));
    // A profile reaches its source's models in any region: allowed only through these profiles (the target's model list
    // is no allowlist, spike 1, so this condition is the real limit).
    const through = invoking.find((s) => s.Sid === 'ModelsThroughProfiles')!;
    expect(through.Condition).toEqual({ StringEquals: { 'bedrock:InferenceProfileArn': profileArns(b) } });
    expect(invoking).toHaveLength(2);
    // It invokes the interceptor, and nothing else.
    const fns = ofType(b.models, 'AWS::Lambda::Function');
    expect(fns).toHaveLength(1);
    const lambda = st.find((s) => actionsOf(s).includes('lambda:InvokeFunction'))!;
    expect(JSON.stringify(lambda.Resource)).toContain(fns[0]![0]);
    expect(st.flatMap(actionsOf).sort()).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:InvokeModelWithResponseStream', 'lambda:InvokeFunction']);
  });

  it('modelGateway.interceptor true: a response interceptor Lambda, tagged support, sends model.call records to the events queue', () => {
    const b = build(minimalPlan(), { modelGateway: { interceptor: true } });
    const [, gw] = gatewayOf(b);
    const [fnId, fn] = ofType(b.models, 'AWS::Lambda::Function')[0]!;
    expect(fn.Metadata?.['glass-factory:anchor']).toBe('support');
    expect(gw.InterceptorConfigurations).toEqual([{
      Interceptor: { Lambda: { Arn: { 'Fn::GetAtt': [fnId, 'Arn'] } } },
      InterceptionPoints: ['RESPONSE'],
      // No request headers: they hold the caller's signature and session token, and nothing the record needs.
      // Streamed responses reach it in batches, so the caller's stream is not held back.
      InputConfiguration: { PassRequestHeaders: false },
      ResponseInterceptionMode: 'STREAM',
      ResponseStreamingConfiguration: { MaxEventsPerInvocation: GATEWAY_MAX_EVENTS },
    }]);
    const env = (fn.Properties!.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(JSON.stringify(env.GF_EVENTS_QUEUE_URL)).toContain('EventsQueue');
    const role = (fn.Properties!.Role as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
    const st = statementsOfRole(b, role);
    expect(st.find((s) => actionsOf(s).includes('sqs:SendMessage'))).toBeDefined();
    expect(st.flatMap(actionsOf).filter((a) => a.startsWith('bedrock'))).toEqual([]);
  });

  it('by default (and with modelGateway.interceptor false) the gateway has no interceptor: no prompt passes a second function', () => {
    for (const b of [build(minimalPlan()), build(minimalPlan(), { modelGateway: { interceptor: false } })]) noInterceptor(b);
  });

  function noInterceptor(b: ReturnType<typeof build>): void {
    const [, gw] = gatewayOf(b);
    expect(gw.InterceptorConfigurations).toBeUndefined();
    expect(ofType(b.models, 'AWS::Lambda::Function')).toEqual([]);
    const role = (gw.RoleArn as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
    expect(statementsOfRole(b, role).flatMap(actionsOf)).not.toContain('lambda:InvokeFunction');
    // The target and its limit stay.
    expect(ofType(b.models, 'AWS::BedrockAgentCore::GatewayTarget')).toHaveLength(1);
    expect(ofType(b.models, 'AWS::BedrockAgentCore::GatewayRateLimit')).toHaveLength(1);
  }
});
