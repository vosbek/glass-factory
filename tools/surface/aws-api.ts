// The deployment's HTTP API as the surface's AWS adapter calls it: every request SigV4-signed with the operator's
// credentials (the default chain, or `--profile`), as `gf smoke` signs them, each with a time limit and a few at a
// time. A request that cannot be sent, times out, or is answered 5xx is `Unreachable`; a 401 or 403 is
// `CredentialsRefused` (a kind of it, with its own notice). Each time limit starts when the request leaves its queue.
// Nothing here logs or throws a header, a credential or a signature: an error names only the method, the path and a
// status or an error name.
// @anchor support: the surface's signed client for a deployment's runs API
import { signedFetch } from '@glass-factory/aws/sigv4';
import type { CredentialsProvider, Fetch } from '@glass-factory/aws/sigv4';

/** How long one request may take. */
export const REQUEST_MS = 30_000;
/** How many requests may be in flight at once. */
export const CONCURRENCY = 6;

type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The deployment could not be read or written just now: no answer, a time-out, or a 5xx. */
export class Unreachable extends Error {
  constructor(what: string) {
    super(`the deployment could not be reached (${what})`);
    this.name = 'Unreachable';
  }
}

/** The deployment answered 401 or 403: this machine's credentials are missing, expired or not allowed. */
export class CredentialsRefused extends Unreachable {
  constructor(what: string) {
    super(what);
    this.message = `the deployment refused this machine's credentials (${what})`;
    this.name = 'CredentialsRefused';
  }
}

/** A run file over the size limit: its body was cancelled. */
export class TooLarge extends Error {
  constructor(what: string) {
    super(`a run file is over the size limit (${what})`);
    this.name = 'TooLarge';
  }
}

export interface ApiReply {
  status: number;
  /** The JSON object answered, or null for anything else. */
  body: Obj | null;
}

export interface DeploymentApiOptions {
  /** The API's base URL (the ApiUrl output of the api stack). */
  api: string;
  region: string;
  credentials: CredentialsProvider;
  /** The unsigned transport (default: the global fetch). */
  transport?: Fetch;
  requestMs?: number;
  concurrency?: number;
}

/** The name of what went wrong, never its message: an error's message may quote a request. */
const nameOf = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export class DeploymentApi {
  /** The API's host, for the operator's own messages. */
  readonly host: string;
  private readonly base: URL;
  private readonly signed: Fetch;
  private readonly requestMs: number;
  private readonly limit: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(opts: DeploymentApiOptions) {
    this.base = new URL(opts.api.endsWith('/') ? opts.api : `${opts.api}/`);
    this.host = this.base.host;
    this.signed = signedFetch({ region: opts.region, credentials: opts.credentials, ...(opts.transport ? { transport: opts.transport } : {}) });
    this.requestMs = opts.requestMs ?? REQUEST_MS;
    this.limit = opts.concurrency ?? CONCURRENCY;
  }

  /**
   * Sends one signed JSON request to `path` (its segments already encoded) and reads the answer. Throws `Unreachable`
   * when nothing came back in time or the answer is a 5xx, and `CredentialsRefused` on a 401 or 403; any other status
   * is the caller's to read. `timeoutMs` (default `requestMs`) counts from when the request leaves, never while queued.
   */
  async json(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs?: number): Promise<ApiReply> {
    const res = await this.send(method, path, body, headers, timeoutMs);
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw new Unreachable(`${method} ${path}: ${nameOf(e)}`);
    }
    if (res.status === 401 || res.status === 403) throw new CredentialsRefused(`${method} ${path}: ${res.status}`);
    if (res.status >= 500) throw new Unreachable(`${method} ${path}: ${res.status}`);
    let value: unknown = null;
    try {
      value = JSON.parse(text);
    } catch {
      // not JSON (a proxy's page): the status says enough
    }
    return { status: res.status, body: isObj(value) ? value : null };
  }

  /**
   * A signed GET of raw bytes: the status, the content type, and the bytes of a 200. The body is read as it streams,
   * counted, and the upstream body is cancelled the moment it passes `max` (`TooLarge`), and on every other early
   * return: a non-200 carries no bytes, a 5xx is `Unreachable`, a 401 or 403 `CredentialsRefused`.
   */
  async bytes(path: string, max: number): Promise<{ status: number; contentType: string | null; bytes: Buffer | null }> {
    const res = await this.send('GET', path, undefined, {});
    const drop = async (): Promise<void> => {
      try {
        await res.body?.cancel();
      } catch {
        // already closed
      }
    };
    if (res.status === 401 || res.status === 403) {
      await drop();
      throw new CredentialsRefused(`GET ${path}: ${res.status}`);
    }
    if (res.status >= 500) {
      await drop();
      throw new Unreachable(`GET ${path}: ${res.status}`);
    }
    if (res.status !== 200) {
      await drop();
      return { status: res.status, contentType: null, bytes: null };
    }
    const declared = Number(res.headers?.get('content-length') ?? 0);
    if (declared > max) {
      await drop();
      throw new TooLarge(`GET ${path}`);
    }
    const contentType = res.headers?.get('content-type') ?? null;
    if (res.body) {
      const reader = res.body.getReader();
      const parts: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > max) {
            await reader.cancel().catch(() => undefined);
            throw new TooLarge(`GET ${path}`);
          }
          parts.push(value);
        }
      } catch (e) {
        if (e instanceof TooLarge) throw e;
        await reader.cancel().catch(() => undefined);
        throw new Unreachable(`GET ${path}: ${nameOf(e)}`);
      }
      return { status: 200, contentType, bytes: Buffer.concat(parts) };
    }
    if (!res.arrayBuffer) throw new Unreachable(`GET ${path}: no bytes`);
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      throw new Unreachable(`GET ${path}: ${nameOf(e)}`);
    }
    if (bytes.length > max) throw new TooLarge(`GET ${path}`);
    return { status: 200, contentType, bytes };
  }

  private async send(method: string, path: string, body: unknown, headers: Record<string, string>, timeoutMs?: number) {
    const url = new URL(path.replace(/^\//, ''), this.base).href;
    // The time limit starts once a slot is free: a request waiting its turn never times out for the wait (I-1).
    await this.slot();
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs ?? this.requestMs));
    const init = body === undefined
      ? { method, headers, signal }
      : { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal };
    try {
      return await this.signed(url, init);
    } catch (e) {
      throw new Unreachable(`${method} ${path}: ${nameOf(e)}`);
    } finally {
      this.release();
    }
  }

  private slot(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}
