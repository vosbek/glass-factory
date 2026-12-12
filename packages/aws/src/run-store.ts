// Run states in DynamoDB, with the version check as the run lease (Review Focus 1): a save is a conditional put on the
// run's item, so a second engine instance acting on a stale copy fails with run.conflict and stores nothing.
// @anchor support: run states in DynamoDB behind a conditional put, gzipped, spilled to S3 when large
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { RunConflict, type RunState, type RunStore } from '@glass-factory/runtime';
import { BY_START_INDEX, spillPrefix } from './tables.ts';

/** Above this many bytes of gzipped state, the state goes to S3 and the item keeps a pointer (items hold 400 KB). */
export const SPILL_BYTES = 350 * 1024;

/** The most characters a summary attribute of the item keeps (the full value stays in the state). */
export const SUMMARY_CAPS = { automation: 256, stopReason: 1024 } as const;

/** `s` cut to at most `max` characters (whole code points), ending in `…` when cut. */
function capped(s: string, max: number): string {
  if (s.length <= max) return s;
  const points = Array.from(s.slice(0, max));
  return `${points.slice(0, max - 1).join('')}…`;
}

/** Where large states go. */
export interface RunSpill {
  bucket: string;
  s3: S3Client;
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const isNamed = (e: unknown, name: string): boolean => e instanceof Error && e.name === name;
const sameBytes = (a: unknown, b: Uint8Array): boolean => a instanceof Uint8Array && Buffer.from(a).equals(b);

/**
 * The item a failed condition returned (`ReturnValuesOnConditionCheckFailure: ALL_OLD`). The document client leaves
 * it in wire form; an item already in plain form is taken as it is.
 */
function returnedItem(e: unknown): Record<string, unknown> | undefined {
  const raw = (e as { Item?: Record<string, unknown> }).Item;
  if (raw === undefined) return undefined;
  const v = raw.version;
  return v !== null && typeof v === 'object' && 'N' in v ? unmarshall(raw as Parameters<typeof unmarshall>[0]) : raw;
}

/** Run ids name items and S3 keys, so they must be one plain path segment. */
function checkId(id: string): string {
  if (id === '' || id === '.' || id === '..' || /[\\/]/.test(id)) throw new Error(`run store: bad run id "${id}"`);
  return id;
}

/**
 * One item per run in `table`: `{ pk: 'RUN#<id>', version, writer, status, tree, automation, stopReason?, startedAt,
 * gsi1pk: 'RUN', gsi1sk: '<startedAt>#<id>' }` plus the state as gzipped JSON, either inline (`state`, binary) or, when the gzipped state is
 * over `SPILL_BYTES`, in S3 at `runs/<tree>/<id>/v<version>-<sha256>.json.gz` (`stateRef`, with `stateSha256`).
 *
 * `save` is one conditional put: version 1 only where no item exists, any later version only over the version before
 * it. A put has no idempotency token, so the SDK may retry one DynamoDB already applied (a lost response) and meet
 * its own write. Each `save` call writes a random `writer` token, kept across the SDK's retries of its put: a failed
 * condition whose returned item is this version with this call's token (and this state) is the save having won; two
 * engines saving byte-identical states still tell their writes apart. Any other failed condition is a `RunConflict`. The S3 object is written first under a key of its own (the version and the content's hash), so a writer that
 * then loses the put leaves the stored run and the winner's object as they were; its object is left behind. After a
 * winning put, the object of the version it replaced is deleted (not after a lost response: that item is unknown
 * then); a reader that loses that race reads the item again.
 *
 * `list` queries the `byStart` index (`gsi1pk`, `gsi1sk`, projecting all attributes).
 */
export class DynamoRunStore implements RunStore {
  constructor(
    private readonly table: string,
    private readonly client: DynamoDBDocumentClient,
    private readonly spill: RunSpill,
  ) {}

