// In-process stand-ins for a DynamoDB table and an S3 bucket behind aws-sdk-client-mock: no AWS call is made.
// They understand only the condition expressions the adapters write.
import { ConditionalCheckFailedException, DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BatchGetCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

type Item = Record<string, unknown>;

/** The runs table's indexes (both on gsi1pk/gsi1sk): `byStart` projects all, `byStartSummary` the summary attributes. */
const INDEXES: unknown[] = ['byStart', 'byStartSummary'];

function holds(item: Item | undefined, expr: string | undefined, names: Record<string, string> | undefined, values: Record<string, unknown> | undefined): boolean {
  if (expr === undefined) return true;
  if (expr === 'attribute_not_exists(pk)') return item === undefined;
  const m = /^(#\w+) = (:\w+)$/.exec(expr);
  if (m) return item !== undefined && item[names?.[m[1]!] ?? ''] === values?.[m[2]!];
  throw new Error(`fake table: condition "${expr}" is not understood`);
}

const meta = { $metadata: {} };

/** Client config that could never reach AWS on its own: every test mocks the client's `send` as well. */
export const OFFLINE = { region: 'test-region-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } };

/**
 * A table named `name`, keyed by `pk` (with a `byStart` index on gsi1pk/gsi1sk), served through a mocked document
 * client. A command for any other table fails.
 */
export function fakeTable(name: string, pageSize = 2) {
  const items = new Map<string, Item>();
  const named = (t: unknown): void => {
    if (t !== name) throw new Error(`fake table: no table "${String(t)}" (this is "${name}")`);
  };
  /** Puts left to apply and then answer as if the response were lost: the SDK's retry meets its own write. */
  let lose = 0;
  /** Cancellation codes the next transactions fail with before they are looked at, one per transaction. */
  const cancels: string[] = [];
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(OFFLINE));
  const mock = mockClient(client);
  /** Runs before a BatchGet is answered: a test can hold a load there to interleave two writers. */
  let beforeRead: () => Promise<void> = async () => {};
  const copy = <T>(x: T): T => structuredClone(x);

  // Like DynamoDB, the item a failed condition returns is in wire form: the document client does not convert it.
  const failed = (i: { ReturnValuesOnConditionCheckFailure?: string }, item: Item | undefined) =>
    new ConditionalCheckFailedException({
      message: 'The conditional request failed', ...meta,
      Item: i.ReturnValuesOnConditionCheckFailure === 'ALL_OLD' && item !== undefined ? marshall(item) : undefined,
    });

  mock.on(GetCommand).callsFake(async (i) => {
    named(i.TableName);
    return { Item: copy(items.get(i.Key.pk)) };
  });
  mock.on(PutCommand).callsFake(async (i) => {
    named(i.TableName);
    // DynamoDB refuses an item over 400 KB (names and values counted).
    const size = Object.entries(i.Item as Item).reduce((n, [k, v]) => n + Buffer.byteLength(k)
      + (v instanceof Uint8Array ? v.length : typeof v === 'string' ? Buffer.byteLength(v) : Buffer.byteLength(JSON.stringify(v) ?? '')), 0);
    if (size > 400 * 1024) throw Object.assign(new Error('Item size has exceeded the maximum allowed size'), { name: 'ValidationException', $metadata: {} });
    const old = items.get(i.Item.pk);
    if (!holds(old, i.ConditionExpression, i.ExpressionAttributeNames, i.ExpressionAttributeValues)) throw failed(i, old);
    items.set(i.Item.pk, copy(i.Item));
    if (lose > 0) {
      lose--;
      throw failed(i, i.Item);
    }
    return { Attributes: i.ReturnValues === 'ALL_OLD' ? copy(old) : undefined };
  });
  mock.on(DeleteCommand).callsFake(async (i) => {
    named(i.TableName);
    const old = items.get(i.Key.pk);
    if (!holds(old, i.ConditionExpression, i.ExpressionAttributeNames, i.ExpressionAttributeValues)) throw failed(i, old);
    items.delete(i.Key.pk);
    return {};
  });
  mock.on(BatchGetCommand).callsFake(async (i) => {
    await beforeRead();
    const out: Record<string, Item[]> = {};
    for (const [table, req] of Object.entries(i.RequestItems as Record<string, { Keys: Item[] }>)) {
      named(table);
      out[table] = req.Keys.map((k) => items.get(k.pk as string)).filter((x): x is Item => x !== undefined).map(copy);
    }
    return { Responses: out, UnprocessedKeys: {} };
  });
  mock.on(TransactWriteCommand).callsFake(async (i) => {
    const code = cancels.shift();
    if (code !== undefined) {
      throw new TransactionCanceledException({ message: 'Transaction cancelled', CancellationReasons: i.TransactItems.map((_: unknown, n: number) => ({ Code: n === 0 ? code : 'None' })), ...meta });
    }
    type Op = { Item?: Item; Key?: Item; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> };
    const reasons = (i.TransactItems as Record<string, Op>[]).map((t) => {
      const op = (t.Put ?? t.ConditionCheck ?? t.Update ?? t.Delete)! as Op & { TableName?: string };
      named(op.TableName);
      const pk = String((op.Item ?? op.Key)!.pk);
      return holds(items.get(pk), op.ConditionExpression, op.ExpressionAttributeNames, op.ExpressionAttributeValues) ? { Code: 'None' } : { Code: 'ConditionalCheckFailed' };
    });
    if (reasons.some((r) => r.Code !== 'None')) {
      throw new TransactionCanceledException({ message: 'Transaction cancelled', CancellationReasons: reasons, ...meta });
    }
    for (const t of i.TransactItems) if (t.Put) items.set(t.Put.Item.pk, copy(t.Put.Item));
    return {};
  });
  /** One page of `all` after `start` (matched by pk), at most `pageSize` (or `limit`) items, like DynamoDB's paging. */
  const page = (all: Item[], start: Item | undefined, limit?: number, keyOf: (x: Item) => Item = (x) => ({ pk: x.pk })) => {
    const from = start === undefined ? 0 : all.findIndex((x) => x.pk === start.pk) + 1;
    const n = Math.min(pageSize, limit ?? pageSize);
    const Items = all.slice(from, from + n).map(copy);
    const last = from + n < all.length ? keyOf(Items[Items.length - 1]!) : undefined;
    return { Items, LastEvaluatedKey: last };
  };
  mock.on(ScanCommand).callsFake(async (i) => {
    named(i.TableName);
    return page([...items.values()], i.ExclusiveStartKey);
  });
  mock.on(QueryCommand).callsFake(async (i) => {
    named(i.TableName);
    if (!INDEXES.includes(i.IndexName)) throw new Error(`fake table: only the ${INDEXES.join(' and ')} indexes are served`);
    const want = i.ExpressionAttributeValues[':p'];
    const all = [...items.values()].filter((x) => x.gsi1pk === want).sort((a, b) => String(a.gsi1sk).localeCompare(String(b.gsi1sk)));
    if (i.ScanIndexForward === false) all.reverse();
    // An index's LastEvaluatedKey holds the table key and the index key.
    return page(all, i.ExclusiveStartKey, i.Limit, (x) => ({ pk: x.pk, gsi1pk: x.gsi1pk, gsi1sk: x.gsi1sk }));
  });
  return {
    items,
    client,
    mock,
    holdReads(fn: () => Promise<void>) {
      beforeRead = fn;
    },
    /** The next `n` puts are applied, then answered with a condition failure carrying the item they wrote. */
    loseResponses(n: number) {
      lose = n;
    },
    /** The next transactions are cancelled with these codes, one each, and write nothing. */
    cancelNext(...codes: string[]) {
      cancels.push(...codes);
    },
  };
}

/** A bucket held in memory, served through a mocked S3 client. */
export function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  /** The ContentType each object was put with, by the same `<bucket>/<key>`. */
  const types = new Map<string, string>();
  const client = new S3Client(OFFLINE);
  const mock = mockClient(client);
  /** Runs before a GetObject is answered: a test can delete or replace the object there. */
  let beforeGet: (key: string) => void = () => {};
  mock.on(PutObjectCommand).callsFake(async (i) => {
    objects.set(`${i.Bucket}/${i.Key}`, new Uint8Array(i.Body as Uint8Array));
    if (i.ContentType !== undefined) types.set(`${i.Bucket}/${i.Key}`, i.ContentType);
    else types.delete(`${i.Bucket}/${i.Key}`);
    return {};
  });
  // One page of at most 1000 keys under the prefix, in key order, like S3's (no continuation needed by the tests).
  mock.on(ListObjectsV2Command).callsFake(async (i) => {
    const at = `${i.Bucket}/`;
    const Contents = [...objects.entries()].filter(([k]) => k.startsWith(at + (i.Prefix ?? ''))).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => ({ Key: k.slice(at.length), Size: v.length }));
    return { Contents, KeyCount: Contents.length, IsTruncated: false };
  });
  mock.on(GetObjectCommand).callsFake(async (i) => {
    beforeGet(`${i.Bucket}/${i.Key}`);
    const body = objects.get(`${i.Bucket}/${i.Key}`);
    if (body === undefined) throw new NoSuchKey({ message: 'The specified key does not exist.', ...meta });
    return {
      Body: { transformToByteArray: async () => new Uint8Array(body), transformToString: async () => Buffer.from(body).toString('utf8') },
      ContentType: types.get(`${i.Bucket}/${i.Key}`), ContentLength: body.length,
    };
  });
  mock.on(DeleteObjectCommand).callsFake(async (i) => {
    objects.delete(`${i.Bucket}/${i.Key}`);
    return {};
  });
  return {
    objects,
    types,
    client,
    mock,
    onGet(fn: (key: string) => void) {
      beforeGet = fn;
    },
  };
}
