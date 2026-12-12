import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { SsmModelResolver } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

// An invented profile ARN, assembled so no ARN is written out: account 000000000000 and a made-up region and id.
const profile = (id: string) => ['arn', 'aws', 'bedrock', 'test-region-1', '000000000000', `application-inference-profile/${id}`].join(':');

function rig(params: Record<string, string>) {
  const client = new SSMClient(OFFLINE);
  const ssm = mockClient(client);
  ssm.on(GetParameterCommand).callsFake(async (i: { Name: string }) => {
    const v = params[i.Name];
    if (v === undefined) throw new ParameterNotFound({ message: 'not found', $metadata: {} });
    return { Parameter: { Name: i.Name, Value: v } };
  });
  let now = 0;
  const resolver = new SsmModelResolver('gf', client, { clock: () => now });
  return { ssm, resolver, params, tick: (ms: number) => (now += ms) };
}

describe('SsmModelResolver', () => {
  it('maps a logical name to its profile through the direct route', async () => {
    const { resolver, ssm } = rig({ '/gf/models/route': 'direct', '/gf/models/claude-sonnet-5-5': profile('sonnet1') });
    expect(await resolver.route('claude-sonnet-5-5')).toEqual({ mode: 'direct', arn: profile('sonnet1') });
    expect(ssm.commandCalls(GetParameterCommand).map((c) => c.args[0].input.Name).sort()).toEqual(['/gf/models/claude-sonnet-5-5', '/gf/models/route']);
  });

  it('SsmModelResolver refuses an unmapped name and never returns a non-ARN', async () => {
    const { resolver } = rig({
      '/gf/models/route': 'direct',
      '/gf/models/claude-haiku-5-5': 'claude-haiku-5-5',
      '/gf/models/claude-opus-5-5': 'not-a-profile-value',
      '/gf/models/claude-sonnet-5-5': `${profile('x')}/../foundation-model`,
    });
    await expect(resolver.route('claude-nonesuch-1-0')).rejects.toThrow(/^model\.unknown: /);
    await expect(resolver.route('claude-fable-5-2')).rejects.toThrow(/^model\.unknown: .*L-16/);
    await expect(resolver.route(profile('direct'))).rejects.toThrow(/^model\.unknown: /);
    await expect(resolver.route('../route')).rejects.toThrow(/^model\.unknown: /);
    for (const m of ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']) await expect(resolver.route(m)).rejects.toThrow(/^model\.not-a-profile: /);
  });

  it('only ParameterNotFound means unmapped: AccessDenied or any other failure is "model parameter unreadable", and no failure is cached', async () => {
    const client = new SSMClient(OFFLINE);
    const ssm = mockClient(client);
    let fail: Error | null = Object.assign(new Error('not authorized to perform: ssm:GetParameter'), { name: 'AccessDeniedException' });
    ssm.on(GetParameterCommand).callsFake(async (i: { Name: string }) => {
      if (i.Name === '/gf/models/route') return { Parameter: { Name: i.Name, Value: 'direct' } };
      if (fail !== null) throw fail;
      return { Parameter: { Name: i.Name, Value: profile('s1') } };
    });
    const resolver = new SsmModelResolver('gf', client, { clock: () => 0 });
    const denied = resolver.route('claude-sonnet-5-5');
    await expect(denied).rejects.toThrow(/^model parameter unreadable: \/gf\/models\/claude-sonnet-5-5: AccessDeniedException: not authorized/);
    await expect(denied).rejects.not.toThrow(/model\.unknown/);
    fail = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    await expect(resolver.route('claude-sonnet-5-5')).rejects.toThrow(/^model parameter unreadable: .*ThrottlingException/);
    // Fixed, at the same instant: read again, not answered from a cached failure.
    fail = null;
    expect(await resolver.route('claude-sonnet-5-5')).toEqual({ mode: 'direct', arn: profile('s1') });
    expect(ssm.commandCalls(GetParameterCommand).filter((c) => c.args[0].input.Name === '/gf/models/claude-sonnet-5-5')).toHaveLength(3);
    // A denied route is unreadable too.
    const shut = new SSMClient(OFFLINE);
    mockClient(shut).on(GetParameterCommand).callsFake(async () => { throw Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }); });
    await expect(new SsmModelResolver('gf', shut).route('claude-sonnet-5-5')).rejects.toThrow(/^model parameter unreadable: \/gf\/models\/(route|claude-sonnet-5-5): AccessDeniedException/);
  });

  it('a real not-found is cached as unmapped for 5 minutes', async () => {
    const r = rig({ '/gf/models/route': 'direct' });
    await expect(r.resolver.route('claude-sonnet-5-5')).rejects.toThrow(/^model\.unknown: "claude-sonnet-5-5" has no profile/);
    r.params['/gf/models/claude-sonnet-5-5'] = profile('late');
    await expect(r.resolver.route('claude-sonnet-5-5')).rejects.toThrow(/^model\.unknown: /);
    r.tick(5 * 60 * 1000);
    expect(await r.resolver.route('claude-sonnet-5-5')).toEqual({ mode: 'direct', arn: profile('late') });
  });

  it('refuses a gateway route until it is supported, and a route it does not know', async () => {
    const gw = rig({ '/gf/models/route': 'https://gw.example/inference', '/gf/models/claude-sonnet-5-5': profile('s') });
    await expect(gw.resolver.route('claude-sonnet-5-5')).rejects.toThrow(/^model\.route-unsupported: /);
    const odd = rig({ '/gf/models/route': 'sideways', '/gf/models/claude-sonnet-5-5': profile('s') });
    await expect(odd.resolver.route('claude-sonnet-5-5')).rejects.toThrow(/^model\.route-bad: /);
    const none = rig({ '/gf/models/claude-sonnet-5-5': profile('s') });
    await expect(none.resolver.route('claude-sonnet-5-5')).rejects.toThrow(/^model\.route-missing: /);
  });

  it('caches each value for 5 minutes', async () => {
    const r = rig({ '/gf/models/route': 'direct', '/gf/models/claude-sonnet-5-5': profile('one') });
    await r.resolver.route('claude-sonnet-5-5');
    r.params['/gf/models/claude-sonnet-5-5'] = profile('two');
    r.tick(5 * 60 * 1000 - 1);
    expect(await r.resolver.route('claude-sonnet-5-5')).toEqual({ mode: 'direct', arn: profile('one') });
    expect(r.ssm.commandCalls(GetParameterCommand)).toHaveLength(2);
    r.tick(1);
    expect(await r.resolver.route('claude-sonnet-5-5')).toEqual({ mode: 'direct', arn: profile('two') });
    expect(r.ssm.commandCalls(GetParameterCommand)).toHaveLength(4);
  });

  it('refuses a bad prefix', () => {
    expect(() => new SsmModelResolver('a/b', new SSMClient(OFFLINE))).toThrow(/prefix/);
  });
});