  async save(s: RunState): Promise<void> {
    const id = checkId(s.id);
    const v = s.version;
    if (!Number.isInteger(v) || v < 1) throw new Error(`run store: run "${id}" has bad version ${String(v)}; a version is a whole number from 1`);
    const body = gzipSync(JSON.stringify(s));
    // This call's own token: the SDK's retries of the put resend it, another engine's save never has it.
    const writer = randomUUID();
    const item: Record<string, unknown> = {
      pk: `RUN#${id}`, version: v, writer, status: s.status, tree: s.tree, automation: capped(s.automation, SUMMARY_CAPS.automation), startedAt: s.startedAt,
      gsi1pk: 'RUN', gsi1sk: `${s.startedAt}#${id}`,
    };
    // Summary attributes for listings (the byStartSummary index projects them) are uncompressed, so each is capped: the
    // item's 400 KB is the state's. stopReason is absent rather than null.
    if (s.stopReason !== undefined) item.stopReason = capped(s.stopReason, SUMMARY_CAPS.stopReason);
    if (body.length > SPILL_BYTES) {
      const hash = sha256(body);
      // Under the run's tree: a runner role reads only its own tree's spilled states (I-2).
      const key = `${spillPrefix(s.tree)}/${id}/v${v}-${hash}.json.gz`;
      await this.spill.s3.send(new PutObjectCommand({ Bucket: this.spill.bucket, Key: key, Body: body, ContentType: 'application/gzip' }));
      item.stateRef = key;
      item.stateSha256 = hash;
    } else {
      item.state = body;
    }
    let old: Record<string, unknown> | undefined;
    try {
      const res = await this.client.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ...(v === 1
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: '#v = :prev', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':prev': v - 1 } }),
          ReturnValues: 'ALL_OLD',
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
      old = res.Attributes;
    } catch (e) {
      if (!isNamed(e, 'ConditionalCheckFailedException')) throw e;
      const now = returnedItem(e);
      // Ours only if the item carries this call's token; equal content from another engine is still its write.
      const ours = now !== undefined && now.version === v && now.writer === writer
        && (item.stateRef !== undefined ? now.stateRef === item.stateRef && now.stateSha256 === item.stateSha256 : sameBytes(now.state, body));
      if (!ours) {
        throw new RunConflict(
          `Run "${id}" is not stored at version ${v === 1 ? 'none' : v - 1}, so version ${v} cannot be saved: another engine instance saved it first (run.conflict).`,
        );
      }
      // Our own write, applied before its response was lost. The item it replaced is unknown now, so that version's
      // spilled object (if any) is left behind: storage only, never correctness.
    }
    const was = old?.stateRef;
    if (typeof was === 'string' && was !== item.stateRef) {
      // Best effort: a leftover object costs storage, never correctness.
      await this.spill.s3.send(new DeleteObjectCommand({ Bucket: this.spill.bucket, Key: was })).catch(() => undefined);
    }
  }

  async load(id: string): Promise<RunState | null> {
    checkId(id);
    for (let tries = 0; ; tries++) {
      const { Item } = await this.client.send(new GetCommand({ TableName: this.table, Key: { pk: `RUN#${id}` }, ConsistentRead: true }));
      if (Item === undefined) return null;
      try {
        return await this.decode(Item);
      } catch (e) {
        if (!isNamed(e, 'NoSuchKey')) throw e;
        // The spilled object was replaced by a newer save between our two reads: read the item again.
        if (tries < 2) continue;
        throw new Error(`run store: the state object of RUN#${id} (${String(Item.stateRef)}) is missing`);
      }
    }
  }

  async list(): Promise<RunState[]> {
    const out: RunState[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.table, IndexName: BY_START_INDEX, KeyConditionExpression: 'gsi1pk = :p', ExpressionAttributeValues: { ':p': 'RUN' }, ExclusiveStartKey: start,
        }),
      );
      for (const item of page.Items ?? []) {
        try {
          out.push(await this.decode(item));
        } catch (e) {
          // A spilled object replaced since the index was read: take the run as it is now.
          if (!isNamed(e, 'NoSuchKey')) throw e;
          const now = await this.load(String(item.pk).slice('RUN#'.length));
          if (now !== null) out.push(now);
        }
      }
      start = page.LastEvaluatedKey;
    } while (start !== undefined);
    return out;
  }

  private async decode(item: Record<string, unknown>): Promise<RunState> {
    let body: Uint8Array;
    if (item.state instanceof Uint8Array) {
      body = item.state;
    } else if (typeof item.stateRef === 'string') {
      const res = await this.spill.s3.send(new GetObjectCommand({ Bucket: this.spill.bucket, Key: item.stateRef }));
      if (res.Body === undefined) throw new Error(`run store: the state object of ${String(item.pk)} has no body`);
      body = await res.Body.transformToByteArray();
      if (sha256(body) !== item.stateSha256) throw new Error(`run store: the state object of ${String(item.pk)} does not match its hash`);
    } else {
      throw new Error(`run store: item ${String(item.pk)} holds no state`);
    }
    return JSON.parse(gunzipSync(body).toString('utf8')) as RunState;
  }
}
