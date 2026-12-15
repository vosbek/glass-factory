// The curated teaching data, and nothing else (R-10, L-23). These are reading suggestions the surface adds beside
// what an event cites: a related rule and method per event kind, the guided review's five steps, and the hand-kept
// tables of the reference client (R-14, F14). Every id here is checked against the committed graphs by
// test/guide.test.ts, so a renumbered statement or a renamed method fails the build. Only types are imported, so the
// browser imports this too.
// @anchor deviation L-23: curated related rules, guided-review steps and title tables, checked against the committed graphs
import type { RunEvent } from '@glass-factory/runtime';

/**
 * A related rule and, when one helps, the method to read. Keyed by event kind, or by `kind#rule` for a refusal by
 * one rule. `symbol` is a declaration name or `Class.member`. Ported from the reference client's `lessons`.
 */
export const RELATED: Record<string, { statement: string; symbol?: string }> = {
  'automation.matched': { statement: 'S-083', symbol: 'startRun' },
  'run.started': { statement: 'S-084', symbol: 'startRun' },
  'scope.entered': { statement: 'S-071', symbol: 'Carrier.validateEnter' },
  'dispatch.validated': { statement: 'S-068', symbol: 'Carrier.validateDispatch' },
  'stage.inline': { statement: 'S-066', symbol: 'Run.dispatch' },
  'gate.opened': { statement: 'S-078', symbol: 'Carrier.validateGateOpen' },
  'gate.answered': { statement: 'S-080', symbol: 'answerGate' },
  'transition.judged': { statement: 'S-074', symbol: 'interpret' },
  'transition.validated': { statement: 'S-073', symbol: 'Carrier.validateTransition' },
  'run.completed': { statement: 'S-072', symbol: 'Run.complete' },
  'move.rejected#run.not-running': { statement: 'S-079', symbol: 'Run.call' },
};

/**
 * Classes the runtime graph cannot name, because they are not exported, and the module that declares each (ledger
 * ruling T5-1). A `Class.member` symbol of one of these resolves to the module node; every other class resolves to
 * its own `rt:symbol:` node. The test checks that the module declares the class and the member.
 */
export const PRIVATE_CLASSES: Record<string, string> = {
  Run: 'rt:module:packages/runtime/src/engine.ts',
};

/** Short titles for rules, by statement id (the reference's `ruleTitles`; its wording wins over `ruleNames`). */
export const RULE_TITLES: Record<string, string> = {
  'S-029': 'Harness reasoning effort',
  'S-041': 'Secret names and values',
  'S-053': 'Who can start a worker',
  'S-062': 'A leaf stage and its prompt',
  'S-066': 'An inline stage',
  'S-087': 'Match every trigger filter',
  'S-088': 'Recognized triggers and filters',
  'S-092': 'Runner environment',
  'S-104': 'Webhook authentication',
  'S-114': 'Unique scorer names',
  'S-121': 'Benchmark configurations',
  'S-077': 'Ordered human gates',
  'S-078': 'Opening a gate',
  'S-079': 'A satisfactory human answer',
  'S-080': 'Routing by a gate answer',
  'S-081': 'The reviewer’s prompt',
  'S-082': 'Stage labels and identity',
  'S-083': 'At least one trigger',
};

/**
 * The walkthrough's related rules (Codex's reader), one block per section rather than one link per row (R-15):
 * the trigger section's, and the stages section's for leaf stages and for gates. Curated by hand (L-23).
 */
export const WALKTHROUGH_RULES = { trigger: ['S-083'], leafStage: ['S-062'], gate: ['S-079'] } as const;

/** Plain titles for the runtime graph's packages, by package name (the reference's `packageTitles`). */
export const PACKAGE_TITLES: Record<string, string> = {
  runtime: 'Run engine',
  tree: 'Factory definitions',
  surface: 'Shared surface',
  'surface-app': 'Surface app',
  aws: 'AWS services',
  infra: 'Deployment stacks',
  'agent-host': 'Agent host',
  'harness-claude': 'Worker harness',
  tools: 'Developer tools',
};

/** The sentence shown for a statement's link to the code that carries it (the reference's `explanations`). */
export const LINK_NOTES: Record<string, string> = {
  'S-029': 'The Claude adapter checks the requested effort against its supported levels before opening a session.',
  'S-036': 'The tree validator checks factory.yaml against the required fields in the factory schema.',
  'S-041': 'The AWS adapter resolves declared names in Secrets Manager when a worker needs the values.',
  'S-053': 'The carrier checks the requesting worker before allowing another worker to start.',
  'S-073': 'The carrier checks the proposed edge and requires verdicts for earlier alternatives.',
  'S-074': 'The worker supplies a verdict for each condition it evaluates. The runtime checks the proposed choice.',
  'S-077': 'The carrier checks earlier gates before allowing the next one to open.',
  'S-078': 'The carrier checks the gate order and prevents the worker from skipping an unconditional gate.',
  'S-082': 'The surface uses the display name as a label and groups events by the original stage key.',
  'S-088': 'The CLI checks each tree’s trigger provider, event and filter names against the project vocabulary.',
  'S-092': 'The agent host renders the runner image and setup commands into a Dockerfile.',
  'S-104': 'The webhook handler authenticates incoming requests before starting a run.',
  'S-114': 'The tree validator compares scorer names across files and reports duplicates.',
  'S-121': 'The tree validator checks configuration names and flags references to missing workers.',
};

