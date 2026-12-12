import * as crypto from 'node:crypto';
import { GetSecretValueCommand, ResourceNotFoundException, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it, vi } from 'vitest';
import { runtimeKey, SecretsManagerSecrets } from '../../src/index.ts';
import type { EntryDeps } from '../../src/lambdas/start-run.ts';
import { DELIVERY_TTL_SECONDS, deliveryIdempotencyKey, deliveryKey, handler, makeWebhook, MAX_WEBHOOK_BODY, SECRET_CACHE_SECONDS, tokensMatch } from '../../src/lambdas/webhook.ts';
import type { WebhookDeps } from '../../src/lambdas/webhook.ts';
import { fakeTable, OFFLINE } from '../fakes.ts';
import { httpEvent, logs, writeTree } from './support.ts';

// The constant-time compare is watched: every token check must reach it, whatever the lengths.
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) };
});

const tree = writeTree({
  'factory.yaml': 'schemaVersion: "0.1"\nname: hook-tree\nrepositories:\n  - owner: example\n    name: hooks\nworkerDefaults:\n  model: claude-haiku-5-5\n',
  'workers/lead/worker.md': '---\ndescription: Leads.\nworkerRole: foreman\n---\nYou lead.\n',
  'webhooks/alerts.yaml': 'secretName: ALERTS_TOKEN\ndeliveryIdHeader: X-Delivery-Id\n',
  'webhooks/links.yaml': 'authMode: url-token\nsecretName: LINKS_TOKEN\n',
  'webhooks/off.yaml': 'secretName: OFF_TOKEN\nenabled: false\n',
  'webhooks/signed.yaml': 'authMode: signature\nsignatureScheme: github-sha256\nsecretName: SIGNED_SECRET\n',
  'webhooks/quiet.yaml': 'secretName: QUIET_TOKEN\n',
  'webhooks/lost.yaml': 'secretName: LOST_TOKEN\n',
  'automations/on-alert/automation.md': '---\ntriggers:\n  - provider: webhook\n    event: delivery\n    filter:\n      webhook: alerts\n---\nTriage the alert.\n',
  'automations/on-link/automation.md': '---\ntriggers:\n  - provider: webhook\n    event: delivery\n    filter:\n      webhook: links\n---\nFollow the link.\n',
  'automations/on-lost/automation.md': '---\ntriggers:\n  - provider: webhook\n    event: delivery\n    filter:\n      webhook: lost\n---\nFind it.\n',
  'automations/on-chat/automation.md': '---\ntriggers:\n  - provider: chat\n    event: mention\n---\nChat.\n',
});

const LEAD = runtimeKey('hook-tree', null, null);
const TOKENS: Record<string, string> = {
  'gf/hook-tree/ALERTS_TOKEN': 'alerts-token-0123456789',
  'gf/hook-tree/LINKS_TOKEN': 'links-token-abcdef',
  'gf/hook-tree/OFF_TOKEN': 'off-token',
  'gf/hook-tree/SIGNED_SECRET': 'signed-secret',
  'gf/hook-tree/QUIET_TOKEN': 'quiet-token',
};
const BODY = '{"alert":"disk full","marker":"BODY-MARKER-7f3a"}';

