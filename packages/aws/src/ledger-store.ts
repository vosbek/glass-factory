// The ledger in DynamoDB (DEVIATIONS.md D-1). The cap rules stay in the runtime's `Ledger`; this store gives it a
// compare-and-set: each operation's save is one transaction over the items it loaded, each guarded by its version.
// @anchor deviation D-1: the cost ledger's state in DynamoDB, one versioned item per run, day, total and session
import { BatchGetCommand, ScanCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LedgerContention, type LedgerRead, type LedgerScope, type LedgerState, type LedgerStore } from '@glass-factory/runtime';

type Item = Record<string, unknown>;
type Open = { usd: number; day: string }[];

/** DynamoDB takes at most 100 keys per BatchGetItem and 100 actions per transaction. */
const BATCH = 100;

const RUN = 'RUN#';
const DAY = 'DAY#';
const SESSION = 'SESSION#';
const TOTAL = 'TOTAL';

/**
 * Cancellation reasons the `Ledger` retries from load: a version that moved, another transaction on an item, and
 * throttling. Nothing was written. A commit whose response was lost is not among them: the SDK sends the same
 * `ClientRequestToken` on its retry, which DynamoDB answers as the success it was.
 */
const RETRY_CODES = new Set(['ConditionalCheckFailed', 'TransactionConflict', 'ThrottlingError', 'ProvisionedThroughputExceeded', 'RequestLimitExceeded']);

const emptyState = (): LedgerState => ({ runs: {}, days: {}, total: 0, turns: {}, open: {} });

/** What a load read: its keys, each item's version (null: no item), and a copy of the state as loaded. */
class Read {
  constructor(
    readonly scoped: boolean,
    readonly versions: Map<string, number | null>,
    readonly loaded: LedgerState,
  ) {}
}

/** The fields an item holds for `pk` in `s`, or null when `s` has nothing for it. */
function fields(s: LedgerState, pk: string): Item | null {
  if (pk === TOTAL) return { usd: s.total };
  if (pk.startsWith(RUN)) {
    const id = pk.slice(RUN.length);
    if (s.runs[id] === undefined && s.open[id] === undefined) return null;
    return { usd: s.runs[id] ?? 0, open: s.open[id] ?? [] };
  }
  if (pk.startsWith(DAY)) {
    const d = s.days[pk.slice(DAY.length)];
    return d === undefined ? null : { usd: d };
  }
  if (pk.startsWith(SESSION)) {
    const n = s.turns[pk.slice(SESSION.length)];
    return n === undefined ? null : { turns: n };
  }
  throw new Error(`ledger store: unknown item ${pk}`);
}

/** Puts an item's fields into a state. */
function absorb(s: LedgerState, item: Item): void {
  const pk = String(item.pk);
  const usd = Number(item.usd ?? 0);
  if (pk === TOTAL) s.total = usd;
  else if (pk.startsWith(RUN)) {
    const id = pk.slice(RUN.length);
    s.runs[id] = usd;
    const open = (item.open ?? []) as Open;
    if (open.length > 0) s.open[id] = open.map((r) => ({ usd: Number(r.usd), day: String(r.day) }));
  } else if (pk.startsWith(DAY)) s.days[pk.slice(DAY.length)] = usd;
  else if (pk.startsWith(SESSION)) s.turns[pk.slice(SESSION.length)] = Number(item.turns ?? 0);
}

/** The item keys of every entry in `s`. */
function keysOf(s: LedgerState): string[] {
  return [
    ...Object.keys(s.runs).map((r) => RUN + r), ...Object.keys(s.open).map((r) => RUN + r), ...Object.keys(s.days).map((d) => DAY + d),
    ...Object.keys(s.turns).map((t) => SESSION + t),
  ];
}

