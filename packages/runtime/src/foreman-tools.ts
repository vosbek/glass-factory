// The foreman tools (D-5): the only way the foreman moves a run. Each call states its reason, is type-checked here,
// checked by the carrier, and becomes visible events. `interpret` never carries a move out; it returns the action for
// the run engine.
import type { Carrier, Decision, Verdict } from './carrier/carrier.ts';
import { ROOT_SCOPE, type Graph } from './carrier/graph.ts';
import type { EventInput, EventKind } from './events/envelope.ts';
import type { ToolCall, ToolDef } from './harness/port.ts';
import type { RunState } from './run-state.ts';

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
      ['scope', 'string', 'The name of the stage that opens the nested scope, or "/" for the root scope ("root" also names the root scope unless a stage is called root).'],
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
export function toolsFor(graph: Graph | null): ToolDef[] {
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
const scopeName = (key: string): string => (key === ROOT_SCOPE ? 'root' : key);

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
  const stageScope = (stage: string): string | null => graph?.stages.get(stage)?.scope ?? null;
  const setStage = (stage: string) => {
    const key = stageScope(stage);
    where.stage = stage;
    where.scope = key === null ? null : scopeName(key);
  };
  const OK: Decision = { ok: true };

  switch (call.name) {
    case 'dispatch_stage': {
      const stage = str('stage');
      setStage(stage);
      const key = stageScope(stage) ?? ROOT_SCOPE;
      const scopeState = Object.hasOwn(state.scopes, key) ? state.scopes[key]! : { scope: key, current: null, done: false };
      const d = carrier.validateDispatch(stage, scopeState);
      if (!d.ok) return refusedBy(d);
      return { decision: d, action: { kind: 'dispatch', stage }, events: [event('dispatch.validated', 'carrier', S53, given)] };
    }

    case 'transition': {
      const stage = str('stage');
      setStage(stage);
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
      // "/" can never be a stage name (SPEC.md §5.3); "root" is the root scope unless a stage opens a scope of that name.
      const key = name === '/' ? ROOT_SCOPE : graph!.scopes.has(name) ? name : name === 'root' ? ROOT_SCOPE : name;
      where.scope = scopeName(key);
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
      const mine = state.gates.filter((g) => g.stage === stage);
      if (mine.some((g) => g.gate === gate && g.status === 'open'))
        return boundary(refuse('gate.order', S53, `Gate "${gate}" of stage "${stage}" is already open and waiting for an answer.`), given);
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
