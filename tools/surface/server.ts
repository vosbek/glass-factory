// The surface server: node:http for the JSON API and the static app, and one WebSocket (`/api/live`) for typed live
// changes (R-7). Everything a request may name is looked up in what was read at start: the app's file list, the source
// snapshot, each tree's files, the graphs. No request path is ever resolved against the disk (Review Focus 9), but for
// a run file (D-31): a known run's id and a name of the run file pattern, read by the run file source (the state
// directory, or a deployment's API) and sent with the runs API's headers, so HTML is only ever a sandboxed download.
// Every event and run state is masked once, as it is read, before any view, push or room post sees it (ruling T6-5):
// each approver is its handle or `operator`, never a principal's id, and every ARN is cut to its resource type.
//
// Every request needs a Host equal to the public URL's host (DNS rebinding); every non-GET request also an Origin equal
// to the public origin, `Content-Type: application/json` and a body of at most 16 kB holding one JSON object. Every
// API route but `POST /api/join` needs a session; the session cookie is `gf_session`, or `gf_session_<port>` on a
// loopback http URL (R-9). The WebSocket upgrade checks the Host, the Origin and the cookie, and every socket's
// session is checked again every 30 s, so a revoked one closes with 4401 (Review Focus 5). Invite tokens, session ids
// and room text are never logged.
// @anchor support: the surface's HTTP API, static app and live WebSocket, with host, origin, session and size checks
import http from 'node:http';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isRunFileName, runFileHeaders } from '@glass-factory/runtime';
import type { LedgerStore, Limits, RunEvent, RunState } from '@glass-factory/runtime';
import {
  activePeople, annotate, automationsByMode, costMeter, forBrowser, guideFor, liveEvent, REFUSALS, runDetail, runMatches, runSubject, runSummaries, runTotals,
  SESSION_DAYS, teachingFor, timelineItem, treeFiles, treeHistory, walkthrough,
} from '@glass-factory/surface';
import type { Auth, Collection, Person, Role, Room, RoomMessage, RunContext, RunFilter, RunLauncher, RunReader, RunSummary, TreeFile } from '@glass-factory/surface';
import { parseFrontmatter } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { WebSocket, WebSocketServer } from 'ws';
import type { ArchitectureData } from './architecture.ts';
import type { CodeIndex } from './code-index.ts';
import { FileRunReader, RUN_DIR } from './file-reader.ts';
import type { RevisionWatch } from './revision.ts';
import type { SourceSnapshot } from './sources.ts';
import { EventTailer } from './tailer.ts';
import type { Versions } from './versions.ts';

export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
/** Where `gf surface serve` binds unless told otherwise: loopback only. */
export const DEFAULT_BIND = { host: '127.0.0.1', port: 4317 } as const;
export const BODY_MAX = 16 * 1024;
export const ROOM_TEXT_MAX = 4000;
export const JOIN_TRIES = { count: 10, windowMs: 60_000 } as const;
/** The WebSocket close code for a session that ended. */
export const SIGNED_OUT = 4401;

/** The plain copy of the server's own refusals. */
export const SERVER_REFUSALS = {
  host: 'Open the address the server printed.',
  origin: 'Reload the page and try again.',
  json: 'Send the request as JSON.',
  tooLarge: 'This request is too large.',
  unreadable: 'The server could not read that request.',
  method: 'This address does not take that method.',
  notFound: 'This page could not be found.',
  roomText: 'Messages are limited to 4,000 characters.',
  ownersRemove: 'Only owners can remove members.',
  ownerStays: 'An owner cannot be removed.',
  nobody: 'That person is not here.',
  noRun: 'No run has that id.',
  noEvent: 'That run has no such event.',
  noTree: 'No tree with that name is loaded.',
  noFile: 'That file is not available.',
  code: 'Choose a TypeScript module from the application map.',
  tries: 'Too many tries. Wait a minute and try again.',
  live: 'Open this address as a WebSocket.',
  failed: 'The server could not complete the request.',
} as const;

export interface LoadedTree {
  dir: string;
  tree: Tree;
  commit: string;
  check: { ok: boolean; findings: string[] };
}

/** What a deployment's tailer says when it cannot reach the deployment, and when it can again (aws-tailer.ts). */
export interface TailerNotice {
  kind: string;
  reachable: boolean;
  message: string;
}

/** Live run events: the local EventTailer, or a deployment's AwsTailer, which also gives notices. */
export interface SurfaceTailer {
  on(fn: (e: RunEvent) => void): () => void;
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
  onNotice?(fn: (n: TailerNotice) => void): () => void;
}

