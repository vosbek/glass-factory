import { describe, expect, it } from 'vitest';
import { build, exampleConfig, minimalPlan, ofType } from './support.ts';

describe('models stack', () => {
  it('one inference profile and SSM parameter per configured model, no ARN literal in the template', () => {
    const { models, stacks } = build(minimalPlan());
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
    const params = ofType(models, 'AWS::SSM::Parameter');
    const byName = Object.fromEntries(params.map(([, r]) => [r.Properties!.Name as string, r.Properties!]));
    expect(Object.keys(byName).sort()).toEqual(['/gf/models/claude-haiku-5-5', '/gf/models/claude-opus-5-5', '/gf/models/claude-sonnet-5-5', '/gf/models/route']);
    for (const p of Object.values(byName)) expect(p.Type).toBe('String');
    expect(byName['/gf/models/route']!.Value).toBe('direct');
    // Each model parameter holds its profile's ARN, read from the profile, never written out.
    const [haikuId] = profiles.find(([, r]) => r.Properties!.InferenceProfileName === 'gf-claude-haiku-5-5')!;
    expect(byName['/gf/models/claude-haiku-5-5']!.Value).toEqual({ 'Fn::GetAtt': [haikuId, 'InferenceProfileArn'] });
    expect(JSON.stringify(models.toJSON())).not.toMatch(/arn:aws[\w-]*:/);
  });

  it('a model the trees use but the config does not provision is refused at synth, naming it', () => {
    const plan = { ...minimalPlan(), models: ['claude-haiku-5-5', 'claude-opus-5-5'] };
    expect(() => build(plan, { models: { 'claude-haiku-5-5': exampleConfig().models['claude-haiku-5-5']! } })).toThrow(/claude-opus-5-5/);
  });
});
