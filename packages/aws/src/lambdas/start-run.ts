// Starting runs from an entry, shared by the entry Lambda (`POST /runs`) and the webhook and schedule Lambdas: match the
// entry against the tree at its published commit, refuse a tree whose cloudProviders this deployment cannot serve (L-3)
// and a run that needs a runtime this deployment lacks (Review Focus 5), and start one carrier execution per matched
// automation, named after its run id. The driver creates the run state when its `driver.start` op runs (the first save
// is version 1), so `GET /runs/{run}` answers 404 until then. This module has no handler: importing it builds nothing.
// @anchor deviation L-3: starts carrier executions for an entry: published tree, cloud providers and runtime checks, match and idempotent run ids
import { createHash, randomUUID } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { explainMatch, matchEntry, sessionSpecFor } from '@glass-factory/runtime';
import type { Entry, Match } from '@glass-factory/runtime';
import type { Tree } from '@glass-factory/tree';
import { parseDeployed } from '../deployed.ts';
import type { Deployed } from '../deployed.ts';
import { parseRuntimeMap, runtimeKey } from '../runtime-key.ts';
import { cloudProviderRefusals, runRefusalRule } from '../sts.ts';
import { consoleLog, isObj, need, note, Refusal, s3TreeLoader } from './common.ts';
import type { Env, Log, TreeLoader } from './common.ts';

/** The namespace of run ids derived from an idempotency key (UUIDv5). Fixed: changing it changes every derived id. */
export const RUN_ID_NAMESPACE = 'a9d91721-b29a-4f24-8a55-990d6f909d0d';

/** A UUIDv5 (RFC 9562 §5.5): SHA-1 of the namespace's 16 bytes and the name's UTF-8, with version 5 and the RFC variant. */
export function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  if (ns.length !== 16) throw new Error(`uuid: "${namespace}" is not a UUID`);
  const h = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** An idempotency key: 1 to 200 visible ASCII characters. */
const KEY = /^[\x21-\x7e]{1,200}$/;
export const isIdempotencyKey = (k: string): boolean => KEY.test(k);

/** Step Functions takes an execution input of at most 256 KiB; an entry whose start input is larger is refused first. */
export const MAX_START_INPUT = 250 * 1024;

export interface EntryDeps {
  /** The deployment prefix: the published commit of a tree is SSM `/<prefix>/trees/<tree>/commit`. */
  prefix: string;
  ssm: SSMClient;
  sfn: SFNClient;
  /** The carrier state machine. */
  stateMachineArn: string;
  /**
   * The deployed runtime map (the driver's `GF_RUNTIME_MAP`): runtime key to runtime ARN; or how to read it (from its
   * SSM parameter, once per container: `ssmRuntimeMap`).
   */
  runtimes: Record<string, string> | RuntimeMapReader;
  /**
   * What the deployment provisions (`/<prefix>/deployed`), or how to read it (`ssmDeployed`): a tree model it lacks is
   * refused as `run.infra-stale` (M-2). Absent: no such check (the driver still refuses the model, I-3).
   */
  deployed?: Deployed | DeployedReader;
  trees: TreeLoader;
  /** Default: a random UUID. */
  newId?: () => string;
  log?: Log;
}

/** A parameter read lazily; `fresh` skips what is kept (the read before a `run.infra-stale` refusal). */
export type ParameterReader<T> = (opts?: { fresh?: boolean }) => Promise<T>;
export type RuntimeMapReader = ParameterReader<Record<string, string>>;
export type DeployedReader = ParameterReader<Deployed>;

/** How long an entry container keeps the runtime map it read (I-6). */
export const RUNTIME_MAP_TTL_MS = 60_000;

/** The deps' deployed list (`fresh`: read again, not the one kept); the deps must have one. */
export async function deployedOf(deps: Pick<EntryDeps, 'deployed'>, opts: { fresh?: boolean } = {}): Promise<Deployed> {
  const d = deps.deployed!;
  return typeof d === 'function' ? d(opts) : d;
}