/**
 * A reader that answers at once from what it holds: a run never read answers with what its list gives, and is read in
 * the background; `onLoaded` says when such a read lands (aws-reader.ts).
 */
export interface QuickRunReader extends RunReader {
  peek(run: string): { events: RunEvent[]; state: RunState | null };
  onLoaded(fn: (run: string) => void): () => void;
}
const isQuick = (r: RunReader): r is QuickRunReader =>
  typeof (r as Partial<QuickRunReader>).peek === 'function' && typeof (r as Partial<QuickRunReader>).onLoaded === 'function';

/** A run's files (D-31): from the state directory, or through a deployment's API. Null for a file that is not there. */
export interface RunFileSource {
  file(run: string, name: string): Promise<{ bytes: Buffer; contentType: string } | null>;
}

export interface SurfaceServerOptions {
  stateDir: string;
  appDir: string | null;
  publicUrl: string;
  room: Room;
  auth: Auth;
  /** The people store `auth` uses: for `/api/people` and the owner and member checks of a removal. */
  people: Collection<Person>;
  launcher: RunLauncher;
  reader: RunReader;
  trees: Record<string, LoadedTree>;
  /** `tree/automation[@answer]` to a script file, named as the source snapshot names it. */
  scripts: Record<string, string>;
  ledger: LedgerStore;
  limits: Limits;
  architecture: ArchitectureData;
  versions: Versions;
  sources: SourceSnapshot;
  codeIndex: CodeIndex;
  revision: Pick<RevisionWatch, 'check'>;
  /** Computes Versions again; called when the revision watch turns stale, never per request. */
  refreshVersions: () => Versions;
  /** Live run events (default: an EventTailer on the state directory, every `timing.tailMs`). */
  tailer?: SurfaceTailer;
  /** Where run files are read (default: the state directory's runs). */
  files?: RunFileSource;
  /** Intervals: session revalidation (30 s), event tailing (400 ms), revision checks while a socket is open (10 s). */
  timing?: { revalidateMs?: number; tailMs?: number; revisionMs?: number };
  now?: () => number;
}

/** A refusal: a status and plain copy, sent as `{ error }`. */
class Refused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = <T>(rec: Record<string, T>, key: string): T | undefined => (Object.hasOwn(rec, key) ? rec[key] : undefined);
/** A syntax tree without the `position` of each node: the app never reads them, and they would triple the reply. */
function withoutPositions<T>(node: T): T {
  if (Array.isArray(node)) return node.map(withoutPositions) as T;
  if (!isObj(node)) return node;
  const out: Obj = {};
  for (const [k, v] of Object.entries(node)) if (k !== 'position') out[k] = withoutPositions(v);
  return out as T;
}

const publicPerson = (p: Person) => ({ id: p.id, handle: p.handle, name: p.name, role: p.role });

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
const STATIC_MAX_FILES = 5000;
const STATIC_MAX_BYTES = 20 * 1024 * 1024;

/**
 * The app's files, read once: every regular file under `appDir` that is not hidden, keyed by its URL path. Symlinks
 * are not followed. Requests are answered from this map only, so a file added later, or any other path, is never read.
 */
function readApp(appDir: string | null): Map<string, { body: Buffer; type: string }> {
  const out = new Map<string, { body: Buffer; type: string }>();
  if (appDir === null) return out;
  const root = path.resolve(appDir);
  (function walk(rel: string): void {
    for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (out.size >= STATIC_MAX_FILES || e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) {
        const abs = path.join(root, r);
        if (statSync(abs).size > STATIC_MAX_BYTES) continue;
        out.set(`/${r}`, { body: readFileSync(abs), type: TYPES[path.extname(e.name).toLowerCase()] ?? 'application/octet-stream' });
      }
    }
  })('');
  return out;
}

/** True for a URL whose host is a loopback address. */
const isLoopback = (url: URL): boolean => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);

/**
 * Every value of cookie `name` in a Cookie header, in order. Cookies ignore ports, so another app on the same loopback
 * host can set one of the same name: each value is tried, and the first live session wins.
 */
function cookieValues(header: string | undefined, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) out.push(part.slice(at + 1).trim());
  }
  return out.slice(0, 8);
}

/** The first of `values` that is a live session, with its person; or null. */
async function sessionOf(auth: Auth, values: string[]): Promise<{ session: string; person: Person } | null> {
  for (const session of values) {
    if (!session) continue;
    const person = await auth.sessionFrom(session);
    if (person) return { session, person };
  }
  return null;
}

