// `gf smoke`: one run of a published tree on a deployed stack, from the deploy machine. It starts the run with
// `POST /runs` (tried again up to 3 times on a timeout or a 5xx, with the same idempotency key; or, with `--run`,
// follows one already started; with `--no-follow`, only starts it), then every 5 seconds for up to 15 minutes reads the
// run's new events (printing each kind) and `GET /runs/{run}`, answering each open gate with `--answer` when given. Every request is SigV4-signed with the
// default credential chain (or `--profile`). Exit 0 completed, 1 stopped (or the API refused the run), 2 a usage
// error, 3 no end within 15 minutes. `--conformance` instead compares `GET /conformance` with this checkout.
// Nothing secret is printed: no credential, signature or header, only kinds, ids, statuses and the API's error rules.
// @anchor support: gf smoke, a signed smoke run and conformance check against a deployed stack
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { regionOfApi, signedFetch } from '@glass-factory/aws/sigv4';
import type { CredentialsProvider, Fetch } from '@glass-factory/aws/sigv4';
import { parse } from 'yaml';
import { deviationStatuses } from '../conformance/deviations.ts';

/** How often the run is read. */
export const POLL_MS = 5_000;
/** How long the smoke waits for the run to end. */
export const TIMEOUT_MS = 15 * 60_000;
/** How long one request may take, so a hung request cannot stretch `TIMEOUT_MS`. */
export const REQUEST_MS = 30_000;
/**
 * How often `POST /runs` is tried again after a timeout, a network error or a 5xx, with the same `Idempotency-Key`:
 * the entry's run id derives from the key (UUIDv5, D-29), so a retry answers the same run or 409 `run.duplicate`.
 */
export const POST_RETRIES = 3;
/** The pause before each retry of `POST /runs`, times the retry's number. */
export const RETRY_MS = 2_000;

export const EXIT_COMPLETED = 0;
export const EXIT_STOPPED = 1;
export const EXIT_USAGE = 2;
export const EXIT_TIMEOUT = 3;

/** What `--conformance` compares the deployment with. */
export interface LocalConformance {
  specCommit: string;
  runtimeCommit: string;
  /** The approved DEVIATIONS.md ids. */
  deviations: string[];
}

export interface SmokeDeps {
  /** The transport, unsigned: the smoke signs every request before it. */
  fetch: Fetch;
  /** The credentials to sign with: the default chain, or one profile of it. */
  credentials: (profile?: string) => CredentialsProvider;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  out: (line: string) => void;
  /** Usage and failures (default: `out`). */
  err?: (line: string) => void;
  /** For the region when neither `--region` nor the API host names one. */
  env: Record<string, string | undefined>;
  /** This checkout's conformance (default: read from the repo). */
  local?: () => LocalConformance;
}

const USAGE = [
  'usage: gf smoke --api <url> --tree <name> [--answer <output> | --no-follow] [--entry <provider/event>] [--field <key=value>...] [--text <text> | --text-file <file>] [--profile <name>] [--region <region>]',
  '       gf smoke --api <url> --run <run id> [--answer <output>] [--profile <name>] [--region <region>]',
  '       gf smoke --api <url> --conformance [--profile <name>] [--region <region>]',
].join('\n');

const TREE_NAME = /^[A-Za-z0-9._-]+$/;
/** A run id the API takes (runs-api `isRunId`). */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const DEFAULT_TEXT = 'Reply with the word ok.';

type Reply = { status: number; body: Record<string, unknown> | null };
type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `<status> <rule>: <message>` of an API answer: only the error fields, never the whole body. */
function describe(r: Reply): string {
  const rule = typeof r.body?.error === 'string' ? ` ${r.body.error}` : '';
  const text = typeof r.body?.message === 'string' ? `: ${r.body.message}` : '';
  return `${r.status}${rule}${text}`;
}

