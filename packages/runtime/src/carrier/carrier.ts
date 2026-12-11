// The carrier: checks every move the foreman requests against the pinned tree and refuses what the spec does not
// allow, naming the rule and the spec section. It never chooses a move and holds no run state; callers pass it in.
// @anchor deviation D-15 D-17: the carrier refuses a gate answer outside the gate's outputs and an edge taken without a verdict on every earlier edge
import type { Tree } from '@glass-factory/tree';
import { scopeLabel, type Edge, type ReadonlyGraph, type StageNode } from './graph.ts';

/** A worker's judgement of one edge's `when` (SPEC.md §5.3: edges in a conditional list are evaluated in order). */
export type Verdict = { edge: number; holds: boolean; reason: string };

/** The one refusal type for carrier, ledger and hook-adjacent code. */
export type Decision = { ok: true } | { ok: false; rule: string; message: string; spec: string };

/** What the caller knows about one scope of a run. `scope` is a scope key (`ROOT_SCOPE` for the root). */
export interface ScopeState {
  scope: string;
  /** The stage the scope is at; `null` before its first stage is dispatched. */
  current: string | null;
  /** True once the scope reached `end`. */
  done: boolean;
}

const S52 = 'SPEC.md §5.2';
const S53 = 'SPEC.md §5.3';
const S54 = 'SPEC.md §5.4';

const OK: Decision = { ok: true };
const refuse = (rule: string, spec: string, message: string): Decision => ({ ok: false, rule, message, spec });

const describeEdge = (i: number, e: Edge): string => (e.when === null ? `edge ${i} (to "${e.to}")` : `edge ${i} (to "${e.to}" when "${e.when}")`);

const QUOTES = '"\'`';
const TRAILING = '"\'`.;:!?';

/** Linear-time `trim().toLowerCase()` plus dropping leading quotes and trailing quotes/punctuation. */
const cleanAlt = (a: string): string => {
  const t = a.trim().toLowerCase();
  let start = 0;
  let end = t.length;
  while (start < end && QUOTES.includes(t.charAt(start))) start++;
  while (end > start && TRAILING.includes(t.charAt(end - 1))) end--;
  return t.slice(start, end).trim();
};

/**
 * Split on `,`, `/` and whitespace-delimited `or` (case-insensitive) in one linear pass, with no backtracking regex.
 * `named` is true when a `/` or an `or` separator was present.
 */
function splitAlternatives(text: string): { parts: string[]; named: boolean } {
  let named = text.includes('/');
  const parts: string[] = [];
  for (const piece of text.split(/[,/]/)) {
    const tokens = piece.split(/(\s+)/); // words at even indices, whitespace runs at odd ones
    let from = 0;
    let consumed = -1; // index of the last whitespace token an `or` separator used up
    for (let i = 2; i + 1 < tokens.length; i += 2) {
      if (tokens[i]!.toLowerCase() === 'or' && i - 1 > consumed) {
        parts.push(tokens.slice(from, i - 1).join(''));
        from = i + 2;
        consumed = i + 1;
        named = true;
      }
    }
    parts.push(tokens.slice(from).join(''));
  }
  return { parts, named };
}

/**
 * The alternatives of one list, or null when it is not a clean list: at least two alternatives, each one or two words
 * with no `(`, `)` or `:`, and named by "or" or "/" somewhere, or by commas alone when there are three or more (a
 * two-part comma phrase such as "Feedback, if any" is prose, not a choice).
 */
function cleanList(text: string): string[] | null {
  const split = splitAlternatives(text);
  const parts = split.parts.map(cleanAlt).filter((a) => a !== '');
  if (parts.length < 2) return null;
  if (!parts.every((a) => a.split(/\s+/).length <= 2 && !/[():]/.test(a))) return null;
  if (!split.named && parts.length < 3) return null;
  return parts;
}

/** The text inside the first `(...)` that holds no other parenthesis, or null; one linear scan. */
function firstParenthesised(text: string): string | null {
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '(') open = i;
    else if (c === ')') {
      if (open >= 0) return text.slice(open + 1, i);
      open = -1;
    }
  }
  return null;
}

