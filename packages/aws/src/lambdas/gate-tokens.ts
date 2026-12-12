// Where the carrier's gate waits keep their task tokens: one item per (run, stage, gate) in the runs table, beside the
// run's own item. The run store replaces its item whole on every save, so a token kept on it would not survive one.
// @anchor support: the gate-wait task tokens, one item per run, stage and gate in the runs table
import { DeleteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * The key of a gate wait's item: `GATE#<run>#<stage>#<gate>`, each part URI-encoded so a `#` in a name cannot make two
 * gates share a key. It has no `gsi1pk`, so the `byStart` index (and `GET /runs`) never sees it.
 */
export const gateTokenKey = (run: string, stage: string, gate: string): string =>
  `GATE#${encodeURIComponent(run)}#${encodeURIComponent(stage)}#${encodeURIComponent(gate)}`;

/** One stored gate wait. `openedAt` is the gate's, so a token from an earlier opening of the same gate is told apart. */
export interface GateToken {
  run: string;
  stage: string;
  gate: string;
  taskToken: string;
  openedAt: string | null;
  storedAt: string;
}

export class GateTokens {
  constructor(
    private readonly table: string,
    private readonly client: DynamoDBDocumentClient,
  ) {}

  /** Stores (or replaces) the wait of one gate. */
  async put(t: GateToken): Promise<void> {
    await this.client.send(new PutCommand({ TableName: this.table, Item: { pk: gateTokenKey(t.run, t.stage, t.gate), ...t } }));
  }

  /** The wait stored for exactly this gate of this run, or null. */
  async get(run: string, stage: string, gate: string): Promise<GateToken | null> {
    const { Item } = await this.client.send(new GetCommand({ TableName: this.table, Key: { pk: gateTokenKey(run, stage, gate) }, ConsistentRead: true }));
    if (Item === undefined || typeof Item.taskToken !== 'string') return null;
    return {
      run: String(Item.run), stage: String(Item.stage), gate: String(Item.gate), taskToken: Item.taskToken,
      openedAt: typeof Item.openedAt === 'string' ? Item.openedAt : null, storedAt: String(Item.storedAt),
    };
  }

  /** Deletes the gate's wait only if it still holds `taskToken`: a newer wait stored meanwhile stays. */
  async drop(run: string, stage: string, gate: string, taskToken: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.table, Key: { pk: gateTokenKey(run, stage, gate) },
          ConditionExpression: '#t = :t', ExpressionAttributeNames: { '#t': 'taskToken' }, ExpressionAttributeValues: { ':t': taskToken },
        }),
      );
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name !== 'ConditionalCheckFailedException') throw e;
    }
  }
}