/** Every logical model a run of these matches may use, with a worker that uses it: each worker's own, and under each automation. */
function modelsOf(tree: Tree, matches: Match[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const w of Object.keys(tree.workers).sort()) {
    for (const a of [undefined, ...matches.map((m) => m.automation)]) {
      const m = sessionSpecFor(tree, w, a).harness.model;
      if (m !== '' && !out.has(m)) out.set(m, w);
    }
  }
  return out;
}

/** The deps' runtime map, read when it is read lazily (`fresh`: read again, not the one kept). */
export async function runtimeMapOf(deps: Pick<EntryDeps, 'runtimes'>, opts: { fresh?: boolean } = {}): Promise<Record<string, string>> {
  return typeof deps.runtimes === 'function' ? deps.runtimes(opts) : deps.runtimes;
}

/**
 * The runtime map in SSM parameter `name` (the agents stack writes `/<prefix>/runtime-map`): read at once (at cold start,
 * when the deps are built) and kept for `RUNTIME_MAP_TTL_MS`, then read again; `{ fresh: true }` reads it again at once.
 * A redeploy recycles no warm entry container, so without this a warm one kept the old map for its life (I-6). A read
 * that failed is made again by the next call: a missing parameter is `config.runtime-map`, a malformed map
 * `config.bad-runtime-map`, any other error is passed on.
 */
export function ssmRuntimeMap(ssm: SSMClient, name: string, opts: { clock?: () => number } = {}): RuntimeMapReader {
  return ssmParameter(ssm, name, parseRuntimeMap, 'config.runtime-map: the runtime map parameter', opts);
}

/** The deployed list in SSM parameter `name` (`/<prefix>/deployed`), read and kept as `ssmRuntimeMap` keeps the map. */
export function ssmDeployed(ssm: SSMClient, name: string, opts: { clock?: () => number } = {}): DeployedReader {
  return ssmParameter(ssm, name, parseDeployed, 'config.deployed: the deployed list parameter', opts);
}

function ssmParameter<T>(ssm: SSMClient, name: string, parse: (text: string) => T, missing: string, opts: { clock?: () => number }): ParameterReader<T> {
  const clock = opts.clock ?? Date.now;
  const read = async (): Promise<T> => {
    let value: string | undefined;
    try {
      value = (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name !== 'ParameterNotFound') throw e;
    }
    if (value === undefined || value === '') throw new Error(`${missing} ${name} is missing or empty; deploy the agents stack first`);
    return parse(value);
  };
  let at = 0;
  const start = () => {
    at = clock();
    const p = read();
    // Read now; a failure is met (and the read retried) by the call that awaits it.
    p.catch(() => undefined);
    return p;
  };
  let kept: Promise<T> | null = start();
  return async (o = {}) => {
    if (o.fresh === true || clock() - at >= RUNTIME_MAP_TTL_MS) kept = null;
    kept ??= start();
    const p = kept;
    try {
      return await p;
    } catch (e) {
      if (kept === p) kept = null;
      throw e;
    }
  };
}

/** What a start answers: the run (the first, when several automations matched) and every run it started. */
export interface Started {
  run: string;
  status: 'running';
  runs: string[];
}

/** An entry refused before any run started: `status` is the HTTP status, `rule` the error. */
export class EntryRefused extends Refusal {
  constructor(status: number, rule: string, message: string, extra: Record<string, unknown> = {}) {
    super(status, rule, message, extra);
    this.name = 'EntryRefused';
  }
}

/** A tree name is one plain path segment (it names an SSM parameter and a snapshot prefix). */
const TREE_NAME = /^[A-Za-z0-9._-]+$/;
export const isTreeName = (s: string): boolean => TREE_NAME.test(s) && s !== '.' && s !== '..';

const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const person = (v: unknown): v is { id: string; name: string } => isObj(v) && typeof v.id === 'string' && typeof v.name === 'string';

const bad = (message: string) => new EntryRefused(400, 'request.bad-body', message);

