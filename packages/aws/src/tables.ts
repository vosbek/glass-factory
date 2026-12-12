// The shapes of the DynamoDB tables and the S3 prefixes the adapters and Lambdas read and write: key attribute names,
// indexes, projections and TTL attributes. The adapters use these names, and the CDK data stack (infra/) builds its
// tables from them, so the two cannot drift apart (infra/test checks the synthesized template against this module).
// @anchor support: the key shapes of the tables and the S3 prefixes, shared by the adapters and the CDK data stack

/** A DynamoDB key attribute: its name and type (`S` string, `N` number). */
export interface KeyAttribute {
  name: string;
  type: 'S' | 'N';
}

export interface IndexShape {
  name: string;
  partitionKey: KeyAttribute;
  sortKey: KeyAttribute;
  /** `ALL`, or `INCLUDE` with the non-key attributes in `include`. */
  projection: 'ALL' | 'INCLUDE';
  include?: readonly string[];
}

export interface TableShape {
  partitionKey: KeyAttribute;
  sortKey?: KeyAttribute;
  /** The TTL attribute (epoch seconds), or null when items never expire. */
  ttl: string | null;
  indexes: readonly IndexShape[];
}

/** The TTL attribute of every table that has one. */
export const TTL_ATTRIBUTE = 'ttl';

/** The runs table's index over every run by start time (`DynamoRunStore.list`), projecting all attributes. */
export const BY_START_INDEX = 'byStart';
/** The runs table's listing index (`GET /runs`), projecting only the run summary. */
export const BY_START_SUMMARY_INDEX = 'byStartSummary';
/** The attributes a run item carries for listings: what `byStartSummary` projects besides the keys. */
export const RUN_SUMMARY_ATTRIBUTES = ['status', 'tree', 'automation', 'stopReason', 'startedAt'] as const;

const RUN_INDEX_KEYS = { partitionKey: { name: 'gsi1pk', type: 'S' }, sortKey: { name: 'gsi1sk', type: 'S' } } as const;

/**
 * The tables:
 * - `runs`: one item per run (`RUN#<id>`, `DynamoRunStore`) and one per open gate wait (`GATE#…`, with `ttl`);
 * - `ledger`: one versioned item per run, day, total and session (`DynamoLedgerStore`, D-1);
 * - `events`: each run event as written, by run and seq (the events ingest; `GET /runs/{run}/events`);
 * - `deliveries`: one item per webhook delivery, expiring after seven days.
 */
export const TABLES = {
  runs: {
    partitionKey: { name: 'pk', type: 'S' },
    ttl: TTL_ATTRIBUTE,
    indexes: [
      { name: BY_START_INDEX, ...RUN_INDEX_KEYS, projection: 'ALL' },
      { name: BY_START_SUMMARY_INDEX, ...RUN_INDEX_KEYS, projection: 'INCLUDE', include: RUN_SUMMARY_ATTRIBUTES },
    ],
  },
  ledger: { partitionKey: { name: 'pk', type: 'S' }, ttl: null, indexes: [] },
  events: { partitionKey: { name: 'run', type: 'S' }, sortKey: { name: 'seq', type: 'N' }, ttl: null, indexes: [] },
  deliveries: { partitionKey: { name: 'pk', type: 'S' }, ttl: TTL_ATTRIBUTE, indexes: [] },
} as const satisfies Record<string, TableShape>;

/** Where `DynamoRunStore` spills run states too large for their item, in the sessions bucket. */
export const SPILL_PREFIX = 'runs';
/** Where the Claude session driver keeps session transcripts, in the sessions bucket. */
export const TRANSCRIPTS_PREFIX = 'transcripts';
