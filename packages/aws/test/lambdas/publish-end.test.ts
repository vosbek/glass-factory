import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { makePublishEnd, publishEndDepsFromEnv } from '../../src/lambdas/publish-end.ts';
import { OFFLINE } from '../fakes.ts';
import { logs } from './support.ts';

function rig() {
  const client = new EventBridgeClient(OFFLINE);
  const mock = mockClient(client);
  mock.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [{ EventId: 'e-1' }] });
  return { mock, publish: makePublishEnd({ client, eventBus: 'gf-bus', log: logs().log }) };
}

describe('publish-end', () => {
  it('puts run.completed and run.stopped from source glass-factory with the run, tree, status and stop reason', async () => {
    const { mock, publish } = rig();
    await publish({ run: 'r1', tree: 'acme-tree', status: 'completed' });
    await publish({ run: 'r2', tree: 'acme-tree', status: 'stopped', stopReason: 'gate.expired' });
    const entries = mock.commandCalls(PutEventsCommand).map((c) => c.args[0].input.Entries![0]!);
    expect(entries.map((e) => [e.Source, e.DetailType, e.EventBusName])).toEqual([
      ['glass-factory', 'run.completed', 'gf-bus'], ['glass-factory', 'run.stopped', 'gf-bus'],
    ]);
    expect(JSON.parse(entries[0]!.Detail!)).toEqual({ run: 'r1', tree: 'acme-tree', status: 'completed', stopReason: null });
    expect(JSON.parse(entries[1]!.Detail!)).toEqual({ run: 'r2', tree: 'acme-tree', status: 'stopped', stopReason: 'gate.expired' });
  });

  it('throws when EventBridge did not take the event, so Step Functions retries', async () => {
    const { mock, publish } = rig();
    mock.on(PutEventsCommand).resolves({ FailedEntryCount: 1, Entries: [{ ErrorCode: 'InternalFailure', ErrorMessage: 'x' }] });
    await expect(publish({ run: 'r1', tree: 'acme-tree', status: 'completed' })).rejects.toMatchObject({ name: 'events.publish', message: expect.stringContaining('InternalFailure') });
  });

  it('refuses a status that does not end a run, and a missing run or tree', async () => {
    const { mock, publish } = rig();
    for (const ev of [{ run: 'r', tree: 't', status: 'waiting' }, { tree: 't', status: 'completed' }, { run: 'r', status: 'completed' }]) {
      await expect(publish(ev)).rejects.toMatchObject({ name: 'events.bad-input' });
    }
    expect(mock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  it('uses the default bus unless GF_EVENT_BUS names one', () => {
    expect(publishEndDepsFromEnv({ AWS_REGION: 'test-region-1' }).eventBus).toBe('default');
    expect(publishEndDepsFromEnv({ AWS_REGION: 'test-region-1', GF_EVENT_BUS: 'gf-bus' }).eventBus).toBe('gf-bus');
  });
});