/** The entry as `matchEntry` takes it, with nothing else carried along. */
export function parseEntry(v: unknown): Entry {
  if (!isObj(v)) throw bad('"entry" must be an object');
  const { provider, event, fields, schedule, text, requester, excerpt } = v;
  if (typeof provider !== 'string' || provider === '' || typeof event !== 'string' || event === '') throw bad('"entry" needs "provider" and "event" as non-empty strings');
  if (!isObj(fields) || Object.values(fields).some((x) => typeof x !== 'string')) throw bad('"entry.fields" must be an object of strings');
  const out: Entry = { provider, event, fields: { ...(fields as Record<string, string>) } };
  if (schedule !== undefined) {
    if (typeof schedule !== 'string') throw bad('"entry.schedule" must be a string');
    out.schedule = schedule;
  }
  if (text !== undefined) {
    if (typeof text !== 'string') throw bad('"entry.text" must be a string');
    out.text = text;
  }
  if (requester !== undefined) {
    if (!person(requester)) throw bad('"entry.requester" must be { id, name }');
    out.requester = { id: requester.id, name: requester.name };
  }
  if (excerpt !== undefined) {
    if (!strs(excerpt)) throw bad('"entry.excerpt" must be a list of strings');
    out.excerpt = [...excerpt];
  }
  return out;
}

/**
 * The runtimes a run of `match` needs that `runtimes` lacks, one line each. The engine gives the run's driving worker
 * (a worker-targeted automation's worker) the settings the automation resolves, and every other worker its own
 * (`sessionSpecFor`); any worker may get a session as the run goes, so each is checked now, not mid-run.
 */
function missingRuntimes(tree: Tree, match: Match, runtimes: Record<string, string>): string[] {
  const driving = match.target.kind === 'worker' ? match.target.worker : null;
  const out: string[] = [];
  for (const worker of Object.keys(tree.workers).sort()) {
    const spec = sessionSpecFor(tree, worker, worker === driving ? match.automation : undefined);
    const key = runtimeKey(tree.name, spec.runner, spec.networkPolicy);
    if (!Object.hasOwn(runtimes, key)) {
      out.push(`worker "${worker}" needs runtime "${key}" (runner "${spec.runner ?? 'default'}")`);
    }
  }
  return out;
}

async function publishedCommit(deps: EntryDeps, tree: string): Promise<string> {
  const name = `/${deps.prefix}/trees/${tree}/commit`;
  try {
    const res = await deps.ssm.send(new GetParameterCommand({ Name: name }));
    const v = res.Parameter?.Value;
    if (v === undefined || v === '') throw new EntryRefused(404, 'tree.unpublished', `tree "${tree}" has no published commit (${name} is empty)`);
    return v;
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name === 'ParameterNotFound') {
      throw new EntryRefused(404, 'tree.unpublished', `tree "${tree}" is not published in this deployment (no ${name})`);
    }
    throw e;
  }
}

/** A tree as published: the commit SSM names for it, and the tree loaded at that commit. */
export interface PublishedTree {
  commit: string;
  tree: Tree;
}

/**
 * The tree `tree` at its published commit (SSM `/<prefix>/trees/<tree>/commit`): 400 for a name that is not one plain
 * segment, 404 `tree.unpublished` when the deployment has none. A caller that must read the tree before starting (the
 * webhook) passes the result to `startRunFromEntry` as `pinned`, so the start uses the very same commit.
 */
export async function loadPublishedTree(deps: EntryDeps, tree: string): Promise<PublishedTree> {
  if (!isTreeName(tree)) throw bad(`"${tree}" is not a tree name`);
  const commit = await publishedCommit(deps, tree);
  return { commit, tree: await deps.trees(tree, commit) };
}

/** Options of a start. */
export interface StartOptions {
  /**
   * The caller's idempotency key (an `Idempotency-Key` header, a body `requestId`, a webhook delivery id). With one,
   * each run id is `uuidV5("<key>\n<tree>/<automation>", RUN_ID_NAMESPACE)`, so a retried request names the same
   * executions: Step Functions (Standard) answers a start with the same name and input, while that execution is open,
   * as the start it already made.
   */
  idempotencyKey?: string;
  /** The tree as already loaded at its published commit (`loadPublishedTree`): not read again. */
  pinned?: PublishedTree;
  /** Start only this automation's run, even when the entry matches others too (a schedule names its automation). */
  only?: string;
}