/**
 * The alternatives a gate's `outputs` offers (D-15): split on `,`, `/` and ` or `, trimmed, lowercased, trailing
 * punctuation and quotes dropped. When the whole text is not a clean list, the alternatives are read from inside its
 * first parentheses, else from after its first colon (`A decision (approve/reject) and a reason`, `Decision: approve
 * or reject`). An empty result means `outputs` is free prose and any non-empty answer satisfies it.
 */
export function gateAlternatives(outputs: string): string[] {
  const whole = cleanList(outputs);
  if (whole) return whole;
  const paren = firstParenthesised(outputs);
  const colon = outputs.indexOf(':');
  const inner = paren !== null ? paren : colon >= 0 ? outputs.slice(colon + 1) : null;
  return (inner === null ? null : cleanList(inner)) ?? [];
}

/** Whether `answer` starts with `alt` as a whole word or phrase (`approve.` and `approve, ok` match; `approved` does not). */
const answerMatches = (answer: string, alt: string): boolean =>
  answer === alt || (answer.startsWith(alt) && !/[\p{L}\p{N}_-]/u.test(answer.charAt(alt.length)));

export class Carrier {
  constructor(
    private readonly tree: Tree,
    /** The compiled blueprint, or null without one. Read-only: the carrier never changes it. */
    readonly graph: ReadonlyGraph | null,
  ) {}

  /** Enter a scope by one of its `start.to` edges: the same ordered-edge rule as `validateTransition`. */
  validateEnter(scope: string, verdicts: Verdict[], choice: number): Decision {
    if (!this.graph) return this.noBlueprint();
    const node = this.graph.scopes.get(scope);
    if (!node) return refuse('scope.unknown', S53, `${scopeLabel(scope)} does not exist in the blueprint.`);
    return this.orderedEdges(`the start of ${scopeLabel(scope)}`, node.start, verdicts, choice);
  }

  /**
   * Dispatch a stage of a scope. With `current` null, only a target of the scope's `start` may run (the caller has
   * checked the chosen start edge with `validateEnter`). With `current` set — after a transition, or because a
   * stage-targeted run entered the scope at that stage — only `current` may run.
   */
  validateDispatch(stage: string, scopeState: ScopeState): Decision {
    if (!this.graph) return this.noBlueprint();
    const node = this.graph.stages.get(stage);
    if (!node) return this.unknownStage(stage);
    const where = scopeLabel(scopeState.scope);
    if (node.scope !== scopeState.scope) return refuse('dispatch.not-current', S53, `Stage "${stage}" is not in ${where}; it belongs to ${scopeLabel(node.scope)}.`);
    if (scopeState.done) return refuse('dispatch.not-current', S53, `${where} already reached end; no stage of it can be dispatched.`);
    if (scopeState.current !== null) {
      if (stage === scopeState.current) return OK;
      return refuse('dispatch.not-current', S53, `Only the current stage "${scopeState.current}" of ${where} can be dispatched, not "${stage}".`);
    }
    const starts = this.graph.scopes.get(scopeState.scope)?.start.map((e) => e.to) ?? [];
    if (starts.includes(stage)) return OK;
    return refuse('dispatch.not-current', S53, `${where} has not started; only a start target (${starts.map((s) => `"${s}"`).join(', ')}) can be dispatched, not "${stage}".`);
  }

