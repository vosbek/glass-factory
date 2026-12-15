import { AssumeRoleCommand } from '@aws-sdk/client-sts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_ASSUME_BACKOFF_MS, MODEL_CREDENTIALS_MS, MODEL_GATEWAY_ACTIONS, MODEL_ONLY_ACTIONS, MODEL_ROLE_SECONDS, ModelCredentials, modelSessionName } from '../src/index.ts';
import type { StsLike } from '../src/index.ts';

const ROLE = 'arn:aws:iam::111122223333:role/gf-model-only';
const MINUTE = 60 * 1000;

function fakeSts(fail?: Error) {
  const calls: Array<Record<string, unknown>> = [];
  let n = 0;
  const sts: StsLike = {
    config: { region: async () => 'us-east-1' },
    async send(cmd: AssumeRoleCommand) {
      calls.push({ ...cmd.input });
      if (fail !== undefined) throw fail;
      n += 1;
      return { Credentials: { AccessKeyId: `ASIAMODEL000${n}`, SecretAccessKey: `model-secret-000${n}`, SessionToken: `model-token-000${n}`, Expiration: new Date(Date.UTC(2026, 11, 11, 11, 0, 0)) } };
    },
  };
  return { sts, calls };
}

describe('ModelCredentials', () => {
  it('the first env() assumes the model-only role for an hour and gives the credentials a session signs model calls with, and when they expire', async () => {
    const { sts, calls } = fakeSts();
    const creds = new ModelCredentials({ sts, roleArn: ROLE, sessionName: 'gf-model-sess-1', now: () => 0 });
    expect(await creds.env()).toEqual({
      AWS_ACCESS_KEY_ID: 'ASIAMODEL0001', AWS_SECRET_ACCESS_KEY: 'model-secret-0001', AWS_SESSION_TOKEN: 'model-token-0001', AWS_REGION: 'us-east-1',
      AWS_CREDENTIAL_EXPIRATION: '2026-12-11T11:00:00.000Z',
    });
    expect(calls).toEqual([{ RoleArn: ROLE, RoleSessionName: 'gf-model-sess-1', DurationSeconds: 3600 }]);
    expect(MODEL_ROLE_SECONDS).toBe(3600);
  });

  it('a second call within 55 minutes returns the cache without calling STS; at 55 minutes it assumes again', async () => {
    const { sts, calls } = fakeSts();
    let now = 0;
    const creds = new ModelCredentials({ sts, roleArn: ROLE, sessionName: 's', now: () => now });
    const first = await creds.env();
    now = 55 * MINUTE - 1;
    expect(await creds.env()).toEqual(first);
    expect(calls).toHaveLength(1);
    expect(MODEL_CREDENTIALS_MS).toBe(55 * MINUTE);
    now = 55 * MINUTE;
    const second = await creds.env();
    expect(calls).toHaveLength(2);
    expect(second.AWS_ACCESS_KEY_ID).toBe('ASIAMODEL0002');
    // The cache runs from the second assumption now.
    now = 55 * MINUTE + 54 * MINUTE;
    expect(await creds.env()).toEqual(second);
    expect(calls).toHaveLength(2);
  });

  it('calls that overlap share one assumption', async () => {
    const { sts, calls } = fakeSts();
    const creds = new ModelCredentials({ sts, roleArn: ROLE, sessionName: 's', now: () => 0 });
    const [a, b] = await Promise.all([creds.env(), creds.env()]);
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
  });

  it('an STS failure throws `model credentials unavailable` with no secret in the message, and the next call tries again', async () => {
    const err = Object.assign(new Error('User: arn:aws:sts::111122223333:assumed-role/runner/x is not authorized; token model-token-0001'), { name: 'AccessDenied' });
    const { sts, calls } = fakeSts(err);
    const creds = new ModelCredentials({ sts, roleArn: ROLE, sessionName: 's', now: () => 0 });
    const caught = await creds.env().then(() => null, (e: unknown) => e as Error);
    expect(caught?.message).toMatch(/^model credentials unavailable/);
    expect(caught?.message).toContain('AccessDenied');
    // STS's own message (which may hold a principal or a value) never reaches it.
    expect(caught?.message).not.toMatch(/token|arn:|111122223333/);
    await expect(creds.env()).rejects.toThrow(/^model credentials unavailable/);
    expect(calls).toHaveLength(2);
  });

  it('an answer without credentials is unavailable too', async () => {
    const sts: StsLike = { config: { region: async () => 'us-east-1' }, send: async () => ({}) };
    await expect(new ModelCredentials({ sts, roleArn: ROLE, sessionName: 's' }).env()).rejects.toThrow(/^model credentials unavailable/);
  });

  it('modelSessionName names the role session after the engine session, within STS\'s 64 characters', () => {
    expect(modelSessionName('sess-1')).toBe('gf-model-sess-1');
    expect(modelSessionName('a b/c')).toBe('gf-model-a-b-c');
    expect(modelSessionName('x'.repeat(100))).toHaveLength(64);
  });

  it('MODEL_ONLY_ACTIONS are the three model actions; MODEL_GATEWAY_ACTIONS invoke the gateway and read profiles, never a model', () => {
    expect(MODEL_ONLY_ACTIONS).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:GetInferenceProfile']);
    expect(MODEL_GATEWAY_ACTIONS).toEqual(['bedrock-agentcore:InvokeGateway', 'bedrock:GetInferenceProfile']);
  });

  describe('AssumeRole retries (T1-4)', () => {
    afterEach(() => vi.useRealTimers());
    const failing = (errors: unknown[]) => {
      const calls: number[] = [];
      const sts: StsLike = {
        config: { region: async () => 'us-east-1' },
        async send() {
          calls.push(Date.now());
          const e = errors.shift();
          if (e !== undefined) throw e;
          return { Credentials: { AccessKeyId: 'ASIAMODEL0009', SecretAccessKey: 'model-secret-0009', SessionToken: 'model-token-0009' } };
        },
      };
      return { sts, calls };
    };
    const named = (name: string, status?: number) => Object.assign(new Error(name), { name, ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }) });

    it('throttling or a 5xx is tried again after 200 ms, then 800 ms: three attempts in all', async () => {
      vi.useFakeTimers({ now: 0 });
      expect(MODEL_ASSUME_BACKOFF_MS).toEqual([200, 800]);
      const { sts, calls } = failing([named('ThrottlingException', 400), named('InternalFailure', 503)]);
      const got = new ModelCredentials({ sts, roleArn: ROLE, sessionName: 's' }).env();
      await vi.advanceTimersByTimeAsync(199);
      expect(calls).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toEqual([0, 200]);
      await vi.advanceTimersByTimeAsync(800);
      expect(calls).toEqual([0, 200, 1000]);
      // No Expiration from STS: an hour from the assumption.
      expect(await got).toMatchObject({ AWS_ACCESS_KEY_ID: 'ASIAMODEL0009', AWS_CREDENTIAL_EXPIRATION: '1970-01-01T01:00:00.000Z' });
    });

    it('a third failure gives up; so does the first error that is neither throttling nor a 5xx', async () => {
      vi.useFakeTimers({ now: 0 });
      const three = failing([named('Throttling'), named('Throttling'), named('Throttling'), named('Throttling')]);
      const got = new ModelCredentials({ sts: three.sts, roleArn: ROLE, sessionName: 's' }).env().then(() => null, (e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await got)?.message).toBe('model credentials unavailable: the model-only role could not be assumed (Throttling)');
      expect(three.calls).toEqual([0, 200, 1000]);
      for (const e of [named('AccessDenied', 403), named('ExpiredToken', 400), new Error('socket hang up')]) {
        const once = failing([e]);
        await expect(new ModelCredentials({ sts: once.sts, roleArn: ROLE, sessionName: 's' }).env()).rejects.toThrow(/^model credentials unavailable/);
        expect(once.calls).toHaveLength(1);
      }
    });
  });
});