const nameOf = (e: unknown): string => {
  const n = (e as { name?: unknown } | null)?.name;
  return typeof n === 'string' ? n : 'Error';
};

/**
 * Starts the runs of an entry: reads the tree's published commit, loads the tree there and matches the entry (with
 * `requester`, when given, as its requester). Refuses, with `EntryRefused` and before starting anything: a tree name
 * that is not one segment or a bad idempotency key (400), a tree never published (404 `tree.unpublished`), a tree
 * whose `cloudProviders` the deployment cannot serve (422 `run.cloud-provider-unsupported` naming L-3, or
 * `cloudProviders.aws-role-arn` for a roleArn that is not an IAM role ARN), no
 * matching automation (422 `entry.no-match`, with `explainMatch` as `explain` and in the message), a run needing a
 * runtime the deployment lacks (409 `run.infra-stale`, naming each worker, runner and runtime key), and a start input
 * over `MAX_START_INPUT` (413 `request.too-large`). Then starts one carrier execution per match, named after its run
 * id, with the `driver.start` payload as its input, and resolves to `Started`.
 *
 * Every match is tried. A start Step Functions refuses as `ExecutionAlreadyExists` (the key was used for another
 * request, or its run already ended) is 409 `run.duplicate` with that `run` and all `runs`; any other failed start is
 * 502 `run.start-failed` with the `runs` that did start and `failed: [{ automation, error }]` (never a bare 500).
 */
