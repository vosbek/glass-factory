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
  /** Header names as the HTTP API delivers them (lowercased). */
  headers?: Record<string, string | undefined>;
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
  /** The body is base64 of the bytes to send (a binary file); the HTTP API decodes it. */
  isBase64Encoded?: boolean;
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

/**
 * An error a Step Functions task routes on: the Lambda runtime reports `error.name` as the `errorType` that `Retry` and
 * `Catch` match, so the name is the rule (`gate.none-open`), not `Error`. The message starts with the rule too.
 */
export class RuleError extends Error {
  constructor(rule: string, message: string) {
    super(`${rule}: ${message}`);
    this.name = rule;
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

/** A run id as this deployment mints them (a UUID): one plain segment of at most 128 characters. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Whether `s` can be a run id. */
export const isRunId = (s: string): boolean => RUN_ID.test(s);

/** The `run` path parameter, refused with 400 `request.bad-path` unless it can be a run id. */
export function runParam(e: HttpEvent): string {
  const run = pathParam(e, 'run');
  if (!RUN_ID.test(run)) throw new Refusal(400, 'request.bad-path', 'the path does not name a run id');
  return run;
}

/** The rule an error's message starts with (`tree.snapshot-hash: …`), else the error's name: what a log may carry. */
export function ruleOf(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  return /^([a-z][\w-]*(?:\.[\w-]+)+): /.exec(message)?.[1] ?? (err instanceof Error ? err.name : 'unknown');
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
      note(log, { lambda: name, route: e.routeKey, error: ruleOf(err) });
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

/**
 * An HTTP handler over `boot`: a configuration error answers every request 500 with its rule (`config.missing`, …) and
 * is logged once, at the first request (not at import: importing a handler module logs nothing). With `hideConfig`
 * (a route open to unauthenticated callers), the answer is the generic 500 `internal.error` and only the log has the rule.
 */
export function bootHttp(
  make: () => (e: HttpEvent) => Promise<HttpResult>,
  log: Log = consoleLog,
  opts: { hideConfig?: boolean } = {},
): (e: HttpEvent) => Promise<HttpResult> {
  const get = boot(make);
  let logged = false;
  return async (e) => {
    let h: (e: HttpEvent) => Promise<HttpResult>;
    try {
      h = get();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const rule = /^([a-z][\w.-]*): /.exec(message)?.[1] ?? 'config.error';
      if (!logged) {
        logged = true;
        note(log, { config: 'failed', error: rule, message: message.slice(0, 300) });
      }
      return opts.hideConfig === true ? refuse(500, 'internal.error', 'the request failed; see the function log') : refuse(500, rule, message);
    }
    return h(e);
  };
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
