// The webhook Lambda, `POST /hooks/{tree}/{webhook}`: a tree's custom inbound source (SPEC.md §5.6). The API Gateway
// route has no authorizer; this function authenticates each delivery itself, in this order, so that untrusted traffic
// is refused before it can reach a worker (S-110): path, body size, the tree at its published commit, the webhook
// (missing or `enabled: false` is 404 before any secret is read, S-109), the token (`token` from `Authorization:
// Bearer`, S-104; `url-token` from `?token=`, S-105; `signature` is 501 until plan 6, L-15), the body, the automations
// of this webhook, then the start. Neither the body nor a token is ever logged or echoed. With a `deliveryIdHeader`,
// the delivery id is recorded in DynamoDB (pending, then started) and doubles as the start's idempotency key.
// @anchor deviation L-15: authenticated webhook ingress (token and url-token, signature refused as L-15) with delivery-id de-duplication
import { createHash, timingSafeEqual } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { matchEntry } from '@glass-factory/runtime';
import type { Entry } from '@glass-factory/runtime';
import { webhookKey } from '../deployed.ts';
import { SecretsManagerSecrets } from '../secrets.ts';
import { TTL_ATTRIBUTE } from '../tables.ts';
import { bootHttp, consoleLog, guarded, isObj, need, note, pathParam, Refusal, reply, ruleOf } from './common.ts';
import type { HttpEvent, HttpResult, Log } from './common.ts';
import { deployedOf, entryDepsFromEnv, EntryRefused, isIdempotencyKey, isTreeName, loadPublishedTree, startRunFromEntry } from './start-run.ts';
import type { EntryDeps } from './start-run.ts';

/** The largest delivery body taken, in bytes. The body rides twice in the start input (entry and match payload). */
export const MAX_WEBHOOK_BODY = 100 * 1024;

/** A delivery's record expires (DynamoDB TTL on `ttl`) seven days after it was first received. */
export const DELIVERY_TTL_SECONDS = 7 * 86_400;

/** How long a container keeps a webhook's secret: a rotated token is taken within five minutes. */
export const SECRET_CACHE_SECONDS = 300;

/** Secrets read by this container: `<tree>/<secretName>` to the value and when it goes stale (epoch ms). */
type SecretCache = Map<string, { value: string; until: number }>;

export interface WebhookDeps {
  /** How runs start (the entry Lambda's deps). */
  entry: EntryDeps;
  /** The deliveries table: key `pk` (S), TTL attribute `ttl`. */
  deliveries: DynamoDBDocumentClient;
  deliveriesTable: string;
  /** A tree's secrets (`<prefix>/<tree>/<name>`). */
  secrets: (tree: string) => Pick<SecretsManagerSecrets, 'values'>;
  now?: () => Date;
  log?: Log;
}

/** A webhook as its file declares it, with the spec's defaults applied. */
interface Webhook {
  authMode: string;
  secretName: string;
  deliveryIdHeader: string | undefined;
}

/** The record key of one delivery: tree and webhook names are single segments, so `/` cannot make two keys meet. */
export const deliveryKey = (tree: string, webhook: string, deliveryId: string): string => `${tree}/${webhook}/${deliveryId}`;

/**
 * The start's idempotency key for one delivery: a hash of its record key, so it is always a valid key (at most 200
 * visible ASCII characters) and two webhooks' deliveries with the same id never name the same runs.
 */
export const deliveryIdempotencyKey = (tree: string, webhook: string, deliveryId: string): string =>
  `webhook:${createHash('sha256').update(deliveryKey(tree, webhook, deliveryId), 'utf8').digest('hex')}`;

/**
 * Whether the token `given` is `want`, in constant time. The lengths are compared first, and a compare of two
 * equal-length buffers always runs (`want` against itself when the lengths differ), so neither an early return nor a
 * length mismatch is faster than a full compare. An empty `want` never matches.
 */
export function tokensMatch(given: string, want: string): boolean {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(want, 'utf8');
  const sameLength = a.length === b.length;
  const same = timingSafeEqual(sameLength ? a : b, b);
  return sameLength && same && b.length > 0;
}

/** A header by name, in any case (the HTTP API lowercases them; a test or another front door may not). */
function header(e: HttpEvent, name: string): string | undefined {
  const want = name.toLowerCase();
  return Object.entries(e.headers ?? {}).find(([k]) => k.toLowerCase() === want)?.[1];
}