  /**
   * Leave `stage` by edge `choice`.
   *
   * Gates: SPEC.md §5.3 says outgoing `to` edges may reference gate answers by gate name, but `when` is prose the
   * carrier cannot parse, so it cannot check that an edge agrees with an answer. What it enforces is the precondition:
   * every gate of the stage was checked before leaving. An unconditional gate always opens, so it must be in `answers`;
   * a conditional gate must be in `answers` or in `notOpened` (the caller's record that its `when` was judged not to hold).
   *
   * Edges: edges are evaluated in order, so choosing edge `i` needs a verdict for every edge before `i` judging it not to
   * hold, and a verdict for `i` judging it to hold. A single unconditional edge needs no verdict.
   */
  validateTransition(stage: string, verdicts: Verdict[], choice: number, answers: Record<string, string>, notOpened: string[] = []): Decision {
    if (!this.graph) return this.noBlueprint();
    const node = this.graph.stages.get(stage);
    if (!node) return this.unknownStage(stage);
    for (const gate of node.gates) {
      const answer = Object.hasOwn(answers, gate.name) ? answers[gate.name] : undefined;
      if (typeof answer === 'string' && answer.trim() !== '') continue;
      if (gate.when !== null && notOpened.includes(gate.name)) continue;
      const why = gate.when === null ? 'it has no `when`, so it always opens' : `it was not judged closed (when "${gate.when}")`;
      return refuse('transition.gate-unanswered', S53, `Stage "${stage}" cannot be left: gate "${gate.name}" has no answer, and ${why}.`);
    }
    return this.orderedEdges(`stage "${stage}"`, node.to, verdicts, choice);
  }

  /**
   * Open gate `gate` of `stage`. `opened` is the caller's ordered list of this stage's gates already resolved — opened
   * and answered, or judged not to open because their `when` did not hold. Gates are ordered pause points (SPEC.md
   * §5.3), so opening gate k needs gates 0..k-1 all in `opened`, and a resolved gate cannot open again.
   */
  validateGateOpen(stage: string, gate: string, opened: string[]): Decision {
    if (!this.graph) return this.noBlueprint();
    const node = this.graph.stages.get(stage);
    if (!node) return this.unknownStage(stage);
    const k = node.gates.findIndex((g) => g.name === gate);
    if (k < 0) return this.unknownGate(node, gate);
    if (opened.includes(gate)) return refuse('gate.order', S53, `Gate "${gate}" of stage "${stage}" is already resolved.`);
    const pending = node.gates.slice(0, k).filter((g) => !opened.includes(g.name));
    if (pending.length) {
      const names = pending.map((g) => `"${g.name}"`).join(', ');
      return refuse('gate.order', S53, `Gate "${gate}" of stage "${stage}" cannot open before ${names}: gates open in declared order.`);
    }
    return OK;
  }

  /**
   * Judge gate `gate` of `stage` not to open: allowed only when the gate has a `when`, since a gate without one opens
   * unconditionally (SPEC.md §5.3). Order and already-resolved rules are those of `validateGateOpen`.
   */
  validateGateSkip(stage: string, gate: string, resolved: string[]): Decision {
    const d = this.validateGateOpen(stage, gate, resolved);
    if (!d.ok) return d;
    const g = this.graph!.stages.get(stage)!.gates.find((x) => x.name === gate)!;
    if (g.when === null) return refuse('gate.unconditional', S53, `Gate "${gate}" of stage "${stage}" has no \`when\`, so it always opens; it cannot be judged not to open.`);
    return OK;
  }

  /**
   * Accept a human answer to a gate. The answer's first word or phrase (case-insensitive) must be one of the
   * alternatives in `outputs`; when `outputs` does not split into at least two alternatives, any non-empty answer is
   * accepted.
   */
  validateGateAnswer(stage: string, gate: string, answer: string): Decision {
    if (!this.graph) return this.noBlueprint();
    const node = this.graph.stages.get(stage);
    if (!node) return this.unknownStage(stage);
    const g = node.gates.find((x) => x.name === gate);
    if (!g) return this.unknownGate(node, gate);
    const said = answer.trim().toLowerCase();
    const alts = gateAlternatives(g.outputs);
    if (said === '') return refuse('gate.answer-outside-outputs', S53, `Gate "${gate}" of stage "${stage}" needs a non-empty answer${alts.length >= 2 ? `: one of ${alts.join(', ')}` : ''}.`);
    if (alts.length < 2 || alts.some((a) => answerMatches(said, a))) return OK;
    return refuse('gate.answer-outside-outputs', S53, `The answer to gate "${gate}" of stage "${stage}" must start with one of: ${alts.join(', ')}.`);
  }

