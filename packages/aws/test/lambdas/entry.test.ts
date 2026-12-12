import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { runtimeKey } from '@glass-factory/agent-host';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { entryDepsFromEnv, EntryRefused, makeEntry, startRunFromEntry } from '../../src/lambdas/entry.ts';
import type { EntryDeps } from '../../src/lambdas/entry.ts';
import { OFFLINE } from '../fakes.ts';
import { acmeTree, httpEvent, logs } from './support.ts';

const tree = acmeTree();
const BOSS = runtimeKey('acme-tree', null, null);
const BIG = runtimeKey('acme-tree', 'big', null);
const GPU = runtimeKey('acme-tree', 'gpu', null);
const ARN = (k: string) => `arn:example:runtime/${k}`;

function rig(keys: string[] = [BOSS, BIG, GPU]) {
  const ssm = new SSMClient(OFFLINE);
  const sfn = new SFNClient(OFFLINE);
  const ssmMock = mockClient(ssm);
  const sfnMock = mockClient(sfn);
  ssmMock.on(GetParameterCommand).callsFake(async (i) => {
    if (i.Name === '/gf/trees/acme-tree/commit') return { Parameter: { Value: 'c0ffee' } };
    throw new ParameterNotFound({ message: 'not found', $metadata: {} });
  });
  sfnMock.on(StartExecutionCommand).resolves({ executionArn: 'arn:example:execution', startDate: new Date() });
  const loaded: string[] = [];
  let n = 0;
  const l = logs();
  const deps: EntryDeps = {
    prefix: 'gf', ssm, sfn, stateMachineArn: 'arn:example:carrier', runtimes: Object.fromEntries(keys.map((k) => [k, ARN(k)])),
    trees: async (name, commit) => {
      loaded.push(`${name}@${commit}`);
      return tree;
    },
    newId: () => `run-${++n}`,
    log: l.log,
  };
  return { deps, ssmMock, sfnMock, loaded, l };
}

const ship = { provider: 'chat', event: 'command', fields: { command: 'ship' }, text: 'please ship the change' };

describe('entry', () => {
  it('starts the execution named after the run id, with the driver.start payload, at the published commit', async () => {
    const { deps, sfnMock, loaded } = rig();
    const res = await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship, requester: { id: 'u-1', name: 'Dana' } } }));
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ run: 'run-1', status: 'running', runs: ['run-1'] });
    expect(loaded).toEqual(['acme-tree@c0ffee']);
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
      { automation: 'build', matched: false, reason: 'trigger chat/command: filter key "command" wants "build", but the entry has "dance"' },
      { automation: 'ship', matched: false, reason: 'trigger chat/command: filter key "command" wants "ship", but the entry has "dance"' },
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

  it('never logs the entry text or the requester', async () => {
    const { deps, l } = rig();
    await makeEntry(deps)(httpEvent('POST /runs', { body: { tree: 'acme-tree', entry: ship, requester: { id: 'u-1', name: 'Dana' } } }));
    expect(l.lines.length).toBeGreaterThan(0);
    expect(l.text()).not.toContain('please ship');
    expect(l.text()).not.toContain('Dana');
  });

  it('refuses a missing or malformed environment by name', () => {
    expect(() => entryDepsFromEnv({})).toThrow(/^config\.missing: /);
    const env = { AWS_REGION: 'test-region-1', GF_PREFIX: 'gf', GF_TREES_BUCKET: 'trees', GF_STATE_MACHINE_ARN: 'arn:example:carrier', GF_RUNTIME_MAP: '[]' };
    expect(() => entryDepsFromEnv(env)).toThrow(/^config\.bad-runtime-map: /);
    expect(entryDepsFromEnv({ ...env, GF_RUNTIME_MAP: JSON.stringify({ [BOSS]: ARN(BOSS) }) }).runtimes).toEqual({ [BOSS]: ARN(BOSS) });
  });
});
