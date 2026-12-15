// The deployment's HTTP API as the surface's AWS adapter calls it: every request SigV4-signed with the operator's
// credentials (the default chain, or `--profile`), as `gf smoke` signs them, each with a time limit and a few at a
// time. A request that cannot be sent, times out, or is answered 5xx is `Unreachable`. Nothing here logs or throws a
// header, a credential or a signature: an error names only the method, the path and a status or an error name.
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
   * when nothing came back in time or the answer is a 5xx; any other status is the caller's to read.
   */
  async json(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiReply> {
    const res = await this.send(method, path, body, headers);
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw new Unreachable(`${method} ${path}: ${nameOf(e)}`);
    }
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
   * A signed GET of raw bytes: the status, the content type, and the bytes of a 200 (at most `max` of them, else
   * `Unreachable`). Other statuses carry no bytes; a 5xx is `Unreachable`.
   */
  async bytes(path: string, max: number): Promise<{ status: number; contentType: string | null; bytes: Buffer | null }> {
    const res = await this.send('GET', path, undefined, {});
    if (res.status >= 500) throw new Unreachable(`GET ${path}: ${res.status}`);
    if (res.status !== 200) return { status: res.status, contentType: null, bytes: null };
    if (!res.arrayBuffer || !res.headers) throw new Unreachable(`GET ${path}: no bytes`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > max) throw new Unreachable(`GET ${path}: too large`);
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      throw new Unreachable(`GET ${path}: ${nameOf(e)}`);
    }
    if (bytes.length > max) throw new Unreachable(`GET ${path}: too large`);
    return { status: 200, contentType: res.headers.get('content-type'), bytes };
  }

  private async send(method: string, path: string, body: unknown, headers: Record<string, string>) {
    const url = new URL(path.replace(/^\//, ''), this.base).href;
    const init = body === undefined
      ? { method, headers, signal: AbortSignal.timeout(this.requestMs) }
      : { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.requestMs) };
    await this.slot();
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
