// The HTTP contract of an AgentCore Runtime container: `GET /ping` says whether the host is busy, and
// `POST /invocations` carries one op (a driver op, or a runner's session step) as a JSON body with an `op` field.
// @anchor support: the AgentCore Runtime HTTP contract of the driver and runner containers: /ping and /invocations
import http from 'node:http';

/** AgentCore Runtime reaches a container on port 8080 of every interface. */
export const HOST = '0.0.0.0';
export const PORT = 8080;
/** AgentCore Runtime takes a payload of up to 100 MB. */
export const MAX_BODY_BYTES = 100 * 1024 * 1024;

/** One op: its body is the whole request body; it answers with JSON. */
export type OpHandler = (body: Record<string, unknown>) => Promise<unknown>;

export interface HostHandlers {
  /** True while the host does work no request is waiting for (a driver op in the background, a paused session). */
  busy: () => boolean;
  /** The ops this host serves, by `body.op`. */
  ops: Record<string, OpHandler>;
  /** Default: the system clock. */
  clock?: () => Date;
  /** Default: `MAX_BODY_BYTES`. */
  maxBodyBytes?: number;
}

/** A request an op cannot act on (a missing or malformed field): 400 with the rule, nothing done. */
export class OpRefused extends Error {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(message);
    this.name = 'OpRefused';
  }
}

class TooLarge extends Error {}

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new TooLarge());
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * The container's HTTP server, not yet listening (`listen(PORT, HOST)`). `/ping` answers `{ status, time_of_last_update }`:
 * `HealthyBusy` while `busy()`, else `Healthy`, with the Unix second the status last changed. `/invocations` answers an
 * op's JSON with 200; an unknown op, a body that is not a JSON object or an `OpRefused` with 400 `{ error, message }`; a
 * body over the limit with 413; any other failure of an op with 500 `host.error`.
 */
export function createServer(h: HostHandlers): http.Server {
  const clock = h.clock ?? (() => new Date());
  const max = h.maxBodyBytes ?? MAX_BODY_BYTES;
  let last: { status: string; at: number } | null = null;
  const ping = () => {
    const status = h.busy() ? 'HealthyBusy' : 'Healthy';
    if (last?.status !== status) last = { status, at: Math.floor(clock().getTime() / 1000) };
    return { status, time_of_last_update: last.at };
  };

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/ping') return reply(res, 200, ping());
    if (req.method !== 'POST' || path !== '/invocations') return reply(res, 404, { error: 'request.not-found', message: `no ${req.method} ${path}` });
    void (async () => {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req, max));
      } catch (err) {
        if (err instanceof TooLarge) return reply(res, 413, { error: 'request.too-large', message: `the body is over ${max} bytes` });
        return reply(res, 400, { error: 'request.invalid', message: 'the body is not JSON' });
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return reply(res, 400, { error: 'request.invalid', message: 'the body is not a JSON object' });
      const op = (body as Record<string, unknown>).op;
      const handler = typeof op === 'string' && Object.hasOwn(h.ops, op) ? h.ops[op] : undefined;
      if (handler === undefined) return reply(res, 400, { error: 'op.unknown', message: `this host serves no op ${JSON.stringify(op)}` });
      try {
        reply(res, 200, await handler(body as Record<string, unknown>));
      } catch (err) {
        if (err instanceof OpRefused) return reply(res, 400, { error: err.rule, message: err.message });
        reply(res, 500, { error: 'host.error', message: err instanceof Error ? err.message.slice(0, 300) : 'the op failed' });
      }
    })();
  });
  // A runner step runs as long as the step does (up to its own bound): no socket timeout cuts a response short.
  server.timeout = 0;
  return server;
}
