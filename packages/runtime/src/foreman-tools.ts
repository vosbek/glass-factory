// The foreman tools (D-5): the only way the foreman moves a run. Each call states its reason, is type-checked here,
// checked by the carrier, and becomes visible events. `interpret` never carries a move out; it returns the action for
// the run engine.
// @anchor deviation D-5 L-10: the orchestration tools, each needing a reason, are the only way a driving session moves the run; ask_requester only records its question
import type { Carrier, Decision, Verdict } from './carrier/carrier.ts';
import { ROOT_SCOPE, scopeLabel, type ReadonlyGraph } from './carrier/graph.ts';
import type { EventInput, EventKind } from './events/envelope.ts';
import type { ToolCall, ToolDef } from './harness/port.ts';
import type { RunState, ScopeRunState } from './run-state.ts';

export type ForemanAction =
  | { kind: 'dispatch'; stage: string }
  | { kind: 'transition'; stage: string; to: string }
  /** `scope` is a scope key: `ROOT_SCOPE` (the empty string) for the root. */
  | { kind: 'enter'; scope: string; stage: string }
  | { kind: 'gate-open'; stage: string; gate: string }
  | { kind: 'gate-skip'; stage: string; gate: string }
  | { kind: 'ask-requester'; question: string }
  | { kind: 'spawn'; worker: string; brief: string }
  | { kind: 'finish'; summary: string };

export interface Interpretation {
  decision: Decision;
  action: ForemanAction | null;
  /** In order. Empty only for an accepted `finish`, whose completion the engine records. */
  events: EventInput[];
}

const S52 = 'SPEC.md §5.2';
const S53 = 'SPEC.md §5.3';
const D5 = 'DEVIATIONS.md D-5';

// ---------------------------------------------------------------------------------------------------------------
// Schemas

type FieldType = 'string' | 'integer' | 'boolean' | 'verdicts';
type Fields = Array<[name: string, type: FieldType, description: string]>;

const nonEmpty = { type: 'string', minLength: 1 };
const verdictSchema = {
  type: 'object',
  properties: {
    edge: { type: 'integer', minimum: 0, description: 'Index of the edge in its ordered list, from 0.' },
    holds: { type: 'boolean', description: 'Whether the edge\'s `when` holds.' },
    reason: { ...nonEmpty, description: 'Why it holds or does not.' },
  },
  required: ['edge', 'holds', 'reason'],
  additionalProperties: false,
};
const schemaOf: Record<FieldType, Record<string, unknown>> = {
  string: nonEmpty,
  integer: { type: 'integer', minimum: 0 },
  boolean: { type: 'boolean' },
  verdicts: { type: 'array', items: verdictSchema },
};

const VERDICTS = 'Your judgement of every edge up to and including the chosen one: edges are evaluated in order, so each earlier conditional edge must be judged not to hold.';
const REASON = 'Why you are making this move. Shown in the run trace.';

const SPECS: Array<{ name: string; description: string; fields: Fields }> = [
  {
    name: 'dispatch_stage',
    description: 'Run the current stage of a scope (or, before the scope\'s first stage, the start target you entered by).',
    fields: [['stage', 'string', 'Stage name.']],
  },
  {
    name: 'transition',
    description: 'Leave a stage by one of its `to` edges, after all its gates are answered or judged not to open.',
    fields: [['stage', 'string', 'The stage being left.'], ['verdicts', 'verdicts', VERDICTS], ['choice', 'integer', 'Index of the edge taken, from 0.']],
  },
  {
    name: 'enter_scope',
    description: 'Enter a scope by one of its `start.to` edges.',
    fields: [
      ['scope', 'string', 'The name of the stage that opens the nested scope, or "/" for the root scope.'],
      ['verdicts', 'verdicts', VERDICTS],
      ['choice', 'integer', 'Index of the start edge taken, from 0.'],
    ],
  },
  {
    name: 'judge_gate',
    description: 'Judge whether a stage\'s next gate opens. A gate without `when` always opens. An opened gate pauses the run until a person answers.',
    fields: [['stage', 'string', 'Stage name.'], ['gate', 'string', 'Gate name.'], ['opens', 'boolean', 'True when the gate opens.']],
  },
  {
    name: 'open_gate',
    description: 'Open a stage\'s next gate: the run pauses until a person answers.',
    fields: [['stage', 'string', 'Stage name.'], ['gate', 'string', 'Gate name.']],
  },
  {
    name: 'ask_requester',
    description: 'Ask the person who started the run a question.',
    fields: [['question', 'string', 'The question.']],
  },
  {
    name: 'spawn_worker',
    description: 'Start a worker as a child run with a brief; its result comes back to you.',
    fields: [['worker', 'string', 'Worker name.'], ['brief', 'string', 'What the worker is to do.']],
  },
  {
    name: 'finish',
    description: 'End the run.',
    fields: [['summary', 'string', 'What the run did.']],
  },
];

