// The Claude Agent SDK behind the step protocol: one streaming `query` per live session. A step runs the session until
// its next runtime tool call (the tool's MCP handler waits for the driver's result) or the end of its turn (the next
// `result` message). Own tools run inside Claude Code behind the worker host's hooks (hooks.ts); models are Bedrock
// application inference profiles (env.ts); transcripts outlive the host through the archive (archive.ts). Each model
// call Claude Code answers is reported as a `model.call` event with the step that saw it (D-25).
// @anchor deviation D-22 D-25 D-27 D-28 L-20: the Claude Agent SDK session driver behind the step protocol, with no settings sources, the skills in a plugin per session, the worker role renewed into the gf-worker profile, model-only credentials that restart Claude Code at a turn's start when renewed, the session's files owned by the agent's user, each model call as a model.call event, and a gateway's unknown operation as a harness error
import { randomUUID } from 'node:crypto';
import { lchown, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Options, Query, query as sdkQuery, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { PAUSED_SESSION_MS } from '@glass-factory/agent-host';
import type { LiveSession, SessionContext, SessionDriver, StepInput } from '@glass-factory/agent-host';
import type { Hook } from '@glass-factory/runtime';
import { STEP_TIMEOUT_MS, StepFailed } from '@glass-factory/runtime';
import type { EventInput, SessionSpec, SessionState, StepResponse, ToolCall, ToolDef, ToolHost, ToolResult, TurnOutcome } from '@glass-factory/runtime';
import { findTranscript, restoreTranscript } from './archive.ts';
import type { SessionArchive } from './archive.ts';
import { awsFiles, claudeSessionEnv, configDir, effortFor, pluginDir, projectDirName, ROLE_RENEW_MS, TIER_MODELS, workerProfileFiles } from './env.ts';
import type { ModelResolver, ModelRoute, RoleCreds, Tier } from './env.ts';
import { configDirFence, OwnToolBridge, sessionHooks } from './hooks.ts';
import type { SessionHooks } from './hooks.ts';
import { placeSkillsPlugin } from './skills.ts';
import { RT, runtimeName, runtimeServer, treeMcpServers } from './tools.ts';

export const HARNESS_TYPE = 'claude-code';

/** What the model gateway answers, with HTTP 200, to an operation its target does not map (spike 1). */
const UNKNOWN_OPERATION = 'UnknownOperationException';

/**
 * True when Claude Code reports a failed model call whose response was the gateway's `UnknownOperationException` (a
 * target without the operation's provider path answers 200 with that body): an assistant message marked as an API error,
 * or an error result, whose text names it. Claude Code surfaces the body only as that text, so the text is all there is
 * to read; a model's own words never count, since they are neither marked as an error nor an error result.
 */
export function gatewayFault(m: SDKMessage): boolean {
  if (m.type === 'assistant') {
    return m.error !== undefined && m.message.content.some((b) => b.type === 'text' && b.text.includes(UNKNOWN_OPERATION));
  }
  if (m.type === 'result' && m.is_error) {
    return (m.subtype === 'success' ? [m.result] : m.errors).some((t) => t.includes(UNKNOWN_OPERATION));
  }
  return false;
}

/** The profile ARN a route invokes. */
const profileOf = (r: ModelRoute): string => (r.mode === 'direct' ? r.arn : r.model);

/** The session's models: its own (logical name and profile), and each mapped logical name by its profile. */
interface SessionModels {
  own: { logical: string; profile: string };
  byProfile: Map<string, string>;
}

export interface ClaudeSessionDriverOptions {
  /** The SDK's `query`, injected so tests can pass a fake. */
  query: typeof sdkQuery;
  models: ModelResolver;
  archive: SessionArchive;
  /** Sessions run in `<workdir>/<session>`; each has its own Claude Code config dir, `<workdir>/.claude-config/<session>`. */
  workdir: string;
  region: string;
  extraEnv?: Record<string, string>;
  /** The tree checkout a `SkillRef.path` is relative to. Default: `workdir`. */
  treeDir?: string;
  /** The values of a session's declared secrets, by name. Default: none (a session that declares one is refused). */
  secrets?: (names: string[]) => Promise<Record<string, string>>;
  /**
   * The worker's assumed-role credentials, when its tree has `cloudProviders.aws.roleArn` (S-046); undefined: none.
   * Asked when a session opens, and again before a step when the last ones expire within `ROLE_RENEW_MS`. `run` is
   * null when the host named no run. Default: none (the ambient role).
   */
  roleCreds?: (spec: SessionSpec, session: { session: string; run: string | null }) => Promise<RoleCreds | undefined>;
  /** The clock role credentials are renewed by. Default: the system clock. */
  clock?: () => Date;
  /**
   * How long one step may wait for the session's next runtime tool call or turn end. Past it the step fails
   * (`harness.step-timeout`) and the session is closed. Default: one minute under `STEP_TIMEOUT_MS`, the driver's own bound.
   */
  stepTimeoutMs?: number;
  /** How long a runtime tool call waits for the driver's result. Default: `PAUSED_SESSION_MS`, the worker host's own bound. */
  runtimeToolTimeoutMs?: number;
  /** The ambient environment. Default: `process.env`. */
  baseEnv?: Record<string, string | undefined>;
  /**
   * The logical models the deployment provisions (`GF_MODELS`). Each Claude Code alias whose tier is not among them is
   * set to the session's own profile, and the resolver is never asked for it (its parameter is not granted, I-3).
   * Default: every tier is asked for, and one the resolver does not map stays on the session's profile.
   */
  provisioned?: readonly string[];
  /**
   * How Claude Code is launched (L-20): `path`, the wrapper the SDK starts in place of its bundled binary
   * (`pathToClaudeCodeExecutable`), and `bin`, the binary the wrapper runs (`GF_CLAUDE_BIN`). Default: the SDK's own.
   */
  executable?: { path: string; bin: string };
  /**
   * The user Claude Code runs as, when it is not the host's (L-20): the session's working dir, its config dir (its
   * transcripts) and its gf-worker profile files are given to it; its plugin dir (its skills) stays the host's, read-only
   * to it. Default: none (Claude Code runs as the host).
   */
  agentUser?: { uid: number; gid: number };
  /** Changes a path's owner, not following a link. Default: `lchown`. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
}

/** Who a session's files are given to, and how: null when Claude Code runs as the host. */
type Owner = { uid: number; gid: number; chown: (path: string, uid: number, gid: number) => Promise<void> } | null;

/** Gives a path, and everything under a directory, to the owner; links are changed themselves, never followed. */
async function giveTree(owner: Owner, path: string): Promise<void> {
  if (owner === null) return;
  await owner.chown(path, owner.uid, owner.gid);
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(path, e.name);
    if (e.isDirectory()) await giveTree(owner, p);
    else await owner.chown(p, owner.uid, owner.gid);
  }
}

/**
 * The route of each Claude Code alias (`TIER_MODELS`), for the tiers whose logical model is provisioned: the resolver is
 * asked only for those. A tier left out takes the session's own profile in `sessionEnv`. Without `provisioned`, every
 * tier is asked for, and a `model.unknown` leaves it out; any other failure is thrown.
 */
export async function tierRoutes(models: ModelResolver, provisioned?: readonly string[]): Promise<Partial<Record<Tier, ModelRoute>>> {
  const out: Partial<Record<Tier, ModelRoute>> = {};
  for (const [tier, logical] of Object.entries(TIER_MODELS) as Array<[Tier, string]>) {
    if (provisioned !== undefined && !provisioned.includes(logical)) continue;
    try {
      out[tier] = await models.route(logical);
    } catch (err) {
      if (!(err instanceof Error && err.message.startsWith('model.unknown'))) throw err;
    }
  }
  return out;
}

/** What `save()` returns in `SessionState.data`, and `resume` reads back. */
export interface ClaudeSessionData {
  sdkSessionId: string | null;
  archiveKey: string | null;
  /** The transcript's path under the config directory: `resume` restores it there. */
  transcript: string | null;
  /** The cumulative `total_cost_usd` so far: a resumed session's first total carries the earlier turns. */
  usd: number;
  /**
   * The message ids of the last `REPORTED_KEPT` model calls reported as `model.call` events: a resumed session that
   * sees one again (Claude Code replaying its transcript) never reports it twice. A state saved without it reads as none.
   */
  reported: string[];
}

/** How many reported model-call ids a saved state keeps: enough for any replay, small enough for the runs table. */
export const REPORTED_KEPT = 256;

const EMPTY: ClaudeSessionData = { sdkSessionId: null, archiveKey: null, transcript: null, usd: 0, reported: [] };
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** JSON with object keys sorted: the model's key order and the schema's need not agree. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (isObj(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

function dataOf(state: SessionState): ClaudeSessionData {
  const d = state.data;
  const reported = isObj(d) ? (d.reported ?? []) : null;
  if (state.harnessType !== HARNESS_TYPE || !isObj(d) || !strOrNull(d.sdkSessionId) || !strOrNull(d.archiveKey) || !strOrNull(d.transcript) || typeof d.usd !== 'number' || !Number.isFinite(d.usd) || d.usd < 0
    || !Array.isArray(reported) || !reported.every((r) => typeof r === 'string')) {
    throw new Error(`session.state: session "${state.id}" was not saved by the ${HARNESS_TYPE} harness`);
  }
  return { sdkSessionId: d.sdkSessionId, archiveKey: d.archiveKey, transcript: d.transcript, usd: d.usd, reported: (reported as string[]).slice(-REPORTED_KEPT) };
}

/**
 * Empties the session's config dir but for its transcripts (`projects/`): what an agent may have written there (a
 * settings file, agents, hooks) never reaches the next run of the session. The driver then writes only the worker
 * profile there; the skills go to the session's plugin dir.
 */
async function resetConfigDir(config: string): Promise<void> {
  await mkdir(config, { recursive: true });
  for (const name of await readdir(config)) if (name !== 'projects') await rm(join(config, name), { recursive: true, force: true });
}

/** The values of role credentials a tool could print: each is redacted. */
const credValues = (c: RoleCreds): string[] => [c.accessKeyId, c.secretAccessKey, c.sessionToken];

/** True when every variable of `want` has the same value in `have`. */
const sameValues = (have: Record<string, string | undefined> | null, want: Record<string, string>): boolean =>
  have !== null && Object.entries(want).every(([k, v]) => have[k] === v);

/**
 * Writes a file whole or not at all: a temporary file with mode 0600 beside it, given to the owner, renamed over it. The
 * file is never the host's for a moment once in place, and never another's while it is not.
 */
async function writeAtomic(file: string, body: string, owner: Owner): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    if (owner !== null) await owner.chown(tmp, owner.uid, owner.gid);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * Writes the session's gf-worker profile (D-27): its credentials and config files, each replaced atomically, so a tool
 * reading the profile while it is renewed sees the old credentials or the new ones, never a part of either. With an
 * agent user, its directory (mode 0700) and files (mode 0600) are that user's: its tools read them, nobody else.
 */
async function writeWorkerProfile(config: string, creds: RoleCreds, region: string, owner: Owner): Promise<void> {
  const files = awsFiles(config);
  const body = workerProfileFiles(creds, region);
  await mkdir(dirname(files.credentials), { recursive: true, mode: 0o700 });
  if (owner !== null) await owner.chown(dirname(files.credentials), owner.uid, owner.gid);
  await writeAtomic(files.credentials, body.credentials, owner);
  await writeAtomic(files.config, body.config, owner);
}

/** Deletes the session's gf-worker profile files (its role credentials): on close, and when an open fails. */
async function removeWorkerProfile(config: string): Promise<void> {
  await rm(dirname(awsFiles(config).credentials), { recursive: true, force: true });
}

export class ClaudeSessionDriver implements SessionDriver {
  readonly type = HARNESS_TYPE;
  private readonly bridge = new OwnToolBridge();
  /** The worker host's inner tool host for own tools: Claude Code runs them; the host's hooks wrap them. */
  readonly ownTools: ToolHost = this.bridge.host;

  constructor(private readonly o: ClaudeSessionDriverOptions) {}

  start(spec: SessionSpec, sessionId: string, sandboxHost: ToolHost, ctx?: SessionContext): Promise<LiveSession> {
    return this.open(spec, sessionId, sandboxHost, EMPTY, ctx);
  }

  resume(spec: SessionSpec, state: SessionState, sandboxHost: ToolHost, ctx?: SessionContext): Promise<LiveSession> {
    return this.open(spec, state.id, sandboxHost, dataOf(state), ctx);
  }

  private async open(spec: SessionSpec, id: string, sandboxHost: ToolHost, saved: ClaudeSessionData, ctx: SessionContext | undefined): Promise<LiveSession> {
    if (spec.harness.type !== HARNESS_TYPE) throw new Error(`harness.type: this worker host runs ${HARNESS_TYPE} sessions, not "${spec.harness.type}"`);
    const effort = effortFor(spec.harness.reasoningLevel);
    const route = await this.o.models.route(spec.harness.model);
    const secrets = await (this.o.secrets ?? (async () => ({})))(spec.secrets);
    const roleCreds = this.o.roleCreds;
    const who = { session: id, run: ctx?.run ?? null };
    const creds = await roleCreds?.(spec, who);
    const tiers = await tierRoutes(this.o.models, this.o.provisioned);
    const env = claudeSessionEnv(spec, route, secrets, creds, {
      workdir: this.o.workdir, region: this.o.region, session: id, tiers,
      ...(this.o.extraEnv ? { extraEnv: this.o.extraEnv } : {}), ...(this.o.baseEnv ? { base: this.o.baseEnv } : {}),
      ...(ctx?.model === undefined ? {} : { model: ctx.model }), ...(this.o.executable === undefined ? {} : { claudeBin: this.o.executable.bin }),
    });
    const owner: Owner = this.o.agentUser === undefined ? null : { ...this.o.agentUser, chown: this.o.chown ?? lchown };
    const servers = treeMcpServers(spec.mcpServers);
    const cwd = join(this.o.workdir, projectDirName(id));
    const config = configDir(this.o.workdir, id);
    const plugin = pluginDir(this.o.workdir, id);
    await mkdir(cwd, { recursive: true });
    await giveTree(owner, cwd);
    await resetConfigDir(config);
    const skills = await placeSkillsPlugin(spec.skills, this.o.treeDir ?? this.o.workdir, plugin);
    try {
      if (creds !== undefined) await writeWorkerProfile(config, creds, this.o.region, owner);
      if (saved.archiveKey !== null && saved.transcript !== null) await restoreTranscript(this.o.archive, saved.archiveKey, config, saved.transcript);
      // Claude Code, as the agent's user, writes its transcripts here; the restored one is the host's until now.
      await giveTree(owner, config);
    } catch (err) {
      // A session that never opened leaves no role credentials behind.
      await removeWorkerProfile(config);
      throw err;
    }
    const options: Options = {
      cwd,
      systemPrompt: spec.systemPrompt,
      env,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      // No filesystem setting source (SDK isolation mode): neither the repo under work nor a settings file the agent
      // plants in its config dir contributes settings, env, model, credential helpers, hooks, permission rules or MCP
      // servers. The image's managed settings are still read. No `maxTurns`: the worker host's ledger counts turns per
      // session, and an SDK cap may count across the whole streaming session.
      settingSources: [],
      strictMcpConfig: true,
      // The skills come only from the session's own plugin, and only they are enabled; its MCP config is not read.
      plugins: [{ type: 'local', path: plugin, skipMcpDiscovery: true }],
      skills,
      ...(effort === undefined ? {} : { effort }),
      ...(saved.sdkSessionId === null ? {} : { resume: saved.sdkSessionId }),
      ...(this.o.executable === undefined ? {} : { pathToClaudeCodeExecutable: this.o.executable.path }),
    };
    const byProfile = new Map<string, string>((Object.entries(tiers) as Array<[Tier, ModelRoute]>).map(([tier, r]) => [profileOf(r), TIER_MODELS[tier]]));
    byProfile.set(profileOf(route), spec.harness.model);
    return new ClaudeLiveSession(id, spec.worker, {
      models: { own: { logical: spec.harness.model, profile: profileOf(route) }, byProfile },
      query: this.o.query, options, servers, archive: this.o.archive, configDir: config, saved,
      timeoutMs: this.o.runtimeToolTimeoutMs ?? PAUSED_SESSION_MS, stepTimeoutMs: this.o.stepTimeoutMs ?? STEP_TIMEOUT_MS - 60_000,
      bridge: this.bridge, sandboxHost, fence: configDirFence(config, cwd, [plugin]),
      // What the session's tools can read in their environment: the host redacts these too.
      injected: [...spec.secrets.map((n) => env[n]!), ...(creds ? credValues(creds) : [])],
      role: creds === undefined || roleCreds === undefined
        ? null
        : { creds, renew: () => roleCreds(spec, who), write: (c) => writeWorkerProfile(config, c, this.o.region, owner), clock: this.o.clock ?? (() => new Date()) },
    });
  }

}

// ---------------------------------------------------------------------------------------------------------------

/** A queue read by one consumer at a time. */
class Channel<T> {
  private readonly items: T[] = [];
  private waiter: ((v: T) => void) | null = null;

  push(v: T): void {
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w(v);
    } else this.items.push(v);
  }

  /** Takes every item already queued. */
  drain(): T[] {
    return this.items.splice(0);
  }

  next(): Promise<T> {
    if (this.items.length > 0) return Promise.resolve(this.items.shift()!);
    return new Promise((r) => (this.waiter = r));
  }
}

/** The streaming prompt: one user message per turn, ended when the session closes. */
class Input implements AsyncIterable<SDKUserMessage> {
  private readonly ch = new Channel<SDKUserMessage | null>();
  private ended = false;

  send(m: SDKUserMessage): void {
    if (!this.ended) this.ch.push(m);
  }

  end(): void {
    if (!this.ended) this.ch.push(null);
    this.ended = true;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const m = await this.ch.next();
      if (m === null) return;
      yield m;
    }
  }
}

type Event =
  /** `open`: for a result, the own calls open when it came. */
  | { kind: 'message'; message: SDKMessage; open?: string[] }
  | { kind: 'runtime-call'; call: ToolCall; answer: (r: ToolResult) => void }
  | { kind: 'end' }
  | { kind: 'error'; error: unknown };

interface SessionDeps {
  models: SessionModels;
  query: typeof sdkQuery;
  options: Options;
  servers: Record<string, NonNullable<Options['mcpServers']>[string]>;
  archive: SessionArchive;
  configDir: string;
  saved: ClaudeSessionData;
  timeoutMs: number;
  stepTimeoutMs: number;
  injected: string[];
  /** The session's role credentials and how to renew and write them; null when it has none. */
  role: { creds: RoleCreds; renew: () => Promise<RoleCreds | undefined>; write: (c: RoleCreds) => Promise<void>; clock: () => Date } | null;
  fence: Hook;
  bridge: OwnToolBridge;
  sandboxHost: ToolHost;
}

class ClaudeLiveSession implements LiveSession {
  private q: Query | null = null;
  /** The model credentials the running Claude Code was started with (L-20); null before it starts or without any. */
  private qModel: Record<string, string | undefined> | null = null;
  private input = new Input();
  private readonly events = new Channel<Event>();
  private readonly hooks: SessionHooks;
  private saved: ClaudeSessionData;
  private sdkSessionId: string | null;
  /** The runtime tools of the `rt` server, by name, and their definitions as offered. */
  private runtime = new Set<string>();
  private offered = '[]';
  /** tool_use ids of runtime calls whose PreToolUse came before their handler. */
  private readonly runtimeIds: Array<{ id: string; name: string; args: string }> = [];
  private waiting: { id: string; answer: (r: ToolResult) => void } | null = null;
  private turn: { toolCalls: number } | null = null;
  private closed = false;
  /**
   * The model calls seen and not yet reported, by message id: Claude Code sends one assistant message per content block
   * of a call, each with the call's usage, so the last one seen is kept. `reported`: ids already sent, never twice.
   */
  private readonly calls = new Map<string, { reported: string; usage: Record<string, unknown> }>();
  private readonly reported: Set<string>;

  constructor(
    readonly id: string,
    private readonly worker: string,
    private readonly d: SessionDeps,
  ) {
    this.saved = d.saved;
    this.sdkSessionId = d.saved.sdkSessionId;
    this.reported = new Set(d.saved.reported);
    this.hooks = sessionHooks(
      d.bridge, id, d.sandboxHost,
      // Only a tool offered in this turn is a runtime tool: a tree server named to take the prefix gets no bypass.
      (sdkName) => {
        const name = runtimeName(sdkName);
        return name !== null && this.runtime.has(name) ? name : null;
      },
      (toolUseId, name, args) => this.runtimeIds.push({ id: toolUseId, name, args: canonical(args) }),
    );
  }

  async step(input: StepInput): Promise<StepResponse> {
    if (this.closed) throw new Error(`session "${this.id}" is closed`);
    if (input.kind === 'message') {
      if (this.turn !== null) throw new Error(`session "${this.id}" is in a turn; a new turn cannot start before it ends`);
      this.turn = { toolCalls: 0 };
      this.fold();
      await this.offer(input.tools);
      // A text block, not a prompt string: a string that starts with `/` would run as a slash command. Stamped as the
      // human's turn: an unstamped message is unattributed, and the result that ends this turn must read as ours (M-4).
      this.input.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: input.text }] }, parent_tool_use_id: null, origin: { kind: 'human' } });
    } else {
      const w = this.waiting;
      if (w === null) throw new Error(`session "${this.id}" has no tool call waiting for a result`);
      if (input.result.id !== w.id) throw new Error(`session "${this.id}" waits for the result of ${w.id}, not ${input.result.id}`);
      this.waiting = null;
      w.answer(input.result);
    }
    return this.run();
  }

  async save(): Promise<SessionState> {
    if (this.sdkSessionId !== null) {
      const transcript = await findTranscript(this.d.configDir, this.sdkSessionId);
      if (transcript === null) throw new Error(`session.no-transcript: Claude Code wrote no transcript for session "${this.id}"`);
      const archiveKey = await this.d.archive.put(this.id, join(this.d.configDir, ...transcript.split('/')));
      this.saved = { ...this.saved, sdkSessionId: this.sdkSessionId, archiveKey, transcript };
    }
    return { id: this.id, worker: this.worker, harnessType: HARNESS_TYPE, data: { ...this.saved, reported: [...this.reported] } };
  }

  secretValues(): string[] {
    return [...this.d.injected];
  }

  /**
   * Renews the role credentials when they expire within `ROLE_RENEW_MS` (S-046): assumes the role again and rewrites
   * the gf-worker profile. Earlier values stay in `secretValues()`, so an old value a tool printed is still redacted.
   * Then takes the model credentials as they are now (L-20): Claude Code reads its environment once, when it starts, so
   * when they changed it is restarted on its transcript with them, at the start of a turn (never during one: a turn
   * finishes on the credentials it started with, which last 5 minutes past their renewal at least).
   */
  async renew(model?: Record<string, string>): Promise<void> {
    if (this.closed) return;
    await this.renewRole();
    if (model === undefined) return;
    this.d.options = { ...this.d.options, env: { ...this.d.options.env, ...model } };
    if (this.q !== null && this.turn === null && !sameValues(this.qModel, model)) this.restart();
  }

  private async renewRole(): Promise<void> {
    const role = this.d.role;
    if (role === null || role.creds.expiration === undefined) return;
    if (role.creds.expiration.getTime() - role.clock().getTime() > ROLE_RENEW_MS) return;
    const next = await role.renew();
    if (next === undefined) throw new Error(`role.renew-failed: session "${this.id}" got no role credentials to renew its expiring ones`);
    for (const v of credValues(next)) if (!this.d.injected.includes(v)) this.d.injected.push(v);
    await role.write(next);
    role.creds = next;
  }

  /**
   * Ends the running Claude Code between two turns, so the next turn starts a new one on the same transcript (`resume`)
   * with the current options. Its own end is not the session's: what it still sends is dropped.
   */
  private restart(): void {
    const q = this.q!;
    this.q = null;
    this.qModel = null;
    this.offered = '[]';
    this.input.end();
    this.input = new Input();
    q.close();
    if (this.sdkSessionId !== null) this.d.options = { ...this.d.options, resume: this.sdkSessionId };
  }

  policyHooks(): Hook[] {
    return [this.d.fence];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const w = this.waiting;
    this.waiting = null;
    w?.answer({ id: w.id, ok: false, content: 'The session was closed.' });
    for (const ev of this.events.drain()) if (ev.kind === 'runtime-call') ev.answer({ id: ev.call.id, ok: false, content: 'The session was closed.' });
    this.input.end();
    this.q?.close();
    try {
      await this.hooks.settle();
    } finally {
      await removeWorkerProfile(this.d.configDir);
    }
  }

  /**
   * Takes into the new turn what came since the last turn ended: a turn Claude Code ran on its own (a background
   * task's notification). Its tool calls count in this turn, its own-tool events already wait on the host, and its
   * cost is in the next total, since its result moves no baseline. A runtime call in it is refused: only a turn the
   * runtime started may make one.
   */
  private fold(): void {
    for (const ev of this.events.drain()) {
      if (ev.kind === 'runtime-call') ev.answer({ id: ev.call.id, ok: false, content: 'Runtime tools can be called only in a turn the runtime started.' });
      else if (ev.kind === 'message') this.note(ev.message);
      else {
        this.events.push(ev);
        return;
      }
    }
  }

  /** The session id, the tool calls and the model call of a message (a result aside). */
  private note(m: SDKMessage): void {
    if (typeof (m as { session_id?: unknown }).session_id === 'string') this.sdkSessionId = (m as { session_id: string }).session_id;
    // A model call that answered: one with usage, not marked as an API error (a failed call has none of its own).
    if (m.type === 'assistant' && m.error === undefined) {
      const msg = m.message as { id?: unknown; model?: unknown; usage?: unknown };
      if (typeof msg.id === 'string' && isObj(msg.usage) && !this.reported.has(msg.id)) {
        this.calls.delete(msg.id);
        this.calls.set(msg.id, { reported: typeof msg.model === 'string' ? msg.model : '', usage: msg.usage });
      }
    }
    if (m.type === 'assistant' && m.parent_tool_use_id === null && this.turn !== null) {
      this.turn.toolCalls += m.message.content.filter((b) => b.type === 'tool_use').length;
    }
  }

  /**
   * The model calls seen since the last step returned, as `model.call` events (D-25). The model is the logical name of
   * the profile Claude Code reported; a profile this session does not map stands for the session's own model. Latency
   * is not measured: the SDK's messages carry no time per call (only a turn's total, on its result).
   */
  private modelCalls(): EventInput[] {
    const out: EventInput[] = [];
    const tokens = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    for (const [id, c] of this.calls) {
      const logical = this.d.models.byProfile.get(c.reported);
      const [model, profile] = logical === undefined ? [this.d.models.own.logical, this.d.models.own.profile] : [logical, c.reported];
      out.push({
        kind: 'model.call', source: 'harness', component: 'harness-claude', spec: ['DEVIATIONS.md D-25'], session: this.id, worker: this.worker, harness: HARNESS_TYPE, model,
        payload: {
          call: id, model, profile, reported: c.reported,
          inputTokens: tokens(c.usage.input_tokens), outputTokens: tokens(c.usage.output_tokens),
          cacheReadTokens: tokens(c.usage.cache_read_input_tokens), cacheWriteTokens: tokens(c.usage.cache_creation_input_tokens), latencyMs: null,
        },
      });
      this.reported.add(id);
      // Only the most recent ids are kept (a Set iterates in insertion order).
      if (this.reported.size > REPORTED_KEPT) this.reported.delete(this.reported.values().next().value!);
    }
    this.calls.clear();
    return out;
  }

  /** Starts the query on the first turn; on a later turn that offers other runtime tools, replaces the `rt` server. */
  private async offer(tools: ToolDef[]): Promise<void> {
    const offered = JSON.stringify(tools);
    if (this.q !== null && offered === this.offered) return;
    this.offered = offered;
    this.runtime = new Set(tools.map((t) => t.name));
    const servers = { ...this.d.servers, ...(tools.length > 0 ? { [RT]: runtimeServer(tools, (name, args) => this.runtimeCall(name, args), this.d.timeoutMs) } : {}) };
    if (this.q !== null) {
      // Only the rt server: naming the tree's servers again would restart them.
      await this.q.setMcpServers(tools.length > 0 ? { [RT]: servers[RT]! } : {});
      return;
    }
    this.q = this.d.query({ prompt: this.input, options: { ...this.d.options, mcpServers: servers, hooks: this.hooks.hooks } });
    this.qModel = { ...this.d.options.env };
    void this.pump(this.q);
  }

  /** Reads a Claude Code's messages into the session's events while it is the session's own (`restart` replaces it). */
  private async pump(q: Query): Promise<void> {
    const own = () => this.q === q;
    try {
      for await (const message of q) {
        if (!own()) return;
        this.events.push(message.type === 'result' ? { kind: 'message', message, open: this.hooks.open() } : { kind: 'message', message });
      }
      if (own()) this.events.push({ kind: 'end' });
    } catch (error) {
      if (own()) this.events.push({ kind: 'error', error });
    }
  }

  /** A runtime tool's MCP handler: the step that reaches it returns the call, and the next step's result answers it. */
  private runtimeCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.runtime.has(name)) return Promise.resolve({ id: name, ok: false, content: `The tool "${name}" is not offered in this turn.` });
    // The tool_use id from the call's PreToolUse: the same arguments if any match (the model may call one tool twice),
    // else the first call of that name; an id of our own when no PreToolUse came.
    const json = canonical(args);
    let at = this.runtimeIds.findIndex((r) => r.name === name && r.args === json);
    if (at < 0) at = this.runtimeIds.findIndex((r) => r.name === name);
    const id = at >= 0 ? this.runtimeIds.splice(at, 1)[0]!.id : `rt-${randomUUID()}`;
    return new Promise((answer) => this.events.push({ kind: 'runtime-call', call: { id, name, args }, answer }));
  }

  private async run(): Promise<StepResponse> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<'expired'>((r) => {
      timer = setTimeout(() => r('expired'), this.d.stepTimeoutMs);
      timer.unref();
    });
    try {
      for (;;) {
        const ev = await Promise.race([this.events.next(), expired]);
        if (ev === 'expired') {
          await this.close();
          throw new StepFailed(`harness.step-timeout: session "${this.id}" made no runtime tool call and ended no turn in ${this.d.stepTimeoutMs} ms`, this.modelCalls());
        }
        if (ev.kind === 'runtime-call') {
          this.waiting = { id: ev.call.id, answer: ev.answer };
          return { kind: 'tool-call', call: ev.call, events: this.modelCalls() };
        }
        if (ev.kind === 'end') throw new StepFailed(`harness.ended: Claude Code ended session "${this.id}" during a turn`, this.modelCalls());
        if (ev.kind === 'error') throw ev.error instanceof Error ? new StepFailed(ev.error.message, this.modelCalls()) : ev.error;
        const m = ev.message;
        this.note(m);
        if (gatewayFault(m)) {
          await this.close();
          throw new StepFailed(`harness.gateway-unknown-operation: the model gateway answered a call of session "${this.id}" with ${UNKNOWN_OPERATION}; its target lacks the operation (D-25)`, this.modelCalls());
        }
        // A result ends this turn unless Claude Code started its turn itself; that one's cost folds into ours.
        if (m.type === 'result' && (m.origin === undefined || m.origin.kind === 'human')) {
          await this.hooks.settle(ev.open ?? []);
          return this.endTurn(m);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async endTurn(m: SDKResultMessage): Promise<StepResponse> {
    // total_cost_usd is cumulative for the query. A crash result may carry a zeroed total: no result ever lowers the
    // baseline, so a later total (after a resume, it carries the earlier turns) bills nothing twice.
    const total = Number.isFinite(m.total_cost_usd) ? m.total_cost_usd : 0;
    const usd = Math.max(0, total - this.saved.usd);
    this.saved = { ...this.saved, usd: Math.max(this.saved.usd, total) };
    const u = m.usage;
    const outcome: TurnOutcome = {
      text: m.subtype === 'success' ? m.result : `${m.subtype}: ${m.errors.join('\n')}`,
      toolCalls: this.turn?.toolCalls ?? 0,
      usage: { usd, inputTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), outputTokens: u.output_tokens },
      final: m.subtype === 'success' && m.structured_output !== undefined ? m.structured_output : null,
    };
    this.turn = null;
    this.runtimeIds.length = 0;
    // The turn's model calls are taken before the save, so the saved state lists them as reported, and a save that
    // fails still reports them, on the step error.
    const events = this.modelCalls();
    let state: SessionState;
    try {
      state = await this.save();
    } catch (err) {
      throw new StepFailed(err instanceof Error ? err.message : String(err), events);
    }
    return { kind: 'turn-end', outcome, state, events };
  }
}