/** Statements an example prefers, in order, when a selection links to several (the reference's `examples`). */
export const EXAMPLE_ORDER: string[] = [
  'S-079', 'S-087', 'S-066', 'S-081', 'S-080', 'S-041', 'S-053', 'S-092', 'S-104', 'S-114', 'S-121', 'S-029', 'S-088', 'S-089', 'S-036',
];

/**
 * One step of the guided review. `summary` restates the spec rule; `local` says what this runtime does about it,
 * and is set only when a deviation applies. `eventKind` is the event that shows the step in a run.
 */
export interface GuideStep {
  key: string;
  title: string;
  statement: string;
  deviation?: string;
  symbol?: string;
  eventKind: string;
  summary: string;
  local?: string;
}

/** The five steps of one review, in order (the reference's Spec & app `steps`, checked against SPEC.md). */
export const GUIDED_REVIEW: GuideStep[] = [
  {
    key: 'match-request',
    title: 'Match request',
    statement: 'S-087',
    symbol: 'matchEntry',
    eventKind: 'automation.matched',
    summary: 'A trigger’s filter keys must all match the entry; a key the filter leaves out matches any value.',
  },
  {
    key: 'enter-stage',
    title: 'Enter stage',
    statement: 'S-066',
    symbol: 'Run.dispatch',
    eventKind: 'stage.inline',
    summary: 'When a stage’s worker is the worker of its scope, the stage runs inline in that worker’s session.',
  },
  {
    key: 'show-prompt',
    title: 'Show prompt',
    statement: 'S-081',
    symbol: 'gateCard',
    eventKind: 'gate.opened',
    summary: 'A gate’s prompt says what to present to the human reviewer and what decision is needed.',
  },
  {
    key: 'pause-for-review',
    title: 'Pause for review',
    statement: 'S-079',
    deviation: 'D-15',
    symbol: 'Carrier.validateGateAnswer',
    eventKind: 'move.rejected',
    summary: 'Once a gate opens, the stage pauses until a human response satisfies the gate’s outputs.',
    local:
      'The engine refuses every move while the gate is open. An answer satisfies outputs when its first word or phrase is one of the alternatives outputs lists; outputs that list no alternatives accept any non-empty answer.',
  },
  {
    key: 'choose-route',
    title: 'Choose route',
    statement: 'S-080',
    symbol: 'answerGate',
    eventKind: 'transition.validated',
    summary: 'The stage’s outgoing edges may refer to a gate’s answer by the gate’s name.',
  },
];

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The words a recorded step shows beside its event (the reference's `runExample` outcomes). */
function outcome(e: RunEvent): string {
  const p = e.payload;
  switch (e.kind) {
    case 'automation.matched':
      return `Matched ${text(p.automation)}`;
    case 'stage.inline':
      return `${e.worker ?? ''} entered ${e.stage ?? text(p.stage)}`;
    case 'gate.opened':
      return `“${text(p.prompt)}”`;
    case 'move.rejected':
      return `${text(p.tool)} refused while the gate was open`;
    case 'transition.validated':
      return `${text(p.stage)} → ${text(p.to)}`;
    default:
      return e.kind;
  }
}

/**
 * Each guided-review step with the event that shows it in this run, or null when the run never recorded one. Only
 * events of the loaded spec and runtime commits count, when `loaded` is given. Pause for review takes a refusal by
 * `run.not-running` between the gate's opening and its accepted answer; Choose route takes the route out of the
 * gated stage after that answer, never a transition elsewhere.
 */
export function guideFor(
  events: RunEvent[],
  loaded?: { specCommit: string; runtimeCommit: string },
): { step: GuideStep; event: { seq: number; kind: string; outcome: string } | null }[] {
  const own = loaded ? events.filter((e) => e.specCommit === loaded.specCommit && e.runtimeCommit === loaded.runtimeCommit) : events;
  const opened = own.find((e) => e.kind === 'gate.opened');
  const answer = opened && own.find((e) => e.kind === 'gate.answered' && e.payload.accepted === true && e.stage === opened.stage && e.seq > opened.seq);
  return GUIDED_REVIEW.map((step) => {
    const found = own.find((e) => {
      if (e.kind !== step.eventKind) return false;
      if (e.kind === 'move.rejected') return !!opened && e.seq > opened.seq && (!answer || e.seq < answer.seq) && e.payload.rule === 'run.not-running';
      if (e.kind === 'transition.validated') return !!opened && !!answer && e.seq > answer.seq && e.payload.stage === opened.stage;
      return true;
    });
    return { step, event: found ? { seq: found.seq, kind: found.kind, outcome: outcome(found) } : null };
  });
}
