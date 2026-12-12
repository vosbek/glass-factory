import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { SessionSpec } from '@glass-factory/runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { assumeWorkerRole, cloudProviderRefusals, refuseUnserved, roleSessionName, STS_TIMEOUTS, stsClient, WORKER_ROLE_SECONDS, workerRoleCreds } from '../src/index.ts';
import { OFFLINE } from './fakes.ts';

const ROLE = 'arn:aws:iam::111122223333:role/gf-worker-example';
const SESSION = 'sess-0000000000000000000000000000001';
const EXPIRES = new Date('2026-12-11T11:00:00.000Z');
const CREDS = { AccessKeyId: 'ASIAEXAMPLE0001', SecretAccessKey: 'role-secret-key-0001', SessionToken: 'role-session-token-0001', Expiration: EXPIRES };
const req = { roleArn: ROLE, sessionId: SESSION, tree: 'acme-tree', worker: 'builder', run: 'run-1' };
const noSleep = { sleep: async () => {} };

function rig() {
  const sts = new STSClient(OFFLINE);
  return { sts, mock: mockClient(sts) };
}

const awsError = (name: string, status: number | undefined, message = `${name} happened`) =>
  Object.assign(new Error(message), { name, $metadata: status === undefined ? {} : { httpStatusCode: status } });

const spec = (worker: string) => ({ worker }) as SessionSpec;

