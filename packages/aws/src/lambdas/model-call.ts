// The model gateway's response interceptor (D-25): for each model call that passes the gateway it sends one
// `model.call` telemetry record (model, tokens, latency) to the events queue, and turns the gateway's HTTP 200
// `UnknownOperationException` answer into a 400 with the same body. It never changes a model's output and never fails
// a call: a record it cannot send is logged and dropped. The gateway passes it no request headers (they would hold the
// caller's signature and session token), so the record has no run or session; it never reads the request body (the
// prompt), so the model comes from the path. The only payload filter the gateway offers excludes the response body.
// Payload shape: the gateway's interceptor contract for HTTP and inference targets (`http` key, base64 bodies, streamed
// batches in `events`), AgentCore developer guide, "Types of interceptors".
// @anchor support: the model gateway's response interceptor that sends model.call records to the events queue
import { createHash } from 'node:crypto';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { boot, consoleLog, isObj, need, note } from './common.ts';
import type { Env, Log } from './common.ts';

export interface InterceptorEvent {
  interceptorInputVersion?: string;
  http?: {
    gatewayRequest?: { path?: string; httpMethod?: string; headers?: Record<string, string>; body?: string | null };
    gatewayResponse?: {
      statusCode?: number;
      headers?: Record<string, string>;
      contentType?: string;
      isStreamingResponse?: boolean;
      body?: string | null;
      events?: { event?: string; data?: unknown }[];
    };
  };
}

export interface InterceptorOutput {
  interceptorOutputVersion: '1.0';
  http: { transformedGatewayResponse?: { statusCode?: number; body?: string; contentType?: string } };
}

/** The parts of the Lambda context the function reads: the gateway's request id comes in the client context. */
export interface InterceptorContext {
  awsRequestId?: string;
  clientContext?: { Custom?: Record<string, unknown>; custom?: Record<string, unknown> } | null;
}

/** One model call as the gateway saw it. A field the response did not carry is null. */
export interface ModelCallRecord {
  kind: 'model.call';
  time: string;
  /** `invoke`, `invoke-with-response-stream` or `messages`. */
  operation: string;
  /** The model the call named: the application profile ARN. */
  model: string | null;
  status: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  latencyMs: number | null;
  firstByteMs?: number;
  /** The gateway's request id (`REQUEST_ID`), else the invocation's. */
  request: string;
  /** Set when the gateway answered with an error body under a 200. */
  error?: string;
}

export interface ModelCallDeps {
  sqs: SQSClient;
  queueUrl: string;
  log?: Log;
  clock?: () => Date;
  /** How long a send may take before the record is dropped: the gateway gives the whole invocation 30 seconds. */
  sendTimeoutMs?: number;
}

const UNKNOWN_OPERATION = 'UnknownOperationException';
const PASS: InterceptorOutput = { interceptorOutputVersion: '1.0', http: {} };
const MAX_FIELD = 512;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const short = (v: string): string => v.slice(0, MAX_FIELD);

/** A response header's value by name, any case. */
function header(headers: Record<string, string> | undefined, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === want) return v;
  return undefined;
}