  /**
   * Spawn `child` as a child run of `parent` (SPEC.md §5.2). With a blueprint the graph decides: a scope's worker
   * dispatches a stage whose worker differs as a child run, and nothing else spawns. Without one, `spawnableBy` decides:
   * omitted → only the foreman; `[]` → nobody; a list → exactly those workers.
   */
  validateSpawn(parent: string, child: string): Decision {
    for (const w of [parent, child])
      if (!Object.hasOwn(this.tree.workers, w)) return refuse('spawn.unknown-worker', S52, `Worker "${w}" does not exist in workers/.`);
    if (this.graph) {
      for (const s of this.graph.stages.values()) {
        const scopeWorker = this.graph.scopes.get(s.scope)?.worker;
        if (scopeWorker === parent && s.worker === child && s.worker !== scopeWorker) return OK;
      }
      return refuse('spawn.blueprint-defines', S52, `"${parent}" cannot spawn "${child}": the blueprint determines all spawning, and no scope driven by "${parent}" has a stage staffed by "${child}".`);
    }
    const allow = this.tree.workers[child]!.meta.spawnableBy;
    if (Array.isArray(allow)) {
      if (allow.includes(parent)) return OK;
      const list = allow.length ? `only ${allow.map((a) => `"${String(a)}"`).join(', ')} may spawn it` : 'its spawnableBy is [], so no worker may spawn it';
      return refuse('spawn.not-allowed', S52, `"${parent}" cannot spawn "${child}": ${list}.`);
    }
    if (this.tree.workers[parent]!.meta.workerRole === 'foreman') return OK;
    return refuse('spawn.not-allowed', S52, `"${parent}" cannot spawn "${child}": it omits spawnableBy, so only the foreman may spawn it.`);
  }

  /** A stage-targeted entry (SPEC.md §5.4). Any existing stage may be entered, disconnected ones included (§5.3). */
  validateStageEntry(stage: string): Decision {
    if (this.graph?.stages.has(stage)) return OK;
    const why = this.graph ? 'no stage of that name exists in the blueprint' : 'the factory has no blueprint';
    return refuse('entry.unknown-stage', S54, `Cannot enter stage "${stage}": ${why}.`);
  }

  private orderedEdges(from: string, list: Edge[], verdicts: Verdict[], choice: number): Decision {
    if (!Number.isInteger(choice) || choice < 0 || choice >= list.length)
      return refuse('transition.no-such-edge', S53, `${from} has ${list.length} edge(s) (0..${list.length - 1}); edge ${choice} does not exist.`);
    if (list.length === 1 && list[0]!.when === null) return OK;
    // An edge is judged only when it has verdicts and they all agree.
    const judged = (i: number): boolean | null => {
      const vs = verdicts.filter((x) => x.edge === i);
      if (!vs.length) return null;
      return vs.every((x) => x.holds) ? true : vs.every((x) => !x.holds) ? false : null;
    };
    for (let i = 0; i < choice; i++) {
      const j = judged(i);
      if (j === false) continue;
      const state = j === true ? 'was judged to hold' : 'was not judged';
      return refuse('transition.skipped-edge', S53, `${from}: ${describeEdge(i, list[i]!)} ${state}; edges are evaluated in order, so ${describeEdge(choice, list[choice]!)} cannot be taken until edge ${i} is judged not to hold.`);
    }
    if (judged(choice) !== true)
      return refuse('transition.skipped-edge', S53, `${from}: ${describeEdge(choice, list[choice]!)} was not judged to hold.`);
    return OK;
  }

  private noBlueprint(): Decision {
    return refuse('blueprint.absent', S53, 'The factory has no blueprint, so there are no scopes, stages or gates.');
  }

  private unknownStage(stage: string): Decision {
    return refuse('stage.unknown', S53, `Stage "${stage}" does not exist in the blueprint.`);
  }

  private unknownGate(node: StageNode, gate: string): Decision {
    const has = node.gates.length ? `its gates are ${node.gates.map((g) => `"${g.name}"`).join(', ')}` : 'it has no gates';
    return refuse('gate.unknown', S53, `Stage "${node.name}" has no gate "${gate}"; ${has}.`);
  }
}
