// The entry Lambda, `POST /runs`: parse the request and start its runs (`startRunFromEntry`, start-run.ts). Importing
// this module builds the handler; the webhook and schedule Lambdas import start-run.ts instead.
// @anchor deviation D-29: the run entry Lambda: POST /runs with an optional idempotency key, the requester taken from the body
import { bootHttp, guarded, jsonBody, Refusal, reply } from './common.ts';
import type { HttpEvent, HttpResult } from './common.ts';
import { entryDepsFromEnv, EntryRefused, parseEntry, startRunFromEntry } from './start-run.ts';
import type { EntryDeps } from './start-run.ts';

// R3: the start is exported from the entry module too; Lambdas other than this one import it from start-run.ts.
export { entryDepsFromEnv, EntryRefused, parseEntry, startRunFromEntry } from './start-run.ts';
export type { EntryDeps, Started, StartOptions } from './start-run.ts';

const person = (v: unknown): v is { id: string; name: string } =>
  v !== null && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' && typeof (v as { name?: unknown }).name === 'string';

/** The request's idempotency key: the `Idempotency-Key` header (any case) or the body's `requestId`; both must agree. */
function idempotencyKey(ev: HttpEvent, body: Record<string, unknown>): string | undefined {
  const header = Object.entries(ev.headers ?? {}).find(([k]) => k.toLowerCase() === 'idempotency-key')?.[1];
  const fromBody = body.requestId;
  if (fromBody !== undefined && typeof fromBody !== 'string') throw new Refusal(400, 'request.bad-idempotency-key', '"requestId" must be a string');
  if (header !== undefined && fromBody !== undefined && header !== fromBody) {
    throw new Refusal(400, 'request.bad-idempotency-key', 'the Idempotency-Key header and "requestId" differ');
  }
  return header ?? fromBody;
}

/**
 * `POST /runs` with `{ tree, entry, requester?, requestId? }` and an optional `Idempotency-Key` header: 202 with
 * `Started`, or the refusal's status and `{ error, message, … }` (see `startRunFromEntry`).
 */
export function makeEntry(deps: EntryDeps): (e: HttpEvent) => Promise<HttpResult> {
  return guarded('entry', deps.log, async (ev) => {
    const body = jsonBody(ev);
    if (typeof body.tree !== 'string') throw new EntryRefused(400, 'request.bad-body', '"tree" must be a string');
    const entry = parseEntry(body.entry);
    if (body.requester !== undefined && !person(body.requester)) throw new EntryRefused(400, 'request.bad-body', '"requester" must be { id, name }');
    const requester = body.requester === undefined ? undefined : { id: body.requester.id, name: body.requester.name };
    const idem = idempotencyKey(ev, body);
    return reply(202, await startRunFromEntry(deps, body.tree, entry, requester, idem === undefined ? {} : { idempotencyKey: idem }));
  });
}

export const handler = bootHttp(() => makeEntry(entryDepsFromEnv(process.env)));