/** One webhook or tree name in the path: a plain segment, refused with 400 `request.bad-path` otherwise. */
function segmentParam(e: HttpEvent, name: string): string {
  const v = pathParam(e, name);
  if (!isTreeName(v)) throw new Refusal(400, 'request.bad-path', `the path does not name a ${name}`);
  return v;
}

/** The body's bytes, or 413 `request.too-large` over `MAX_WEBHOOK_BODY` (a base64 body is measured decoded). */
function bodyBytes(e: HttpEvent): Buffer {
  const raw = e.body ?? '';
  const bytes = e.isBase64Encoded ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
  if (bytes.length > MAX_WEBHOOK_BODY) throw new Refusal(413, 'request.too-large', `a webhook delivery body is at most ${MAX_WEBHOOK_BODY} bytes`);
  return bytes;
}

const unknown = (tree: string, name: string) => new Refusal(404, 'webhook.unknown', `tree "${tree}" has no enabled webhook "${name}"`);

/** The webhook `name` of the tree, or 404 `webhook.unknown` when it is missing or disabled (S-109): no secret is read. */
function webhookOf(webhooks: Record<string, unknown>, tree: string, name: string): Webhook {
  const w = Object.hasOwn(webhooks, name) ? webhooks[name] : undefined;
  if (!isObj(w) || w.enabled === false) throw unknown(tree, name);
  if (typeof w.secretName !== 'string' || w.secretName === '') throw unknown(tree, name);
  return {
    authMode: typeof w.authMode === 'string' ? w.authMode : 'token',
    secretName: w.secretName,
    deliveryIdHeader: typeof w.deliveryIdHeader === 'string' && w.deliveryIdHeader !== '' ? w.deliveryIdHeader : undefined,
  };
}

const unauthorized = () => new Refusal(401, 'webhook.unauthorized', 'the delivery is not authenticated for this webhook');

/** The token the delivery presents for its auth mode, or undefined when it presents none. */
function presentedToken(e: HttpEvent, authMode: string): string | undefined {
  if (authMode === 'token') {
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header(e, 'authorization') ?? '');
    return m?.[1];
  }
  return e.queryStringParameters?.token;
}

/**
 * The webhook's secret, from this container's cache while fresh (`SECRET_CACHE_SECONDS`), else read and cached. A
 * secret that cannot be read, or is empty, is not cached and fails closed with 500 `webhook.secret-unavailable`.
 */
async function secretOf(deps: WebhookDeps, cache: SecretCache, tree: string, secretName: string, now: number): Promise<string> {
  const key = `${tree}/${secretName}`;
  const hit = cache.get(key);
  if (hit !== undefined && hit.until > now) return hit.value;
  let secret: string | undefined;
  try {
    secret = (await deps.secrets(tree).values([secretName]))[secretName];
  } catch (err) {
    note(deps.log, { lambda: 'webhook', tree, secret: 'unreadable', error: ruleOf(err) });
    throw new Refusal(500, 'webhook.secret-unavailable', 'the webhook\'s secret cannot be read; see the function log');
  }
  if (secret === undefined || secret === '') {
    note(deps.log, { lambda: 'webhook', tree, secret: 'empty' });
    throw new Refusal(500, 'webhook.secret-unavailable', 'the webhook\'s secret cannot be read; see the function log');
  }
  cache.set(key, { value: secret, until: now + SECRET_CACHE_SECONDS * 1000 });
  return secret;
}

/**
 * Authenticates the delivery (S-104, S-105): a delivery that presents a token has it compared, in constant time, with
 * the webhook's secret, read only now; a secret that cannot be read fails closed.
 */
async function authenticate(deps: WebhookDeps, cache: SecretCache, now: number, e: HttpEvent, tree: string, w: Webhook): Promise<void> {
  if (w.authMode === 'signature') {
    throw new Refusal(
      501, 'webhook.signature-later',
      'authMode signature is not supported by this deployment yet (limit L-15: signed webhooks arrive with plan 6); use token or url-token',
    );
  }
  if (w.authMode !== 'token' && w.authMode !== 'url-token') {
    throw new Refusal(501, 'webhook.auth-mode-unsupported', 'this webhook\'s authMode is not one this deployment supports (token, url-token)');
  }
  // No token, or an empty one, is refused before any secret lookup: the caller knows it sent none, so answering
  // sooner tells it nothing, and an anonymous flood costs no secret reads.
  const given = presentedToken(e, w.authMode);
  if (given === undefined || given === '') throw unauthorized();
  const secret = await secretOf(deps, cache, tree, w.secretName, now);
  if (!tokensMatch(given, secret)) throw unauthorized();
}

