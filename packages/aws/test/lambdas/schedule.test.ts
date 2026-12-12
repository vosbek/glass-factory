import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { runtimeKey } from '../../src/index.ts';
import { firingIdempotencyKey, handler, makeSchedule } from '../../src/lambdas/schedule.ts';
import type { EntryDeps } from '../../src/lambdas/start-run.ts';
import { OFFLINE } from '../fakes.ts';
import { logs, writeTree } from './support.ts';

const tree = writeTree({
  'factory.yaml': 'schemaVersion: "0.1"\nname: clock-tree\nrepositories:\n  - owner: example\n    name: clocks\nworkerDefaults:\n  model: claude-haiku-5-5\n',
  'workers/lead/worker.md': '---\ndescription: Leads.\nworkerRole: foreman\n---\nYou lead.\n',
  'workers/sweeper/worker.md': '---\ndescription: Sweeps.\nrunner: broom\n---\nYou sweep.\n',
  'runners/broom.yaml': 'platform:\n  os: linux\n',
  'automations/nightly/automation.md': '---\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      name: nightly\n      cron: "0 2 * * *"\n---\nTidy up.\n',
  // Another automation on a schedule of the same name: a fire of nightly's schedule must not start it.
  'automations/twin/automation.md': '---\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      name: nightly\n      cron: "0 3 * * *"\n---\nTwin.\n',
  'automations/hourly/automation.md': '---\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      cron: "@hourly"\n---\nTick.\n',
  'automations/paused/automation.md': '---\nenabled: false\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      name: paused\n      cron: "0 4 * * *"\n---\nPaused.\n',
  // Two named schedules on one automation: each firing carries its own schedule's name.
  'automations/reports/automation.md': '---\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      name: daily\n      cron: "0 9 * * *"\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      name: weekly\n      cron: "0 9 * * 1"\n---\nReport.\n',
  'automations/chatty/automation.md': '---\ntriggers:\n  - provider: chat\n    event: mention\n---\nChat.\n',
});

const LEAD = runtimeKey('clock-tree', null, null);
const BROOM = runtimeKey('clock-tree', 'broom', null);
const AT = '2026-12-11T02:00:00Z';

function rig(keys: string[] = [LEAD, BROOM]) {
  const ssm = new SSMClient(OFFLINE);
  const sfn = new SFNClient(OFFLINE);
  mockClient(ssm).on(GetParameterCommand).callsFake(async (i) => {
    if (i.Name === '/gf/trees/clock-tree/commit') return { Parameter: { Value: 'cafe02' } };
    throw new ParameterNotFound({ message: 'not found', $metadata: {} });
  });
  const sfnMock = mockClient(sfn);
  const executions = new Map<string, string>();
  sfnMock.on(StartExecutionCommand).callsFake(async (i) => {
    const was = executions.get(i.name as string);
    if (was !== undefined && was !== i.input) throw new ExecutionAlreadyExists({ message: 'Execution Already Exists', $metadata: {} });
    executions.set(i.name as string, i.input as string);
    return { executionArn: `arn:example:execution:${i.name}`, startDate: new Date() };
  });
  const l = logs();
  const deps: EntryDeps = {
    prefix: 'gf', ssm, sfn, stateMachineArn: 'arn:example:carrier', runtimes: Object.fromEntries(keys.map((k) => [k, `arn:example:runtime/${k}`])),
    trees: async () => tree, newId: () => 'random-run', log: l.log,
  };
  const starts = () => sfnMock.commandCalls(StartExecutionCommand).map((c) => c.args[0].input);
  return { deps, starts, executions, l };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a rejection');
}

