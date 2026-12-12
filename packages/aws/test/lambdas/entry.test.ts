import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { makeEntry } from '../../src/lambdas/entry.ts';
import { entryDepsFromEnv, EntryRefused, RUN_ID_NAMESPACE, RUNTIME_MAP_TTL_MS, runtimeMapOf, ssmRuntimeMap, startRunFromEntry, uuidV5 } from '../../src/lambdas/start-run.ts';
import type { EntryDeps } from '../../src/lambdas/start-run.ts';
import { runtimeKey } from '../../src/index.ts';
import { OFFLINE } from '../fakes.ts';
import { ACME_FILES, acmeTree, httpEvent, logs, writeTree } from './support.ts';

const tree = acmeTree();
const BOSS = runtimeKey('acme-tree', null, null);
const BIG = runtimeKey('acme-tree', 'big', null);
const GPU = runtimeKey('acme-tree', 'gpu', null);
const ARN = (k: string) => `arn:example:runtime/${k}`;

function rig(keys: string[] = [BOSS, BIG, GPU], t: typeof tree = tree) {
  const ssm = new SSMClient(OFFLINE);
  const sfn = new SFNClient(OFFLINE);
  const ssmMock = mockClient(ssm);
  const sfnMock = mockClient(sfn);
  ssmMock.on(GetParameterCommand).callsFake(async (i) => {
    if (i.Name === '/gf/trees/acme-tree/commit') return { Parameter: { Value: 'c0ffee' } };
    throw new ParameterNotFound({ message: 'not found', $metadata: {} });
  });
  // Step Functions (Standard): a name is taken once; the same name with the same input while open is the same start.
  const executions = new Map<string, string>();
  let failFor: (automation: string) => boolean = () => false;
  sfnMock.on(StartExecutionCommand).callsFake(async (i) => {
    const input = i.input as string;
    if (failFor(JSON.parse(input).match.automation)) throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: {} });
    const was = executions.get(i.name as string);
    if (was !== undefined && was !== input) throw new ExecutionAlreadyExists({ message: 'Execution Already Exists', $metadata: {} });
    executions.set(i.name as string, input);
    return { executionArn: `arn:example:execution:${i.name}`, startDate: new Date() };
  });
  const loaded: string[] = [];
  let n = 0;
  const l = logs();
  const deps: EntryDeps = {
    prefix: 'gf', ssm, sfn, stateMachineArn: 'arn:example:carrier', runtimes: Object.fromEntries(keys.map((k) => [k, ARN(k)])),
    trees: async (name, commit) => {
      loaded.push(`${name}@${commit}`);
      return t;
    },
    newId: () => `run-${++n}`,
    log: l.log,
  };
  return { deps, ssmMock, sfnMock, loaded, l, executions, failWhen: (f: (automation: string) => boolean) => void (failFor = f) };
}

const ship = { provider: 'chat', event: 'command', fields: { command: 'ship' }, text: 'please ship the change' };