interface Client {
  ws: WebSocket;
  personId: string;
  session: string;
  /** Revalidations in a row that could not reach the session store. */
  failures: number;
}

/** A socket whose session cannot be checked this many times in a row is closed: revalidation fails closed. */
export const REVALIDATE_FAILURES = 3;

/** What a runs row shows that a live event can change: a summary is pushed again only when this does. */
export const runPushKey = (s: RunSummary): string => JSON.stringify([s.status, s.openGates, s.answers, s.costUsd, s.path]);
/** The events that make a foreman post in the room: a published PNG is a picture card (D-31). */
const FOREMAN_KINDS = new Set(['requester.asked', 'run.completed', 'run.stopped', 'file.published']);

export function createSurfaceServer(opts: SurfaceServerOptions): { server: http.Server; close(): Promise<void> } {
  const { room, auth, people, launcher, trees, ledger, limits, architecture, sources, codeIndex, revision } = opts;
  // The one boundary every event and run state crosses on its way to a browser, in every mode (ruling T6-5): each
  // approver reduced to its handle (or `operator`), every ARN cut. Events are kept as read, so each is masked once.
  const masked = new WeakMap<object, unknown>();
  const browserSafe = <T extends object>(v: T): T => {
    let m = masked.get(v);
    if (m === undefined) masked.set(v, (m = forBrowser(v)));
    return m as T;
  };
  const raw = opts.reader;
  const reader: RunReader = {
    list: () => raw.list(),
    events: async (run, fromSeq) => (await raw.events(run, fromSeq)).map(browserSafe),
    state: async (run) => {
      const st = await raw.state(run);
      return st === null ? null : browserSafe(st);
    },
  };
  // A reader that can answer at once from what it holds (a deployment's: a run never read answers with its list line,
  // and is read in the background), and says when such a read lands, so the Runs list never waits on it (M-1).
  const quick = isQuick(raw) ? raw : null;
  const now = opts.now ?? Date.now;
  const timing = { revalidateMs: opts.timing?.revalidateMs ?? 30_000, tailMs: opts.timing?.tailMs ?? 400, revisionMs: opts.timing?.revisionMs ?? 10_000 };
  const pub = new URL(opts.publicUrl);
  const origin = pub.origin;
  const secure = pub.protocol === 'https:';
  const cookieName = !secure && isLoopback(pub) ? `gf_session_${pub.port || '80'}` : 'gf_session';
  const cookieTail = `; HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}`;
  let versions = opts.versions;

  // ---- read once at start ----------------------------------------------------------------------------------------
  const app = readApp(opts.appDir);
  const index = app.get('/index.html');
  const treeData = new Map<string, { files: TreeFile[]; walk?: ReturnType<typeof walkthrough>; history?: ReturnType<typeof treeHistory>; readings?: Map<string, { meta: unknown; body: unknown }> }>();
  for (const [name, t] of Object.entries(trees)) treeData.set(name, { files: treeFiles(t.dir) });
  const testLines: Record<string, Record<string, number>> = {};
  for (const n of architecture.spec.nodes) {
    if (n.kind !== 'statement' || !Array.isArray(n.data?.tests)) continue;
    const key = n.id.split(':').pop()!;
    for (const entry of n.data.tests as unknown[]) {
      if (typeof entry !== 'string' || !entry.includes('::')) continue;
      const file = entry.slice(0, entry.indexOf('::'));
      const line = sources.testLine(key, file);
      if (line !== null) (testLines[key] ??= {})[file] = line;
    }
  }
  // The graphs are large and never change while the server runs: serialised once.
  let architectureJson: string | null = null;
  const loadedBuild = { specCommit: architecture.commits.spec, runtimeCommit: architecture.commits.runtime };

  // ---- runs ------------------------------------------------------------------------------------------------------
  /** What the server knows of a run besides its events: its loaded tree and that tree's commit, and its automation's name. */
  function contextOf(events: RunEvent[], state: RunState | null): RunContext {
    const treeName = state?.tree ?? events[0]?.tree ?? '';
    const started = events.find((e) => e.kind === 'run.started');
    const automation = state?.automation ?? (typeof started?.payload.automation === 'string' ? started.payload.automation : '');
    const loaded = own(trees, treeName);
    const meta = loaded ? own(loaded.tree.automations, automation)?.meta : undefined;
    const name = typeof meta?.displayName === 'string' && meta.displayName.trim() !== '' ? meta.displayName : undefined;
    // A run of a tree not loaded now is historical too: no loaded commit matches it.
    return { loadedTreeCommit: loaded?.commit ?? '', tree: loaded?.tree ?? null, ...(name !== undefined ? { displayName: name } : {}) };
  }

  async function knownRun(run: string): Promise<string> {
    if (!RUN_DIR.test(run) || !(await reader.list()).includes(run)) throw new Refused(404, SERVER_REFUSALS.noRun);
    return run;
  }

  async function loadRun(run: string) {
    const [events, state] = await Promise.all([reader.events(run), reader.state(run)]);
    return { events, state, ctx: contextOf(events, state) };
  }

  async function summaries(filter: RunFilter = {}): Promise<RunSummary[]> {
    const ids = await reader.list();
    const items = quick
      ? ids.map((run) => {
        const held = quick.peek(run);
        const events = held.events.map(browserSafe);
        const state = held.state === null ? null : browserSafe(held.state);
        return { events, state, ctx: contextOf(events, state) };
      })
      : await Promise.all(ids.map(loadRun));
    return runSummaries(items.filter((i) => i.events.length > 0 || i.state !== null).map((i) => ({ events: i.events, state: i.state, ...i.ctx })), filter);
  }

  // ---- live ------------------------------------------------------------------------------------------------------
  const clients = new Set<Client>();
  const broadcast = (msg: unknown): void => {
    const text = JSON.stringify(msg);
    for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(text);
  };
  const signOut = (match: (c: Client) => boolean): void => {
    for (const c of [...clients]) {
      if (!match(c)) continue;
      clients.delete(c);
      c.ws.close(SIGNED_OUT, 'Sign in again.');
    }
  };

  const offRoom = room.onMessage((message: RoomMessage) => broadcast({ type: 'room', message }));

  // What each run's summary last showed of status, open gates, answers and cost: a change is pushed, nothing else.
  const shown = new Map<string, string>();
  let pending = Promise.resolve();
  const tailer: SurfaceTailer = opts.tailer ?? new EventTailer(opts.stateDir, { intervalMs: timing.tailMs });
  const files: RunFileSource = opts.files ?? new FileRunReader(opts.stateDir);
  const touched = new Set<string>();
  let costChanged = false;
  const queue = (work: () => Promise<void>, what: string): void => {
    pending = pending.then(work).catch((err: unknown) => console.warn(`${what} failed (${(err as Error)?.name ?? typeof err})`));
  };
  const offLoaded = quick?.onLoaded((run) => {
    // A run read in the background has landed: its row is worked out again, and pushed if it changed.
    touched.add(run);
    queueMicrotask(() => queue(flushRuns, 'a run summary'));
  }) ?? (() => undefined);
  const offTail = tailer.on((rawEvent) => {
    const e = browserSafe(rawEvent);
    // The room and the summaries come first: a malformed event that the timeline cannot show still gets its post.
    touched.add(e.run);
    if (e.cost) costChanged = true;
    if (FOREMAN_KINDS.has(e.kind)) queue(() => foreman(e), 'a foreman post');
    // Summaries are worked out once per batch of events, after the tailer's listeners have all run.
    queueMicrotask(() => queue(flushRuns, 'a run summary'));
    broadcast({ type: 'event', event: liveEvent(e), item: timelineItem(e) });
  });

  // A deployment that stops answering, or answers again, is said once in the room and pushed (Review Focus 5).
  const offNotice = tailer.onNotice?.((n) => {
    broadcast({ type: 'deployment', reachable: n.reachable, message: n.message });
    queue(async () => void (await room.notice(n.message)), 'a deployment notice');
  }) ?? (() => undefined);

  /**
   * The foreman's room post for `e`, made once per run and seq (`Room.foremanPost` checks the stored messages), so a
   * post missed while the server was down is made on the next start and never twice.
   */
  async function foreman(e: RunEvent): Promise<void> {
    const p = e.payload;
    if (e.kind === 'requester.asked' && typeof p.question === 'string' && p.question.trim() !== '') await room.foremanPost(e.run, p.question, e.seq);
    else if (e.kind === 'run.completed') await room.foremanPost(e.run, `Run ${e.run} completed.`, e.seq);
    else if (e.kind === 'run.stopped') await room.foremanPost(e.run, `Run ${e.run} stopped: ${typeof p.message === 'string' ? p.message : ''}`.trimEnd(), e.seq);
    else if (e.kind === 'file.published' && typeof p.name === 'string' && isRunFileName(p.name) && p.name.endsWith('.png')) {
      // One card per version: a redraw's event has its own seq. The page (HTML) gets none: it is a download on the run page.
      const stage = typeof p.stage === 'string' && p.stage !== '' ? p.stage : e.stage;
      const label = runSubject(await reader.events(e.run));
      await room.foremanPost(e.run, `Published ${p.name}${stage ? ` from stage ${stage}` : ''}.`, e.seq, { file: { name: p.name, seq: e.seq, label } });
    }
  }

  /** On start: the foreman posts of every event already on disk that the room does not hold yet. */
  async function catchUp(): Promise<void> {
    for (const run of await reader.list()) {
      for (const e of await reader.events(run)) if (FOREMAN_KINDS.has(e.kind)) await foreman(e);
    }
  }

  async function flushRuns(): Promise<void> {
    const runs = [...touched];
    touched.clear();
    for (const run of runs) {
      const { events, state, ctx } = await loadRun(run);
      const [summary] = runSummaries([{ events, state, ...ctx }]);
      if (!summary) continue;
      const sig = runPushKey(summary);
      if (shown.get(run) === sig) continue;
      shown.set(run, sig);
      broadcast({ type: 'run', summary });
    }
    if (costChanged) {
      costChanged = false;
      broadcast({ type: 'cost', meter: costMeter((await ledger.load()).state, limits, undefined, new Date(now())) });
    }
  }

  // Sessions are checked again on a timer, so a revoked one closes its sockets within one tick.
  const revalidate = setInterval(() => {
    void (async () => {
      for (const c of [...clients]) {
        let person: Person | null;
        try {
          person = await auth.sessionFrom(c.session);
          c.failures = 0;
        } catch {
          if (++c.failures >= REVALIDATE_FAILURES) signOut((x) => x === c);
          continue;
        }
        if (!person) signOut((x) => x === c);
      }
    })();
  }, timing.revalidateMs);
  revalidate.unref();

  // The revision watch is asked at most every revisionMs while a socket is open; a flip is pushed.
  let lastStale = revision.check().stale;
  const revisionTimer = setInterval(() => {
    if (clients.size === 0) return;
    let stale: boolean;
    try {
      stale = revision.check().stale;
    } catch {
      return;
    }
    if (stale === lastStale) return;
    lastStale = stale;
    if (stale) {
      try {
        versions = opts.refreshVersions();
      } catch (e) {
        console.warn(`the versions could not be read again (${(e as Error).name})`);
      }
    }
    broadcast({ type: 'revision', stale });
  }, timing.revisionMs);
  revisionTimer.unref();

  // ---- requests --------------------------------------------------------------------------------------------------
  const tries = new Map<string, number[]>();
  function joinAllowed(addr: string): boolean {
    const t = now();
    const recent = (tries.get(addr) ?? []).filter((x) => t - x < JOIN_TRIES.windowMs);
    if (recent.length >= JOIN_TRIES.count) {
      tries.set(addr, recent);
      return false;
    }
    recent.push(t);
    tries.set(addr, recent);
    // forget addresses that have gone quiet
    if (tries.size > 1000) for (const [k, v] of tries) if (v.every((x) => t - x >= JOIN_TRIES.windowMs)) tries.delete(k);
    return true;
  }

  function json(res: http.ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  async function readBody(req: http.IncomingMessage): Promise<Obj> {
    if (req.headers.origin !== origin) throw new Refused(403, SERVER_REFUSALS.origin);
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') throw new Refused(415, SERVER_REFUSALS.json);
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > BODY_MAX) throw new Refused(413, SERVER_REFUSALS.tooLarge);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req as AsyncIterable<Buffer>) {
      size += part.length;
      if (size > BODY_MAX) throw new Refused(413, SERVER_REFUSALS.tooLarge);
      parts.push(part);
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      throw new Refused(400, SERVER_REFUSALS.unreadable);
    }
    if (!isObj(value)) throw new Refused(400, SERVER_REFUSALS.unreadable);
    return value;
  }

  const str = (v: unknown): string => (typeof v === 'string' ? v : '');

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.host !== pub.host) throw new Refused(403, SERVER_REFUSALS.host);
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST') throw new Refused(405, SERVER_REFUSALS.method);
    const url = new URL(req.url ?? '/', origin);
    const pathname = url.pathname;
    const q = (k: string): string | null => url.searchParams.get(k);

    if (!pathname.startsWith('/api/') && pathname !== '/api') {
      if (method !== 'GET') throw new Refused(405, SERVER_REFUSALS.method);
      const file = app.get(pathname);
      if (file) {
        res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length });
        res.end(file.body);
        return;
      }
      // An app route has no file extension; anything that looks like a file and is not listed is not there.
      const last = pathname.slice(pathname.lastIndexOf('/') + 1);
      if (index && !last.includes('.') && !last.includes('%')) {
        res.writeHead(200, { 'Content-Type': index.type, 'Content-Length': index.body.length });
        res.end(index.body);
        return;
      }
      throw new Refused(404, SERVER_REFUSALS.notFound);
    }

    const body = method === 'POST' ? await readBody(req) : null;

    if (pathname === '/api/join') {
      if (method !== 'POST' || body === null) throw new Refused(405, SERVER_REFUSALS.method);
      if (!joinAllowed(req.socket.remoteAddress ?? '')) throw new Refused(429, SERVER_REFUSALS.tries);
      const result = await auth.redeemInvite(str(body.token), str(body.name));
      if ('status' in result) throw new Refused(result.status, result.message);
      res.setHeader('Set-Cookie', `${cookieName}=${result.sessionId}; Max-Age=${SESSION_DAYS * 86400}${cookieTail}`);
      broadcast({ type: 'people' });
      return json(res, 200, { person: publicPerson(result.person) });
    }

    const signedIn = await sessionOf(auth, cookieValues(req.headers.cookie, cookieName));
    if (!signedIn) throw new Refused(401, REFUSALS.signIn);
    const { session, person } = signedIn;

    const seg = pathname.split('/').slice(2).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        throw new Refused(404, SERVER_REFUSALS.notFound);
      }
    });
    const route = `${method} ${seg[0] ?? ''}`;
    const get = method === 'GET';

    switch (route) {
      case 'GET me':
        if (seg.length !== 1) break;
        return json(res, 200, { person: publicPerson(person) });
      case 'POST signout':
        if (seg.length !== 1) break;
        await auth.revokeSession(session);
        signOut((c) => c.session === session);
        res.setHeader('Set-Cookie', `${cookieName}=; Max-Age=0${cookieTail}`);
        return json(res, 200, { ok: true });
      case 'POST invites': {
        if (seg.length !== 1) break;
        const made = await auth.createInvite(person, str(body!.role) as Role);
        if ('status' in made) throw new Refused(made.status, made.message);
        return json(res, 200, { link: made.link, expiresAt: made.expiresAt });
      }
      case 'GET people':
        if (seg.length !== 1) break;
        return json(res, 200, activePeople(await people.list()).map(publicPerson));
      case 'POST people': {
        if (seg.length !== 3 || seg[2] !== 'revoke') break;
        if (person.role !== 'owner') throw new Refused(403, SERVER_REFUSALS.ownersRemove);
        const target = await people.get(seg[1]!);
        if (!target || target.revokedAt) throw new Refused(404, SERVER_REFUSALS.nobody);
        if (target.role !== 'member') throw new Refused(403, SERVER_REFUSALS.ownerStays);
        await auth.revokePerson(target.id);
        signOut((c) => c.personId === target.id);
        broadcast({ type: 'people' });
        return json(res, 200, { ok: true });
      }
      case 'GET commands':
        if (seg.length !== 1) break;
        return json(res, 200, await launcher.commands());
      case 'GET room': {
        if (seg.length !== 1) break;
        const after = Number(q('after') ?? 0);
        return json(res, 200, await room.list(Number.isSafeInteger(after) && after > 0 ? after : 0));
      }
      case 'POST room': {
        if (seg.length !== 1) break;
        if (typeof body!.text !== 'string') throw new Refused(400, SERVER_REFUSALS.unreadable);
        if (body!.text.length > ROOM_TEXT_MAX) throw new Refused(413, SERVER_REFUSALS.roomText);
        const out = await room.post(person, body!.text, body!.reference !== undefined ? { reference: body!.reference } : {});
        if (!Array.isArray(out)) throw new Refused(out.refused === REFUSALS.signIn ? 401 : 409, out.refused);
        return json(res, 200, out);
      }
      case 'GET runs': {
        if (seg.length === 1) {
          const filter: RunFilter = {};
          for (const k of ['tree', 'workflow', 'status', 'requester'] as const) {
            const v = q(k);
            if (v) (filter as Record<string, string>)[k] = v;
          }
          const mode = q('mode');
          if (mode) filter.mode = mode === 'none' ? null : mode;
          const text = q('q');
          if (text) filter.text = text;
          // Every run is summarised once: the filter picks the list; whether any is scripted is about the room.
          const all = await summaries();
          const runs = all.filter((s) => runMatches(s, filter));
          return json(res, 200, { runs, totals: runTotals(runs), anyScripted: all.some((s) => s.scripted) });
        }
        const run = await knownRun(seg[1]!);
        if (seg.length === 2) {
          const { events, state, ctx } = await loadRun(run);
          const treeName = state?.tree ?? events[0]?.tree ?? '';
          return json(res, 200, runDetail(events, state, own(trees, treeName)?.tree ?? null, ctx));
        }
        if (seg.length === 4 && seg[2] === 'files') {
          // A run file (D-31): HTML only as a sandboxed download, a PNG unsniffed, with the runs API's own headers.
          const name = seg[3]!;
          const file = isRunFileName(name) ? await files.file(run, name) : null;
          if (!file) throw new Refused(404, SERVER_REFUSALS.noFile);
          for (const [k, v] of Object.entries(runFileHeaders(name, file.contentType))) res.setHeader(k, v);
          res.writeHead(200, { 'Content-Length': file.bytes.length });
          res.end(file.bytes);
          return;
        }
        if (seg.length === 5 && seg[2] === 'events' && seg[4] === 'teaching') {
          const seq = /^[1-9]\d{0,9}$/.test(seg[3]!) ? Number(seg[3]) : NaN;
          const e = Number.isNaN(seq) ? undefined : (await reader.events(run, seq)).find((x) => x.seq === seq);
          if (!e) throw new Refused(404, SERVER_REFUSALS.noEvent);
          const loaded = own(trees, e.tree);
          const tree = loaded && loaded.commit === e.treeCommit ? loaded.tree : undefined;
          return json(res, 200, { event: e, teaching: teachingFor(e, { spec: architecture.spec, runtime: architecture.runtime, ...(tree ? { tree } : {}) }) });
        }
        break;
      }
      case 'POST runs': {
        if (seg.length !== 5 || seg[2] !== 'gates') break;
        const run = await knownRun(seg[1]!);
        const result = await room.answer(person, { run, stage: seg[3]!, gate: seg[4]!, answer: str(body!.answer), reason: str(body!.reason), openedAt: str(body!.openedAt) });
        if (!result.ok && result.reason === 'refused' && result.message === REFUSALS.signIn) throw new Refused(401, REFUSALS.signIn);
        // Already answered is not an error (F21); a refusal or a gate that is not open is, as a room refusal is.
        return json(res, result.ok || result.reason === 'already-answered' ? 200 : 409, result);
      }
      case 'GET cost': {
        if (seg.length !== 1) break;
        const run = q('run');
        if (run !== null) await knownRun(run);
        return json(res, 200, costMeter((await ledger.load()).state, limits, run ?? undefined, new Date(now())));
      }
      case 'GET factory': {
        if (seg.length === 1) {
          return json(res, 200, Object.keys(trees).sort().map((name) => {
            const t = trees[name]!;
            return {
              name,
              commit: t.commit,
              check: { ok: t.check.ok, findings: [...t.check.findings] },
              files: treeData.get(name)!.files.map((f) => ({ path: f.path, kind: f.kind })),
              automations: automationsByMode(t.tree),
              // A script in the snapshot is named by its repo path; one outside the repository by its file name alone,
              // marked outside, so no absolute path or directory of this machine reaches the browser (Q8).
              scripts: Object.keys(opts.scripts)
                .sort()
                .filter((key) => key.startsWith(`${name}/`))
                .flatMap((key) => {
                  const file = opts.scripts[key]!;
                  if (sources.has(file)) return [{ key, file }];
                  return path.isAbsolute(file) ? [{ key, file: path.basename(file), outside: true }] : [];
                }),
            };
          }));
        }
        const name = seg[1]!;
        const t = own(trees, name);
        const data = t ? treeData.get(name) : undefined;
        if (!t || !data || seg.length !== 3) throw new Refused(404, SERVER_REFUSALS.noTree);
        if (seg[2] === 'file') {
          const file = data.files.find((f) => f.path === q('path'));
          if (!file) throw new Refused(404, SERVER_REFUSALS.noFile);
          const annotations = annotate(file, architecture.spec);
          // A Markdown file's reading (`read=1`): its front matter as data and its body as a syntax tree, which the app
          // renders through its fixed tag table. A front matter that does not parse leaves the whole text as the body.
          // It is parsed once per file, without source positions; a file too large to show is never parsed.
          if (q('read') === '1' && file.path.endsWith('.md') && !file.tooLarge) {
            const readings = (data.readings ??= new Map());
            let reading = readings.get(file.path);
            if (!reading) {
              let doc: { meta: unknown; body: string };
              try {
                doc = parseFrontmatter(file.text, file.path);
              } catch {
                doc = { meta: {}, body: file.text };
              }
              reading = { meta: doc.meta, body: withoutPositions(fromMarkdown(doc.body)) };
              readings.set(file.path, reading);
            }
            return json(res, 200, { file, annotations, ...reading });
          }
          return json(res, 200, { file, annotations });
        }
        if (seg[2] === 'history') return json(res, 200, (data.history ??= treeHistory(t.dir)));
        if (seg[2] === 'walkthrough') return json(res, 200, (data.walk ??= walkthrough(t.tree, data.files)));
        break;
      }
      case 'GET architecture':
        if (seg.length !== 1) break;
        architectureJson ??= JSON.stringify({ ...architecture, testLines });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(architectureJson) });
        res.end(architectureJson);
        return;
      case 'GET guide': {
        if (seg.length !== 1) break;
        const run = q('run');
        const events = run === null ? [] : await reader.events(await knownRun(run));
        return json(res, 200, guideFor(events, loadedBuild));
      }
      case 'GET versions':
        if (seg.length !== 1) break;
        return json(res, 200, versions);
      case 'GET revision':
        if (seg.length !== 1) break;
        return json(res, 200, revision.check());
      case 'GET source': {
        if (seg.length !== 1) break;
        const file = q('file') ?? '';
        const text = sources.has(file) ? sources.text(file) : null;
        if (text === null) throw new Refused(404, SERVER_REFUSALS.noFile);
        if (q('read') === '1' && file.endsWith('.md')) return json(res, 200, fromMarkdown(text));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
        res.end(text);
        return;
      }
      case 'GET code': {
        if (seg.length !== 1) break;
        const detail = await codeIndex(q('file') ?? '');
        if (!detail) throw new Refused(404, SERVER_REFUSALS.code);
        return json(res, 200, detail);
      }
      case 'GET live':
        if (seg.length !== 1) break;
        throw new Refused(426, SERVER_REFUSALS.live);
    }
    throw new Refused(404, SERVER_REFUSALS.notFound);
  }

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof Refused) {
        // A refusal sent before the body was read closes the connection rather than read what is left of it.
        if (!req.complete) res.setHeader('Connection', 'close');
        return json(res, e.status, { error: e.message });
      }
      console.warn(`the surface could not answer a request (${(e as Error)?.name ?? typeof e})`);
      json(res, 500, { error: SERVER_REFUSALS.failed });
    });
  });

  // ---- the WebSocket ---------------------------------------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const refuseUpgrade = (socket: import('node:stream').Duplex, status: number, text: string): void => {
    socket.once('finish', () => socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    void (async () => {
      if (req.headers.host !== pub.host) return refuseUpgrade(socket, 403, 'Forbidden');
      if (new URL(req.url ?? '/', origin).pathname !== '/api/live') return refuseUpgrade(socket, 404, 'Not Found');
      if (req.headers.origin !== origin) return refuseUpgrade(socket, 403, 'Forbidden');
      const signedIn = await sessionOf(auth, cookieValues(req.headers.cookie, cookieName)).catch(() => null);
      if (!signedIn) return refuseUpgrade(socket, 401, 'Unauthorized');
      const { session, person } = signedIn;
      wss.handleUpgrade(req, socket, head, (ws) => {
        const client: Client = { ws, personId: person.id, session, failures: 0 };
        clients.add(client);
        ws.on('close', () => clients.delete(client));
        ws.on('error', () => clients.delete(client));
        // The socket only listens: anything a browser sends on it is ignored.
        ws.on('message', () => undefined);
      });
    })().catch(() => refuseUpgrade(socket, 500, 'Internal Server Error'));
  });

  // Priming keeps old events off the sockets; the room's foreman posts are caught up from the files instead.
  server.on('listening', () => {
    tailer.start();
    queue(catchUp, 'catching up the foreman posts');
  });

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      clearInterval(revalidate);
      clearInterval(revisionTimer);
      await tailer.stop();
      // One last read, so events written since the last poll still get their posts; the next start catches up the rest.
      await tailer.tick();
      offTail();
      offNotice();
      offLoaded();
      await pending.catch(() => undefined);
      offRoom();
      for (const c of clients) c.ws.close(1001, 'The server is stopping.');
      clients.clear();
      await new Promise<void>((r) => wss.close(() => r()));
      for (const ws of wss.clients) ws.terminate();
      await codeIndex.close();
      await new Promise<void>((r) => {
        if (!server.listening) return r();
        server.close(() => r());
        server.closeAllConnections();
      });
    })();
    return closing;
  }

  return { server, close };
}