/** Runs `gf smoke` with `args`; resolves to the exit code. */
export async function runSmoke(args: string[], deps: SmokeDeps): Promise<number> {
  const err = deps.err ?? deps.out;
  const usage = (why: string): number => {
    err(`gf smoke: ${why}`);
    err(USAGE);
    return EXIT_USAGE;
  };
  let values: {
    api?: string; tree?: string; run?: string; answer?: string; entry?: string; field?: string[]; text?: string; 'text-file'?: string; profile?: string; region?: string;
    conformance?: boolean; 'no-follow'?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        api: { type: 'string' }, tree: { type: 'string' }, run: { type: 'string' }, answer: { type: 'string' }, 'text-file': { type: 'string' }, entry: { type: 'string' }, field: { type: 'string', multiple: true },
        text: { type: 'string' }, profile: { type: 'string' }, region: { type: 'string' }, conformance: { type: 'boolean' }, 'no-follow': { type: 'boolean' },
      },
    }));
  } catch (e) {
    return usage(message(e));
  }
  if (values.api === undefined) return usage('--api is required');
  let api: URL;
  try {
    api = new URL(values.api.endsWith('/') ? values.api : `${values.api}/`);
  } catch {
    return usage(`--api is not a URL: ${values.api}`);
  }
  if (api.protocol !== 'https:') return usage('--api must be an https URL (the ApiUrl output of the api stack)');
  const region = values.region ?? regionOfApi(api.href) ?? deps.env.AWS_REGION ?? deps.env.AWS_DEFAULT_REGION;
  if (region === undefined || region === '') return usage('no region: pass --region, or use the API\'s execute-api URL');
  if (!REGION.test(region)) return usage(`--region is not a region: ${region}`);

  const signed = signedFetch({ region, credentials: deps.credentials(values.profile), transport: deps.fetch });
  const call: Call = async (method, path, body, headers = {}) => {
    const url = new URL(path.replace(/^\//, ''), api).href;
    const signal = AbortSignal.timeout(REQUEST_MS);
    const init = body === undefined
      ? { method, headers, signal }
      : { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal };
    const res = await signed(url, init);
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON (a proxy's page): the status says enough.
    }
    return { status: res.status, body: isObj(json) ? json : null };
  };

  if (values.conformance) {
    if (values.tree !== undefined || values.run !== undefined || values.answer !== undefined) return usage('--conformance takes no --tree, --run or --answer');
    return conformance(call, deps.local ?? localConformance, deps.out, err);
  }

  if (values['no-follow'] && (values.run !== undefined || values.answer !== undefined)) return usage('--no-follow only starts a run: it takes no --run or --answer');
  if (values.run !== undefined) {
    if (values.tree !== undefined || values.entry !== undefined || values.field !== undefined || values.text !== undefined || values['text-file'] !== undefined) {
      return usage('--run follows a run already started: it takes no --tree, --entry, --field or text');
    }
    if (!RUN_ID.test(values.run)) return usage(`--run is not a run id: ${values.run}`);
    return follow(call, values.run, values.answer, deps, err);
  }
  if (values.tree === undefined) return usage('--tree (or --run) is required');
  if (!TREE_NAME.test(values.tree) || values.tree === '.' || values.tree === '..') return usage(`--tree is a published tree's name, not a path: ${values.tree}`);
  const [provider, event, ...rest] = (values.entry ?? 'chat/command').split('/');
  if (!provider || !event || rest.length > 0) return usage(`--entry is <provider>/<event>: ${values.entry}`);
  const fields: Record<string, string> = {};
  for (const f of values.field ?? ['command=ask']) {
    const eq = f.indexOf('=');
    if (eq < 1) return usage(`--field is <key>=<value>: ${f}`);
    fields[f.slice(0, eq)] = f.slice(eq + 1);
  }
  if (values.text !== undefined && values['text-file'] !== undefined) return usage('give --text or --text-file, not both');
  let text = values.text ?? DEFAULT_TEXT;
  if (values['text-file'] !== undefined) {
    try {
      text = readFileSync(values['text-file'], 'utf8');
    } catch (e) {
      return usage(`cannot read --text-file: ${message(e)}`);
    }
  }
  const entry = { provider, event, fields, text };
  return smokeRun(call, { tree: values.tree, entry, answer: values.answer, follow: !values['no-follow'] }, deps, err);
}

async function smokeRun(call: Call, o: { tree: string; entry: Record<string, unknown>; answer: string | undefined; follow: boolean }, deps: SmokeDeps, err: (l: string) => void): Promise<number> {
  // One key for every try, so a retry cannot start a second run.
  const key = `smoke-${randomUUID()}`;
  let started: Reply | null = null;
  let failure = '';
  for (let attempt = 0; attempt <= POST_RETRIES; attempt++) {
    if (attempt > 0) {
      deps.out(`POST /runs: ${failure} (trying again with the same idempotency key)`);
      await deps.sleep(RETRY_MS * attempt);
    }
    try {
      started = await call('POST', '/runs', { tree: o.tree, entry: o.entry }, { 'idempotency-key': key });
    } catch (e) {
      started = null;
      failure = `failed: ${message(e)}`;
      continue;
    }
    if (started.status < 500) break;
    failure = `answered ${describe(started)}`;
  }
  if (started === null || started.status >= 500) {
    err(`gf smoke: POST /runs ${failure}`);
    return EXIT_STOPPED;
  }
  const run = started.body?.run;
  // 409 run.duplicate: an earlier try started the run (or it has ended since), so that run is this smoke's.
  const again = started.status === 409 && started.body?.error === 'run.duplicate';
  if (!(again || started.status === 202) || typeof run !== 'string') {
    err(again
      ? `gf smoke: POST /runs answered ${describe(started)}, with no run id: an earlier try may have started the run; find it with GET /runs`
      : `gf smoke: POST /runs answered ${describe(started)}`);
    return EXIT_STOPPED;
  }
  deps.out(`started run ${run} (tree ${o.tree})`);
  if (again) deps.out(`run ${run} was already started by an earlier try of this request (409 run.duplicate)`);
  const others = Array.isArray(started.body?.runs) ? started.body.runs.filter((r) => r !== run) : [];
  if (others.length > 0) deps.out(`also started (not followed): ${others.join(', ')}`);
  if (!o.follow) {
    deps.out(`run ${run}: started; follow it with gf smoke --api <url> --run ${run}`);
    return EXIT_COMPLETED;
  }
  return follow(call, run, o.answer, deps, err);
}

/** Polls `run` until it ends or `TIMEOUT_MS` passes, printing new event kinds and answering open gates with `answer`. */
async function follow(call: Call, run: string, answer: string | undefined, deps: SmokeDeps, err: (l: string) => void): Promise<number> {
  const out = deps.out;
  const runPath = `/runs/${encodeURIComponent(run)}`;
  const begun = deps.now();
  let after = 0;
  let lastKind: string | null = null;
  let status: string | null = null;
  let lastTransient = '';
  const answered = new Set<string>();
  const noted = new Set<string>();
  let startNoted = false;

  /** A failure worth another try (5xx, throttling, the network); anything else ends the smoke. */
  const transient = (what: string): void => {
    if (what !== lastTransient) out(`poll: ${what} (trying again)`);
    lastTransient = what;
  };

  /** Prints the events after `after`, page by page. False when the API refused the read for good. */
  const readEvents = async (): Promise<boolean> => {
    for (;;) {
      let r: Reply;
      try {
        r = await call('GET', `${runPath}/events?after=${after}`);
      } catch (e) {
        transient(`GET ${runPath}/events failed: ${message(e)}`);
        return true;
      }
      if (r.status === 404 && r.body?.error === 'run.unknown') return true;
      if (r.status >= 500 || r.status === 429) {
        transient(`GET ${runPath}/events answered ${describe(r)}`);
        return true;
      }
      if (r.status !== 200) {
        err(`gf smoke: GET ${runPath}/events answered ${describe(r)}`);
        return false;
      }
      const events = Array.isArray(r.body?.events) ? r.body.events : [];
      const from = after;
      for (const e of events) {
        if (!isObj(e) || typeof e.seq !== 'number' || e.seq <= after) continue;
        const kind = typeof e.kind === 'string' ? e.kind : '?';
        out(`event ${e.seq} ${kind}`);
        after = e.seq;
        lastKind = kind;
      }
      // Go on from `next` at least, and stop when a page moved nothing, so a malformed page cannot spin.
      if (typeof r.body?.next === 'number') after = Math.max(after, r.body.next);
      if (typeof r.body?.next !== 'number' || events.length === 0 || after === from) return true;
    }
  };

  for (;;) {
    if (!(await readEvents())) return EXIT_STOPPED;
    let r: Reply | null = null;
    try {
      r = await call('GET', runPath);
    } catch (e) {
      transient(`GET ${runPath} failed: ${message(e)}`);
    }
    if (r !== null && r.status === 200 && r.body !== null) {
      status = typeof r.body.status === 'string' ? r.body.status : null;
      if (!startNoted && typeof r.body.startedAt === 'string') {
        // The scans of a run's logs start here (sandbox check ET-6).
        out(`run ${run}: started at ${r.body.startedAt}`);
        startNoted = true;
      }
      if (status === 'completed' || status === 'stopped') {
        if (!(await readEvents())) return EXIT_STOPPED;
        const reason = typeof r.body.stopReason === 'string' ? ` (${r.body.stopReason})` : '';
        out(`run ${run}: ${status}${status === 'stopped' ? reason : ''}`);
        return status === 'completed' ? EXIT_COMPLETED : EXIT_STOPPED;
      }
      if (status === 'waiting') {
        const gates = Array.isArray(r.body.gates) ? r.body.gates.filter((g) => isObj(g) && g.status === 'open' && typeof g.stage === 'string' && typeof g.gate === 'string') : [];
        for (const g of gates as Array<{ stage: string; gate: string; openedAt?: unknown }>) {
          const key = `${g.stage}/${g.gate}@${typeof g.openedAt === 'string' ? g.openedAt : ''}`;
          if (answer === undefined) {
            if (!noted.has(key)) out(`run ${run}: waiting at gate ${g.stage}/${g.gate}; answer it, or run the smoke with --answer <output>`);
            noted.add(key);
            continue;
          }
          if (answered.has(key)) continue;
          let a: Reply;
          try {
            a = await call('POST', `${runPath}/gates/${encodeURIComponent(g.stage)}/${encodeURIComponent(g.gate)}`, { answer, reason: 'gf smoke' });
          } catch (e) {
            transient(`answering ${g.stage}/${g.gate} failed: ${message(e)}`);
            continue;
          }
          if (a.status === 202) {
            answered.add(key);
            out(`answered ${g.stage}/${g.gate}: ${answer}`);
          } else if (a.status === 409 || a.status >= 500) {
            // The gate closed meanwhile, or the answer could not be sent yet: read the run again.
            transient(`answering ${g.stage}/${g.gate} answered ${describe(a)}`);
          } else {
            err(`gf smoke: answering ${g.stage}/${g.gate} answered ${describe(a)}`);
            return EXIT_STOPPED;
          }
        }
      }
    } else if (r !== null && !(r.status === 404 && r.body?.error === 'run.unknown')) {
      // 404 run.unknown: the driver has not stored the run yet.
      if (r.status >= 500 || r.status === 429) transient(`GET ${runPath} answered ${describe(r)}`);
      else {
        err(`gf smoke: GET ${runPath} answered ${describe(r)}`);
        return EXIT_STOPPED;
      }
    }
    if (deps.now() - begun >= TIMEOUT_MS) {
      out(`run ${run}: no end after ${TIMEOUT_MS / 60_000} minutes (status ${status ?? 'not stored yet'}); last event: ${lastKind ?? 'none'}`);
      return EXIT_TIMEOUT;
    }
    await deps.sleep(POLL_MS);
  }
}

async function conformance(call: Call, local: () => LocalConformance, out: (l: string) => void, err: (l: string) => void): Promise<number> {
  let r: Reply;
  try {
    r = await call('GET', '/conformance');
  } catch (e) {
    err(`gf smoke: GET /conformance failed: ${message(e)}`);
    return EXIT_STOPPED;
  }
  const b = r.body;
  if (r.status !== 200 || b === null || !Array.isArray(b.deviations)) {
    err(`gf smoke: GET /conformance answered ${describe(r)}`);
    return EXIT_STOPPED;
  }
  const here = local();
  const deployed = new Set(b.deviations.filter((d): d is string => typeof d === 'string'));
  const mine = new Set(here.deviations);
  const onlyDeployed = [...deployed].filter((d) => !mine.has(d)).sort();
  const onlyHere = [...mine].filter((d) => !deployed.has(d)).sort();
  let ok = true;
  if (b.specCommit !== here.specCommit) {
    ok = false;
    out(`spec commit differs: deployed ${String(b.specCommit)}, here ${here.specCommit}`);
  }
  if (onlyDeployed.length > 0 || onlyHere.length > 0) {
    ok = false;
    out(`approved deviations differ: only deployed: ${onlyDeployed.join(' ') || '-'}; only here: ${onlyHere.join(' ') || '-'}`);
  }
  if (b.runtimeCommit !== here.runtimeCommit) {
    // Not a failure: a commit after the deploy (docs, say) moves HEAD. The deviations and the spec pin decide.
    out(`note: runtime commit deployed ${String(b.runtimeCommit)}, here ${here.runtimeCommit}`);
  }
  if (!ok) return EXIT_STOPPED;
  out(`conformance matches: ${deployed.size} approved deviations, spec ${here.specCommit}`);
  return EXIT_COMPLETED;
}

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** This checkout's spec pin, git HEAD and approved deviations, as `GET /conformance` is built at synth. */
export function localConformance(): LocalConformance {
  const pin: unknown = parse(readFileSync(`${ROOT}vendor/open-factory-spec/PINNED.yaml`, 'utf8'));
  const specCommit = isObj(pin) && typeof pin.commit === 'string' ? pin.commit : 'unknown';
  let runtimeCommit = 'unknown';
  try {
    runtimeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  } catch {
    // Not a git checkout.
  }
  const deviations = [...deviationStatuses()].filter(([, s]) => s === 'approved').map(([id]) => id).sort();
  return { specCommit, runtimeCommit, deviations };
}
