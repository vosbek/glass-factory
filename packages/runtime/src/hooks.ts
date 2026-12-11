// The hook pipeline that wraps every tool call a session makes (DEVIATIONS.md D-2 for fences, SPEC.md §4 for networkPolicy).
// @anchor deviation D-2 D-1: every tool call passes the fence, leak and egress hooks (D-2) and the ledger's per-session turn count (D-1)
import type { Tree } from '@glass-factory/tree';
import type { EventInput } from './events/envelope.ts';
import { redact } from './events/redact.ts';
import type { ToolCall, ToolHost, ToolResult } from './harness/port.ts';
import { limitsFor, type LedgerPort } from './ledger.ts';
import type { SessionSpec } from './session-spec.ts';

export type HookVerdict = { allow: true } | { allow: false; rule: string; message: string };

/** Where hooks put their events: the run's `EventBus` on the driver, a collector on a worker host (its step's events). */
export interface HookBus {
  emit(e: EventInput): unknown;
}

export interface HookContext {
  run: string;
  session: string;
  worker: string;
  spec: SessionSpec;
  bus: HookBus;
}

export interface Hook {
  name: string;
  /** A quiet hook's verdict is not listed in the verdicts the tap reports (the tap itself). */
  quiet?: boolean;
  pre?(ctx: HookContext, c: ToolCall): Promise<HookVerdict>;
  post?(ctx: HookContext, c: ToolCall, r: ToolResult): Promise<ToolResult>;
}

export interface RecordedVerdict {
  hook: string;
  allow: boolean;
  rule?: string;
  message?: string;
}

const recorded = new WeakMap<ToolCall, RecordedVerdict[]>();

/** The verdicts the pre hooks have given so far for this call object. */
export const verdictsFor = (c: ToolCall): RecordedVerdict[] => recorded.get(c) ?? [];

/**
 * Runs every `pre` in order (the first refusal wins: the tool is not called and the result is
 * `{ ok: false, content: message }`), then the tool, then every `post` in order. Post hooks also run on a refusal,
 * so the tap sees the result and the leak scan covers the refusal message.
 */
export function wrapHost(host: ToolHost, hooks: Hook[], ctxFor: (session: string) => HookContext): ToolHost {
  return {
    async call(session, c) {
      const ctx = ctxFor(session);
      const list: RecordedVerdict[] = [];
      recorded.set(c, list);
      let result: ToolResult | null = null;
      for (const h of hooks) {
        if (!h.pre) continue;
        const v = await h.pre(ctx, c);
        if (!h.quiet) list.push(v.allow ? { hook: h.name, allow: true } : { hook: h.name, allow: false, rule: v.rule, message: v.message });
        if (!v.allow) {
          result = { id: c.id, ok: false, content: v.message };
          break;
        }
      }
      if (result === null) {
        try {
          result = await host.call(session, c);
        } catch (err) {
          result = { id: c.id, ok: false, content: describeThrown(err) };
        }
      }
      for (const h of hooks) if (h.post) result = await h.post(ctx, c, result);
      return result;
    },
  };
}

function describeThrown(err: unknown): string {
  if (err instanceof Error) return String(err);
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/**
 * Every tool call is one agent "turn" (a tool round-trip) in this local runtime: `maxTurns` bounds tool calls per
 * session. The engine does not call `ledger.turn` anywhere else.
 */
export function ledgerHook(ledger: LedgerPort, maxTurns: number): Hook {
  return {
    name: 'ledger',
    async pre(ctx) {
      const d = await ledger.turn(ctx.session, maxTurns);
      return d.ok ? { allow: true } : { allow: false, rule: d.rule, message: d.message };
    },
  };
}

interface Fence {
  tool: string;
  re: RegExp;
  reason: string;
}

/** Reads `x-glass-factory.fences` from the tree. `tool` is a tool name or `*`; `deny` is a regex over `JSON.stringify(args)`. */
export function fenceHook(tree: Tree): Hook {
  const ext = tree.factory['x-glass-factory'];
  const raw = ext && typeof ext === 'object' ? (ext as Record<string, unknown>)['fences'] : undefined;
  const fences: Fence[] = [];
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) throw new Error('x-glass-factory.fences must be a list');
    raw.forEach((f: unknown, i) => {
      const o = f as Record<string, unknown> | null;
      if (!o || typeof o['tool'] !== 'string' || typeof o['deny'] !== 'string' || typeof o['reason'] !== 'string') {
        throw new Error(`fence ${i}: needs string tool, deny and reason`);
      }
      let re: RegExp;
      try {
        re = new RegExp(o['deny']);
      } catch (e) {
        throw new Error(`fence ${i}: invalid deny regex: ${(e as Error).message}`);
      }
      fences.push({ tool: o['tool'], re, reason: o['reason'] });
    });
  }
  return {
    name: 'fence',
    async pre(_ctx, c) {
      const text = JSON.stringify(c.args);
      for (const [i, f] of fences.entries()) {
        if ((f.tool === '*' || f.tool === c.name) && f.re.test(text)) {
          return { allow: false, rule: `fence.${i}`, message: f.reason };
        }
      }
      return { allow: true };
    },
  };
}

type Found = { host: string } | { bad: string };

/**
 * One canonical form for every host, through the URL parser: a bare host is parsed like a URL (bare IPv6 gets
 * brackets first), then brackets and trailing dots are dropped. Returns null when the value cannot be a host:
 * empty, a scheme-less `//` prefix, a `/` in a bare host, or anything the parser refuses (port above 65535, ...).
 */
