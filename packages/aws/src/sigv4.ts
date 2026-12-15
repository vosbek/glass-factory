// SigV4 for the deployment's HTTP API (`gf-api`, IAM auth on every route but the hooks): a fetch that signs each
// request for `execute-api` with credentials from the default chain of the machine it runs on (or a named profile).
// Used by `gf smoke` and `gf surface serve --api` on the operator's machine; no Lambda or container imports it (it is
// not in the package index).
// @anchor support: signs HTTP API requests with SigV4 (execute-api) for the deploy machine's tools
import { Sha256 } from '@aws-crypto/sha256-js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { SignatureV4 } from '@smithy/signature-v4';

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}
export type CredentialsProvider = () => Promise<Credentials>;

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** Aborts the request (a time limit). */
  signal?: AbortSignal;
}
export interface FetchAnswer {
  status: number;
  text(): Promise<string>;
  /** The answer's headers and raw bytes, as the global fetch gives them (the surface's run file proxy reads both). */
  headers?: { get(name: string): string | null };
  arrayBuffer?(): Promise<ArrayBuffer>;
  /** The body as a stream, so a reader can count it and cancel it early. */
  body?: ReadableStream<Uint8Array> | null;
}
/** The part of `fetch` the tools use, so a test can pass a fake. */
export type Fetch = (url: string, init: FetchInit) => Promise<FetchAnswer>;

const API_HOST = /^[a-z0-9]+\.execute-api\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com$/;

/** The region of an HTTP API's default endpoint (`<id>.execute-api.<region>.amazonaws.com`), or null for any other host. */
export function regionOfApi(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  return API_HOST.exec(host)?.[1] ?? null;
}

/** The default credential chain (environment, SSO, shared files, process, container, instance), or one profile of it. */
export function defaultCredentials(profile?: string): CredentialsProvider {
  return fromNodeProviderChain(profile === undefined ? {} : { profile });
}

/**
 * A fetch that signs every request with SigV4 for `service` (default `execute-api`) in `region`, then sends it with
 * `transport` (default: the global fetch). The `host` header is signed and left for the transport to set from the
 * URL. Credentials are read per request (the provider caches and refreshes them) and never leave the headers.
 */
export function signedFetch(opts: { region: string; credentials: CredentialsProvider; transport?: Fetch; service?: string }): Fetch {
  const signer = new SignatureV4({ service: opts.service ?? 'execute-api', region: opts.region, credentials: opts.credentials, sha256: Sha256 });
  const transport: Fetch = opts.transport ?? ((url, init) => fetch(url, init));
  return async (url, init) => {
    const u = new URL(url);
    const query: Record<string, string> = {};
    for (const [k, v] of u.searchParams) query[k] = v;
    const headers: Record<string, string> = { ...lower(init.headers), host: u.host };
    const signed = await signer.sign({
      method: init.method, protocol: u.protocol, hostname: u.hostname, path: u.pathname, query, headers,
      ...(u.port !== '' ? { port: Number(u.port) } : {}), ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const { host: _host, ...sent } = signed.headers;
    return transport(url, {
      method: init.method, headers: sent, ...(init.body !== undefined ? { body: init.body } : {}), ...(init.signal !== undefined ? { signal: init.signal } : {}),
    });
  };
}

const lower = (h: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