function decode(body: string | null | undefined): unknown {
  if (typeof body !== 'string' || body === '') return undefined;
  try {
    return JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The operation and the model a request named, from its path only: `/model/<model>/invoke…`. A `/v1/messages` call
 * names its model in the body, the prompt's container, which is never read: its model is null.
 */
function requestOf(req: NonNullable<NonNullable<InterceptorEvent['http']>['gatewayRequest']>): { operation: string; model: string | null } {
  const path = req.path ?? '';
  const m = /\/model\/([^/]+)\/(invoke(?:-with-response-stream)?)$/.exec(path);
  if (m) {
    let model: string;
    try {
      model = decodeURIComponent(m[1]!);
    } catch {
      model = m[1]!;
    }
    return { operation: m[2]!, model: short(model) };
  }
  return { operation: /\/v1\/messages$/.test(path) ? 'messages' : short(path.replace(/\/model\/[^/]+\//, '/model/{model}/')), model: null };
}

type Usage = Pick<ModelCallRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'latencyMs' | 'firstByteMs'>;

/** Usage from an Anthropic `usage` object (a message, or a stream's `message_delta`). */
function anthropicUsage(u: unknown): Usage | null {
  if (!isObj(u)) return null;
  const out: Usage = { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), latencyMs: null };
  const read = num(u.cache_read_input_tokens);
  const write = num(u.cache_creation_input_tokens);
  if (read !== null) out.cacheReadTokens = read;
  if (write !== null) out.cacheWriteTokens = write;
  return out;
}

/**
 * An event's JSON. A Bedrock stream chunk may come as Bedrock sends it, `{ bytes: <base64 JSON> }`, or decoded (the
 * gateway's guide shows it decoded): both read alike.
 */
function eventData(data: unknown): Record<string, unknown> | null {
  if (!isObj(data)) return null;
  if (typeof data.bytes === 'string') {
    const inner = decode(data.bytes);
    return isObj(inner) ? inner : null;
  }
  return data;
}

/**
 * The end of a streamed call in one batch of its events: its usage, `'no-usage'` when the batch ends the call with no
 * usage to read, or null when the batch does not end it. A Bedrock stream ends with the `message_stop` chunk that
 * carries `amazon-bedrock-invocationMetrics` (tokens and latency); a messages-API stream's usage is its
 * `message_delta` (tokens only: the batches of one response share no id, so no latency can be measured across them).
 */
function streamEnd(operation: string, events: { event?: string; data?: unknown }[]): Usage | 'no-usage' | null {
  for (const e of events) {
    const d = eventData(e.data);
    if (d === null) continue;
    if (operation !== 'messages') {
      const metrics = d['amazon-bedrock-invocationMetrics'];
      if (isObj(metrics)) {
        const out: Usage = { inputTokens: num(metrics.inputTokenCount), outputTokens: num(metrics.outputTokenCount), latencyMs: num(metrics.invocationLatency) };
        const first = num(metrics.firstByteLatency);
        if (first !== null) out.firstByteMs = first;
        return out;
      }
      if (d.type === 'message_stop') return 'no-usage';
    } else if (d.type === 'message_delta') {
      return anthropicUsage(d.usage) ?? 'no-usage';
    }
  }
  return null;
}

/** The interceptor. Every path returns a pass-through unless the response is the gateway's unknown-operation answer. */
export function makeModelCallInterceptor(deps: ModelCallDeps): (event: InterceptorEvent, context?: InterceptorContext) => Promise<InterceptorOutput> {
  const clock = deps.clock ?? (() => new Date());
  const timeout = deps.sendTimeoutMs ?? 3000;

  const send = async (record: ModelCallRecord): Promise<void> => {
    // One gateway request is one record: a retried invocation (the gateway retries a failed or slow interceptor) has the
    // same deduplication id, so SQS drops the repeat within its 5-minute window.
    const dedup = createHash('sha256').update(`${record.request}\n${record.operation}\n${record.model ?? ''}`).digest('hex');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeout);
    try {
      await Promise.race([
        // Order does not matter: each record is a message group of its own, so one that fails holds no other back.
        deps.sqs.send(new SendMessageCommand({ QueueUrl: deps.queueUrl, MessageGroupId: dedup, MessageDeduplicationId: dedup, MessageBody: JSON.stringify(record) }), { abortSignal: abort.signal }),
        new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error(`no answer in ${timeout} ms`)))),
      ]);
    } catch (err) {
      const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      note(deps.log, { lambda: 'model-call', request: record.request, error: `telemetry.send-failed: ${why}` });
    } finally {
      clearTimeout(timer);
    }
  };

  return async (event, context) => {
    try {
      const req = event?.http?.gatewayRequest;
      const res = event?.http?.gatewayResponse;
      if (req === undefined || res === undefined) return PASS;
      const custom = context?.clientContext?.Custom ?? context?.clientContext?.custom;
      const request = short(typeof custom?.REQUEST_ID === 'string' ? custom.REQUEST_ID : context?.awsRequestId ?? 'unknown');
      const { operation, model } = requestOf(req);
      const base = { kind: 'model.call' as const, time: clock().toISOString(), operation, model, status: res.statusCode ?? 0, request };
      if (res.isStreamingResponse === true) {
        const end = streamEnd(operation, res.events ?? []);
        // The end of a call is in one batch only, so this is logged once per request.
        if (end === 'no-usage') note(deps.log, { lambda: 'model-call', request, error: 'telemetry.no-usage', operation });
        else if (end !== null) await send({ ...base, ...end });
        return PASS;
      }
      const body = decode(res.body);
      if (res.statusCode === 200 && isObj(body) && typeof body.__type === 'string' && body.__type.includes(UNKNOWN_OPERATION)) {
        // A target without the operation's provider path answers 200 with this body (spike 1): the caller must see an
        // error, and one it does not retry (the deployment, not the call, is at fault).
        // The body stays, so the caller (and the harness, which reads its text) still sees which error it is.
        await send({ ...base, status: 400, inputTokens: null, outputTokens: null, latencyMs: null, error: UNKNOWN_OPERATION });
        return { interceptorOutputVersion: '1.0', http: { transformedGatewayResponse: { statusCode: 400, body: res.body!, contentType: res.contentType ?? 'application/json' } } };
      }
      if (!isObj(body)) return PASS;
      const usage = anthropicUsage(body.usage) ?? { inputTokens: null, outputTokens: null, latencyMs: null };
      const h = (n: string) => num(Number(header(res.headers, n) ?? Number.NaN));
      await send({
        ...base, ...usage,
        inputTokens: usage.inputTokens ?? h('X-Amzn-Bedrock-Input-Token-Count'), outputTokens: usage.outputTokens ?? h('X-Amzn-Bedrock-Output-Token-Count'),
        latencyMs: h('X-Amzn-Bedrock-Invocation-Latency'),
      });
      return PASS;
    } catch (err) {
      note(deps.log, { lambda: 'model-call', error: `telemetry.failed: ${err instanceof Error ? err.message : String(err)}` });
      return PASS;
    }
  };
}

/** The deps from the environment: `AWS_REGION` and `GF_EVENTS_QUEUE_URL`. */
export function modelCallDepsFromEnv(env: Env): ModelCallDeps {
  const region = need(env, 'AWS_REGION');
  const queueUrl = need(env, 'GF_EVENTS_QUEUE_URL');
  return { sqs: new SQSClient({ region }), queueUrl, log: consoleLog };
}

const live = boot(() => makeModelCallInterceptor(modelCallDepsFromEnv(process.env)));
let bootLogged = false;

/** The handler. A function that could not start (its configuration is missing) logs that once and passes every response. */
export const handler = async (event: InterceptorEvent, context?: InterceptorContext): Promise<InterceptorOutput> => {
  let intercept: ReturnType<typeof makeModelCallInterceptor>;
  try {
    intercept = live();
  } catch (err) {
    if (!bootLogged) note(consoleLog, { lambda: 'model-call', error: `telemetry.boot-failed: ${err instanceof Error ? err.message : String(err)}` });
    bootLogged = true;
    return PASS;
  }
  return intercept(event, context);
};