export function normHost(raw: string): string | null {
  let h = raw.trim();
  if (h === '' || h.startsWith('//')) return null;
  if (!h.includes('://')) {
    if (h.includes('/')) return null;
    const colons = (h.match(/:/g) ?? []).length;
    h = `http://${colons > 1 && !h.startsWith('[') ? `[${h}]` : h}`;
  }
  try {
    const n = new URL(h).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
    return n === '' ? null : n;
  } catch {
    return null;
  }
}

function hostsIn(v: unknown, out: Found[], seen: Set<object>): void {
  if (v === null || typeof v !== 'object' || seen.has(v)) return;
  seen.add(v);
  if (Array.isArray(v)) {
    for (const x of v) hostsIn(x, out, seen);
    return;
  }
  for (const [k, x] of Object.entries(v)) {
    if (k === 'url' || k === 'host') {
      const items = Array.isArray(x) ? x : [x];
      if (!Array.isArray(x) && x !== null && typeof x === 'object') {
        out.push({ bad: JSON.stringify(x) });
        continue;
      }
      for (const item of items) {
        if (typeof item !== 'string') {
          out.push({ bad: JSON.stringify(item) ?? String(item) });
        } else {
          let n: string | null = null;
          try {
            n = normHost(k === 'url' ? new URL(item).hostname : item);
          } catch {
            n = null;
          }
          out.push(n === null ? { bad: item } : { host: n });
        }
      }
    } else {
      hostsIn(x, out, seen);
    }
  }
}

/**
 * Checks every `url` / `host` value (string, or array of strings) in the args against the session's `networkPolicy`.
 * Exact normalized host match, no wildcards. Argument inspection is best-effort and only looks at `url`/`host` keys;
 * network-level enforcement arrives with the runner sandbox in plan 4.
 */
export function egressHook(): Hook {
  return {
    name: 'egress',
    async pre(ctx, c) {
      const found: Found[] = [];
      hostsIn(c.args, found, new Set());
      const policy = ctx.spec.networkPolicy;
      const emit = (kind: 'egress.allowed' | 'egress.denied', payload: Record<string, unknown>) =>
        ctx.bus.emit({ kind, source: 'runtime', component: 'hooks.egress', session: ctx.session, worker: ctx.worker, payload: { tool: c.name, ...payload }, spec: ['SPEC.md §4'] });
      for (const f of found) {
        if ('bad' in f) {
          if (policy === null) continue;
          const message = `Egress refused: "${f.bad}" is not a URL this policy can check.`;
          emit('egress.denied', { url: f.bad, reason: 'unparseable' });
          return { allow: false, rule: 'egress.unparseable', message };
        }
        let why: string | null = null;
        if (policy !== null) {
          const allowed = policy['allowedHosts'];
          const denied = policy['deniedHosts'];
          const inList = (l: unknown) => Array.isArray(l) && l.some((x) => typeof x === 'string' && normHost(x) === f.host);
          if (inList(denied)) why = 'in deniedHosts';
          else if (Object.keys(policy).filter((k) => !k.startsWith('x-')).length === 0) why = 'the policy denies all egress';
          else if (allowed !== undefined && !inList(allowed)) why = 'not in allowedHosts';
        }
        if (why !== null) {
          emit('egress.denied', { host: f.host, reason: why });
          return { allow: false, rule: 'egress.denied', message: `Egress to "${f.host}" refused: ${why}.` };
        }
        emit('egress.allowed', { host: f.host });
      }
      return { allow: true };
    },
  };
}

/** Redacts secret values from the result content. The bus redacts its own events through `setSecrets`. */
export function leakHook(secretValues: string[]): Hook {
  return {
    name: 'leak',
    post: async (_ctx, _c, r) => ({ ...r, content: redact(r.content, secretValues).value }),
  };
}

/**
 * Put first among the hooks with a `pre`: `tool.call` goes out before any refusal; `tool.result` carries the verdicts of
 * every pre hook that ran. A post-only hook that changes the result (leak) goes before it, so the tap reports the result
 * as changed.
 */
export function tapHook(): Hook {
  const who = (ctx: HookContext) => ({ source: 'runtime' as const, component: 'hooks.tap', session: ctx.session, worker: ctx.worker });
  return {
    name: 'tap',
    quiet: true,
    async pre(ctx, c) {
      ctx.bus.emit({ kind: 'tool.call', ...who(ctx), payload: { id: c.id, name: c.name, args: c.args } });
      return { allow: true };
    },
    async post(ctx, c, r) {
      ctx.bus.emit({ kind: 'tool.result', ...who(ctx), payload: { id: c.id, name: c.name, ok: r.ok, content: r.content, verdicts: verdictsFor(c) }, outcome: r.ok ? 'ok' : 'failed' });
      return r;
    },
  };
}

/**
 * The hooks every tool call of a run passes through, in order. The leak hook has only a `post`, so it comes first: it
 * redacts the result before the tap writes `tool.result` (D-2), while the tap is still the first `pre`, so `tool.call`
 * goes out before any refusal.
 */
export function runHooks(tree: Tree, ledger: LedgerPort, secretValues: string[]): Hook[] {
  return [leakHook(secretValues), tapHook(), ledgerHook(ledger, limitsFor(tree).limits.maxTurns), fenceHook(tree), egressHook()];
}
