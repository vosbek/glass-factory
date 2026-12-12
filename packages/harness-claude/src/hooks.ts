// A Claude session's own tools run inside Claude Code, but they pass the worker host's hook pipeline (leak, tap,
// ledger, fences, egress: D-2) all the same. The PreToolUse hook starts the call through the host's wrapped tool host;
// the call's inner tool host is this bridge, which the pipeline reaches only when every pre hook allowed it. The
// PostToolUse hook hands the tool's real output to the bridge, and the post hooks' result (redacted) goes back to
// the model as `updatedToolOutput`. So the tap's events, verdicts and the hold refusal are exactly the host's own.
// @anchor deviation D-2 L-17: Claude Code's own tool calls pass the worker host's fence, leak and egress hooks through the SDK's PreToolUse and PostToolUse hooks
import type { HookCallbackMatcher, HookEvent, HookJSONOutput, PostToolUseFailureHookInput, PostToolUseHookInput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { verdictsFor } from '@glass-factory/runtime';
import type { Hook, ToolCall, ToolHost, ToolResult } from '@glass-factory/runtime';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

interface Pending {
  id: string;
  reached: Deferred<void>;
  output: Deferred<ToolResult>;
  /** The wrapped call, once every pre hook allowed it: resolves with the post hooks' result. */
  done: Promise<ToolResult> | null;
}

/** What the model reads when the post hooks fail: the original output may hold a secret, so none of it goes. */
export const POST_FAILED = '[redacted: the output could not be checked]';
const NOT_FINISHED = 'The tool did not finish before the turn ended.';

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v)));

/**
 * The tool host the worker host's pipeline calls last for a Claude session's own tool: it does not run the tool, it
 * lets Claude Code run it and returns the output Claude Code reports. One per driver; calls are keyed by session and
 * tool_use id.
 */
export class OwnToolBridge {
  private readonly open = new Map<string, Pending>();
  readonly host: ToolHost = { call: (session, c) => this.reach(session, c) };

  expect(session: string, id: string): Pending {
    const p: Pending = { id, reached: deferred(), output: deferred(), done: null };
    this.open.set(key(session, id), p);
    return p;
  }

  take(session: string, id: string): Pending | undefined {
    const k = key(session, id);
    const p = this.open.get(k);
    this.open.delete(k);
    return p;
  }

  /** The ids of a session's calls that Claude Code started and has not reported on. */
  running(session: string): string[] {
    const out: string[] = [];
    for (const [k, p] of this.open) if (k.startsWith(`${session}\u0000`) && p.done !== null) out.push(p.id);
    return out;
  }

  private reach(session: string, c: ToolCall): Promise<ToolResult> {
    const p = this.open.get(key(session, c.id));
    if (p === undefined) return Promise.resolve({ id: c.id, ok: false, content: 'harness.unknown-call: Claude Code did not start this tool call' });
    p.reached.resolve();
    return p.output.promise;
  }
}

const key = (session: string, id: string): string => `${session}\u0000${id}`;

export interface SessionHooks {
  hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  /** The ids of the own calls open now. */
  open(): string[];
  /**
   * Ends own calls Claude Code never reported (default: all open ones) so their post hooks and tap events run in this
   * turn. A turn's end settles only the calls open when its result came, never a later turn's.
   */
  settle(ids?: string[]): Promise<void>;
}

/**
 * The SDK hooks of one session. `sandboxHost` is the worker host's wrapped tool host. `runtime` names the runtime tool
 * behind an SDK tool name, or null: only a tool the session offered in this turn is one, never a name that merely has
 * the prefix. Runtime tools are the driver's: their PreToolUse only reports the call (`onRuntime`), so the driver can
 * use its tool_use id. Every other call goes through the host.
 */