describe('schedule', () => {
  it('schedule starts the named automation', async () => {
    const { deps, starts } = rig();
    const res = await makeSchedule(deps)({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: AT });
    expect(res.status).toBe('started');
    expect(res.runs).toHaveLength(1);
    const all = starts();
    expect(all).toHaveLength(1);
    expect(all[0]!.name).toBe(res.runs[0]);
    const input = JSON.parse(all[0]!.input!);
    expect(input.match.automation).toBe('nightly');
    expect(input.treeCommit).toBe('cafe02');
    expect(input.entry).toEqual({ provider: 'schedule', event: 'cron_fired', fields: {}, schedule: 'nightly' });
  });

  it('starts an automation whose schedule has no name', async () => {
    const { deps, starts } = rig();
    const res = await makeSchedule(deps)({ tree: 'clock-tree', automation: 'hourly', scheduledTime: AT });
    expect(res.status).toBe('started');
    expect(JSON.parse(starts()[0]!.input!).match.automation).toBe('hourly');
  });

  it('a repeated delivery of one firing (same scheduledTime) starts nothing new; another firing is another run', async () => {
    const { deps, executions } = rig();
    const s = makeSchedule(deps);
    const a = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: AT });
    const b = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: AT });
    expect(b.runs).toEqual(a.runs);
    expect(executions.size).toBe(1);
    const c = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-12T02:00:00Z' });
    expect(c.runs[0]).not.toBe(a.runs[0]);
    expect(executions.size).toBe(2);
  });

  it('a firing whose run already ended (ExecutionAlreadyExists) is a duplicate, not an error', async () => {
    const { deps, executions } = rig();
    const s = makeSchedule(deps);
    const a = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: AT });
    executions.set(a.runs[0]!, 'an input of an earlier commit');
    const b = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: AT });
    expect(b).toEqual({ status: 'duplicate', runs: a.runs });
  });

  it('refuses a missing scheduledTime, tree or automation with schedule.bad-input, starting nothing', async () => {
    const { deps, starts } = rig();
    const s = makeSchedule(deps);
    for (const input of [
      { tree: 'clock-tree', automation: 'nightly' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: 'not a time' },
      { tree: 'clock-tree', scheduledTime: AT },
      { automation: 'nightly', schedule: 'nightly', scheduledTime: AT },
      'nightly',
      null,
    ]) {
      const e = await rejection(s(input));
      expect(e.name).toBe('schedule.bad-input');
      expect(e.message.startsWith('schedule.bad-input: ')).toBe(true);
    }
    expect(starts()).toHaveLength(0);
  });

  it('refuses an automation the tree does not have, or one with no schedule trigger, by name', async () => {
    const { deps, starts } = rig();
    const s = makeSchedule(deps);
    expect((await rejection(s({ tree: 'clock-tree', automation: 'gone', scheduledTime: AT }))).name).toBe('schedule.unknown-automation');
    expect((await rejection(s({ tree: 'clock-tree', automation: 'constructor', scheduledTime: AT }))).name).toBe('schedule.unknown-automation');
    expect((await rejection(s({ tree: 'clock-tree', automation: 'chatty', scheduledTime: AT }))).name).toBe('schedule.unknown-automation');
    expect(starts()).toHaveLength(0);
  });

  it('skips a disabled automation without an error (its schedule outlives it until the next deploy)', async () => {
    const { deps, starts, l } = rig();
    const res = await makeSchedule(deps)({ tree: 'clock-tree', automation: 'paused', schedule: 'paused', scheduledTime: AT });
    expect(res).toEqual({ status: 'skipped', runs: [] });
    expect(starts()).toHaveLength(0);
    expect(l.lines.some((x) => x.skipped === 'automation.disabled')).toBe(true);
  });

  it('a start the entry refuses fails the target with the rule as its error name (run.infra-stale)', async () => {
    const { deps, starts } = rig([LEAD]);
    const e = await rejection(makeSchedule(deps)({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: AT }));
    expect(e.name).toBe('run.infra-stale');
    expect(e.message).toContain('runner "broom"');
    expect(starts()).toHaveLength(0);
  });

  it('picks the cron trigger the firing names: two schedules of one automation each run under their own name', async () => {
    const { deps, starts, executions } = rig();
    const s = makeSchedule(deps);
    const weekly = await s({ tree: 'clock-tree', automation: 'reports', schedule: 'weekly', scheduledTime: '2026-12-14T09:00:00Z' });
    const daily = await s({ tree: 'clock-tree', automation: 'reports', schedule: 'daily', scheduledTime: '2026-12-14T09:00:00Z' });
    const entries = starts().map((x) => JSON.parse(x.input!).entry.schedule);
    expect(entries).toEqual(['weekly', 'daily']);
    // Both fire at the same instant: two firings, two runs.
    expect(weekly.runs[0]).not.toBe(daily.runs[0]);
    expect(executions.size).toBe(2);
    expect(firingIdempotencyKey('clock-tree', 'reports', '2026-12-14T09:00:00Z', 'weekly'))
      .not.toBe(firingIdempotencyKey('clock-tree', 'reports', '2026-12-14T09:00:00Z', 'daily'));
    expect(firingIdempotencyKey('clock-tree', 'hourly', AT, undefined)).toBe(firingIdempotencyKey('clock-tree', 'hourly', AT));
  });

  it('refuses a schedule name the automation has no cron trigger for, and a missing name when every trigger is named', async () => {
    const { deps, starts } = rig();
    const s = makeSchedule(deps);
    expect((await rejection(s({ tree: 'clock-tree', automation: 'reports', schedule: 'monthly', scheduledTime: AT }))).name).toBe('schedule.unknown-automation');
    expect((await rejection(s({ tree: 'clock-tree', automation: 'reports', scheduledTime: AT }))).name).toBe('schedule.unknown-automation');
    expect((await rejection(s({ tree: 'clock-tree', automation: 'hourly', schedule: 'hourly', scheduledTime: AT }))).name).toBe('schedule.unknown-automation');
    expect(starts()).toHaveLength(0);
  });

  it('refuses a tree name that is not one segment, a non-string schedule and a scheduledTime that is not strict ISO-8601 UTC as schedule.bad-input', async () => {
    const { deps, starts } = rig();
    const s = makeSchedule(deps);
    for (const input of [
      { tree: '../x', automation: 'nightly', schedule: 'nightly', scheduledTime: AT },
      { tree: 'clock-tree', automation: 'nightly', schedule: 7, scheduledTime: AT },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '1' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: 'Dec 11' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11 02:00:00' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T02:00:00+01:00' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-13-40T02:00:00Z' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-02-30T02:00:00Z' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T24:00:00Z' },
      { tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T02:00:60Z' },
    ]) {
      expect((await rejection(s(input))).name, JSON.stringify(input)).toBe('schedule.bad-input');
    }
    expect(starts()).toHaveLength(0);
    // Milliseconds are taken: the format is ISO-8601 in UTC.
    expect((await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T02:00:00.000Z' })).status).toBe('started');
  });

  it('a configuration error fails every firing with its rule as the error name', async () => {
    const e = await rejection(handler({ tree: 'clock-tree', automation: 'nightly', scheduledTime: AT }));
    expect(e.name).toBe('config.missing');
    expect(e.message.startsWith('config.missing: ')).toBe(true);
    expect(e.message.startsWith('config.missing: config.missing')).toBe(false);
  });

  it('keys a firing by its instant: 02:00:00Z and 02:00:00.000Z are one firing, one run', async () => {
    const { deps, executions } = rig();
    const s = makeSchedule(deps);
    const a = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T02:00:00Z' });
    const b = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T02:00:00.000Z' });
    const c = await s({ tree: 'clock-tree', automation: 'nightly', schedule: 'nightly', scheduledTime: '2026-12-11T02:00:00.0Z' });
    expect(b.runs).toEqual(a.runs);
    expect(c.runs).toEqual(a.runs);
    expect(executions.size).toBe(1);
  });
});