export async function startRunFromEntry(
  deps: EntryDeps,
  tree: string,
  entry: Entry,
  requester?: { id: string; name: string },
  opts: StartOptions = {},
): Promise<Started> {
  if (!isTreeName(tree)) throw bad(`"${tree}" is not a tree name`);
  const key = opts.idempotencyKey;
  if (key !== undefined && !isIdempotencyKey(key)) {
    throw new EntryRefused(400, 'request.bad-idempotency-key', 'an idempotency key is 1 to 200 visible ASCII characters');
  }
  const e: Entry = requester === undefined ? entry : { ...entry, requester };
  const { commit, tree: t } = opts.pinned ?? (await loadPublishedTree(deps, tree));
  // A tree published after deploy may declare what the deployment cannot serve (gcp, L-3; a roleArn that is no role
  // ARN): refused before it runs.
  const unserved = cloudProviderRefusals(t);
  if (unserved.length > 0) throw new EntryRefused(422, runRefusalRule(unserved[0]!), unserved.map((r) => r.message).join('; '));
  const matches = matchEntry(t, e).filter((m) => opts.only === undefined || m.automation === opts.only);
  if (matches.length === 0) {
    const explain = explainMatch(t, e);
    const lines = explain.map((x) => `${x.automation}: ${x.reason}`).join('\n');
    throw new EntryRefused(422, 'entry.no-match', `no automation of tree "${tree}" matches ${e.provider}/${e.event}:\n${lines}`, { explain });
  }
  const lacking = (map: Record<string, string>) => [...new Set(matches.flatMap((m) => missingRuntimes(t, m, map)))];
  let missing = lacking(await runtimeMapOf(deps));
  // Read the map again before refusing: a redeploy since it was read may have added the runtime (I-6).
  if (missing.length > 0 && typeof deps.runtimes === 'function') missing = lacking(await runtimeMapOf(deps, { fresh: true }));
  if (missing.length > 0) {
    throw new EntryRefused(
      409, 'run.infra-stale',
      `${missing.join('; ')}, which this deployment does not have; redeploy the infrastructure for tree "${tree}"`,
    );
  }
  if (deps.deployed !== undefined) {
    const unprovisioned = (d: Deployed) => [...modelsOf(t, matches)].filter(([m]) => !d.models.includes(m)).map(([m, w]) => `worker "${w}" uses model ${m}`);
    let lack = unprovisioned(await deployedOf(deps));
    if (lack.length > 0 && typeof deps.deployed === 'function') lack = unprovisioned(await deployedOf(deps, { fresh: true }));
    if (lack.length > 0) {
      throw new EntryRefused(
        409, 'run.infra-stale',
        `${lack.join('; ')}, which this deployment does not provision; add it to the deploy config's models and redeploy for tree "${tree}"`,
      );
    }
  }
  const newId = deps.newId ?? randomUUID;
  const starts = matches.map((match) => {
    const run = key === undefined ? newId() : uuidV5(`${key}\n${tree}/${match.automation}`, RUN_ID_NAMESPACE);
    const input = JSON.stringify({ op: 'driver.start', run, tree, treeCommit: commit, match, mode: null, entry: e });
    if (Buffer.byteLength(input) > MAX_START_INPUT) {
      throw new EntryRefused(413, 'request.too-large', `the entry makes a start input over ${MAX_START_INPUT} bytes; send less text or excerpt`);
    }
    return { run, automation: match.automation, input };
  });
  const runs: string[] = [];
  const duplicates: string[] = [];
  const failed: Array<{ automation: string; error: string }> = [];
  for (const s of starts) {
    try {
      await deps.sfn.send(new StartExecutionCommand({ stateMachineArn: deps.stateMachineArn, name: s.run, input: s.input }));
      note(deps.log, { lambda: 'entry', run: s.run, tree, treeCommit: commit, automation: s.automation, started: true });
      runs.push(s.run);
    } catch (err) {
      const error = nameOf(err);
      note(deps.log, { lambda: 'entry', run: s.run, tree, automation: s.automation, started: false, error });
      if (error === 'ExecutionAlreadyExists') duplicates.push(s.run);
      else failed.push({ automation: s.automation, error });
    }
  }
  if (failed.length > 0) {
    throw new EntryRefused(
      502, 'run.start-failed',
      `${failed.map((f) => `automation "${f.automation}" did not start (${f.error})`).join('; ')}; ${runs.length} run(s) did start${key === undefined ? '' : '; retry with the same key to start the rest'}`,
      { runs, failed },
    );
  }
  if (duplicates.length > 0) {
    throw new EntryRefused(
      409, 'run.duplicate',
      `run "${duplicates[0]}" was already started for this idempotency key with another request, or has ended`,
      { run: duplicates[0], runs: starts.map((s) => s.run) },
    );
  }
  return { run: runs[0]!, status: 'running', runs };
}

/**
 * The entry's deps from its environment: `AWS_REGION`, `GF_PREFIX`, `GF_TREES_BUCKET`, `GF_STATE_MACHINE_ARN` and
 * `GF_RUNTIME_MAP_PARAM`, the SSM parameter of the driver's runtime map (R4), read from here, at cold start, and again
 * after 60 seconds or before a `run.infra-stale` refusal (`ssmRuntimeMap`), and `GF_DEPLOYED_PARAM`, the deployed list
 * (`ssmDeployed`), read the same way. Webhook and schedule Lambdas build theirs with it too.
 */
export function entryDepsFromEnv(env: Env): EntryDeps {
  const region = { region: need(env, 'AWS_REGION') };
  const prefix = need(env, 'GF_PREFIX');
  const bucket = need(env, 'GF_TREES_BUCKET');
  const stateMachineArn = need(env, 'GF_STATE_MACHINE_ARN');
  const mapParam = need(env, 'GF_RUNTIME_MAP_PARAM');
  const deployedParam = need(env, 'GF_DEPLOYED_PARAM');
  const ssm = new SSMClient(region);
  return {
    prefix, stateMachineArn, runtimes: ssmRuntimeMap(ssm, mapParam), deployed: ssmDeployed(ssm, deployedParam), ssm, sfn: new SFNClient(region), trees: s3TreeLoader(bucket, new S3Client(region)), log: consoleLog,
  };
}
