import { BatchGetSecretValueCommand, GetSecretValueCommand, ResourceNotFoundException, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { SecretsManagerSecrets } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

function rig(secrets: Record<string, string | undefined>) {
  const client = new SecretsManagerClient(OFFLINE);
  const sm = mockClient(client);
  sm.on(GetSecretValueCommand).callsFake(async (i: { SecretId: string }) => {
    if (!(i.SecretId in secrets)) throw new ResourceNotFoundException({ message: 'Secrets Manager can’t find the specified secret.', $metadata: {} });
    const v = secrets[i.SecretId];
    return v === undefined ? { Name: i.SecretId, SecretBinary: new Uint8Array([1]) } : { Name: i.SecretId, SecretString: v };
  });
  // Two pages. The service's name filter matches words, not the exact prefix: it also returns other trees' secrets.
  sm.on(BatchGetSecretValueCommand).callsFake(async (i: { Filters: { Key: string; Values: string[] }[]; NextToken?: string }) => {
    const word = i.Filters[0]!.Values[0]!.split('/')[1]!;
    const all = Object.entries(secrets).filter(([k]) => k.includes(word)).map(([Name, SecretString]) => ({ Name, SecretString }));
    return i.NextToken === undefined ? { SecretValues: all.slice(0, 1), NextToken: all.length > 1 ? 'p2' : undefined } : { SecretValues: all.slice(1) };
  });
  return { sm, secrets: new SecretsManagerSecrets('gf', 'acme-tree', client) };
}

describe('SecretsManagerSecrets', () => {
  it('reads each named secret from <prefix>/<tree>/<name>', async () => {
    const { secrets, sm } = rig({ 'gf/acme-tree/NPM_READ_TOKEN': 'tok-1', 'gf/acme-tree/GH_TOKEN': 'tok-2' });
    expect(await secrets.values(['NPM_READ_TOKEN', 'GH_TOKEN'])).toEqual({ NPM_READ_TOKEN: 'tok-1', GH_TOKEN: 'tok-2' });
    expect(sm.commandCalls(GetSecretValueCommand).map((c) => c.args[0].input.SecretId).sort()).toEqual(['gf/acme-tree/GH_TOKEN', 'gf/acme-tree/NPM_READ_TOKEN']);
    expect(await secrets.values([])).toEqual({});
  });

  it('refuses a missing secret, a binary one, and a name the harness reserves', async () => {
    const { secrets, sm } = rig({ 'gf/acme-tree/BIN': undefined, 'gf/acme-tree/ANTHROPIC_API_KEY': 'k' });
    await expect(secrets.values(['MISSING'])).rejects.toThrow(/^secret\.missing: .*MISSING/);
    await expect(secrets.values(['BIN'])).rejects.toThrow(/^secret\.not-text: /);
    for (const reserved of ['ANTHROPIC_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'AWS_SECRET_ACCESS_KEY', 'ANTHROPIC_MODEL']) {
      await expect(secrets.values([reserved])).rejects.toThrow(/^secret\.reserved-name: /);
    }
    for (const bad of ['', '..', 'a/b', '../x', 'sp ace']) await expect(secrets.values([bad])).rejects.toThrow(/^secret\.bad-name: /);
    expect(sm.commandCalls(GetSecretValueCommand).map((c) => c.args[0].input.SecretId)).toEqual(['gf/acme-tree/MISSING', 'gf/acme-tree/BIN']);
  });

  it('all() returns every value under the tree prefix, for redaction', async () => {
    const { secrets, sm } = rig({ 'gf/acme-tree/A': 'va', 'gf/acme-tree-2/C': 'other tree', 'gf/acme-tree/B': 'vb', 'other/acme-tree/D': 'other prefix' });
    expect((await secrets.all()).sort()).toEqual(['va', 'vb']);
    expect(sm.commandCalls(BatchGetSecretValueCommand)[0]!.args[0].input.Filters).toEqual([{ Key: 'name', Values: ['gf/acme-tree/'] }]);
  });

  it('all() refuses when any secret under the prefix could not be read: redaction never runs on a partial list', async () => {
    const client = new SecretsManagerClient(OFFLINE);
    const sm = mockClient(client);
    sm.on(BatchGetSecretValueCommand).resolves({
      SecretValues: [{ Name: 'gf/acme-tree/A', SecretString: 'va' }, { Name: 'gf/acme-tree/B', SecretString: 'vb' }],
      Errors: [{ SecretId: 'gf/acme-tree/GH_TOKEN', ErrorCode: 'AccessDeniedException', Message: 'denied' }],
    });
    const e = (await new SecretsManagerSecrets('gf', 'acme-tree', client).all().catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/^secret\.unreadable: gf\/acme-tree\/GH_TOKEN/);
    expect(e.message).not.toContain('va');
  });

  it('refuses a bad prefix or tree name', () => {
    const client = new SecretsManagerClient(OFFLINE);
    expect(() => new SecretsManagerSecrets('gf', 'a/b', client)).toThrow(/tree/);
    expect(() => new SecretsManagerSecrets('', 'acme', client)).toThrow(/prefix/);
  });
});