export function sessionHooks(
  bridge: OwnToolBridge,
  session: string,
  sandboxHost: ToolHost,
  runtime: (sdkName: string) => string | null,
  onRuntime: (id: string, name: string, args: unknown) => void,
): SessionHooks {
  // The pre phase of one call at a time: the ledger's turn count and the events stay in call order.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = chain.then(f, f);
    chain = run.catch(() => undefined);
    return run;
  };

  const pre = async (input: unknown): Promise<HookJSONOutput> => {
    const i = input as PreToolUseHookInput;
    const rt = runtime(i.tool_name);
    if (rt !== null) {
      onRuntime(i.tool_use_id, rt, i.tool_input);
      return {};
    }
    const c: ToolCall = { id: i.tool_use_id, name: i.tool_name, args: isObj(i.tool_input) ? i.tool_input : { input: i.tool_input } };
    const p = bridge.expect(session, c.id);
    return serial(async () => {
      const done = sandboxHost.call(session, c);
      let reached: boolean;
      try {
        reached = await Promise.race([p.reached.promise.then(() => true), done.then(() => false)]);
      } catch (err) {
        // A hook threw: the callback fails, and `onFailure: 'block'` blocks the call.
        bridge.take(session, c.id);
        throw err;
      }
      if (reached) {
        p.done = done;
        return {};
      }
      bridge.take(session, c.id);
      // Refused before the tool: by a pre hook (its rule leads the reason), or held because the run is not running.
      const r = await done;
      const v = verdictsFor(c).find((x) => !x.allow);
      const reason = v?.rule !== undefined ? `${v.rule}: ${text(r.content)}` : text(r.content);
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
    });
  };

  const post = async (input: unknown): Promise<HookJSONOutput> => {
    const i = input as PostToolUseHookInput;
    if (runtime(i.tool_name) !== null) return {};
    const p = bridge.take(session, i.tool_use_id);
    if (p?.done == null) return {};
    p.output.resolve({ id: i.tool_use_id, ok: true, content: i.tool_response });
    try {
      const r = await p.done;
      // Only a real change is returned: hooks run in parallel on the original output and the last rewrite wins, so an
      // identity copy could undo another hook's redaction.
      if (JSON.stringify(r.content) === JSON.stringify(i.tool_response)) return {};
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: r.content } };
    } catch {
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: POST_FAILED } };
    }
  };

  const failed = async (input: unknown): Promise<HookJSONOutput> => {
    const i = input as PostToolUseFailureHookInput;
    if (runtime(i.tool_name) !== null) return {};
    const p = bridge.take(session, i.tool_use_id);
    if (p?.done == null) return {};
    // Limit (L-17): the SDK offers no rewrite of a failed tool's error, so its text reaches the model unredacted.
    p.output.resolve({ id: i.tool_use_id, ok: false, content: i.error });
    await p.done.catch(() => undefined);
    return {};
  };

  return {
    hooks: {
      // A PreToolUse callback that fails blocks the call (the guard fails closed).
      PreToolUse: [{ hooks: [pre], onFailure: 'block' }],
      PostToolUse: [{ hooks: [post] }],
      PostToolUseFailure: [{ hooks: [failed] }],
    },
    open: () => bridge.running(session),
    async settle(ids = bridge.running(session)) {
      const open = ids.map((id) => bridge.take(session, id)).filter((p): p is Pending => p?.done != null);
      for (const p of open) p.output.resolve({ id: p.id, ok: false, content: NOT_FINISHED });
      await Promise.all(open.map((p) => p.done!.catch(() => undefined)));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------

/** The file tools and the argument that names the file they write. */
const FILE_WRITERS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const SHELLS = new Set(['Bash', 'PowerShell']);
/** A shell command that may write: a redirection, or a command that creates, changes or removes files. */
const SHELL_WRITES = /[>]|\b(tee|cp|mv|rm|rmdir|ln|install|mkdir|touch|chmod|chown|truncate|dd|rsync|unzip|tar|patch|sed\s+(-[A-Za-z]*\s+)*-i)\b|\b(Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item)\b/i;
const FENCED = "The session's Claude Code config and plugin directories hold its settings and skills; the agent may not change them.";

const within = (parent: string, child: string): boolean => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r) && !r.split(sep).includes('..'));
};

/**
 * The session's own fence (D-2): the agent may not write its Claude Code config directory (transcripts, the worker
 * profile) or its plugin directories (`also`: its skills), so it cannot give itself hooks, skills or settings. A file
 * tool whose path resolves there is refused; so is a shell command that names a directory (its path,
 * `CLAUDE_CONFIG_DIR`, `.claude-config` or `.gf-plugins`) and may write (a redirection, or a command that changes files).
 * Reading stays allowed. Best-effort over arguments, like the egress hook: the runner's file permissions are the hard
 * limit.
 */
export function configDirFence(configDir: string, cwd: string, also: string[] = []): Hook {
  const roots = [configDir, ...also].map((d) => resolve(d));
  return {
    name: 'config-fence',
    async pre(_ctx, c) {
      const deny = { allow: false as const, rule: 'fence.config-dir', message: FENCED };
      const arg = FILE_WRITERS[c.name];
      if (arg !== undefined) {
        const p = c.args[arg];
        return typeof p === 'string' && roots.some((root) => within(root, resolve(cwd, p))) ? deny : { allow: true };
      }
      if (SHELLS.has(c.name)) {
        const cmd = typeof c.args.command === 'string' ? c.args.command : JSON.stringify(c.args);
        const names = roots.some((root) => cmd.includes(root) || cmd.includes(root.split(sep).join('/'))) || /CLAUDE_CONFIG_DIR|\.claude-config|\.gf-plugins/.test(cmd);
        return names && SHELL_WRITES.test(cmd) ? deny : { allow: true };
      }
      return { allow: true };
    },
  };
}