/** The body as UTF-8 text, or 400 `request.bad-body`. */
function bodyText(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Refusal(400, 'request.bad-body', 'a webhook delivery body must be UTF-8 text');
  }
}

/** The delivery id from the declared header, or 400 `webhook.bad-delivery-id`; undefined when none is declared. */
function deliveryIdOf(e: HttpEvent, w: Webhook): string | undefined {
  if (w.deliveryIdHeader === undefined) return undefined;
  const id = header(e, w.deliveryIdHeader);
  if (id === undefined || !isIdempotencyKey(id)) {
    throw new Refusal(400, 'webhook.bad-delivery-id', `this webhook needs a delivery id in ${w.deliveryIdHeader}: 1 to 200 visible ASCII characters`);
  }
  return id;
}

/** A recorded delivery's state, read from the item a condition failure returned (wire form) or from a read. */
function deliveryState(item: Record<string, unknown> | undefined): { status: string; runs: string[] } | undefined {
  if (item === undefined) return undefined;
  const s = item.status;
  const plain = s !== null && typeof s === 'object' && 'S' in s ? unmarshall(item as Parameters<typeof unmarshall>[0]) : item;
  const runs = Array.isArray(plain.runs) ? plain.runs.filter((r): r is string => typeof r === 'string') : [];
  return { status: String(plain.status), runs };
}

/** The runs of a delivery already recorded as started, read consistently; undefined otherwise. */
async function startedRuns(deps: WebhookDeps, pk: string): Promise<string[] | undefined> {
  const { Item } = await deps.deliveries.send(new GetCommand({ TableName: deps.deliveriesTable, Key: { pk }, ConsistentRead: true }));
  const was = deliveryState(Item);
  return was?.status === 'started' ? was.runs : undefined;
}

/**
 * Records the delivery as pending unless it already is recorded. Answers the runs of a delivery already started (a
 * duplicate), or undefined when this delivery should start: a new one, or one an earlier attempt left pending (that
 * start failed partway; its run ids are the same, so starting again cannot start a run twice).
 */
async function recordPending(deps: WebhookDeps, pk: string, tree: string, webhook: string, now: Date): Promise<string[] | undefined> {
  const ttl = Math.floor(now.getTime() / 1000) + DELIVERY_TTL_SECONDS;
  try {
    await deps.deliveries.send(new PutCommand({
      TableName: deps.deliveriesTable,
      Item: { pk, tree, webhook, status: 'pending', receivedAt: now.toISOString(), [TTL_ATTRIBUTE]: ttl },
      ConditionExpression: 'attribute_not_exists(pk)',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    }));
    return undefined;
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name !== 'ConditionalCheckFailedException') throw err;
    const was = deliveryState((err as { Item?: Record<string, unknown> }).Item);
    if (was === undefined) return startedRuns(deps, pk);
    return was.status === 'started' ? was.runs : undefined;
  }
}

/** Marks the delivery started with its runs. A failure here is logged, not answered: the runs did start. */
async function recordStarted(deps: WebhookDeps, pk: string, tree: string, webhook: string, now: Date, runs: string[]): Promise<void> {
  try {
    await deps.deliveries.send(new PutCommand({
      TableName: deps.deliveriesTable,
      Item: { pk, tree, webhook, status: 'started', runs, startedAt: now.toISOString(), [TTL_ATTRIBUTE]: Math.floor(now.getTime() / 1000) + DELIVERY_TTL_SECONDS },
    }));
  } catch (err) {
    note(deps.log, { lambda: 'webhook', tree, webhook, delivery: 'record-failed', error: ruleOf(err) });
  }
}

/**
 * `POST /hooks/{tree}/{webhook}`: 202 `{ runs }` when it started runs (or `{ runs: [], note }` when no automation
 * listens to this webhook: a delivery is fire-and-forget, so that is not an error); 200 `{ status: 'duplicate', runs }`
 * for a delivery id already started; otherwise `{ error, message }` with 400, 401, 404, 413, 500 or 501, or a start's
 * refusal (`startRunFromEntry`). The automations of a webhook are those with a trigger `provider: webhook`,
 * `event: delivery` whose `filter.webhook` is its name (or that has no filter: an absent key is a wildcard, §5.4).
 * A repeat of a started delivery answers `duplicate` even when no automation listens any more.
 */
/**
 * A webhook the deployment does not have (the tree was republished with it after the last deploy) has no secret grant,
 * so it could only fail as `webhook.secret-unavailable`: it is refused as 409 `run.infra-stale` before any secret is
 * read, after reading the deployed list again (M-2). No deployed list in the deps: no check.
 */
