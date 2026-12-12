// In-process stand-ins for a DynamoDB table and an S3 bucket behind aws-sdk-client-mock: no AWS call is made.
// They understand only the condition expressions the adapters write.
import { ConditionalCheckFailedException, DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteObjectCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

type Item = Record<string, unknown>;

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

/** A table keyed by `pk` (with a `byStart` index on gsi1pk/gsi1sk), served through a mocked document client. */
export function fakeTable(pageSize = 2) {
  const items = new Map<string, Item>();
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(OFFLINE));
  const mock = mockClient(client);
  /** Runs before a BatchGet is answered: a test can hold a load there to interleave two writers. */
  let beforeRead: () => Promise<void> = async () => {};
  const copy = <T>(x: T): T => structuredClone(x);

  mock.on(GetCommand).callsFake(async (i) => ({ Item: copy(items.get(i.Key.pk)) }));
  mock.on(PutCommand).callsFake(async (i) => {
    const old = items.get(i.Item.pk);
    if (!holds(old, i.ConditionExpression, i.ExpressionAttributeNames, i.ExpressionAttributeValues)) {
      throw new ConditionalCheckFailedException({ message: 'The conditional request failed', ...meta });
    }
    items.set(i.Item.pk, copy(i.Item));
    return { Attributes: i.ReturnValues === 'ALL_OLD' ? copy(old) : undefined };
  });
  mock.on(BatchGetCommand).callsFake(async (i) => {
    await beforeRead();
    const out: Record<string, Item[]> = {};
    for (const [table, req] of Object.entries(i.RequestItems as Record<string, { Keys: Item[] }>)) {
      out[table] = req.Keys.map((k) => items.get(k.pk as string)).filter((x): x is Item => x !== undefined).map(copy);
    }
    return { Responses: out, UnprocessedKeys: {} };
  });
  mock.on(TransactWriteCommand).callsFake(async (i) => {
    type Op = { Item?: Item; Key?: Item; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> };
    const reasons = (i.TransactItems as Record<string, Op>[]).map((t) => {
      const op = (t.Put ?? t.ConditionCheck ?? t.Update ?? t.Delete)!;
      const pk = String((op.Item ?? op.Key)!.pk);
      return holds(items.get(pk), op.ConditionExpression, op.ExpressionAttributeNames, op.ExpressionAttributeValues) ? { Code: 'None' } : { Code: 'ConditionalCheckFailed' };
    });
    if (reasons.some((r) => r.Code !== 'None')) {
      throw new TransactionCanceledException({ message: 'Transaction cancelled', CancellationReasons: reasons, ...meta });
    }
    for (const t of i.TransactItems) if (t.Put) items.set(t.Put.Item.pk, copy(t.Put.Item));
    return {};
  });
  const page = (all: Item[], start: Item | undefined) => {
    const from = start === undefined ? 0 : all.findIndex((x) => x.pk === start.pk) + 1;
    const Items = all.slice(from, from + pageSize).map(copy);
    const last = from + pageSize < all.length ? { pk: Items[Items.length - 1]!.pk } : undefined;
    return { Items, LastEvaluatedKey: last };
  };
  mock.on(ScanCommand).callsFake(async (i) => page([...items.values()], i.ExclusiveStartKey));
  mock.on(QueryCommand).callsFake(async (i) => {
    if (i.IndexName !== 'byStart') throw new Error('fake table: only the byStart index is served');
    const want = i.ExpressionAttributeValues[':p'];
    const all = [...items.values()].filter((x) => x.gsi1pk === want).sort((a, b) => String(a.gsi1sk).localeCompare(String(b.gsi1sk)));
    return page(all, i.ExclusiveStartKey);
  });
  return {
    items,
    client,
    mock,
    holdReads(fn: () => Promise<void>) {
      beforeRead = fn;
    },
  };
}

/** A bucket held in memory, served through a mocked S3 client. */
export function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const client = new S3Client(OFFLINE);
  const mock = mockClient(client);
  mock.on(PutObjectCommand).callsFake(async (i) => {
    objects.set(`${i.Bucket}/${i.Key}`, new Uint8Array(i.Body as Uint8Array));
    return {};
  });
  mock.on(GetObjectCommand).callsFake(async (i) => {
    const body = objects.get(`${i.Bucket}/${i.Key}`);
    if (body === undefined) throw new NoSuchKey({ message: 'The specified key does not exist.', ...meta });
    return { Body: { transformToByteArray: async () => new Uint8Array(body), transformToString: async () => Buffer.from(body).toString('utf8') } };
  });
  mock.on(DeleteObjectCommand).callsFake(async (i) => {
    objects.delete(`${i.Bucket}/${i.Key}`);
    return {};
  });
  return { objects, client, mock };
}