describe('assumeWorkerRole', () => {
  it('sends the exact RoleSessionName, duration and session tags, and returns the credentials with their expiry', async () => {
    const { sts, mock } = rig();
    mock.on(AssumeRoleCommand).resolves({ Credentials: CREDS });
    const creds = await assumeWorkerRole(sts, req, noSleep);
    expect(creds).toEqual({ accessKeyId: CREDS.AccessKeyId, secretAccessKey: CREDS.SecretAccessKey, sessionToken: CREDS.SessionToken, expiration: EXPIRES });
    const calls = mock.commandCalls(AssumeRoleCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toEqual({
      RoleArn: ROLE, RoleSessionName: `gf-${SESSION}`, DurationSeconds: 3600,
      Tags: [{ Key: 'gf-tree', Value: 'acme-tree' }, { Key: 'gf-run', Value: 'run-1' }, { Key: 'gf-worker', Value: 'builder' }],
    });
    expect(WORKER_ROLE_SECONDS).toBe(3600);
  });

  it('sanitizes the session name to [\\w+=,.@-] and 64 characters, and the tag values to what STS takes', async () => {
    expect(roleSessionName('a b/c:d#e')).toBe('gf-a-b-c-d-e');
    expect(roleSessionName('x'.repeat(100))).toHaveLength(64);
    expect(roleSessionName('ok_+=,.@-1')).toBe('gf-ok_+=,.@-1');
    const { sts, mock } = rig();
    mock.on(AssumeRoleCommand).resolves({ Credentials: CREDS });
    await assumeWorkerRole(sts, { ...req, tree: 'tree#1', run: 'r'.repeat(300), worker: 'w<x>' }, noSleep);
    const tags = mock.commandCalls(AssumeRoleCommand)[0]!.args[0].input.Tags!;
    expect(tags.map((t) => t.Value)).toEqual(['tree-1', 'r'.repeat(256), 'w-x-']);
  });

  it('AccessDenied gives role.assume-denied naming the role, with no credential in the message, and is not retried', async () => {
    const { sts, mock } = rig();
    mock.on(AssumeRoleCommand).rejects(awsError('AccessDenied', 403, 'User: arn:aws:sts::111122223333:assumed-role/runner/x is not authorized to perform: sts:AssumeRole'));
    const e = (await assumeWorkerRole(sts, req, noSleep).catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/^role\.assume-denied: /);
    expect(e.message).toContain(ROLE);
    expect(e.message).toContain('worker "builder"');
    for (const v of [CREDS.AccessKeyId, CREDS.SecretAccessKey, CREDS.SessionToken]) expect(e.message).not.toContain(v);
    expect(mock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
  });

  it('a malformed role ARN gives role.assume-denied before any STS call', async () => {
    const { sts, mock } = rig();
    for (const arn of ['${WORKER_ROLE_ARN}', 'arn:aws:iam::1234:role/x', 'arn:aws:s3:::bucket', 'arn:aws:iam::111122223333:user/x']) {
      await expect(assumeWorkerRole(sts, { ...req, roleArn: arn }, noSleep)).rejects.toThrow(/^role\.assume-denied: .*is not an IAM role ARN/);
    }
    expect(mock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
    // STS's own validation failure is a refusal too.
    mock.on(AssumeRoleCommand).rejects(awsError('ValidationError', 400));
    await expect(assumeWorkerRole(sts, req, noSleep)).rejects.toThrow(/^role\.assume-denied: /);
  });

  it('throttling and network errors are retried 3 times with backoff, then role.assume-failed', async () => {
    const { sts, mock } = rig();
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    mock.on(AssumeRoleCommand).rejects(awsError('Throttling', 400, 'Rate exceeded'));
    await expect(assumeWorkerRole(sts, req, { sleep })).rejects.toThrow(/^role\.assume-failed: .*arn:aws:iam::111122223333:role\/gf-worker-example.*Throttling/);
    expect(mock.commandCalls(AssumeRoleCommand)).toHaveLength(4);
    expect(waits).toHaveLength(3);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
    expect(waits[2]!).toBeGreaterThan(waits[1]!);
    // A network error (no HTTP answer) then a success: the success is returned.
    mock.reset();
    mock.on(AssumeRoleCommand).rejectsOnce(awsError('TimeoutError', undefined, 'socket hang up')).resolves({ Credentials: CREDS });
    expect((await assumeWorkerRole(sts, req, { sleep })).accessKeyId).toBe(CREDS.AccessKeyId);
    expect(mock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it('an answer without credentials is role.assume-failed', async () => {
    const { sts, mock } = rig();
    mock.on(AssumeRoleCommand).resolves({});
    await expect(assumeWorkerRole(sts, req, noSleep)).rejects.toThrow(/^role\.assume-failed: /);
  });
});

describe('stsClient (final review M-5)', () => {
  it('bounds each STS call: a connection that never answers fails within the request timeout, so no step lock is held for hours', async () => {
    expect(STS_TIMEOUTS.connectionTimeout).toBeLessThanOrEqual(5_000);
    expect(STS_TIMEOUTS.requestTimeout).toBeLessThanOrEqual(15_000);
    const held: Array<() => void> = [];
    const server = createServer((_req, res) => held.push(() => res.end()));
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const { port } = server.address() as AddressInfo;
      const sts = stsClient('test-region-1', { connectionTimeout: 200, requestTimeout: 300 }, { endpoint: `http://127.0.0.1:${port}`, credentials: OFFLINE.credentials });
      const t0 = Date.now();
      await expect(sts.send(new AssumeRoleCommand({ RoleArn: 'arn:aws:iam::111122223333:role/x', RoleSessionName: 's' }))).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(await sts.config.maxAttempts()).toBe(1);
    } finally {
      for (const end of held) end();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('workerRoleCreds', () => {
  it('a tree with cloudProviders.aws.roleArn assumes its role for each worker session, tagged with the tree, run and worker', async () => {
    const { sts, mock } = rig();
    mock.on(AssumeRoleCommand).resolves({ Credentials: CREDS });
    const hook = workerRoleCreds(sts, { name: 'acme-tree', factory: { cloudProviders: { aws: { roleArn: ROLE } } } }, noSleep);
    const creds = await hook(spec('builder'), { session: SESSION, run: 'run-7' });
    expect(creds?.sessionToken).toBe(CREDS.SessionToken);
    expect(mock.commandCalls(AssumeRoleCommand)[0]!.args[0].input).toMatchObject({
      RoleArn: ROLE, RoleSessionName: `gf-${SESSION}`, Tags: [{ Key: 'gf-tree', Value: 'acme-tree' }, { Key: 'gf-run', Value: 'run-7' }, { Key: 'gf-worker', Value: 'builder' }],
    });
  });

  it('a tree without cloudProviders makes no STS call and gives no credentials', async () => {
    const { sts, mock } = rig();
    mock.on(AssumeRoleCommand).resolves({ Credentials: CREDS });
    for (const factory of [{}, { cloudProviders: {} }, { cloudProviders: { 'x-note': 1 } }]) {
      expect(await workerRoleCreds(sts, { name: 'plain', factory }, noSleep)(spec('builder'), { session: SESSION, run: 'run-1' })).toBeUndefined();
    }
    expect(mock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });
});

describe('cloudProviderRefusals', () => {
  it('refuses cloudProviders.gcp as L-3, serves cloudProviders.aws, and has nothing to say of a tree without cloudProviders', () => {
    const gcp = { projectNumber: '123', workloadIdentityFederationPoolId: 'p', workloadIdentityFederationProviderId: 'q' };
    expect(cloudProviderRefusals({ name: 't', factory: {} })).toEqual([]);
    expect(cloudProviderRefusals({ name: 't', factory: { cloudProviders: { aws: { roleArn: ROLE } } } })).toEqual([]);
    const [r, ...rest] = cloudProviderRefusals({ name: 't', factory: { cloudProviders: { aws: { roleArn: ROLE }, gcp } } });
    expect(rest).toEqual([]);
    expect(r).toEqual({ rule: 'L-3', message: expect.stringMatching(/^tree "t" declares cloudProviders\.gcp; .*\(limit L-3\)/) });
  });

  it('refuses a roleArn that is not an IAM role ARN, an unresolved ${NAME} placeholder included, as cloudProviders.aws-role-arn', () => {
    for (const roleArn of ['${WORKER_ROLE_ARN}', 'arn:aws:iam::1234:role/x', 'arn:aws:s3:::bucket']) {
      expect(cloudProviderRefusals({ name: 't', factory: { cloudProviders: { aws: { roleArn } } } })).toEqual([{
        rule: 'cloudProviders.aws-role-arn', message: expect.stringContaining(`tree "t" has cloudProviders.aws.roleArn "${roleArn}", which is not an IAM role ARN`),
      }]);
    }
  });

  it('refuses a tree with cloudProviders.aws whose name the gf-tree session tag would alter, so two trees never share a tag value; typical names pass', () => {
    const aws = { cloudProviders: { aws: { roleArn: ROLE } } };
    for (const name of ['acme-tree', 'minimal', 'Team_1.tools', 'x'.repeat(256)]) expect(cloudProviderRefusals({ name, factory: aws }), name).toEqual([]);
    for (const name of ['x'.repeat(257), `${'a'.repeat(256)}-two`, 'tree#1', 'ünïcode?']) {
      expect(cloudProviderRefusals({ name, factory: aws }), name).toEqual([{
        rule: 'cloudProviders.aws-tree-name', message: expect.stringContaining('session tag gf-tree'),
      }]);
    }
    // Without cloudProviders.aws no tag is sent: the name is not checked here.
    expect(cloudProviderRefusals({ name: 'x'.repeat(300), factory: {} })).toEqual([]);
  });

  it('refuseUnserved throws run.cloud-provider-unsupported for gcp and cloudProviders.aws-role-arn for a bad role ARN, and passes a servable tree', () => {
    const gcp = { projectNumber: '123', workloadIdentityFederationPoolId: 'p', workloadIdentityFederationProviderId: 'q' };
    expect(() => refuseUnserved({ name: 't', factory: { cloudProviders: { gcp } } })).toThrow(/^run\.cloud-provider-unsupported: tree "t" declares cloudProviders\.gcp/);
    expect(() => refuseUnserved({ name: 't', factory: { cloudProviders: { aws: { roleArn: '${X}' } } } })).toThrow(/^cloudProviders\.aws-role-arn: /);
    expect(() => refuseUnserved({ name: 't', factory: { cloudProviders: { aws: { roleArn: ROLE } } } })).not.toThrow();
    expect(() => refuseUnserved({ name: 't', factory: {} })).not.toThrow();
  });
});
