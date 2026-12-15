// The read side of the runs API: the newest runs, one run's state, a run's events by seq, a run's files (D-31), and
// the runtime's self-description (`GET /conformance`, design §8.2), which is built at synth time into the function's
// environment.
// @anchor support: the runs read API and the conformance self-description, built at synth time
// @anchor deviation D-31: a run's files listed and served, HTML only as a sandboxed download
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { isRunFileName } from '@glass-factory/runtime';
import type { RunStore } from '@glass-factory/runtime';
import { S3RunFileStore } from '../run-files.ts';
import type { RunFileEntry } from '../run-files.ts';
import { DynamoRunStore } from '../run-store.ts';
import { BY_START_SUMMARY_INDEX } from '../tables.ts';
import { bootHttp, consoleLog, guarded, isObj, isRunId, need, pathParam, Refusal, reply, runParam } from './common.ts';
import type { Env, HttpEvent, HttpResult, Log } from './common.ts';

/** At most this many runs, or events, per answer. */
export const PAGE = 100;

/**
 * The runs table's listing index (Task 9): keys `gsi1pk`/`gsi1sk` like `byStart`, projecting only the summary
 * attributes `status`, `tree`, `automation`, `stopReason` and `startedAt` (INCLUDE), so a listing never reads states.
 */
export const SUMMARY_INDEX = BY_START_SUMMARY_INDEX;

/** What `GET /conformance` answers. */
export interface Conformance {
  specCommit: string;
  runtimeCommit: string;
  /** `conformance/vocabulary.yaml`, as published. */
  vocabulary: Record<string, unknown>;
  /** The default run limits (D-1). */
  limits: Record<string, unknown>;
  /** The ids of the approved DEVIATIONS.md entries. */
  deviations: string[];
}

const DEVIATION_ID = /^[DL]-[1-9]\d*$/;
const badConformance = (why: string) => new Error(`config.bad-conformance: GF_CONFORMANCE ${why}`);

/**
 * Reads `GF_CONFORMANCE`, which synth builds as `{ specCommit, runtimeCommit, vocabulary, limits, deviations: [{ id,
 * status }] }` (each DEVIATIONS.md entry with its status as `gf deviations` reads it). Keeps only the ids whose status
 * is `approved`. Refuses (`config.bad-conformance`) anything else: the function then answers no request.
 */
export function parseConformance(text: string): Conformance {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw badConformance('is not JSON');
  }
  if (!isObj(v)) throw badConformance('is not a JSON object');
  const { specCommit, runtimeCommit, vocabulary, limits, deviations } = v;
  if (typeof specCommit !== 'string' || specCommit === '' || typeof runtimeCommit !== 'string' || runtimeCommit === '') {
    throw badConformance('needs "specCommit" and "runtimeCommit" as non-empty strings');
  }
  if (!isObj(vocabulary) || !isObj(limits)) throw badConformance('needs "vocabulary" and "limits" as objects');
  if (!Array.isArray(deviations) || !deviations.every((d) => isObj(d) && typeof d.id === 'string' && DEVIATION_ID.test(d.id) && typeof d.status === 'string')) {
    throw badConformance('needs "deviations" as a list of { id: "D-n" | "L-n", status }');
  }
  const approved = (deviations as Array<{ id: string; status: string }>).filter((d) => d.status === 'approved').map((d) => d.id);
  return { specCommit, runtimeCommit, vocabulary, limits, deviations: approved };
}

