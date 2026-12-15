// One event in words: the short phrase `gf run` prints after each event (`summarize`), the plain name of its kind
// (`eventTitle`) and the inspector's sentence about it (`explain`), put together as one timeline item. The names and
// sentences are ported from the reference client's `eventNames` and `explain`. Every person in them is a handle, as
// the event recorded it; the surface turns handles into names when it renders. Nothing here reads a tree, and only
// types are imported, so the browser can import it.
// @anchor support: event summaries, titles and explanations shared by gf run, the run timeline and live events
import type { EventKind, RunEvent } from '@glass-factory/runtime';

const SUMMARY_MAX = 120;
/** At most this many characters of a tool's result, arguments or a long explanation are shown. */
export const CARD_MAX = 2000;

const clip = (s: string, n = SUMMARY_MAX): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= n ? one : `${one.slice(0, n - 3)}...`;
};
/** At most this many characters of a failed tool's message go into its explanation. */
const RESULT_NOTE_MAX = 500;
/** The first `n` characters, line breaks kept. */
const head = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 3)}...`);

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** A short, kind-specific phrase for one event: where it happened, what it was, and the reason given. Max 120 characters. */
export function summarize(e: Pick<RunEvent, 'kind' | 'stage' | 'worker' | 'payload'>): string {
  const p = e.payload;
  const parts: string[] = [];
  switch (e.kind) {
    case 'entry.received':
      if (nonEmpty(p.provider) !== undefined) parts.push(`${nonEmpty(p.provider)}/${nonEmpty(p.event) ?? ''}`);
      break;
    case 'automation.matched':
    case 'run.started':
      parts.push(`automation ${nonEmpty(p.automation) ?? ''}`);
      break;
    case 'session.started':
    case 'session.resumed':
      parts.push(`worker ${e.worker ?? ''}`);
      break;
    case 'turn':
      parts.push(`worker ${e.worker ?? ''}`, `${typeof p.toolCalls === 'number' ? p.toolCalls : 0} tool calls`);
      if (nonEmpty(p.text) !== undefined) parts.push(`says: ${nonEmpty(p.text)}`);
      break;
    case 'tool.call':
      parts.push(`${nonEmpty(p.name) ?? ''}${e.worker ? ` by ${e.worker}` : ''}`);
      break;
    case 'tool.result':
      parts.push(`${nonEmpty(p.name) ?? ''} ${p.ok === true ? 'ok' : 'failed'}`);
      if (p.ok !== true && nonEmpty(p.content) !== undefined) parts.push(nonEmpty(p.content)!);
      break;
    default: {
      if (e.worker) parts.push(`worker ${e.worker}`);
      if (e.stage) parts.push(`stage ${e.stage}`);
      if (nonEmpty(p.gate) !== undefined) parts.push(`gate ${nonEmpty(p.gate)}`);
      if (nonEmpty(p.tool) !== undefined) parts.push(`tool ${nonEmpty(p.tool)}`);
      if (nonEmpty(p.rule) !== undefined) parts.push(`rule ${nonEmpty(p.rule)}`);
      if (nonEmpty(p.answer) !== undefined) parts.push(`answer "${nonEmpty(p.answer)}"`);
      if (typeof p.accepted === 'boolean') parts.push(p.accepted ? 'accepted' : 'refused');
      const why = nonEmpty(p.message) ?? nonEmpty(p.reason) ?? nonEmpty(p.summary);
      if (why !== undefined) parts.push(why);
    }
  }
  return clip(parts.join(', '));
}

/** Plain names for the event kinds, from the reference client's `eventNames` (only kinds the runtime writes). */
const EVENT_NAMES: Partial<Record<EventKind, string>> = {
  'entry.received': 'Command received',
  'automation.matched': 'Automation matched',
  'run.started': 'Run started',
  'session.started': 'Worker session opened',
  'skills.indexed': 'Worker skills indexed',
  'cost.reserved': 'Turn budget reserved',
  'cost.settled': 'Turn cost recorded',
  'tool.call': 'Tool requested',
  'tool.result': 'Tool result returned',
  'move.rejected': 'Move refused',
  'scope.entered': 'Scope entered',
  'gate.opened': 'Human decision requested',
  'gate.answered': 'Human answer recorded',
  'session.resumed': 'Worker session resumed',
  turn: 'Worker turn',
  'run.completed': 'Run completed',
  'dispatch.validated': 'Worker assignment checked',
  'stage.inline': 'Stage entered in the current session',
  'transition.judged': 'Next route proposed',
  'transition.validated': 'Next route checked',
  'transition.rejected': 'Next route refused',
  'gate.skipped': 'Gate not opened',
  'spawn.refused': 'Spawn refused',
  'run.stopped': 'Run stopped',
};

/** A short plain name for the event's kind; a kind without one is its own name with dots as spaces. */
export const eventTitle = (kind: string): string => EVENT_NAMES[kind as EventKind] ?? kind.split('.').join(' ');

/** A handle (privacy.ts `HANDLE`, repeated here so this module stays free of imports the browser cannot load). */
const HANDLE_ID = /^member-[a-z2-7]{6}$/;
/** An approver's name as a deployment records a room answer: `<handle> via <principal>` (D-29, P5-5), or a bare handle. */
const VIA_HANDLE = /^(member-[a-z2-7]{6})(?: via |$)/;
/** The label of an approver who is no room member: an operator's own answer, named by no handle. */
export const OPERATOR = 'operator';

/**
 * The handle an approver is shown as (ruling T6-5): its id when that is a handle (a local answer), else the handle its
 * name starts with (`<handle> via <principal>`), else `operator`. An id that is not a handle (a deployment's IAM ARN)
 * is never shown.
 */
export function approverHandle(v: unknown): string {
  if (v === null || typeof v !== 'object') return OPERATOR;
  const { id, name } = v as { id?: unknown; name?: unknown };
  if (typeof id === 'string' && HANDLE_ID.test(id)) return id;
  const m = typeof name === 'string' ? VIA_HANDLE.exec(name) : null;
  return m ? m[1]! : OPERATOR;
}

const money = (v: unknown): string => `$${(typeof v === 'number' && Number.isFinite(v) ? v : 0).toFixed(2)}`;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const sentence = (...parts: (string | undefined)[]): string => parts.filter((x): x is string => x !== undefined && x !== '').join(' ');

/**
 * The inspector's sentence for one event, ported from the reference client's `explain`. It assumes no tree, and holds
 * handles, never names: a gate answer names its approver by handle (`approverHandle`), never by an id that is not one.
 */
export function explain(e: RunEvent): string {
  const p = e.payload;
  const s = (k: string): string | undefined => nonEmpty(p[k]);
  const list = (k: string): number => (Array.isArray(p[k]) ? (p[k] as unknown[]).length : 0);
  const text = ((): string => {
    switch (e.kind) {
      case 'entry.received': {
        const fields = p.fields !== null && typeof p.fields === 'object' ? (p.fields as Record<string, unknown>) : {};
        const command = nonEmpty(fields.command);
        if (command !== undefined) return `A ${s('provider') ?? 'chat'} command /${command} arrived. The trigger selects an automation.`;
        return `A ${s('provider') ?? 'trigger'}${s('event') ? ` ${s('event')}` : ''} entry arrived. The trigger selects an automation.`;
      }
      case 'automation.matched':
        return e.treeRef ? `The entry matched the trigger in ${e.treeRef.file}.` : `The entry matched the ${s('automation') ?? ''} automation.`;
      case 'run.started':
        return `The engine created a run for the ${s('automation') ?? ''} automation. The recorded revisions identify its inputs.`;
      case 'session.started':
        return `The engine assembled the worker instructions and ${plural(list('tools'), 'tool', 'tools')}. Inspect the system prompt below.`;
      case 'skills.indexed':
        return `${plural(list('skills'), 'skill', 'skills')} indexed for this session. Indexing makes their instructions available to a worker.`;
      case 'session.resumed':
        return 'The engine resumed the worker session. Its next message carries what happened since its last turn.';
      case 'cost.reserved':
        return `The ledger reserved ${money(p.usd)} before the turn. The final charge is settled separately.`;
      case 'cost.settled':
        return `The ledger recorded ${money(p.actualUsd)} against a ${money(p.reservedUsd)} reservation.`;
      case 'turn':
        return e.source === 'scripted'
          ? 'The scripted harness recorded a worker turn. Open the transcript to compare the input, response and simulated token usage.'
          : 'The harness recorded a worker turn. Open the transcript to compare the input, response and token usage.';
      case 'stage.inline':
        return s('brief') !== undefined ? head(s('brief')!, CARD_MAX) : `Stage ${s('stage') ?? e.stage ?? ''} runs in the current session.`;
      case 'gate.opened':
        return sentence('The stage paused for a human decision.', s('reason'), s('outputs') && `Allowed answers are ${s('outputs')}.`);
      case 'gate.answered':
        return sentence(`${p.approver === undefined || p.approver === null ? 'A member' : approverHandle(p.approver)} ${p.accepted === false ? 'attempted' : 'answered'} ${s('answer') ?? ''}.`, s('reason'));
      case 'gate.skipped':
        return sentence(`Gate ${s('gate') ?? ''} did not open: its condition was judged not to hold.`, s('reason'));
      case 'tool.call':
        return `The worker requested ${s('name') ?? 'a tool'}. Follow the call to see the runtime decision and result.`;
      case 'tool.result': {
        // The tool card shows the result itself; a failure's message is short, and is repeated here.
        const content = s('content');
        if (p.ok !== true) return sentence(`${s('name') ?? 'The tool'} failed.`, content !== undefined ? head(content, RESULT_NOTE_MAX) : undefined);
        return content === undefined ? `${s('name') ?? 'The tool'} returned no content.` : `${s('name') ?? 'The tool'} returned ${plural(content.length, 'character', 'characters')}. The tool card shows the result.`;
      }
      case 'move.rejected':
      case 'spawn.refused':
        return sentence(`${s('tool') ?? 'The move'} was refused.`, s('message'));
      case 'transition.judged':
        return sentence(`The worker proposed edge ${typeof p.choice === 'number' ? p.choice + 1 : '?'}.`, s('reason'));
      case 'transition.validated':
        return sentence(`The carrier accepted the route from ${s('stage') ?? e.stage ?? ''} to ${s('to') ?? ''}.`, s('reason'));
      case 'transition.rejected':
        return sentence(`The carrier refused the route from ${s('stage') ?? e.stage ?? ''}.`, s('message'));
      case 'dispatch.validated':
        return sentence(`The carrier checked that stage ${s('stage') ?? e.stage ?? ''} can be dispatched.`, s('reason'));
      case 'scope.entered':
        return sentence(`The worker entered the scope at stage ${s('stage') ?? ''}.`, s('reason'));
      case 'run.completed':
        return 'The run reached completion.';
      case 'run.stopped':
        return sentence('The run stopped.', s('message') ?? s('reason'));
      default:
        return s('message') ?? s('reason') ?? s('text') ?? 'Inspect the recorded fields in the event envelope.';
    }
  })();
  return text.trim() === '' ? 'Inspect the recorded fields in the event envelope.' : text;
}

/** The longest tool name a timeline row shows. */
const TOOL_MAX = 80;

/** One row of a run's timeline. `call` ties together the events of one tool call: its request, refusal and result. */
export interface TimelineItem {
  seq: number;
  time: string;
  kind: RunEvent['kind'];
  source: RunEvent['source'];
  stage: string | null;
  title: string;
  summary: string;
  explanation: string;
  scripted: boolean;
  call: string | null;
  /** The component that recorded the event (`engine`, `carrier`, `hooks.tap` and so on). */
  component: RunEvent['component'];
  /** The tool the event names (`payload.tool`, else `payload.name`), cut to 80 characters, or null. */
  tool: string | null;
}

/** The tool call an event belongs to: `payload.call`, or a tool request's and result's own `payload.id`. */
export const callOf = (e: Pick<RunEvent, 'kind' | 'payload'>): string | null =>
  nonEmpty(e.payload.call) ?? ((e.kind === 'tool.call' || e.kind === 'tool.result') ? nonEmpty(e.payload.id) ?? null : null);

export function timelineItem(e: RunEvent): TimelineItem {
  return {
    seq: e.seq,
    time: e.time,
    kind: e.kind,
    source: e.source,
    stage: e.stage,
    title: eventTitle(e.kind),
    summary: summarize(e),
    explanation: explain(e),
    scripted: e.source === 'scripted',
    call: callOf(e),
    component: e.component,
    tool: (() => {
      const t = nonEmpty(e.payload.tool) ?? nonEmpty(e.payload.name);
      return t === undefined ? null : head(t, TOOL_MAX);
    })(),
  };
}

/**
 * A run event as a live update carries it: the envelope fields the clients read (the run page appends by run and seq,
 * the Architecture tab lights `component`), and of the payload only what the run page's path and refusals read, by
 * kind. A tool's output or a model turn never goes to every socket: the timeline item next to it holds the capped
 * card text, and the inspector reads the whole event on request.
 */
export type LiveEvent = Pick<RunEvent, 'run' | 'seq' | 'kind' | 'component' | 'payload'>;

const LIVE_PAYLOAD: Partial<Record<EventKind, readonly string[]>> = {
  'gate.opened': ['gate'],
  'gate.answered': ['gate', 'accepted'],
  'move.rejected': ['tool', 'rule', 'message'],
  'spawn.refused': ['tool', 'rule', 'message'],
  // An open run page shows a redrawn picture at its new version from the live event alone (D-31).
  'file.published': ['name', 'contentType', 'sha256', 'stage'],
};

export function liveEvent(e: RunEvent): LiveEvent {
  const payload: Record<string, unknown> = {};
  for (const key of LIVE_PAYLOAD[e.kind] ?? []) {
    const v = e.payload[key];
    if (typeof v === 'boolean') payload[key] = v;
    else if (typeof v === 'string') payload[key] = head(v, CARD_MAX);
  }
  return { run: e.run, seq: e.seq, kind: e.kind, component: e.component, payload };
}