function rig() {
  const ssm = new SSMClient(OFFLINE);
  const sfn = new SFNClient(OFFLINE);
  const sm = new SecretsManagerClient(OFFLINE);
  const ssmMock = mockClient(ssm);
  const sfnMock = mockClient(sfn);
  const smMock = mockClient(sm);
  ssmMock.on(GetParameterCommand).callsFake(async (i) => {
    if (i.Name === '/gf/trees/hook-tree/commit') return { Parameter: { Value: 'feed01' } };
    throw new ParameterNotFound({ message: 'not found', $metadata: {} });
  });
  smMock.on(GetSecretValueCommand).callsFake(async (i) => {
    const v = TOKENS[i.SecretId as string];
    if (v === undefined) throw new ResourceNotFoundException({ message: 'not found', $metadata: {} });
    return { SecretString: v };
  });
  // Step Functions (Standard): a name is taken once; the same name with the same input while open is the same start.
  const executions = new Map<string, string>();
  let failures = 0;
  sfnMock.on(StartExecutionCommand).callsFake(async (i) => {
    if (failures > 0) {
      failures--;
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: {} });
    }
    const was = executions.get(i.name as string);
    if (was !== undefined && was !== i.input) throw new ExecutionAlreadyExists({ message: 'Execution Already Exists', $metadata: {} });
    executions.set(i.name as string, i.input as string);
    return { executionArn: `arn:example:execution:${i.name}`, startDate: new Date() };
  });
  const table = fakeTable('gf-deliveries');
  const loaded: string[] = [];
  let current = tree;
  let clock = Date.parse('2026-12-11T12:00:00.000Z');
  const l = logs();
  const entry: EntryDeps = {
    prefix: 'gf', ssm, sfn, stateMachineArn: 'arn:example:carrier', runtimes: { [LEAD]: `arn:example:runtime/${LEAD}` },
    trees: async (name, commit) => {
      loaded.push(`${name}@${commit}`);
      return current;
    },
    newId: () => 'random-run',
    log: l.log,
  };
  const deps: WebhookDeps = {
    entry, deliveries: table.client, deliveriesTable: 'gf-deliveries',
    secrets: (t) => new SecretsManagerSecrets('gf', t, sm),
    now: () => new Date(clock),
    log: l.log,
  };
  const secretReads = () => smMock.commandCalls(GetSecretValueCommand).length;
  const starts = () => sfnMock.commandCalls(StartExecutionCommand).map((c) => c.args[0].input);
  return {
    deps, table, loaded, l, executions, secretReads, starts, failNext: (n: number) => void (failures = n), sfnMock,
    useTree: (t: typeof tree) => void (current = t), advance: (seconds: number) => void (clock += seconds * 1000),
  };
}

const hook = (webhook: string, o: { headers?: Record<string, string>; query?: Record<string, string>; body?: string; tree?: string } = {}) =>
  httpEvent('POST /hooks/{tree}/{webhook}', { path: { tree: o.tree ?? 'hook-tree', webhook }, headers: o.headers, query: o.query, body: o.body ?? BODY, caller: null });

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const alerts = (delivery: string, token = TOKENS['gf/hook-tree/ALERTS_TOKEN']!) => hook('alerts', { headers: { ...bearer(token), 'x-delivery-id': delivery } });

