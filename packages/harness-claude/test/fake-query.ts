// A stand-in for the Agent SDK's `query`: an async generator driven by a script of turns. It reads each user message
// from the streaming prompt, calls the hooks the driver registered the way Claude Code does (PreToolUse, then
// PostToolUse or PostToolUseFailure), calls runtime tools through the in-process MCP server over a real MCP client, and
// ends each turn with a `result` message. No network, no model.
import { access, appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  HookInput, HookJSONOutput, McpSdkServerConfigWithInstance, McpServerConfig, Options, Query, SDKMessage, SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

export type Action =
  /** One of the session's own tools (a built-in or a tree MCP server's), run inside Claude Code. */
  | { own: string; input: Record<string, unknown>; output?: unknown; error?: string }
  /** A runtime tool, called by its plain name on the `rt` server. */
  | { rt: string; input: Record<string, unknown> }
  | { say: string }
  /**
   * A model call that answered: `parts` assistant messages (default 1) with the same message id, as Claude Code sends
   * one per content block; each carries the call's usage, the last the final output count. `parent`: a subagent's.
   */
  | { call: { id: string; model: string; input: number; output: number; cacheRead?: number; cacheWrite?: number; parts?: number; parent?: string } }
  /** A model call that failed: Claude Code's assistant message with `error` set and the API error as its text. */
  | { apiError: string }
  /** Never answers: the session hangs (a stuck tool). */
  | { hang: true }
  /**
   * Ends the turn. `cost` is the cumulative `total_cost_usd` so far. `subtype` names an error result (with `error`);
   * `origin` marks a turn Claude Code started itself (a background task's notification); `isError` marks a success
   * result whose text is an API error (`is_error: true`), as Claude Code ends a turn whose model call failed.
   */
  | { result: { cost: number; text?: string; input?: number; output?: number; structured?: unknown; error?: string; subtype?: string; origin?: { kind: string }; isError?: boolean } };

export interface Recorded {
  options: Options[];
  prompts: string[];
  /** Each user message's content as sent. */
  contents: unknown[];
  /** Each user message's origin as sent (undefined when it carries none). */
  origins: unknown[];
  hooks: Array<{ event: string; tool: string; out: HookJSONOutput }>;
  rt: Array<{ name: string; result: unknown }>;
  rtTools: Array<Array<{ name: string; _meta?: Record<string, unknown> }>>;
  setMcpServers: Array<Record<string, McpServerConfig>>;
  closed: number;
}

export const FAKE_SESSION = 'sdk-session-1';
export const PROFILE = 'arn:test:profile/claude-sonnet-5-5';

export function fakeQuery(turns: Action[][]) {
  const rec: Recorded = { options: [], prompts: [], contents: [], origins: [], hooks: [], rt: [], rtTools: [], setMcpServers: [], closed: 0 };
  // Turns run in order across query() calls, so a resumed session continues the script.
  let next = 0;
  let toolN = 0;

  const query = ({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
    const o = options ?? {};
    rec.options.push(o);
    const session = o.resume ?? FAKE_SESSION;
    let servers: Record<string, McpServerConfig> = { ...(o.mcpServers ?? {}) };
    let rtClient: Client | null = null;
    const env = o.env ?? {};
    const transcript = join(env.CLAUDE_CONFIG_DIR!, 'projects', env.CLAUDE_CODE_PROJECT_DIR_NAME!, `${session}.jsonl`);

    const client = async (): Promise<Client> => {
      if (rtClient) return rtClient;
      const cfg = servers['rt'] as McpSdkServerConfigWithInstance | undefined;
      if (!cfg) throw new Error('fake: no rt server');
      const [a, b] = InMemoryTransport.createLinkedPair();
      await cfg.instance.connect(a);
      const c = new Client({ name: 'fake-claude-code', version: '0.0.0' });
      await c.connect(b);
      rec.rtTools.push((await c.listTools()).tools);
      rtClient = c;
      return c;
    };

    const hook = async (event: 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure', tool: string, input: Record<string, unknown>) => {
      const outs: HookJSONOutput[] = [];
      for (const m of o.hooks?.[event] ?? []) {
        if (m.matcher !== undefined && !new RegExp(m.matcher).test(tool)) continue;
        for (const h of m.hooks) {
          const full = { session_id: session, transcript_path: transcript, cwd: o.cwd ?? '', hook_event_name: event, tool_name: tool, ...input } as unknown as HookInput;
          const out = await h(full, input['tool_use_id'] as string, { signal: new AbortController().signal });
          outs.push(out);
          rec.hooks.push({ event, tool, out });
        }
      }
      return outs;
    };
    const denied = (outs: HookJSONOutput[]) =>
      outs.some((x) => 'hookSpecificOutput' in x && x.hookSpecificOutput?.hookEventName === 'PreToolUse' && x.hookSpecificOutput.permissionDecision === 'deny');

    const assistant = (content: unknown[]): SDKMessage =>
      ({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null, session_id: session, uuid: `u-${toolN}` }) as unknown as SDKMessage;

    const gen = (async function* (): AsyncGenerator<SDKMessage, void> {
      if (o.resume !== undefined) await access(transcript); // Claude Code fails a resume whose transcript is missing
      if (typeof prompt === 'string') throw new Error('fake: the driver must stream its input');
      const input = prompt[Symbol.asyncIterator]();
      yield { type: 'system', subtype: 'init', session_id: session } as unknown as SDKMessage;
      while (next < turns.length) {
        const m = await input.next();
        if (m.done) return;
        const content = m.value.message.content;
        rec.contents.push(content);
        rec.origins.push((m.value as { origin?: unknown }).origin);
        rec.prompts.push(typeof content === 'string' ? content : content.map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join(''));
        for (const a of turns[next++]!) {
          if ('say' in a) yield assistant([{ type: 'text', text: a.say }]);
          else if ('call' in a) {
            const c = a.call;
            const parts = c.parts ?? 1;
            for (let i = 1; i <= parts; i++) {
              const usage = { input_tokens: c.input, output_tokens: i === parts ? c.output : 1, cache_read_input_tokens: c.cacheRead ?? 0, cache_creation_input_tokens: c.cacheWrite ?? 0 };
              yield {
                type: 'assistant', parent_tool_use_id: c.parent ?? null, session_id: session, uuid: `${c.id}-${i}`,
                message: { id: c.id, role: 'assistant', model: c.model, content: [{ type: 'text', text: `part ${i}` }], usage },
              } as unknown as SDKMessage;
            }
          }
          else if ('apiError' in a) yield { ...(assistant([{ type: 'text', text: a.apiError }]) as object), error: 'unknown' } as unknown as SDKMessage;
          else if ('hang' in a) await new Promise(() => undefined);
          else if ('own' in a) {
            const id = `toolu_${++toolN}`;
            yield assistant([{ type: 'tool_use', id, name: a.own, input: a.input }]);
            const pre = await hook('PreToolUse', a.own, { tool_input: a.input, tool_use_id: id });
            if (denied(pre)) continue;
            if (a.error !== undefined) await hook('PostToolUseFailure', a.own, { tool_input: a.input, tool_use_id: id, error: a.error });
            else await hook('PostToolUse', a.own, { tool_input: a.input, tool_use_id: id, tool_response: a.output });
          } else if ('rt' in a) {
            const id = `toolu_${++toolN}`;
            const name = `mcp__rt__${a.rt}`;
            yield assistant([{ type: 'tool_use', id, name, input: a.input }]);
            const pre = await hook('PreToolUse', name, { tool_input: a.input, tool_use_id: id });
            if (denied(pre)) continue;
            const result = await (await client()).callTool({ name: a.rt, arguments: a.input });
            rec.rt.push({ name: a.rt, result });
            await hook('PostToolUse', name, { tool_input: a.input, tool_use_id: id, tool_response: result });
          } else {
            const r = a.result;
            await mkdir(dirname(transcript), { recursive: true });
            await appendFile(transcript, `${JSON.stringify({ turn: next, session })}\n`);
            const usage = { input_tokens: r.input ?? 10, output_tokens: r.output ?? 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 };
            const common = {
              type: 'result', is_error: r.error !== undefined || r.isError === true, num_turns: 1, total_cost_usd: r.cost, usage, session_id: session, uuid: `r-${next}`,
              modelUsage: { [PROFILE]: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costUSD: r.cost, canonicalModel: 'claude-sonnet-5-5' } },
              permission_denials: [], duration_ms: 1, duration_api_ms: 1, stop_reason: null, ...(r.origin ? { origin: r.origin } : {}),
            };
            yield (r.error !== undefined
              ? { ...common, subtype: r.subtype ?? 'error_max_turns', errors: [r.error] }
              : { ...common, subtype: 'success', result: r.text ?? '', ...(r.structured === undefined ? {} : { structured_output: r.structured }) }) as unknown as SDKMessage;
          }
        }
      }
      // Script done: wait for the input to end, as the CLI waits for more messages.
      while (!(await input.next()).done);
    })();

    return Object.assign(gen, {
      close() {
        rec.closed += 1;
        void gen.return(undefined);
      },
      async setMcpServers(s: Record<string, McpServerConfig>) {
        rec.setMcpServers.push(s);
        servers = { ...s };
        rtClient = null;
        return { added: [], removed: [], errors: {} };
      },
    }) as unknown as Query;
  };
  return { query: query as unknown as typeof import('@anthropic-ai/claude-agent-sdk').query, rec };
}
