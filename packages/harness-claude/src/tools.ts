// The tools a Claude session is offered. Runtime tools (the foreman tools, finish) are served in process by the `rt`
// MCP server and loaded up front; their calls go back to the driver. The tree's MCP servers are the session's own
// tools, as Claude Code configs.
// @anchor support: serves the runtime tools to Claude Code in process and maps the tree's MCP servers to Claude Code configs
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { ToolDef, ToolResult } from '@glass-factory/runtime';
import { jsonSchemaToZod } from './schema-to-zod.ts';

/** The `mcpServers` key of the runtime tools: Claude Code names them `mcp__rt__<name>`. */
export const RT = 'rt';
const PREFIX = `mcp__${RT}__`;

/** The runtime tool's own name for an SDK tool name, or null when it is not a runtime tool. */
export const runtimeName = (sdkName: string): string | null => (sdkName.startsWith(PREFIX) ? sdkName.slice(PREFIX.length) : null);

type CallToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

/** A runtime tool result as MCP content: text as is, anything else as JSON; `ok: false` is an MCP error result. */
export function toCallToolResult(r: ToolResult): CallToolResult {
  const text = typeof r.content === 'string' ? r.content : (JSON.stringify(r.content) ?? String(r.content));
  return { content: [{ type: 'text', text }], ...(r.ok ? {} : { isError: true }) };
}

/**
 * The `rt` server for a turn's runtime tools. Each call waits on `onCall`, which resolves when the driver sends the
 * tool's result. `alwaysLoad` keeps the tools out of tool search (on by default), so the model sees them from turn 1;
 * `timeoutMs` bounds a call (the driver may run a whole child run inside one).
 */
export function runtimeServer(defs: ToolDef[], onCall: (name: string, args: Record<string, unknown>) => Promise<ToolResult>, timeoutMs: number): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: RT,
    alwaysLoad: true,
    timeout: timeoutMs,
    tools: defs.map((d) => tool(d.name, d.description, jsonSchemaToZod(d.inputSchema), async (args) => toCallToolResult(await onCall(d.name, args as Record<string, unknown>)))),
  });
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): v is Record<string, string> => isObj(v) && Object.values(v).every((x) => typeof x === 'string');

/**
 * The tree's `mcpServers` (common.schema.json `mcpServerEntry`: `command` with `args`/`env`, or `url` with `headers`)
 * as Claude Code configs. A `url` whose path ends in `/sse` is an SSE server, any other an HTTP one. The name `rt` is
 * the runtime tools' (`harness.mcp-reserved`); an entry of another shape is refused (`harness.mcp-server`).
 */
export function treeMcpServers(servers: Record<string, unknown>): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const [name, e] of Object.entries(servers)) {
    if (name === RT) throw new Error(`harness.mcp-reserved: the MCP server name "${RT}" is reserved for the runtime tools`);
    const bad = () => new Error(`harness.mcp-server: MCP server "${name}" needs a command or a url`);
    if (!isObj(e)) throw bad();
    if (typeof e.command === 'string') {
      if (e.args !== undefined && !(Array.isArray(e.args) && e.args.every((a) => typeof a === 'string'))) throw bad();
      if (e.env !== undefined && !strings(e.env)) throw bad();
      out[name] = { type: 'stdio', command: e.command, ...(e.args ? { args: e.args as string[] } : {}), ...(e.env ? { env: e.env as Record<string, string> } : {}) };
    } else if (typeof e.url === 'string') {
      if (e.headers !== undefined && !strings(e.headers)) throw bad();
      let path: string;
      try {
        path = new URL(e.url.trim()).pathname;
      } catch {
        throw bad();
      }
      const headers = e.headers ? { headers: e.headers as Record<string, string> } : {};
      out[name] = path.replace(/\/+$/, '').endsWith('/sse') ? { type: 'sse', url: e.url.trim(), ...headers } : { type: 'http', url: e.url.trim(), ...headers };
    } else throw bad();
  }
  return out;
}