const FIELDS = new Map(SPECS.map((s) => [s.name, s.fields]));

export const FOREMAN_TOOLS: ToolDef[] = SPECS.map(({ name, description, fields }) => ({
  name,
  description,
  inputSchema: {
    type: 'object',
    properties: {
      ...Object.fromEntries(fields.map(([f, t, d]) => [f, { ...schemaOf[t], description: d }])),
      reason: { ...nonEmpty, description: REASON },
    },
    required: [...fields.map(([f]) => f), 'reason'],
    additionalProperties: false,
  },
}));

const WITH_BLUEPRINT = ['dispatch_stage', 'transition', 'enter_scope', 'judge_gate', 'open_gate', 'ask_requester'];
const WITHOUT_BLUEPRINT = ['spawn_worker', 'ask_requester', 'finish'];

/** The tools the foreman is offered: the blueprint moves with a blueprint; spawn, ask and finish without. */
export function toolsFor(graph: ReadonlyGraph | null): ToolDef[] {
  const names = graph ? WITH_BLUEPRINT : WITHOUT_BLUEPRINT;
  return names.map((n) => FOREMAN_TOOLS.find((t) => t.name === n)!);
}

// ---------------------------------------------------------------------------------------------------------------
// Argument checks

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** The first bad field, as `[field, what it must be]`, or null. */
function badArg(fields: Fields, args: Record<string, unknown>): [string, string] | null {
  const known = new Set([...fields.map(([f]) => f), 'reason']);
  for (const k of Object.keys(args)) if (!known.has(k)) return [k, 'not a field of this tool'];
  for (const [f, t] of fields) {
    const v = args[f];
    if (t === 'string' && !isText(v)) return [f, 'a non-empty string'];
    if (t === 'integer' && !isIndex(v)) return [f, 'an integer from 0'];
    if (t === 'boolean' && typeof v !== 'boolean') return [f, 'true or false'];
    if (t === 'verdicts') {
      if (!Array.isArray(v)) return [f, 'an array of {edge, holds, reason}'];
      for (const [i, x] of v.entries()) {
        const at = `${f}[${i}]`;
        if (!isObj(x)) return [at, 'an object {edge, holds, reason}'];
        for (const k of Object.keys(x)) if (!['edge', 'holds', 'reason'].includes(k)) return [`${at}.${k}`, 'not a field of a verdict'];
        if (!isIndex(x.edge)) return [`${at}.edge`, 'an integer from 0'];
        if (typeof x.holds !== 'boolean') return [`${at}.holds`, 'true or false'];
        if (!isText(x.reason)) return [`${at}.reason`, 'a non-empty string'];
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Interpretation

type Refusal = Extract<Decision, { ok: false }>;
const refuse = (rule: string, spec: string, message: string): Refusal => ({ ok: false, rule, message, spec });
/** The scope in event fields: "/" for the root (as enter_scope names it), so a stage named "root" is not confused with it. */
const scopeName = (key: string): string => (key === ROOT_SCOPE ? '/' : key);

/**
 * Turn one foreman tool call into a carrier decision, the action for the engine (null when refused) and the events.
 * `caller` is the worker of the calling session: the parent of a spawn.
 */
export function interpret(call: ToolCall, carrier: Carrier, state: RunState, caller: string): Interpretation {
  const graph = carrier.graph;
  const args = isObj(call.args) ? call.args : {};
  const reason = isText(args.reason) ? args.reason : null;
  const where: { stage?: string | null; scope?: string | null } = {};

  const event = (kind: EventKind, component: string, spec: string, payload: Record<string, unknown>): EventInput => ({
    kind, source: 'runtime', component, spec: [spec], worker: caller, ...where,
    payload: { tool: call.name, call: call.id, reason, ...payload },
  });
  const boundary = (d: Refusal, extra: Record<string, unknown> = {}): Interpretation => ({
    decision: d, action: null,
    events: [event('move.rejected', 'foreman-tools', d.spec, { rule: d.rule, message: d.message, ...extra })],
  });

  const fields = FIELDS.get(call.name);
  if (!fields) return boundary(refuse('tool.unknown', D5, `There is no foreman tool "${call.name}".`));
  if (reason === null)
    return boundary(refuse('tool.reason-missing', D5, `"${call.name}" needs a non-empty "reason": every move states why it is made.`));
  if (!toolsFor(graph).some((t) => t.name === call.name)) {
    const why = graph
      ? call.name === 'spawn_worker'
        ? 'the factory has a blueprint, and the blueprint determines all spawning'
        : 'the factory has a blueprint, so the run ends when the root scope reaches end'
      : 'the factory has no blueprint, so there are no scopes, stages or gates';
    const spec = call.name === 'spawn_worker' ? S52 : S53;
    return boundary(refuse('move.not-available', spec, `"${call.name}" is not available: ${why}.`));
  }
  const bad = badArg(fields, args);
  if (bad) return boundary(refuse('tool.bad-args', D5, `"${call.name}" argument "${bad[0]}" must be ${bad[1]}.`), { field: bad[0] });

  // Every field is now present and well typed.
  const { reason: _r, ...given } = args;
  const str = (k: string) => args[k] as string;
  const verdicts = () => args.verdicts as Verdict[];
  const choice = () => args.choice as number;
  const refusedBy = (d: Refusal, kind: EventKind = 'move.rejected', extra: Record<string, unknown> = {}): Interpretation => ({
    decision: d, action: null,
    events: [event(kind, 'carrier', d.spec, { ...given, ...extra, rule: d.rule, message: d.message })],
  });
  const scopeOf = (key: string): ScopeRunState | null => (Object.hasOwn(state.scopes, key) ? state.scopes[key]! : null);
  const setStage = (stage: string) => {
    const key = graph?.stages.get(stage)?.scope;
    where.stage = stage;
    where.scope = key === undefined ? null : scopeName(key);
  };
  const OK: Decision = { ok: true };

  /**
   * Run-state checks the carrier leaves to its caller, for a move on a known stage: the caller drives the stage's scope
   * (SPEC.md §5.3: the enclosing scope's worker drives execution of that scope); with `atStage`, the stage is the
   * current one of a scope not yet done; with `dispatched`, it has been dispatched.
   */
  const stageGuard = (stage: string, check: { atStage: boolean; dispatched: string | null }): Refusal | null => {
    const node = graph!.stages.get(stage)!;
    const scopeNode = graph!.scopes.get(node.scope)!;
    const label = scopeLabel(node.scope);
    if (caller !== scopeNode.worker)
      return refuse('move.wrong-worker', S53, `"${caller}" cannot move stage "${stage}": ${label} is driven by "${scopeNode.worker}".`);
    const ss = scopeOf(node.scope);
    if (check.atStage && !(ss && !ss.done && ss.current === stage)) {
      const at = !ss || ss.current === null ? 'has not reached a stage' : ss.done ? 'already reached end' : `is at "${ss.current}"`;
      return refuse('move.not-current', S53, `Stage "${stage}" is not the current stage: ${label} ${at}.`);
    }
    if (check.dispatched !== null && !ss?.dispatched)
      return refuse(check.dispatched, S53, `Stage "${stage}" has not been dispatched yet; dispatch it with dispatch_stage first.`);
    return null;
  };

  switch (call.name) {
    case 'dispatch_stage': {
      const stage = str('stage');
      setStage(stage);
      const node = graph!.stages.get(stage);
      if (node) {
        const g = stageGuard(stage, { atStage: false, dispatched: null });
        if (g) return refusedBy(g);
        const ss = scopeOf(node.scope);
        if (!ss || ss.current === null)
          return refusedBy(refuse('dispatch.not-entered', S53, `${scopeLabel(node.scope)} has not been entered; enter the scope with enter_scope first.`));
        // A retry happens inside the worker's session, not by dispatching again.
        if (ss.current === stage && ss.dispatched && !ss.done)
          return refusedBy(refuse('dispatch.already-dispatched', S53, `Stage "${stage}" is already dispatched; it cannot be dispatched again before it is left.`));
      }
      const key = node?.scope ?? ROOT_SCOPE;
      const d = carrier.validateDispatch(stage, scopeOf(key) ?? { scope: key, current: null, done: false });
      if (!d.ok) return refusedBy(d);
      return { decision: d, action: { kind: 'dispatch', stage }, events: [event('dispatch.validated', 'carrier', S53, given)] };
    }

    case 'transition': {
      const stage = str('stage');
      setStage(stage);
      if (graph!.stages.has(stage)) {
        const g = stageGuard(stage, { atStage: true, dispatched: 'transition.not-dispatched' });
        if (g) return refusedBy(g, 'transition.rejected');
        // A stage that opens a nested scope completes when that scope reaches end (SPEC.md §5.3).
        if (graph!.scopes.has(stage) && !scopeOf(stage)?.done)
          return refusedBy(refuse('transition.scope-unfinished', S53, `Stage "${stage}" cannot be left: ${scopeLabel(stage)} has not reached end.`), 'transition.rejected');
      }
      const mine = state.gates.filter((g) => g.stage === stage);
      const answers = Object.fromEntries(mine.filter((g) => g.status === 'answered' && typeof g.answer === 'string').map((g) => [g.gate, g.answer!]));
      const notOpened = mine.filter((g) => g.status === 'skipped').map((g) => g.gate);
      const d = carrier.validateTransition(stage, verdicts(), choice(), answers, notOpened);
      if (!d.ok) return refusedBy(d, 'transition.rejected');
      const to = graph!.stages.get(stage)!.to[choice()]!.to;
      return {
        decision: d,
        action: { kind: 'transition', stage, to },
        events: [
          event('transition.judged', 'foreman-tools', S53, { stage, verdicts: verdicts(), choice: choice() }),
          event('transition.validated', 'carrier', S53, { stage, choice: choice(), to }),
        ],
      };
    }

    case 'enter_scope': {
      const name = str('scope');
      // "/" can never be a stage name (SPEC.md §5.3), so it names the root scope without ambiguity.
      const key = name === '/' ? ROOT_SCOPE : name;
      where.scope = scopeName(key);
      const scopeNode = graph!.scopes.get(key);
      if (scopeNode) {
        const label = scopeLabel(key);
        if (caller !== scopeNode.worker)
          return refusedBy(refuse('move.wrong-worker', S53, `"${caller}" cannot enter ${label}: it is driven by "${scopeNode.worker}".`));
        const own = scopeOf(key);
        // end completes a scope (SPEC.md §5.3): a nested scope that reached end is not entered again while its stage is
        // current; a loop back into the stage goes through a transition, which deletes the scope's state.
        if (key !== ROOT_SCOPE && own?.done)
          return refusedBy(refuse('move.scope-done', S53, `${label} already reached end; leave its stage "${key}" with transition.`));
        if (own && !own.done && own.current !== null)
          return refusedBy(refuse('move.not-current', S53, `${label} was already entered and is at "${own.current}".`));
        if (key !== ROOT_SCOPE) {
          const parentKey = graph!.stages.get(key)!.scope;
          const parent = scopeOf(parentKey);
          if (!parent || parent.done || parent.current !== key)
            return refusedBy(refuse('move.not-current', S53, `${label} can be entered only while its stage "${key}" is the current stage of ${scopeLabel(parentKey)}.`));
          if (!parent.dispatched)
            return refusedBy(refuse('enter.not-dispatched', S53, `${label} can be entered only after its stage "${key}" is dispatched.`));
        }
      }
      const d = carrier.validateEnter(key, verdicts(), choice());
      if (!d.ok) return refusedBy(d);
      const stage = graph!.scopes.get(key)!.start[choice()]!.to;
      return { decision: d, action: { kind: 'enter', scope: key, stage }, events: [event('scope.entered', 'carrier', S53, { ...given, stage })] };
    }

    case 'judge_gate':
    case 'open_gate': {
      const stage = str('stage');
      const gate = str('gate');
      const opens = call.name === 'open_gate' || args.opens === true;
      setStage(stage);
      if (graph!.stages.has(stage)) {
        const g = stageGuard(stage, { atStage: true, dispatched: 'gate.not-dispatched' });
        if (g) return refusedBy(g);
      }
      const mine = state.gates.filter((g) => g.stage === stage);
      if (mine.some((g) => g.gate === gate && g.status === 'open'))
        return refusedBy(refuse('gate.order', S53, `Gate "${gate}" of stage "${stage}" is already open and waiting for an answer.`));
      const resolved = mine.filter((g) => g.status !== 'open').map((g) => g.gate);
      const d = opens ? carrier.validateGateOpen(stage, gate, resolved) : carrier.validateGateSkip(stage, gate, resolved);
      if (!d.ok) return refusedBy(d);
      const g = graph!.stages.get(stage)!.gates.find((x) => x.name === gate)!;
      return opens
        ? { decision: d, action: { kind: 'gate-open', stage, gate }, events: [event('gate.opened', 'carrier', S53, { ...given, gate, prompt: g.prompt, outputs: g.outputs })] }
        : { decision: d, action: { kind: 'gate-skip', stage, gate }, events: [event('gate.skipped', 'carrier', S53, { ...given, gate, when: g.when })] };
    }

    case 'spawn_worker': {
      const worker = str('worker');
      const d = carrier.validateSpawn(caller, worker);
      const pc = { parent: caller, child: worker };
      if (!d.ok) return refusedBy(d, 'spawn.refused', pc);
      return { decision: d, action: { kind: 'spawn', worker, brief: str('brief') }, events: [event('spawn.validated', 'carrier', S52, { ...given, ...pc })] };
    }

    case 'ask_requester':
      return { decision: OK, action: { kind: 'ask-requester', question: str('question') }, events: [event('requester.asked', 'foreman-tools', D5, given)] };

    case 'finish':
      return { decision: OK, action: { kind: 'finish', summary: str('summary') }, events: [] };
  }
  /* c8 ignore next */
  return boundary(refuse('tool.unknown', D5, `There is no foreman tool "${call.name}".`));
}
