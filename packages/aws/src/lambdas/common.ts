// What every Lambda of the run lifecycle shares: the HTTP API event and its replies, the caller's IAM identity,
// configuration read from the environment, one-line logs, and pinned tree snapshots loaded once per container.
// @anchor support: the HTTP API event shape, error replies, environment config and tree loading the run Lambdas share
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { S3TreeSource } from '../trees.ts';

/** The parts of an API Gateway HTTP API request (payload format 2.0) the Lambdas read. */
export interface HttpEvent {
  /** `<METHOD> <route>`, as the route was declared: `GET /runs/{run}`. */
  routeKey?: string;
  pathParameters?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: {
    /** Set by the HTTP API's IAM authorizer: the signing principal. */
    authorizer?: { iam?: { userArn?: string } };
  };
}

export interface HttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** One structured log line: ids, statuses and rules, never a request body or a task token. */
export type Log = (record: Record<string, unknown>) => void;

export const consoleLog: Log = (record) => console.log(JSON.stringify({ at: new Date().toISOString(), ...record }));

/** A log line that cannot take a request down: a throwing log is dropped. */
export function note(log: Log | undefined, record: Record<string, unknown>): void {
  try {
    log?.(record);
  } catch {
    // Nothing to report to: the log itself failed.
  }
}

export const reply = (statusCode: number, body: unknown): HttpResult => ({
  statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

/** Every error reply has this shape, with fields of its own beside it when it has them (`explain`, `alternatives`). */
export const refuse = (statusCode: number, error: string, message: string, extra: Record<string, unknown> = {}): HttpResult =>
  reply(statusCode, { ...extra, error, message });

/** A request refused before anything happened: the handler answers it as `refuse(status, rule, message, extra)`. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly rule: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'Refusal';
  }
}

export const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The request body as a JSON object; anything else is refused with 400 `request.bad-body`. */
export function jsonBody(e: HttpEvent): Record<string, unknown> {
  const text = e.body === undefined ? '' : e.isBase64Encoded ? Buffer.from(e.body, 'base64').toString('utf8') : e.body;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Refusal(400, 'request.bad-body', 'the body is not JSON');
  }
  if (!isObj(v)) throw new Refusal(400, 'request.bad-body', 'the body is not a JSON object');
  return v;
}

/** A path parameter the route declares; missing means the route was wired wrong. */
export function pathParam(e: HttpEvent, name: string): string {
  const v = e.pathParameters?.[name];
  if (v === undefined || v === '') throw new Refusal(400, 'request.bad-path', `the path has no ${name}`);
  return v;
}

/** The IAM principal ARN that signed the request, from the HTTP API's IAM authorizer; undefined without one. */
export const callerArn = (e: HttpEvent): string | undefined => e.requestContext?.authorizer?.iam?.userArn;

/**
 * An HTTP handler that answers a `Refusal` with its error reply and any other failure with 500 `internal.error`,
 * logged by name only (its message may quote a request).
 */
export function guarded(name: string, log: Log | undefined, fn: (e: HttpEvent) => Promise<HttpResult>): (e: HttpEvent) => Promise<HttpResult> {
  return async (e) => {
    try {
      return await fn(e);
    } catch (err) {
      if (err instanceof Refusal) {
        note(log, { lambda: name, route: e.routeKey, refused: err.rule, status: err.status });
        return refuse(err.status, err.rule, err.message, err.extra);
      }
      note(log, { lambda: name, route: e.routeKey, error: err instanceof Error ? err.name : 'unknown' });
      return refuse(500, 'internal.error', 'the request failed; see the function log');
    }
  };
}

/** The environment a Lambda reads. */
export type Env = Record<string, string | undefined>;

/** A variable that must be set; a missing or blank one is refused by name (`config.missing`). */
export function need(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new Error(`config.missing: ${name} is not set; the function cannot start without it`);
  return v;
}

/**
 * Builds a Lambda's handler once per container, at cold start (module load): its clients are made once. A
 * configuration that cannot be read is kept as the error every call meets, named by its rule.
 */
export function boot<T>(make: () => T): () => T {
  let made: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    made = { ok: true, value: make() };
  } catch (error) {
    made = { ok: false, error };
  }
  return () => {
    if (made.ok) return made.value;
    throw made.error;
  };
}

/** An HTTP handler over `boot`: a configuration error answers 500 with its rule (`config.missing`, …). */
export function bootHttp(make: () => (e: HttpEvent) => Promise<HttpResult>): (e: HttpEvent) => Promise<HttpResult> {
  const get = boot(make);
  return async (e) => {
    let h: (e: HttpEvent) => Promise<HttpResult>;
    try {
      h = get();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const rule = /^([a-z][\w.-]*): /.exec(message)?.[1] ?? 'config.error';
      return refuse(500, rule, message);
    }
    return h(e);
  };
}

/** A runtime map (`GF_RUNTIME_MAP`): a non-empty JSON object of runtime key to runtime ARN. */
export function parseRuntimeMap(text: string): Record<string, string> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = undefined;
  }
  if (!isObj(v) || Object.keys(v).length === 0 || Object.values(v).some((x) => typeof x !== 'string' || x === '')) {
    throw new Error('config.bad-runtime-map: GF_RUNTIME_MAP is not a non-empty JSON object of runtime key to runtime ARN');
  }
  return { ...(v as Record<string, string>) };
}

/** The tree a run is pinned to, by name and commit. */
export type TreeLoader = (name: string, commit: string) => Promise<Tree>;

/**
 * Tree snapshots from the trees bucket by `<tree>@<commit>`, each fetched once per container into `root` (hash-checked
 * by `S3TreeSource`) and loaded. A failed fetch is not kept: the next call tries again.
 */
export function s3TreeLoader(bucket: string, s3: S3Client, root: string = join(tmpdir(), 'gf-trees')): TreeLoader {
  const source = new S3TreeSource(bucket, s3);
  const cache = new Map<string, Promise<Tree>>();
  return (name, commit) => {
    const key = `${name}@${commit}`;
    let p = cache.get(key);
    if (p === undefined) {
      p = (async () => {
        const dir = join(root, name, commit);
        await source.fetch(name, commit, dir);
        const tree = loadTree(dir);
        if (tree.name !== name) throw new Error(`tree.snapshot-mismatch: the snapshot of "${name}" holds tree "${tree.name}"`);
        return tree;
      })();
      p.catch(() => cache.delete(key));
      cache.set(key, p);
    }
    return p;
  };
}
