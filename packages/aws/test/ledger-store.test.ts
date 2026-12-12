import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DEFAULT_LIMITS, Ledger, LedgerContention } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { DynamoLedgerStore } from '../src/index.ts';
import { fakeTable } from './fakes.ts';

let now = '2026-12-11T10:00:00.000Z';
const clock = () => new Date(now);
const noWait = { backoff: async () => {} };

function rig(limits = DEFAULT_LIMITS) {
  now = '2026-12-11T10:00:00.000Z';
  const table = fakeTable('ledger');
  const ledger = () => new Ledger(new DynamoLedgerStore('ledger', table.client), limits, clock, noWait);
  return { table, ledger };
}

describe('DynamoLedgerStore', () => {
  it('the ledger retries a transaction conflict and refuses with ledger.busy after 5', async () => {
    const { table, ledger } = rig();
    table.mock.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({ message: 'Transaction cancelled', $metadata: {}, CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }] }),
    );
    const l = ledger();
    expect(await l.reserve('r1', 1)).toMatchObject({ ok: false, rule: 'ledger.busy', spec: 'DEVIATIONS.md D-1' });
    // One try and 5 retries, each from a fresh load.
    expect(table.mock.commandCalls(TransactWriteCommand)).toHaveLength(6);
    expect(table.mock.commandCalls(BatchGetCommand)).toHaveLength(6);
    await expect(l.settle('r1', 1, 1)).rejects.toThrow(/^ledger\.busy/);
    expect(table.items.size).toBe(0);
  });

  it('retries a conflicting transaction and a throttled one from load', async () => {
    const { table, ledger } = rig();
    table.cancelNext('TransactionConflict', 'ThrottlingError', 'ProvisionedThroughputExceeded');
    expect(await ledger().reserve('r1', 1)).toEqual({ ok: true });
    expect(table.mock.commandCalls(TransactWriteCommand)).toHaveLength(4);
    expect(table.mock.commandCalls(BatchGetCommand)).toHaveLength(4);
    expect(table.items.get('TOTAL')).toMatchObject({ usd: 1, version: 1 });
  });

  it('reads with strong consistency', async () => {
    const { table, ledger } = rig();
    const l = ledger();
    await l.reserve('r1', 1);
    await l.snapshot();
    expect(table.mock.commandCalls(BatchGetCommand).every((c) => c.args[0].input.RequestItems!.ledger!.ConsistentRead === true)).toBe(true);
    expect(table.mock.commandCalls(ScanCommand).every((c) => c.args[0].input.ConsistentRead === true)).toBe(true);
    expect(table.mock.commandCalls(ScanCommand).length).toBeGreaterThan(0);
  });

  it('an operation that crosses midnight books to the day it loaded', async () => {
    const { table } = rig();
    const days = ['2026-12-11T23:59:59.999Z', '2026-12-12T00:00:00.001Z'];
    let calls = 0;
    const l = new Ledger(new DynamoLedgerStore('ledger', table.client), DEFAULT_LIMITS, () => new Date(days[Math.min(calls++, 1)]!), noWait);
    // A settle of a reservation that is no longer open: its actual books to the operation's day.
    await l.settle('r1', 1, 1);
    expect(table.items.get('DAY#2026-12-11')).toMatchObject({ usd: 1 });
    expect(table.items.has('DAY#2026-12-12')).toBe(false);
  });

  it('a cancellation for another reason is not retried', async () => {
    const { table, ledger } = rig();
    table.mock.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({ message: 'Transaction cancelled', $metadata: {}, CancellationReasons: [{ Code: 'ValidationError' }] }),
    );
    await expect(ledger().reserve('r1', 1)).rejects.toThrow(/Transaction cancelled/);
    expect(table.mock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it('the ledger never lets the day total pass dayUsd under two concurrent reserves', async () => {
    const { table, ledger } = rig({ ...DEFAULT_LIMITS, dayUsd: 1 });
    // Two writers (two engine processes): both load before either writes.
    const waiting: (() => void)[] = [];
    table.holdReads(
      () =>
        new Promise<void>((go) => {
          waiting.push(go);
          if (waiting.length < 2) return;
          table.holdReads(async () => {});
          for (const g of waiting) g();
        }),
    );
    const results = await Promise.all([ledger().reserve('r1', 0.6), ledger().reserve('r2', 0.6)]);
    expect(results.filter((d) => d.ok)).toHaveLength(1);
    expect(results.find((d) => !d.ok)).toMatchObject({ rule: 'ledger.day-cap' });
    // Both wrote once; the loser's write was cancelled, and its retry from load saw the cap.
    expect(table.mock.commandCalls(TransactWriteCommand)).toHaveLength(2);
    expect(table.mock.commandCalls(BatchGetCommand)).toHaveLength(3);
    expect(table.items.get('DAY#2026-12-11')).toMatchObject({ usd: 0.6, version: 1 });
    expect(table.items.get('TOTAL')).toMatchObject({ usd: 0.6, version: 1 });
    const runs = [(await ledger().spent('r1')).run, (await ledger().spent('r2')).run].sort();
    expect(runs).toEqual([0, 0.6]);
  });

  it('writes RUN, DAY and TOTAL in one transaction, each guarded by its version', async () => {
    const { table, ledger } = rig();
    const l = ledger();
    expect(await l.reserve('r1', 2)).toEqual({ ok: true });
    expect(await l.reserve('r1', 1)).toEqual({ ok: true });
    const tx = table.mock.commandCalls(TransactWriteCommand).map((c) => c.args[0].input.TransactItems!);
    expect(tx[0]!.map((t) => t.Put?.ConditionExpression)).toEqual(['attribute_not_exists(pk)', 'attribute_not_exists(pk)', 'attribute_not_exists(pk)']);
    expect(tx[1]!.map((t) => t.Put?.ExpressionAttributeValues)).toEqual([{ ':v': 1 }, { ':v': 1 }, { ':v': 1 }]);
    expect(table.items.get('RUN#r1')).toEqual({ pk: 'RUN#r1', version: 2, usd: 3, open: [{ usd: 2, day: '2026-12-11' }, { usd: 1, day: '2026-12-11' }] });
    expect(table.items.get('DAY#2026-12-11')).toEqual({ pk: 'DAY#2026-12-11', version: 2, usd: 3 });
    expect(table.items.get('TOTAL')).toEqual({ pk: 'TOTAL', version: 2, usd: 3 });
  });

  it('settles to the reservation day after midnight, loading that day with the run', async () => {
    const { table, ledger } = rig();
    now = '2026-12-11T23:59:00.000Z';
    await ledger().reserve('r1', 5);
    now = '2026-12-12T00:01:00.000Z';
    await ledger().settle('r1', 5, 2);
    expect(table.items.get('DAY#2026-12-11')).toMatchObject({ usd: 2, version: 2 });
    expect(table.items.get('RUN#r1')).toMatchObject({ usd: 2, open: [] });
    // Today's day was read but not changed: it is checked, not written.
    const last = table.mock.commandCalls(TransactWriteCommand).at(-1)!.args[0].input.TransactItems!;
    expect(last.find((t) => t.ConditionCheck)?.ConditionCheck).toMatchObject({ Key: { pk: 'DAY#2026-12-12' }, ConditionExpression: 'attribute_not_exists(pk)' });
    expect(table.items.has('DAY#2026-12-12')).toBe(false);
    expect(await ledger().spent('r1')).toEqual({ run: 2, day: 0, total: 2 });
  });

  it('counts turns on SESSION items and settles stale reservations at $0', async () => {
    const { table, ledger } = rig({ ...DEFAULT_LIMITS, maxTurns: 2 });
    const l = ledger();
    expect(await l.turn('s1')).toEqual({ ok: true });
    expect(await ledger().turn('s1')).toEqual({ ok: true });
    expect(await ledger().turn('s1')).toMatchObject({ ok: false, rule: 'ledger.max-turns' });
    expect(table.items.get('SESSION#s1')).toEqual({ pk: 'SESSION#s1', version: 2, turns: 2 });
    await l.reserve('r1', 1);
    await l.reserve('r1', 2);
    expect(await ledger().settleStale('r1')).toBe(2);
    expect(await ledger().openReservations('r1')).toEqual([]);
    expect(await ledger().spent('r1')).toEqual({ run: 0, day: 0, total: 0 });
  });

  it('a full snapshot scans every page; a save after it is refused', async () => {
    const { table, ledger } = rig();
    const l = ledger();
    for (const r of ['a', 'b', 'c']) await l.reserve(r, 1);
    await l.turn('s');
    const snap = await l.snapshot();
    expect(snap).toEqual({
      runs: { a: 1, b: 1, c: 1 }, days: { '2026-12-11': 3 }, total: 3, turns: { s: 1 },
      open: { a: [{ usd: 1, day: '2026-12-11' }], b: [{ usd: 1, day: '2026-12-11' }], c: [{ usd: 1, day: '2026-12-11' }] },
    });
    expect(table.mock.commandCalls(ScanCommand).length).toBeGreaterThan(1);
    const store = new DynamoLedgerStore('ledger', table.client);
    const all = await store.load();
    await expect(store.save(all.state, all.version)).rejects.toThrow(/full read/);
  });

  it('turns a conditional cancellation into LedgerContention', async () => {
    const { table } = rig();
    const store = new DynamoLedgerStore('ledger', table.client);
    const a = await store.load({ total: true });
    const b = await store.load({ total: true });
    a.state.total = 1;
    await store.save(a.state, a.version);
    b.state.total = 2;
    await expect(store.save(b.state, b.version)).rejects.toBeInstanceOf(LedgerContention);
    expect(table.items.get('TOTAL')).toMatchObject({ usd: 1 });
  });

  it('refuses a change outside the scope it loaded', async () => {
    const { table } = rig();
    const store = new DynamoLedgerStore('ledger', table.client);
    const read = await store.load({ runs: ['r1'] });
    read.state.runs.r2 = 1;
    await expect(store.save(read.state, read.version)).rejects.toThrow(/outside the scope/);
  });
});