/** What the runs API reads of run files (`S3RunFileStore`). */
export interface RunFileReader {
  entries(tree: string, run: string): Promise<RunFileEntry[]>;
  get(tree: string, run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null>;
}

/**
 * The headers a run file is served with (D-31). HTML runs script (the kit's page does), so it is only ever a download:
 * an attachment, in a CSP sandbox (no script, no origin, should a browser render it anyway), never sniffed. A PNG is
 * never sniffed either, and a browser may keep it for five minutes, privately.
 */
export function runFileHeaders(name: string, contentType: string): Record<string, string> {
  if (contentType.startsWith('text/html')) {
    return {
      'content-type': contentType, 'content-disposition': `attachment; filename="${name}"`, 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff',
    };
  }
  return { 'content-type': contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=300' };
}

export interface RunsApiDeps {
  runs: RunStore;
  /** The run files (D-31), read from the run's own tree's prefix. */
  files: RunFileReader;
  runsTable: string;
  eventsTable: string;
  doc: DynamoDBDocumentClient;
  conformance: Conformance;
  log?: Log;
}

/** One line of `GET /runs`, from the index item itself (no state is decoded). */
function summary(item: Record<string, unknown>): Record<string, unknown> {
  return {
    run: String(item.pk).slice('RUN#'.length), tree: item.tree, automation: item.automation ?? null, status: item.status,
    stopReason: item.stopReason ?? null, startedAt: item.startedAt,
  };
}

type IndexKey = { pk: string; gsi1pk: 'RUN'; gsi1sk: string };

/** The opaque `next` of `GET /runs`: the index position to go on from, as base64url JSON. */
const encodeCursor = (k: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify({ pk: k.pk, gsi1pk: k.gsi1pk, gsi1sk: k.gsi1sk })).toString('base64url');

/** A cursor this API made, back again; anything else is 400 `runs.bad-cursor`. */
function decodeCursor(raw: string): IndexKey {
  const refuse = () => new Refusal(400, 'runs.bad-cursor', 'the cursor is not one this API gave; list from the start without it');
  if (raw.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw refuse();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw refuse();
  }
  if (!isObj(v) || Object.keys(v).sort().join() !== 'gsi1pk,gsi1sk,pk') throw refuse();
  const { pk, gsi1pk, gsi1sk } = v;
  // Exactly the keys a run's index item has: pk RUN#<run id>, gsi1pk RUN, and a sort key DynamoDB takes (1 to 1024 bytes).
  if (typeof pk !== 'string' || !pk.startsWith('RUN#') || !isRunId(pk.slice('RUN#'.length)) || gsi1pk !== 'RUN') throw refuse();
  if (typeof gsi1sk !== 'string' || gsi1sk === '' || Buffer.byteLength(gsi1sk) > 1024) throw refuse();
  return { pk, gsi1pk, gsi1sk };
}

/** A whole number from 0, or the default. */
function seqParam(e: HttpEvent, name: string, dflt: number): number {
  const raw = e.queryStringParameters?.[name];
  if (raw === undefined || raw === '') return dflt;
  if (!/^\d{1,15}$/.test(raw)) throw new Refusal(400, 'request.bad-query', `"${name}" must be a whole number from 0`);
  return Number(raw);
}

/**
 * The routes, by the HTTP API's route key:
 * - `GET /runs?cursor=`: the newest `PAGE` runs from `SUMMARY_INDEX`, following DynamoDB's pages (a query reads at
 *   most 1 MB), as `{ runs: [{ run, tree, automation, status, stopReason, startedAt }], next }`: `next` is the cursor
 *   for the next `PAGE`, or null at the end;
 * - `GET /runs/{run}`: a view of the stored state (no outbox, no inbox, sessions without their harness data); 404
 *   `run.unknown` until the driver first saved the run
 *   (the entry starts the carrier, the driver's `driver.start` writes the state);
 * - `GET /runs/{run}/events?after=<seq>`: up to `PAGE` events of the events table with a seq above `after` (default 0),
 *   in seq order, as `{ events, next }`: `next` is the seq to ask after for more, or null at the end; a run with no
 *   events that is not stored is 404 `run.unknown`;
 * - `GET /runs/{run}/files`: the run's files (D-31), as `{ files: [{ name, contentType, bytes }] }` by name; 404
 *   `run.unknown` for a run that is not stored;
 * - `GET /runs/{run}/files/{name}`: one file's bytes (base64, the Lambda proxy's binary body) with `runFileHeaders`; 400
 *   `files.bad-name` for a name a run file cannot have, 404 `files.not-found` for a file (or run) there is not;
 * - `GET /conformance`: the parsed `GF_CONFORMANCE`.
 */
export function makeRunsApi(deps: RunsApiDeps): (e: HttpEvent) => Promise<HttpResult> {
  /** A run's tree, null for a run that is not stored: its item's `tree` alone, never its state (as the events route reads). */
  const treeOf = async (run: string): Promise<string | null> => {
    const { Item } = await deps.doc.send(
      new GetCommand({ TableName: deps.runsTable, Key: { pk: `RUN#${run}` }, ProjectionExpression: '#t', ExpressionAttributeNames: { '#t': 'tree' } }),
    );
    return typeof Item?.tree === 'string' ? Item.tree : null;
  };
  return guarded('runs-api', deps.log, async (ev) => {
    switch (ev.routeKey) {
      case 'GET /runs': {
        const raw = ev.queryStringParameters?.cursor;
        let start: Record<string, unknown> | undefined = raw === undefined || raw === '' ? undefined : decodeCursor(raw);
        const items: Record<string, unknown>[] = [];
        do {
          const res = await deps.doc.send(
            new QueryCommand({
              TableName: deps.runsTable, IndexName: SUMMARY_INDEX, KeyConditionExpression: 'gsi1pk = :p', ExpressionAttributeValues: { ':p': 'RUN' },
              ScanIndexForward: false, Limit: PAGE - items.length, ExclusiveStartKey: start,
            }),
          );
          items.push(...(res.Items ?? []));
          start = res.LastEvaluatedKey;
        } while (start !== undefined && items.length < PAGE);
        return reply(200, { runs: items.map(summary), next: start === undefined ? null : encodeCursor(start) });
      }
      case 'GET /runs/{run}': {
        const run = runParam(ev);
        const st = await deps.runs.load(run);
        if (st === null) throw new Refusal(404, 'run.unknown', `there is no run "${run}" (a run just started is stored once its driver starts it)`);
        // A view, not the stored state: the outbox, the engine's inbox notes and each session's harness data (archive
        // keys, SDK session ids) stay internal.
        const { outbox: _outbox, inbox: _inbox, sessions, ...rest } = st;
        const view = Object.fromEntries(Object.entries(sessions).map(([w, s]) => [w, { id: s.id, worker: s.worker, harnessType: s.harnessType }]));
        return reply(200, { ...rest, sessions: view });
      }
      case 'GET /runs/{run}/events': {
        const run = runParam(ev);
        const after = seqParam(ev, 'after', 0);
        const res = await deps.doc.send(
          new QueryCommand({
            TableName: deps.eventsTable, KeyConditionExpression: '#r = :r AND #s > :after', ExpressionAttributeNames: { '#r': 'run', '#s': 'seq' },
            ExpressionAttributeValues: { ':r': run, ':after': after }, ScanIndexForward: true, Limit: PAGE,
          }),
        );
        const events = res.Items ?? [];
        if (events.length === 0 && after === 0) {
          // No events at all: a run that is not stored is a 404, not a run with an empty history.
          const { Item } = await deps.doc.send(new GetCommand({ TableName: deps.runsTable, Key: { pk: `RUN#${run}` }, ProjectionExpression: 'pk' }));
          if (Item === undefined) throw new Refusal(404, 'run.unknown', `there is no run "${run}"`);
        }
        const last = events.at(-1)?.seq;
        return reply(200, { events, next: res.LastEvaluatedKey !== undefined && typeof last === 'number' ? last : null });
      }
      case 'GET /runs/{run}/files': {
        const run = runParam(ev);
        const tree = await treeOf(run);
        if (tree === null) throw new Refusal(404, 'run.unknown', `there is no run "${run}"`);
        return reply(200, { files: await deps.files.entries(tree, run) });
      }
      case 'GET /runs/{run}/files/{name}': {
        const run = runParam(ev);
        const name = pathParam(ev, 'name');
        if (!isRunFileName(name)) throw new Refusal(400, 'files.bad-name', 'a run file is named like city.png or city.html: lower-case letters, digits and -, then .png or .html');
        const tree = await treeOf(run);
        const f = tree === null ? null : await deps.files.get(tree, run, name);
        if (f === null) throw new Refusal(404, 'files.not-found', `run "${run}" has no file "${name}"`);
        return { statusCode: 200, headers: runFileHeaders(name, f.contentType), body: f.bytes.toString('base64'), isBase64Encoded: true };
      }
      case 'GET /conformance':
        return reply(200, deps.conformance);
      default:
        throw new Refusal(404, 'request.not-found', `no route ${ev.routeKey ?? '(none)'}`);
    }
  });
}

/**
 * The deps from the environment: `AWS_REGION`, `GF_RUNS_TABLE`, `GF_EVENTS_TABLE`, `GF_SESSIONS_BUCKET` (spilled
 * states and run files) and `GF_CONFORMANCE`.
 */
export function runsApiDepsFromEnv(env: Env): RunsApiDeps {
  const region = { region: need(env, 'AWS_REGION') };
  const runsTable = need(env, 'GF_RUNS_TABLE');
  const eventsTable = need(env, 'GF_EVENTS_TABLE');
  const bucket = need(env, 'GF_SESSIONS_BUCKET');
  const conformance = parseConformance(need(env, 'GF_CONFORMANCE'));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient(region), { marshallOptions: { removeUndefinedValues: true } });
  const s3 = new S3Client(region);
  return { runs: new DynamoRunStore(runsTable, doc, { bucket, s3 }), files: new S3RunFileStore(bucket, s3), runsTable, eventsTable, doc, conformance, log: consoleLog };
}

export const handler = bootHttp(() => makeRunsApi(runsApiDepsFromEnv(process.env)));