describe('entry', () => {
  it('starts the execution named after the run id, with the driver.start payload, at the published commit', async () => {
    const { deps, sfnMock, ssmMock, loaded } = rig();
    const res = await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship, requester: { id: 'u-1', name: 'Dana' } } }));
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ run: 'run-1', status: 'running', runs: ['run-1'] });
    expect(loaded).toEqual(['acme-tree@c0ffee']);
    expect(ssmMock.commandCalls(GetParameterCommand)[0]!.args[0].input).toEqual({ Name: '/gf/trees/acme-tree/commit' });
    const call = sfnMock.commandCalls(StartExecutionCommand);
    expect(call).toHaveLength(1);
    const input = call[0]!.args[0].input;
    expect(input.stateMachineArn).toBe('arn:example:carrier');
    expect(input.name).toBe('run-1');
    const payload = JSON.parse(input.input!);
    expect(payload).toMatchObject({ op: 'driver.start', run: 'run-1', tree: 'acme-tree', treeCommit: 'c0ffee', mode: null });
    expect(payload.match).toMatchObject({ automation: 'ship', target: { kind: 'worker', worker: 'boss' }, prompt: 'Ship the change.\n' });
    expect(payload.match.payload).toMatchObject({ text: 'please ship the change', requester: { id: 'u-1', name: 'Dana' } });
    expect(payload.entry).toEqual({ ...ship, requester: { id: 'u-1', name: 'Dana' } });
  });

  it('entry refuses run.infra-stale naming the missing runner', async () => {
    const { deps, sfnMock } = rig([BOSS, GPU]);
    const res = await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship } }));
    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('run.infra-stale');
    expect(body.message).toContain('worker "builder"');
    expect(body.message).toContain('runner "big"');
    expect(body.message).toContain(`"${BIG}"`);
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('refuses a tree whose cloudProviders this deployment cannot serve (gcp, L-3) before starting anything; cloudProviders.aws is served', async () => {
    const withProviders = (yaml: string) => writeTree({ ...ACME_FILES, 'factory.yaml': `${ACME_FILES['factory.yaml']}cloudProviders:\n${yaml}` });
    const gcp = rig(undefined, withProviders('  gcp:\n    projectNumber: "123"\n    workloadIdentityFederationPoolId: p\n    workloadIdentityFederationProviderId: q\n'));
    const res = await makeEntry(gcp.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship } }));
    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('run.cloud-provider-unsupported');
    expect(body.message).toMatch(/cloudProviders\.gcp.*\(limit L-3\)/);
    expect(gcp.sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
    const aws = rig(undefined, withProviders('  aws:\n    roleArn: "arn:aws:iam::111122223333:role/gf-worker-example"\n'));
    expect((await makeEntry(aws.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship } }))).statusCode).toBe(202);
    // A roleArn that is not an IAM role ARN (an unresolved placeholder) is refused before any run starts.
    const bad = rig(undefined, withProviders('  aws:\n    roleArn: "${WORKER_ROLE_ARN}"\n'));
    const refused = await makeEntry(bad.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship } }));
    expect(refused.statusCode).toBe(422);
    expect(JSON.parse(refused.body)).toMatchObject({ error: 'cloudProviders.aws-role-arn', message: expect.stringContaining('is not an IAM role ARN') });
    expect(bad.sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('checks the runtime of the target worker as the automation resolves it, and the default runner by its key', async () => {
    // build moves builder to runner gpu: the big runtime is not needed for it, the gpu one is.
    const noGpu = rig([BOSS, BIG]);
    const build = { provider: 'chat', event: 'command', fields: { command: 'build' } };
    const refused = await makeEntry(noGpu.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: build } }));
    expect(refused.statusCode).toBe(409);
    expect(JSON.parse(refused.body).message).toContain('runner "gpu"');
    const noDefault = rig([BIG, GPU]);
    const res = await makeEntry(noDefault.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: build } }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).message).toContain(`worker "boss" needs runtime "${BOSS}" (runner "default")`);
    const ok = rig([BOSS, GPU]);
    expect((await makeEntry(ok.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: build } }))).statusCode).toBe(202);
  });

  it('entry returns 422 with explainMatch for no match', async () => {
    const { deps, sfnMock } = rig();
    const res = await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: { provider: 'chat', event: 'command', fields: { command: 'dance' } } } }));
    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('entry.no-match');
    expect(body.explain).toEqual([
      { automation: 'audit', matched: false, reason: 'trigger chat/mention is not the entry chat/command' },
      { automation: 'build', matched: false, reason: 'trigger chat/command: filter key "command" wants "build", but the entry has "dance"' },
      { automation: 'ship', matched: false, reason: 'trigger chat/command: filter key "command" wants "ship", but the entry has "dance"' },
      { automation: 'tally', matched: false, reason: 'trigger chat/mention is not the entry chat/command' },
    ]);
    expect(body.message).toContain('build: trigger chat/command: filter key "command" wants "build", but the entry has "dance"');
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('refuses a tree that was never published with 404, and a malformed body with 400, before anything starts', async () => {
    const { deps, sfnMock } = rig();
    const entry = makeEntry(deps);
    const unknown = await entry(httpEvent('POST /runs', { body: { tree: 'other-tree', entry: ship } }));
    expect(unknown.statusCode).toBe(404);
    expect(JSON.parse(unknown.body).error).toBe('tree.unpublished');
    for (const body of ['not json', { entry: ship }, { tree: '../x', entry: ship }, { tree: 'acme-tree', entry: { provider: 'chat' } }, { tree: 'acme-tree', entry: { ...ship, fields: { n: 1 } } }]) {
      const res = await entry(httpEvent('POST /runs', { body }));
      expect(res.statusCode).toBe(400);
      expect(Object.keys(JSON.parse(res.body)).sort()).toEqual(['error', 'message']);
    }
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('startRunFromEntry is the same start for webhooks and schedules, and throws EntryRefused', async () => {
    const { deps } = rig();
    await expect(startRunFromEntry(deps, 'acme-tree', ship)).resolves.toEqual({ run: 'run-1', status: 'running', runs: ['run-1'] });
    const err = await startRunFromEntry(deps, 'acme-tree', { ...ship, fields: { command: 'dance' } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EntryRefused);
    expect(err).toMatchObject({ status: 422, rule: 'entry.no-match' });
  });

  it('derives run ids as UUIDv5 of the namespace and the key with the automation', () => {
    // RFC 9562's own example: the DNS namespace and "www.example.com".
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
    expect(RUN_ID_NAMESPACE).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('the same idempotency key twice gives the same run ids and no second start', async () => {
    const { deps, executions } = rig();
    const entry = makeEntry(deps);
    const call = (headers: Record<string, string>, body: Record<string, unknown> = {}) =>
      entry(httpEvent('POST /runs', { headers, body: { tree: 'acme-tree', entry: ship, ...body } }));
    const first = JSON.parse((await call({ 'idempotency-key': 'req-7' })).body);
    const again = await call({ 'Idempotency-Key': 'req-7' });
    expect(again.statusCode).toBe(202);
    expect(JSON.parse(again.body)).toEqual(first);
    expect(first.run).toBe(uuidV5('req-7\nacme-tree/ship', RUN_ID_NAMESPACE));
    expect(executions.size).toBe(1);
    // The body's requestId is the same key.
    expect(JSON.parse((await call({}, { requestId: 'req-7' })).body)).toEqual(first);
    expect(executions.size).toBe(1);
    // Another key is another run.
    expect(JSON.parse((await call({ 'idempotency-key': 'req-8' })).body).run).not.toBe(first.run);
    expect(executions.size).toBe(2);
  });

  it('a key reused for another request is 409 run.duplicate carrying the run id', async () => {
    const { deps } = rig();
    const entry = makeEntry(deps);
    await entry(httpEvent('POST /runs', { headers: { 'idempotency-key': 'req-9' }, body: { tree: 'acme-tree', entry: ship } }));
    const res = await entry(httpEvent('POST /runs', { headers: { 'idempotency-key': 'req-9' }, body: { tree: 'acme-tree', entry: { ...ship, text: 'other' } } }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'run.duplicate', run: uuidV5('req-9\nacme-tree/ship', RUN_ID_NAMESPACE) });
    for (const bad of [{ 'idempotency-key': '' }, { 'idempotency-key': 'x'.repeat(300) }]) {
      expect((await entry(httpEvent('POST /runs', { headers: bad, body: { tree: 'acme-tree', entry: ship } }))).statusCode).toBe(400);
    }
    const both = await entry(httpEvent('POST /runs', { headers: { 'idempotency-key': 'a' }, body: { tree: 'acme-tree', entry: ship, requestId: 'b' } }));
    expect(JSON.parse(both.body)).toMatchObject({ error: 'request.bad-idempotency-key' });
  });

  it('two matching automations start two runs; a start that fails answers 502 with the runs started and the failure', async () => {
    const mention = { provider: 'chat', event: 'mention', fields: {} };
    const both = rig();
    const ok = JSON.parse((await makeEntry(both.deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: mention } }))).body);
    expect(ok).toEqual({ run: 'run-1', status: 'running', runs: ['run-1', 'run-2'] });
    const { deps, failWhen, executions } = rig();
    failWhen((a) => a === 'tally');
    const res = await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: mention } }));
    expect(res.statusCode).toBe(502);
    expect(JSON.parse(res.body)).toEqual({
      error: 'run.start-failed', message: expect.stringContaining('tally'), runs: ['run-1'], failed: [{ automation: 'tally', error: 'ThrottlingException' }],
    });
    // With a key, the retry finishes the start: the run already started is the same start, the failed one starts now.
    failWhen((a) => a === 'tally');
    const entry = makeEntry(deps);
    const key = { 'idempotency-key': 'req-10' };
    expect((await entry(httpEvent('POST /runs', { headers: key, body: { tree: 'acme-tree', entry: mention } }))).statusCode).toBe(502);
    failWhen(() => false);
    const retry = await entry(httpEvent('POST /runs', { headers: key, body: { tree: 'acme-tree', entry: mention } }));
    expect(retry.statusCode).toBe(202);
    expect(JSON.parse(retry.body).runs).toEqual([uuidV5('req-10\nacme-tree/audit', RUN_ID_NAMESPACE), uuidV5('req-10\nacme-tree/tally', RUN_ID_NAMESPACE)]);
    expect(executions.size).toBe(3);
  });

  it('refuses an entry too large for the carrier input with 413 before anything starts', async () => {
    const { deps, sfnMock } = rig();
    const res = await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: { ...ship, text: 'x'.repeat(200 * 1024) } } }));
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.body).error).toBe('request.too-large');
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('never logs the entry text or the requester', async () => {
    const { deps, l } = rig();
    await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship, requester: { id: 'u-1', name: 'Dana' } } }));
    expect(l.lines.length).toBeGreaterThan(0);
    expect(l.text()).not.toContain('please ship');
    expect(l.text()).not.toContain('Dana');
  });

  it('refuses a missing environment by name', () => {
    expect(() => entryDepsFromEnv({})).toThrow(/^config\.missing: /);
    const env = { AWS_REGION: 'test-region-1', GF_PREFIX: 'gf', GF_TREES_BUCKET: 'trees', GF_STATE_MACHINE_ARN: 'arn:example:carrier' };
    expect(() => entryDepsFromEnv(env)).toThrow(/^config\.missing: GF_RUNTIME_MAP_PARAM/);
    expect(() => entryDepsFromEnv({ ...env, GF_RUNTIME_MAP_PARAM: '/gf/runtime-map' })).toThrow(/^config\.missing: GF_DEPLOYED_PARAM/);
  });

  it('reads the runtime map from the GF_RUNTIME_MAP_PARAM parameter from cold start and keeps it; a failed read is tried again', async () => {
    const env = { AWS_REGION: 'test-region-1', GF_PREFIX: 'gf', GF_TREES_BUCKET: 'trees', GF_STATE_MACHINE_ARN: 'arn:example:carrier', GF_RUNTIME_MAP_PARAM: '/gf/runtime-map', GF_DEPLOYED_PARAM: '/gf/deployed' };
    const ssmMock = mockClient(SSMClient);
    try {
      let answer: () => unknown = () => ({ Parameter: { Value: JSON.stringify({ [BOSS]: ARN(BOSS) }) } });
      ssmMock.on(GetParameterCommand, { Name: '/gf/runtime-map' }).callsFake(async () => answer());
      const deps = entryDepsFromEnv(env);
      // The read starts at boot, before any request.
      expect(ssmMock.commandCalls(GetParameterCommand).filter((c) => c.args[0].input.Name === '/gf/runtime-map')).toHaveLength(1);
      expect(await runtimeMapOf(deps)).toEqual({ [BOSS]: ARN(BOSS) });
      expect(await runtimeMapOf(deps)).toEqual({ [BOSS]: ARN(BOSS) });
      expect(ssmMock.commandCalls(GetParameterCommand).filter((c) => c.args[0].input.Name === '/gf/runtime-map')).toHaveLength(1);
      // A malformed map is refused by name; a missing parameter too; the next call reads again.
      answer = () => ({ Parameter: { Value: '[]' } });
      const bad = entryDepsFromEnv(env);
      await expect(runtimeMapOf(bad)).rejects.toThrow(/^config\.bad-runtime-map: /);
      answer = () => {
        throw new ParameterNotFound({ message: 'not found', $metadata: {} });
      };
      await expect(runtimeMapOf(bad)).rejects.toThrow(/^config\.runtime-map: .*\/gf\/runtime-map/);
      answer = () => ({ Parameter: { Value: JSON.stringify({ [BIG]: ARN(BIG) }) } });
      expect(await runtimeMapOf(bad)).toEqual({ [BIG]: ARN(BIG) });
    } finally {
      ssmMock.restore();
    }
  });

  it('a runtime map read from its parameter is what the runtime check uses', async () => {
    const { deps } = rig();
    let reads = 0;
    const lazy: EntryDeps = { ...deps, runtimes: async () => (++reads, { [BOSS]: ARN(BOSS) }) };
    await expect(startRunFromEntry(lazy, 'acme-tree', ship)).rejects.toMatchObject({ rule: 'run.infra-stale' });
    // Read, then read again (fresh) before the refusal (I-6).
    expect(reads).toBe(2);
  });

  it('refuses run.infra-stale for a tree model the deployment does not provision, after reading what is deployed again (M-2)', async () => {
    const { deps, sfnMock } = rig();
    let reads = 0;
    let models = ['claude-sonnet-5-5'];
    const deployed = async () => (++reads, { runtimes: [BOSS, BIG, GPU], models, webhooks: [], schedules: [] });
    await expect(startRunFromEntry({ ...deps, deployed }, 'acme-tree', ship)).rejects.toMatchObject({
      rule: 'run.infra-stale', message: expect.stringContaining('uses model claude-haiku-5-5, which this deployment does not provision'),
    });
    expect(reads).toBe(2);
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
    models = ['claude-haiku-5-5'];
    expect((await startRunFromEntry({ ...deps, deployed }, 'acme-tree', ship)).status).toBe('running');
    // No deployed list (an older deployment): no model check here; the driver still refuses it (I-3).
    expect((await startRunFromEntry(deps, 'acme-tree', ship)).status).toBe('running');
  });

  it('the runtime map is kept for 60 seconds, then read again; a refusal reads it again first, so a redeploy is seen at once (I-6)', async () => {
    expect(RUNTIME_MAP_TTL_MS).toBe(60_000);
    const ssm = new SSMClient(OFFLINE);
    const ssmMock = mockClient(ssm);
    let map: Record<string, string> = { [BOSS]: ARN(BOSS), [GPU]: ARN(GPU) };
    ssmMock.on(GetParameterCommand, { Name: '/gf/runtime-map' }).callsFake(async () => ({ Parameter: { Value: JSON.stringify(map) } }));
    let now = 0;
    const read = ssmRuntimeMap(ssm, '/gf/runtime-map', { clock: () => now });
    const reads = () => ssmMock.commandCalls(GetParameterCommand).length;
    expect(await read()).toEqual(map);
    now += 59_000;
    expect(await read()).toEqual(map);
    expect(reads()).toBe(1);
    // The operator redeploys to add the big runner: a warm container sees it on its next refusal, not hours later.
    map = { [BOSS]: ARN(BOSS), [BIG]: ARN(BIG), [GPU]: ARN(GPU) };
    const { deps, sfnMock } = rig();
    const warm: EntryDeps = { ...deps, runtimes: read };
    const out = await startRunFromEntry(warm, 'acme-tree', ship);
    expect(out.status).toBe('running');
    expect(reads()).toBe(2);
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(1);
    // Past the 60 seconds, the next call reads again even without a refusal (a removed runtime is seen too).
    map = { [BOSS]: ARN(BOSS) };
    now += 61_000;
    expect(await read()).toEqual(map);
    expect(reads()).toBe(3);
    // A fresh read that fails leaves the refusal to the map it has: the error is passed on.
    ssmMock.on(GetParameterCommand, { Name: '/gf/runtime-map' }).rejects(new Error('throttled'));
    await expect(read({ fresh: true })).rejects.toThrow(/throttled/);
  });
});