describe('webhook', () => {
  it('token mode: a right bearer token starts the automations of this webhook with the body as the entry text', async () => {
    const { deps, starts } = rig();
    const res = await makeWebhook(deps)(alerts('d-1'));
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.runs).toHaveLength(1);
    const [s] = starts();
    expect(s!.name).toBe(body.runs[0]);
    const input = JSON.parse(s!.input!);
    expect(input.match.automation).toBe('on-alert');
    expect(input.treeCommit).toBe('feed01');
    expect(input.entry).toEqual({ provider: 'webhook', event: 'delivery', fields: { webhook: 'alerts' }, text: BODY });
    expect(input.match.payload).toMatchObject({ requesterContent: true, text: BODY });
  });

  it('a webhook the deployment does not have (published after the deploy) → 409 run.infra-stale, before any secret read (M-2)', async () => {
    const { deps, secretReads, starts } = rig();
    let hooks: string[] = [];
    const entry = { ...deps.entry, deployed: async () => ({ runtimes: [LEAD], models: ['claude-haiku-5-5'], webhooks: hooks, schedules: [] }) };
    const res = await makeWebhook({ ...deps, entry })(alerts('d-1'));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: 'run.infra-stale', message: expect.stringContaining('webhook "alerts" of tree "hook-tree" is not deployed') });
    expect(secretReads()).toBe(0);
    expect(starts()).toHaveLength(0);
    hooks = ['hook-tree/alerts'];
    expect((await makeWebhook({ ...deps, entry })(alerts('d-2'))).statusCode).toBe(202);
  });

  it('disabled webhook → 404 and no secret read', async () => {
    const { deps, secretReads, starts } = rig();
    const res = await makeWebhook(deps)(hook('off', { headers: bearer('off-token') }));
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error).toBe('webhook.unknown');
    expect(secretReads()).toBe(0);
    expect(starts()).toHaveLength(0);
  });

  it('a missing webhook (and one named like an object property) → 404, the same answer as disabled, and no secret read', async () => {
    const { deps, secretReads } = rig();
    const h = makeWebhook(deps);
    const missing = await h(hook('nowhere', { headers: bearer('x') }));
    const proto = await h(hook('constructor', { headers: bearer('x') }));
    const off = await h(hook('off', { headers: bearer('x') }));
    expect([missing.statusCode, proto.statusCode]).toEqual([404, 404]);
    expect(JSON.parse(missing.body).error).toBe(JSON.parse(off.body).error);
    expect(secretReads()).toBe(0);
  });

  it('wrong token → 401, and so do a missing header, another scheme and a token of another length; nothing starts', async () => {
    const { deps, starts, table } = rig();
    const h = makeWebhook(deps);
    const right = TOKENS['gf/hook-tree/ALERTS_TOKEN']!;
    const wrongSameLength = right.slice(0, -1) + (right.endsWith('9') ? '8' : '9');
    for (const headers of [
      { ...bearer(wrongSameLength), 'x-delivery-id': 'd-1' },
      { ...bearer('short'), 'x-delivery-id': 'd-1' },
      { authorization: `Basic ${right}`, 'x-delivery-id': 'd-1' },
      { 'x-delivery-id': 'd-1' },
    ]) {
      const res = await h(hook('alerts', { headers }));
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual({ error: 'webhook.unauthorized', message: expect.any(String) });
    }
    expect(starts()).toHaveLength(0);
    expect(table.items.size).toBe(0);
  });

  it('reads the Authorization header in any case and the Bearer scheme in any case', async () => {
    const { deps } = rig();
    const res = await makeWebhook(deps)(hook('alerts', { headers: { Authorization: `bearer ${TOKENS['gf/hook-tree/ALERTS_TOKEN']}`, 'X-Delivery-Id': 'd-9' } }));
    expect(res.statusCode).toBe(202);
  });

  it('url-token accepted', async () => {
    const { deps, starts } = rig();
    const res = await makeWebhook(deps)(hook('links', { query: { token: 'links-token-abcdef' } }));
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(starts()[0]!.input!).match.automation).toBe('on-link');
  });

  it('url-token refuses a wrong or missing query token, and does not take a bearer header in its place', async () => {
    const { deps, starts } = rig();
    const h = makeWebhook(deps);
    expect((await h(hook('links', { query: { token: 'links-token-abcdeX' } }))).statusCode).toBe(401);
    expect((await h(hook('links', {}))).statusCode).toBe(401);
    expect((await h(hook('links', { headers: bearer('links-token-abcdef') }))).statusCode).toBe(401);
    expect(starts()).toHaveLength(0);
  });

  it('compares every token in constant time, also when the lengths differ', () => {
    const spy = vi.mocked(crypto.timingSafeEqual);
    spy.mockClear();
    expect(tokensMatch('same-token', 'same-token')).toBe(true);
    expect(tokensMatch('same-tokeX', 'same-token')).toBe(false);
    expect(tokensMatch('short', 'same-token')).toBe(false);
    expect(tokensMatch('', 'same-token')).toBe(false);
    expect(tokensMatch('anything', '')).toBe(false);
    expect(spy).toHaveBeenCalledTimes(5);
    for (const [a, b] of spy.mock.calls) expect((a as Buffer).length).toBe((b as Buffer).length);
  });

  it('duplicate delivery id → 200 duplicate and no run', async () => {
    const { deps, starts, table } = rig();
    const h = makeWebhook(deps);
    const first = await h(alerts('d-42'));
    expect(first.statusCode).toBe(202);
    const runs = JSON.parse(first.body).runs;
    const again = await h(alerts('d-42'));
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body)).toEqual({ status: 'duplicate', runs });
    expect(starts()).toHaveLength(1);
    const item = table.items.get(deliveryKey('hook-tree', 'alerts', 'd-42'))!;
    expect(item).toMatchObject({ status: 'started', runs, ttl: Date.parse('2026-12-11T12:00:00.000Z') / 1000 + DELIVERY_TTL_SECONDS });
    expect(DELIVERY_TTL_SECONDS).toBe(7 * 86_400);
    // Another delivery id is another delivery: a run of its own.
    const other = await h(alerts('d-43'));
    expect(other.statusCode).toBe(202);
    expect(JSON.parse(other.body).runs[0]).not.toBe(runs[0]);
  });

  it('a retry after a start that failed is not deduped, and starts the same run id', async () => {
    const { deps, starts, table, failNext, executions } = rig();
    const h = makeWebhook(deps);
    failNext(1);
    const failed = await h(alerts('d-7'));
    expect(failed.statusCode).toBe(502);
    expect(JSON.parse(failed.body)).toMatchObject({ error: 'run.start-failed', runs: [], failed: [{ automation: 'on-alert', error: 'ThrottlingException' }] });
    expect(table.items.get(deliveryKey('hook-tree', 'alerts', 'd-7'))).toMatchObject({ status: 'pending' });
    const retried = await h(alerts('d-7'));
    expect(retried.statusCode).toBe(202);
    const names = starts().map((s) => s.name);
    expect(names).toHaveLength(2);
    expect(names[1]).toBe(names[0]);
    expect(JSON.parse(retried.body).runs).toEqual([names[0]]);
    expect(executions.size).toBe(1);
    expect(table.items.get(deliveryKey('hook-tree', 'alerts', 'd-7'))).toMatchObject({ status: 'started', runs: [names[0]] });
  });

  it('a pending delivery whose run already exists counts the run as started (ExecutionAlreadyExists is success)', async () => {
    const { deps, table, executions } = rig();
    const h = makeWebhook(deps);
    const first = await h(alerts('d-8'));
    const run = JSON.parse(first.body).runs[0] as string;
    // The record went back to pending (the update after the start was lost), and the run's input no longer matches.
    const { runs: _dropped, ...rest } = table.items.get(deliveryKey('hook-tree', 'alerts', 'd-8'))!;
    table.items.set(deliveryKey('hook-tree', 'alerts', 'd-8'), { ...rest, status: 'pending' });
    executions.set(run, 'an input of an earlier commit');
    const again = await h(alerts('d-8'));
    expect(again.statusCode).toBe(202);
    expect(JSON.parse(again.body).runs).toEqual([run]);
    expect(table.items.get(deliveryKey('hook-tree', 'alerts', 'd-8'))).toMatchObject({ status: 'started', runs: [run] });
  });

  it('two webhooks with the same delivery id are two deliveries', async () => {
    const { deps } = rig();
    const h = makeWebhook(deps);
    const a = await h(alerts('same-id'));
    expect(a.statusCode).toBe(202);
    expect(deliveryKey('hook-tree', 'alerts', 'same-id')).not.toBe(deliveryKey('hook-tree', 'links', 'same-id'));
    expect(deliveryIdempotencyKey('hook-tree', 'alerts', 'same-id')).not.toBe(deliveryIdempotencyKey('hook-tree', 'links', 'same-id'));
    expect(deliveryIdempotencyKey('hook-tree', 'alerts', 'x'.repeat(200))).toMatch(/^[\x21-\x7e]{1,200}$/);
  });

  it('refuses a declared delivery id header that is missing or not visible ASCII, after authenticating, with no record and no run', async () => {
    const { deps, starts, table } = rig();
    const h = makeWebhook(deps);
    const token = TOKENS['gf/hook-tree/ALERTS_TOKEN']!;
    const missing = await h(hook('alerts', { headers: bearer(token) }));
    expect(missing.statusCode).toBe(400);
    expect(JSON.parse(missing.body).error).toBe('webhook.bad-delivery-id');
    const spaced = await h(hook('alerts', { headers: { ...bearer(token), 'x-delivery-id': 'has space' } }));
    expect(spaced.statusCode).toBe(400);
    expect(starts()).toHaveLength(0);
    expect(table.items.size).toBe(0);
  });

  it('without a deliveryIdHeader there is no de-duplication and no idempotency key: each delivery is a run', async () => {
    const { deps, starts, table } = rig();
    const h = makeWebhook(deps);
    const q = { query: { token: 'links-token-abcdef' } };
    expect((await h(hook('links', q))).statusCode).toBe(202);
    expect((await h(hook('links', q))).statusCode).toBe(202);
    expect(starts().map((s) => s.name)).toEqual(['random-run', 'random-run']);
    expect(table.items.size).toBe(0);
  });

  it('signature → 501', async () => {
    const { deps, secretReads, starts } = rig();
    const res = await makeWebhook(deps)(hook('signed', { headers: { 'x-hub-signature-256': 'sha256=00' } }));
    expect(res.statusCode).toBe(501);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('webhook.signature-later');
    expect(body.message).toContain('L-15');
    expect(secretReads()).toBe(0);
    expect(starts()).toHaveLength(0);
  });

  it('a refused request\'s body is not logged', async () => {
    const { deps, l } = rig();
    const h = makeWebhook(deps);
    const wrong = 'WRONG-TOKEN-MARKER-91c2';
    const refused = [
      await h(hook('alerts', { headers: { ...bearer(wrong), 'x-delivery-id': 'd-1' } })),
      await h(hook('off', { headers: bearer(wrong) })),
      await h(hook('signed', {})),
      await h(hook('links', { query: { token: wrong } })),
      await h(hook('alerts', { headers: bearer(TOKENS['gf/hook-tree/ALERTS_TOKEN']!) })),
    ];
    expect(refused.map((r) => r.statusCode)).toEqual([401, 404, 501, 401, 400]);
    expect(l.lines.length).toBeGreaterThanOrEqual(refused.length);
    for (const r of refused) {
      expect(r.body).not.toContain('BODY-MARKER-7f3a');
      expect(r.body).not.toContain(wrong);
    }
    expect(l.text()).not.toContain('BODY-MARKER-7f3a');
    expect(l.text()).not.toContain(wrong);
    expect(l.lines.filter((x) => x.refused !== undefined).map((x) => x.refused)).toEqual([
      'webhook.unauthorized', 'webhook.unknown', 'webhook.signature-later', 'webhook.unauthorized', 'webhook.bad-delivery-id',
    ]);
  });

  it('an accepted delivery logs neither its body nor the token', async () => {
    const { deps, l } = rig();
    expect((await makeWebhook(deps)(alerts('d-1'))).statusCode).toBe(202);
    expect(l.text()).not.toContain('BODY-MARKER-7f3a');
    expect(l.text()).not.toContain(TOKENS['gf/hook-tree/ALERTS_TOKEN']!);
  });

  it('refuses a body over the limit with 413 before loading the tree or reading a secret', async () => {
    const { deps, loaded, secretReads } = rig();
    const res = await makeWebhook(deps)(hook('alerts', { headers: bearer('x'), body: 'x'.repeat(MAX_WEBHOOK_BODY + 1) }));
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.body).error).toBe('request.too-large');
    expect(loaded).toEqual([]);
    expect(secretReads()).toBe(0);
  });

  it('refuses a path that is not a tree and webhook name with 400 before loading the tree', async () => {
    const { deps, loaded } = rig();
    const h = makeWebhook(deps);
    expect((await h(hook('alerts', { tree: '..' }))).statusCode).toBe(400);
    expect((await h(hook('al/erts'))).statusCode).toBe(400);
    expect((await h(hook(''))).statusCode).toBe(400);
    expect(loaded).toEqual([]);
  });

  it('a body that is not UTF-8 text is refused with 400 after authenticating', async () => {
    const { deps, starts } = rig();
    const e = hook('links', { query: { token: 'links-token-abcdef' } });
    e.body = Buffer.from([0xff, 0xfe, 0x00, 0xc3]).toString('base64');
    e.isBase64Encoded = true;
    const res = await makeWebhook(deps)(e);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe('request.bad-body');
    expect(starts()).toHaveLength(0);
  });

  it('a base64 body is decoded to the entry text', async () => {
    const { deps, starts } = rig();
    const e = hook('links', { query: { token: 'links-token-abcdef' } });
    e.body = Buffer.from(BODY).toString('base64');
    e.isBase64Encoded = true;
    expect((await makeWebhook(deps)(e)).statusCode).toBe(202);
    expect(JSON.parse(starts()[0]!.input!).entry.text).toBe(BODY);
  });

  it('no automation for this webhook → 202 with no runs and a note, not 422', async () => {
    const { deps, starts } = rig();
    const res = await makeWebhook(deps)(hook('quiet', { headers: bearer('quiet-token') }));
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.runs).toEqual([]);
    expect(body.note).toContain('quiet');
    expect(starts()).toHaveLength(0);
  });

  it('a webhook secret that cannot be read refuses the delivery (fails closed) without starting anything', async () => {
    const { deps, starts, l } = rig();
    const res = await makeWebhook(deps)(hook('lost', { headers: bearer('anything') }));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).error).toBe('webhook.secret-unavailable');
    expect(starts()).toHaveLength(0);
    expect(l.text()).toContain('secret.missing');
  });

  it('an unpublished tree → 404 tree.unpublished, and no secret read', async () => {
    const { deps, secretReads } = rig();
    const res = await makeWebhook(deps)(hook('alerts', { tree: 'other-tree', headers: bearer('x') }));
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error).toBe('tree.unpublished');
    expect(secretReads()).toBe(0);
  });

  it('records the delivery as pending before the start, with the TTL, and reads it consistently when a condition failure returns no item', async () => {
    const { deps, table } = rig();
    const puts: unknown[] = [];
    table.mock.on(PutCommand).callsFake(async (i) => {
      puts.push(structuredClone(i));
      const old = table.items.get(i.Item.pk);
      if (i.ConditionExpression === 'attribute_not_exists(pk)' && old !== undefined) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException', $metadata: {} });
      }
      table.items.set(i.Item.pk, structuredClone(i.Item));
      return {};
    });
    const h = makeWebhook(deps);
    const first = await h(alerts('d-5'));
    expect(first.statusCode).toBe(202);
    const ttl = Date.parse('2026-12-11T12:00:00.000Z') / 1000 + DELIVERY_TTL_SECONDS;
    expect(puts[0]).toEqual({
      TableName: 'gf-deliveries', ConditionExpression: 'attribute_not_exists(pk)', ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      Item: { pk: deliveryKey('hook-tree', 'alerts', 'd-5'), tree: 'hook-tree', webhook: 'alerts', status: 'pending', receivedAt: '2026-12-11T12:00:00.000Z', ttl },
    });
    expect(puts[1]).toMatchObject({ Item: { status: 'started', runs: JSON.parse(first.body).runs, ttl } });
    // The repeat's condition failure carries no item: the record is read, consistently, and the repeat is a duplicate.
    const again = await h(alerts('d-5'));
    expect(again.statusCode).toBe(200);
    const gets = table.mock.commandCalls(GetCommand).map((c) => c.args[0].input);
    expect(gets).toEqual([{ TableName: 'gf-deliveries', Key: { pk: deliveryKey('hook-tree', 'alerts', 'd-5') }, ConsistentRead: true }]);
  });

  it('a request with no token, or an empty one, is 401 before any secret lookup', async () => {
    const { deps, secretReads } = rig();
    const h = makeWebhook(deps);
    for (const e of [
      hook('alerts', { headers: { 'x-delivery-id': 'd-1' } }),
      hook('alerts', { headers: { authorization: 'Bearer ', 'x-delivery-id': 'd-1' } }),
      hook('alerts', { headers: { authorization: 'Bearer', 'x-delivery-id': 'd-1' } }),
      hook('links', {}),
      hook('links', { query: { token: '' } }),
    ]) {
      const res = await h(e);
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body).error).toBe('webhook.unauthorized');
    }
    expect(secretReads()).toBe(0);
  });

  it('caches a webhook secret per container for five minutes', async () => {
    const { deps, secretReads, advance } = rig();
    const h = makeWebhook(deps);
    expect(SECRET_CACHE_SECONDS).toBe(300);
    expect((await h(alerts('c-1'))).statusCode).toBe(202);
    expect((await h(alerts('c-2', 'wrong-token-wrong-token'))).statusCode).toBe(401);
    expect(secretReads()).toBe(1);
    advance(SECRET_CACHE_SECONDS - 1);
    expect((await h(alerts('c-3'))).statusCode).toBe(202);
    expect(secretReads()).toBe(1);
    advance(2);
    expect((await h(alerts('c-4'))).statusCode).toBe(202);
    expect(secretReads()).toBe(2);
  });

  it('does not cache a secret that could not be read', async () => {
    const { deps, secretReads } = rig();
    const h = makeWebhook(deps);
    expect((await h(hook('lost', { headers: bearer('x') }))).statusCode).toBe(500);
    expect((await h(hook('lost', { headers: bearer('x') }))).statusCode).toBe(500);
    expect(secretReads()).toBe(2);
  });

  it('a repeat of a started delivery stays a duplicate after its automation stops listening', async () => {
    const { deps, starts, useTree } = rig();
    const h = makeWebhook(deps);
    const first = await h(alerts('d-30'));
    const runs = JSON.parse(first.body).runs;
    useTree(writeTree({
      'factory.yaml': 'schemaVersion: "0.1"\nname: hook-tree\nrepositories:\n  - owner: example\n    name: hooks\nworkerDefaults:\n  model: claude-haiku-5-5\n',
      'workers/lead/worker.md': '---\ndescription: Leads.\nworkerRole: foreman\n---\nYou lead.\n',
      'webhooks/alerts.yaml': 'secretName: ALERTS_TOKEN\ndeliveryIdHeader: X-Delivery-Id\n',
    }));
    const again = await h(alerts('d-30'));
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body)).toEqual({ status: 'duplicate', runs });
    const fresh = await h(alerts('d-31'));
    expect(fresh.statusCode).toBe(202);
    expect(JSON.parse(fresh.body).runs).toEqual([]);
    expect(starts()).toHaveLength(1);
  });

  it('a configuration error answers a generic 500 with no detail, and logs its rule', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((x: unknown) => void lines.push(String(x)));
    try {
      const res = await handler(hook('alerts', { headers: bearer('x') }));
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ error: 'internal.error', message: 'the request failed; see the function log' });
      expect(res.body).not.toContain('GF_');
      expect(lines.join('\n')).toContain('config.missing');
    } finally {
      spy.mockRestore();
    }
  });
});