const same = (a: Item | null, b: Item | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * One item per ledger entry in `table` (key `pk`), each with a `version`:
 * - `RUN#<run>`: `usd` (settled spend plus open reservations) and `open` (`[{ usd, day }]`);
 * - `DAY#<YYYY-MM-DD>`: `usd`; `TOTAL`: `usd`; `SESSION#<session>`: `turns`.
 *
 * `load(scope)` reads the scope's items (and, with each run, the days of its open reservations) with strongly
 * consistent reads. `save` writes every item whose fields changed with a `Put` conditioned on the version it was
 * loaded at (or on there being no item), and checks every other item it loaded with a `ConditionCheck` on the same
 * terms, all in one `TransactWriteItems`. A cancellation for a failed condition, a conflicting transaction or
 * throttling is a `LedgerContention`: the `Ledger` retries from load, up to 5 times, then refuses with `ledger.busy`.
 *
 * `load()` with no scope scans the table, for reports; a save after it is refused.
 */
export class DynamoLedgerStore implements LedgerStore {
  constructor(
    private readonly table: string,
    private readonly client: DynamoDBDocumentClient,
  ) {}

  async load(scope?: LedgerScope): Promise<LedgerRead> {
    const state = emptyState();
    const versions = new Map<string, number | null>();
    const take = (item: Item): void => {
      absorb(state, item);
      versions.set(String(item.pk), Number(item.version));
    };
    if (scope === undefined) {
      let start: Item | undefined;
      do {
        const page = await this.client.send(new ScanCommand({ TableName: this.table, ConsistentRead: true, ExclusiveStartKey: start }));
        for (const item of page.Items ?? []) take(item);
        start = page.LastEvaluatedKey;
      } while (start !== undefined);
      return { state, version: new Read(false, versions, structuredClone(state)) };
    }
    const keys = [
      ...new Set([
        ...(scope.runs ?? []).map((r) => RUN + r), ...(scope.days ?? []).map((d) => DAY + d), ...(scope.total === true ? [TOTAL] : []),
        ...(scope.sessions ?? []).map((t) => SESSION + t),
      ]),
    ];
    // Every key of the scope has a version, null while it has no item; the map keeps the scope's order.
    for (const k of keys) versions.set(k, null);
    for (const item of await this.get(keys)) take(item);
    // The days of the runs' open reservations: a settle books to the reservation's day.
    const days = [...new Set(Object.values(state.open).flat().map((r) => DAY + r.day))].filter((k) => !versions.has(k));
    for (const k of days) versions.set(k, null);
    for (const item of await this.get(days)) take(item);
    return { state, version: new Read(true, versions, structuredClone(state)) };
  }

  async save(next: LedgerState, version: unknown): Promise<void> {
    if (!(version instanceof Read)) throw new Error('ledger store: save takes the version its own load returned');
    if (!version.scoped) throw new Error('ledger store: a full read is for reports; an operation saves after a scoped load');
    const outside = keysOf(next).filter((k) => !version.versions.has(k));
    if (outside.length > 0 || (!version.versions.has(TOTAL) && next.total !== version.loaded.total)) {
      throw new Error(`ledger store: a change outside the scope it loaded (${outside.join(', ') || TOTAL})`);
    }
    const guard = (v: number | null) =>
      v === null
        ? { ConditionExpression: 'attribute_not_exists(pk)' }
        : { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': v } };
    const actions: Item[] = [];
    let changed = false;
    for (const [pk, v] of version.versions) {
      const now = fields(next, pk);
      if (same(now, fields(version.loaded, pk))) {
        actions.push({ ConditionCheck: { TableName: this.table, Key: { pk }, ...guard(v) } });
      } else {
        if (now === null) throw new Error(`ledger store: ${pk} cannot be removed`);
        actions.push({ Put: { TableName: this.table, Item: { pk, version: (v ?? 0) + 1, ...now }, ...guard(v) } });
        changed = true;
      }
    }
    if (!changed) return;
    if (actions.length > BATCH) throw new Error(`ledger store: one operation would touch ${actions.length} items, over the ${BATCH} a transaction holds`);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: actions }));
    } catch (e) {
      const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
      if (e instanceof Error && e.name === 'TransactionCanceledException' && reasons.some((r) => RETRY_CODES.has(r.Code ?? ''))) {
        throw new LedgerContention('ledger: another writer changed the ledger since it was loaded');
      }
      throw e;
    }
  }

  /** The items of `keys` that exist, by strongly consistent batch reads. */
  private async get(keys: string[]): Promise<Item[]> {
    const out: Item[] = [];
    for (let i = 0; i < keys.length; i += BATCH) {
      let want: Item[] | undefined = keys.slice(i, i + BATCH).map((pk) => ({ pk }));
      for (let tries = 0; want !== undefined && want.length > 0; tries++) {
        if (tries > 8) throw new Error('ledger store: DynamoDB kept keys unprocessed');
        if (tries > 0) await new Promise((done) => setTimeout(done, 20 * 2 ** tries));
        const res: { Responses?: Record<string, Item[]>; UnprocessedKeys?: Record<string, { Keys?: Item[] }> } = await this.client.send(new BatchGetCommand({ RequestItems: { [this.table]: { Keys: want, ConsistentRead: true } } }));
        out.push(...(res.Responses?.[this.table] ?? []));
        want = res.UnprocessedKeys?.[this.table]?.Keys;
      }
    }
    return out;
  }
}