async function requireDeployed(deps: WebhookDeps, tree: string, name: string): Promise<void> {
  if (deps.entry.deployed === undefined) return;
  const key = webhookKey(tree, name);
  if ((await deployedOf(deps.entry)).webhooks.includes(key)) return;
  if (typeof deps.entry.deployed === 'function' && (await deployedOf(deps.entry, { fresh: true })).webhooks.includes(key)) return;
  throw new EntryRefused(409, 'run.infra-stale', `webhook "${name}" of tree "${tree}" is not deployed (its secret is not granted to the webhook function); redeploy the infrastructure for tree "${tree}"`);
}

export function makeWebhook(deps: WebhookDeps): (e: HttpEvent) => Promise<HttpResult> {
  const now = deps.now ?? (() => new Date());
  const secrets: SecretCache = new Map();
  return guarded('webhook', deps.log, async (ev) => {
    const treeName = segmentParam(ev, 'tree');
    const name = segmentParam(ev, 'webhook');
    const bytes = bodyBytes(ev);
    const pinned = await loadPublishedTree(deps.entry, treeName);
    const w = webhookOf(pinned.tree.webhooks, treeName, name);
    await requireDeployed(deps, treeName, name);
    await authenticate(deps, secrets, now().getTime(), ev, treeName, w);
    const text = bodyText(bytes);
    const deliveryId = deliveryIdOf(ev, w);
    const entry: Entry = { provider: 'webhook', event: 'delivery', fields: { webhook: name }, text };
    if (matchEntry(pinned.tree, entry).length === 0) {
      const done = deliveryId === undefined ? undefined : await startedRuns(deps, deliveryKey(treeName, name, deliveryId));
      if (done !== undefined) {
        note(deps.log, { lambda: 'webhook', tree: treeName, webhook: name, delivery: 'duplicate', runs: done });
        return reply(200, { status: 'duplicate', runs: done });
      }
      note(deps.log, { lambda: 'webhook', tree: treeName, webhook: name, treeCommit: pinned.commit, runs: 0 });
      return reply(202, { runs: [], note: `no automation of tree "${treeName}" listens to webhook "${name}"; nothing started` });
    }
    if (deliveryId === undefined) {
      const started = await startRunFromEntry(deps.entry, treeName, entry, undefined, { pinned });
      return reply(202, { runs: started.runs });
    }
    const at = now();
    const pk = deliveryKey(treeName, name, deliveryId);
    const done = await recordPending(deps, pk, treeName, name, at);
    if (done !== undefined) {
      note(deps.log, { lambda: 'webhook', tree: treeName, webhook: name, delivery: 'duplicate', runs: done });
      return reply(200, { status: 'duplicate', runs: done });
    }
    let runs: string[];
    try {
      runs = (await startRunFromEntry(deps.entry, treeName, entry, undefined, { pinned, idempotencyKey: deliveryIdempotencyKey(treeName, name, deliveryId) })).runs;
    } catch (err) {
      // These runs exist already (an earlier attempt started them): the delivery is started, not refused.
      if (!(err instanceof EntryRefused) || err.rule !== 'run.duplicate' || !Array.isArray(err.extra.runs)) throw err;
      runs = err.extra.runs as string[];
    }
    await recordStarted(deps, pk, treeName, name, now(), runs);
    return reply(202, { runs });
  });
}

/**
 * The handler's deps from its environment: the entry's (`entryDepsFromEnv`) and `GF_DELIVERIES_TABLE`. Secrets are
 * read from Secrets Manager at `<GF_PREFIX>/<tree>/<secretName>`.
 */
export function webhookDepsFromEnv(env: Record<string, string | undefined>): WebhookDeps {
  const entry = entryDepsFromEnv(env);
  const region = { region: need(env, 'AWS_REGION') };
  const sm = new SecretsManagerClient(region);
  return {
    entry,
    deliveries: DynamoDBDocumentClient.from(new DynamoDBClient(region)),
    deliveriesTable: need(env, 'GF_DELIVERIES_TABLE'),
    secrets: (tree) => new SecretsManagerSecrets(entry.prefix, tree, sm),
    log: consoleLog,
  };
}

// The route is open to unauthenticated callers: a configuration error answers a generic 500; the log has its rule.
export const handler = bootHttp(() => makeWebhook(webhookDepsFromEnv(process.env)), consoleLog, { hideConfig: true });
