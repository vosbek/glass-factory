// Read models for runs: the runs list (one summary per run) and one run's detail, built only from the run's recorded
// events and saved state (design §7.1: every visible thing is an event). The tree, when given, supplies display
// labels and the gate prompts a reviewer reads (S-081, S-082); a run made on another tree commit is shown from its
// events alone. Every person is a handle, as the run recorded it.
// @anchor support: run summaries and run detail (timeline by stage, path, refusals, decisions, sessions, tool and gate cards)
import { compileGraph, isRunFileName, REQUESTER_HEADER, runFileType } from '@glass-factory/runtime';
import type { GateRecord, Graph, RunEvent, RunState } from '@glass-factory/runtime';
import { walkBlueprint } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { gateCard, stageLabel } from '../presentation.ts';
import { approverHandle, callOf, CARD_MAX, timelineItem } from './summary.ts';
import type { TimelineItem } from './summary.ts';
import { answerStep, DARK_NOTICE, runMatches } from './totals.ts';
import type { RunFilter, RunSummary } from './totals.ts';

export { DARK_NOTICE, TIMELINE_PAGE } from './totals.ts';

export interface DecisionView {
  from: string;
  to: string;
  /** The chosen edge's `when`, from the tree; null when unconditional or without a tree. */
  when: string | null;
  /** The worker's verdict on the chosen edge: `holds`, `does not hold`, or `not judged`. */
  verdict: string;
  reason: string;
  carrier: 'validated' | 'rejected';
  rule?: string;
}

export interface SessionView {
  worker: string;
  session: string;
  systemPrompt?: string;
  brief?: string;
  turns: TimelineItem[];
  skills: string[];
}

export interface ToolCard {
  seq: number;
  tool: string;
  args: string;
  /** At most `CARD_MAX` characters of the result; `fullChars` is its whole length. */
  result: string;
  truncated: boolean;
  fullChars: number;
  ms: number | null;
  costUsd: number | null;
  verdicts: { hook: string; verdict: string; reason?: string }[];
}

export interface GateCardView {
  stage: string;
  stageLabel: string;
  gate: string;
  prompt: string;
  alternatives: string[];
  /** The gate's `outputs` as the tree words it: what a written answer is asked for when fewer than two alternatives are listed. */
  outputs?: string;
  status: GateRecord['status'];
  openedAt?: string;
  /** `by` is a handle. */
  answer?: { by: string; at: string; decision: string; reason: string };
}

/**
 * A file the run published (D-31), at its latest version: a redraw publishes the same name again, and the newest
 * `file.published` event wins. `seq` is that event's, so a reader can ask for this version and no older one.
 */
export interface RunFileView {
  name: string;
  contentType: string;
  bytes: number;
  sha256: string | null;
  stage: string | null;
  seq: number;
}

export interface RunDetail {
  summary: RunSummary;
  darkNotice: string | null;
  revisions: { spec: string; tree: string; runtime: string };
  /** `answer` is an accepted gate answer, keyed by its gate, labelled with the answer (answerStep). */
  path: { kind: 'request' | 'stage' | 'gate' | 'answer' | 'end'; key: string; label: string; seq: number }[];
  refused: { seq: number; tool: string; rule: string; message: string }[];
  stages: { key: string; label: string; items: TimelineItem[] }[];
  decisions: DecisionView[];
  sessions: SessionView[];
  tools: ToolCard[];
  gates: GateCardView[];
  /** The run's published files, each at its latest version, in the order each name was first published. */
  files: RunFileView[];
  /**
   * What the run is about, as text for a caption: the request it was started with (handles, never names), else the
   * `label` of the first stage result that reports one (pocket-city's find stage reports the place it found), else ''.
   */
  subject: string;
}

/** What the server knows of a run besides its events and state. */
export interface RunContext {
  /** The tree commit now loaded; a run on another commit is historical. */
  loadedTreeCommit?: string;
  /** The automation's `displayName`, which the run does not record; the automation key stands in without it. */
  displayName?: string;
  /** The tree now loaded under the run's name: its stages' displayNames label the summary's path when it is current. */
  tree?: Tree | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Any string, empty included (summary.ts's `nonEmpty` drops empty ones). */
const asText = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

// ---------------------------------------------------------------------------------------------------------------
// Gates, as the events met them and the state now holds them

interface GateTrack {
  stage: string;
  gate: string;
  status: GateRecord['status'];
  openedAt?: string;
  answer?: { by: string; at: string; decision: string; reason: string };
  /** What the gate.opened event recorded, for a run shown without its tree. */
  prompt?: string;
  outputs?: string;
}

const handleOf = (v: unknown): string => (isObj(v) && typeof v.id === 'string' ? v.id : '');

/**
 * Every gate opening, skip and accepted answer in event order; then the state's record of each gate overrides its
 * latest opening, since the state is what an answer is checked against (its `openedAt` above all).
 */
function gateTracks(events: RunEvent[], state: RunState | null): GateTrack[] {
  const out: GateTrack[] = [];
  const latest = (stage: string, gate: string): GateTrack | undefined =>
    out.findLast((g) => g.stage === stage && g.gate === gate);
  for (const e of events) {
    if (e.kind !== 'gate.opened' && e.kind !== 'gate.answered' && e.kind !== 'gate.skipped') continue;
    const p = e.payload;
    const stage = e.stage ?? asText(p.stage) ?? '';
    const gate = asText(p.gate) ?? '';
    if (e.kind === 'gate.opened') {
      out.push({ stage, gate, status: 'open', openedAt: e.time, prompt: asText(p.prompt), outputs: asText(p.outputs) });
    } else if (e.kind === 'gate.skipped') {
      out.push({ stage, gate, status: 'skipped' });
    } else if (p.accepted !== false) {
      const g = latest(stage, gate);
      if (g && g.status === 'open') {
        g.status = 'answered';
        g.answer = { by: approverHandle(p.approver), at: e.time, decision: asText(p.answer) ?? '', reason: asText(p.reason) ?? '' };
      }
    }
  }
  for (const r of state?.gates ?? []) {
    let g = latest(r.stage, r.gate);
    if (!g) out.push((g = { stage: r.stage, gate: r.gate, status: r.status }));
    g.status = r.status;
    if (r.openedAt !== undefined) g.openedAt = r.openedAt;
    if (r.status === 'answered') {
      g.answer = { by: approverHandle(r.approver), at: r.at ?? '', decision: r.answer ?? '', reason: r.reason ?? '' };
    } else delete g.answer;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Summaries

/** The entry text and requester handle, from the requester block of the run's first message (D-6). */
function requestOf(events: RunEvent[]): { request: string; requester: string | null } {
  const marker = `\n${REQUESTER_HEADER}\n`;
  for (const e of events) {
    if (e.kind !== 'turn' || typeof e.payload.message !== 'string') continue;
    const m = e.payload.message;
    const at = m.indexOf(marker);
    if (at < 0) continue;
    // The block is JSON.stringify(payload, null, 2): its own closing brace is the first one at the start of a line.
    const rest = m.slice(at + marker.length);
    const end = rest.indexOf('\n}');
    try {
      const block = JSON.parse(end < 0 ? rest : rest.slice(0, end + 2)) as Obj;
      return { request: asText(block.text) ?? '', requester: handleOf(block.requester) || null };
    } catch {
      return { request: '', requester: null };
    }
  }
  return { request: '', requester: null };
}

/** The `label` of the first stage result (`child.completed` final) that reports a non-empty one, else ''. */
function resultLabel(events: RunEvent[]): string {
  for (const e of events) {
    if (e.kind !== 'child.completed' || !isObj(e.payload.final)) continue;
    const label = e.payload.final.label;
    if (typeof label === 'string' && label.trim() !== '') return label.trim();
  }
  return '';
}

/** The subject of a run's files: its request, else the first stage result's label (RunDetail.subject). */
export function runSubject(events: RunEvent[]): string {
  return requestOf(events).request.trim() || resultLabel(events);
}

/**
 * The run's published files, each at its latest version (RunDetail.files). Only a name a run file may have counts; the
 * content type is the one the name gives, so an event cannot make a page pass for a picture.
 */
export function runFiles(events: RunEvent[]): RunFileView[] {
  const out = new Map<string, RunFileView>();
  for (const e of events) {
    if (e.kind !== 'file.published') continue;
    const p = e.payload;
    const name = asText(p.name);
    if (name === undefined || !isRunFileName(name)) continue;
    // A name published again keeps its place in the order, at its new version.
    out.set(name, {
      name,
      contentType: runFileType(name)!,
      bytes: typeof p.bytes === 'number' && Number.isFinite(p.bytes) ? p.bytes : 0,
      sha256: asText(p.sha256) ?? null,
      stage: asText(p.stage) ?? e.stage,
      seq: e.seq,
    });
  }
  return [...out.values()];
}

function statusOf(events: RunEvent[], gates: GateTrack[]): RunState['status'] {
  for (let i = events.length - 1; i >= 0; i--) {
    const k = events[i]!.kind;
    if (k === 'run.completed') return 'completed';
    if (k === 'run.stopped') return 'stopped';
  }
  return gates.some((g) => g.status === 'open') ? 'waiting' : 'running';
}

function summaryOf(events: RunEvent[], state: RunState | null, ctx: RunContext, gates: GateTrack[]): RunSummary {
  const first = events[0];
  const started = events.find((e) => e.kind === 'run.started');
  const automation = state?.automation ?? asText(started?.payload.automation) ?? '';
  const treeCommit = state?.treeCommit ?? first?.treeCommit;
  const startedAt = state?.startedAt ?? first?.time ?? '';
  let costUsd = 0;
  let scripted = false;
  let workflow: string | null = null;
  for (const e of events) {
    if (e.cost) costUsd += e.cost.usd;
    if (e.source === 'scripted') scripted = true;
    if (workflow === null && e.workflow !== null) workflow = e.workflow;
  }
  return {
    id: state?.id ?? first?.run ?? '',
    tree: state?.tree ?? first?.tree ?? '',
    automation,
    displayName: ctx.displayName ?? automation,
    workflow,
    mode: state ? state.mode : started && 'mode' in started.payload ? (asText(started.payload.mode) ?? null) : (first?.mode ?? null),
    status: state?.status ?? statusOf(events, gates),
    startedAt,
    updatedAt: events.at(-1)?.time ?? startedAt,
    costUsd,
    openGates: gates.filter((g) => g.status === 'open').length,
    scripted,
    ...requestOf(events),
    events: events.length,
    historical: ctx.loadedTreeCommit !== undefined && treeCommit !== ctx.loadedTreeCommit,
    build: { spec: first?.specCommit ?? '', runtime: first?.runtimeCommit ?? '' },
    answers: gates.filter((g) => g.status === 'answered' && g.answer).map((g) => ({ stage: g.stage, gate: g.gate, ...g.answer! })),
    path: [],
  };
}

/** One summary per run, newest first, kept when they match `filter`. */
export function runSummaries(items: ({ events: RunEvent[]; state: RunState | null } & RunContext)[], filter: RunFilter = {}): RunSummary[] {
  return items
    .map(({ events, state, ...ctx }) => {
      const s = summaryOf(events, state, ctx, gateTracks(events, state));
      const meta = stageMetadata(s.historical ? null : (ctx.tree ?? null));
      return { ...s, path: pathOf(events, (key) => stageLabel(key, meta.get(key) ?? {}).label).map((p) => p.label) };
    })
    .filter((s) => runMatches(s, filter))
    .sort((a, b) => (a.startedAt === b.startedAt ? (a.id < b.id ? 1 : -1) : a.startedAt < b.startedAt ? 1 : -1));
}

// ---------------------------------------------------------------------------------------------------------------
// Detail

const clipCard = (s: string): string => (s.length <= CARD_MAX ? s : s.slice(0, CARD_MAX));

function verdictsOf(v: unknown): ToolCard['verdicts'] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObj).map((x) => {
    const reason = asText(x.message) ?? asText(x.rule);
    return { hook: asText(x.hook) ?? '', verdict: x.allow === false ? 'deny' : 'allow', ...(x.allow === false && reason !== undefined ? { reason } : {}) };
  });
}

function toolCard(call: RunEvent | null, result: RunEvent | null): ToolCard {
  const head = (call ?? result)!;
  const content = result ? (asText(result.payload.content) ?? '') : '';
  let args = '';
  if (call && call.payload.args !== undefined) {
    try {
      args = clipCard(JSON.stringify(call.payload.args) ?? '');
    } catch {
      args = '';
    }
  }
  return {
    seq: head.seq,
    tool: asText(head.payload.name) ?? '',
    args,
    result: clipCard(content),
    truncated: content.length > CARD_MAX,
    fullChars: content.length,
    ms: result?.durationMs ?? call?.durationMs ?? null,
    costUsd: result?.cost?.usd ?? null,
    verdicts: verdictsOf(result?.payload.verdicts),
  };
}

function decisionOf(e: RunEvent, judged: RunEvent | undefined, graph: Graph | null): DecisionView {
  const p = e.payload;
  const from = asText(p.stage) ?? e.stage ?? '';
  const choice = typeof p.choice === 'number' ? p.choice : -1;
  const edge = graph?.stages.get(from)?.to[choice];
  const verdicts = Array.isArray(judged?.payload.verdicts) ? judged.payload.verdicts : Array.isArray(p.verdicts) ? p.verdicts : [];
  const chosen = verdicts.filter(isObj).find((v) => v.edge === choice);
  const why = asText((judged ?? e).payload.reason) ?? '';
  return {
    from,
    to: asText(p.to) ?? edge?.to ?? '',
    when: edge?.when ?? null,
    verdict: chosen ? (chosen.holds === true ? 'holds' : 'does not hold') : 'not judged',
    reason: (chosen && asText(chosen.reason)) || why,
    carrier: e.kind === 'transition.validated' ? 'validated' : 'rejected',
    ...(e.kind === 'transition.rejected' ? { rule: asText(p.rule) ?? '' } : {}),
  };
}

/** Display metadata (`displayName`, `description`) of every stage of the tree's blueprint, by stage key. */
function stageMetadata(tree: Tree | null): Map<string, Obj> {
  const out = new Map<string, Obj>();
  const bp = tree?.factory.blueprint;
  if (!isObj(bp)) return out;
  for (const s of walkBlueprint(bp).stages) out.set(s.name, s.stage);
  return out;
}

/**
 * Events that refuse a move. The engine stamps them with the stage the move named, even one the run is not at or that
 * does not exist, so they are never evidence that the run entered a stage.
 */
const isRefusal = (e: RunEvent): boolean =>
  e.kind === 'move.rejected' || e.kind === 'transition.rejected' || e.kind === 'spawn.refused' ||
  (e.kind === 'gate.answered' && e.payload.accepted === false);

/**
 * The timeline's grouping, shared by the path and the run's groups so the two cannot drift: an event belongs to its
 * own stage (unless it is a refusal), else to the stage another event of the same tool call names, else to the group
 * before it (`previous`), else to '' (before any stage).
 */
function stageResolver(events: RunEvent[]): (e: RunEvent, previous: string | null) => string {
  const stageOfCall = new Map<string, string>();
  for (const e of events) {
    const c = e.stage !== null && !isRefusal(e) ? callOf(e) : null;
    if (c !== null && !stageOfCall.has(c)) stageOfCall.set(c, e.stage!);
  }
  return (e, previous) => {
    const c = callOf(e);
    const own = isRefusal(e) ? null : e.stage;
    return own ?? (c !== null ? stageOfCall.get(c) : undefined) ?? previous ?? '';
  };
}

/**
 * The observed path of a run: the request, each stage it entered (in the timeline's grouping, so a refusal never adds
 * one), each gate opening, each accepted answer (Codex's "approve #25") and its end, each with the event that shows it.
 * `label` names a stage by its key.
 */
export function pathOf(events: RunEvent[], label: (key: string) => string): RunDetail['path'] {
  const stageAt = stageResolver(events);
  const path: RunDetail['path'] = [];
  let group: string | null = null;
  for (const e of events) {
    const stage = stageAt(e, group);
    if (group === null || group !== stage) {
      group = stage;
      if (stage !== '') path.push({ kind: 'stage', key: stage, label: label(stage), seq: e.seq });
    }
    if (e.kind === 'entry.received') path.push({ kind: 'request', key: 'request', label: 'Request', seq: e.seq });
    else if (e.kind === 'gate.opened') {
      const g = asText(e.payload.gate) ?? '';
      path.push({ kind: 'gate', key: g, label: g, seq: e.seq });
    } else if (e.kind === 'gate.answered' && e.payload.accepted !== false) {
      const said = answerStep(e.payload.answer);
      if (said) path.push({ kind: 'answer', key: asText(e.payload.gate) ?? '', label: said, seq: e.seq });
    } else if (e.kind === 'run.completed') path.push({ kind: 'end', key: 'end', label: 'Complete', seq: e.seq });
    else if (e.kind === 'run.stopped') path.push({ kind: 'end', key: 'stopped', label: 'Stopped', seq: e.seq });
  }
  return path;
}

/**
 * One run in full. Events are grouped by stage in order: an event belongs to its own stage (unless it is a refusal), else to the
 * stage another event of the same tool call names (a `dispatch_stage` request belongs to the stage it dispatches), else to the
 * group before it; events before any stage form the `Start` group, key ''. The tree is used only when the run was made
 * on the loaded commit (`ctx.loadedTreeCommit`, when given).
 */
export function runDetail(events: RunEvent[], state: RunState | null, tree: Tree | null, ctx: RunContext = {}): RunDetail {
  const gates = gateTracks(events, state);
  const summary = summaryOf(events, state, ctx, gates);
  const current = summary.historical ? null : tree;
  const graph = current ? compileGraph(current) : null;
  const meta = stageMetadata(current);
  const label = (key: string) => stageLabel(key, meta.get(key) ?? {});
  const first = events[0];

  const stageAt = stageResolver(events);

  const stages: RunDetail['stages'] = [];
  const path = pathOf(events, (key) => label(key).label);
  const refused: RunDetail['refused'] = [];
  const decisions: DecisionView[] = [];
  const sessions = new Map<string, SessionView>();
  const tools: ToolCard[] = [];
  const judged = new Map<string, RunEvent>();
  const calls = new Map<string, { event: RunEvent; index: number }>();
  let group: RunDetail['stages'][number] | null = null;

  for (const e of events) {
    const item = timelineItem(e);
    const p = e.payload;
    const c = item.call;
    // A refusal names the stage the worker asked for, which the run may never have entered: it stays where the run is.
    const stage = stageAt(e, group?.key ?? null);
    if (!group || group.key !== stage) {
      group = { key: stage, label: stage === '' ? 'Start' : label(stage).label, items: [] };
      stages.push(group);
    }
    group.items.push(item);

    if (e.session !== null && e.worker !== null) {
      let s = sessions.get(e.session);
      if (!s) sessions.set(e.session, (s = { worker: e.worker, session: e.session, turns: [], skills: [] }));
      if (e.kind === 'session.started' && typeof p.systemPrompt === 'string') s.systemPrompt = p.systemPrompt;
      if (e.kind === 'skills.indexed' && Array.isArray(p.skills))
        s.skills = p.skills.map((k) => (isObj(k) ? asText(k.name) : asText(k))).filter((k): k is string => k !== undefined);
      if (e.kind === 'stage.inline' && s.brief === undefined && typeof p.brief === 'string') s.brief = p.brief;
      if (e.kind === 'turn') s.turns.push(item);
    }

    switch (e.kind) {
      case 'move.rejected':
      case 'spawn.refused':
        refused.push({ seq: e.seq, tool: asText(p.tool) ?? '', rule: asText(p.rule) ?? '', message: asText(p.message) ?? '' });
        break;
      case 'transition.judged':
        if (c !== null) judged.set(c, e);
        break;
      case 'transition.validated':
      case 'transition.rejected':
        decisions.push(decisionOf(e, c !== null ? judged.get(c) : undefined, graph));
        break;
      case 'tool.call':
        if (c !== null) calls.set(c, { event: e, index: tools.length });
        tools.push(toolCard(e, null));
        break;
      case 'tool.result': {
        const req = c !== null ? calls.get(c) : undefined;
        if (req) tools[req.index] = toolCard(req.event, e);
        else tools.push(toolCard(null, e));
        break;
      }
    }
  }

  const gateViews: GateCardView[] = gates.map((g) => {
    const declared = graph?.stages.get(g.stage)?.gates.find((x) => x.name === g.gate);
    const card = declared ? gateCard(declared) : g.prompt !== undefined || g.outputs !== undefined
      ? gateCard({ prompt: g.prompt ?? '', outputs: g.outputs ?? '' })
      : { prompt: '', alternatives: [] };
    return {
      stage: g.stage,
      stageLabel: label(g.stage).label,
      gate: g.gate,
      ...card,
      outputs: declared?.outputs ?? g.outputs ?? '',
      status: g.status,
      ...(g.openedAt !== undefined ? { openedAt: g.openedAt } : {}),
      ...(g.answer ? { answer: g.answer } : {}),
    };
  });

  return {
    summary,
    darkNotice: summary.mode === 'dark' ? DARK_NOTICE : null,
    revisions: { spec: first?.specCommit ?? '', tree: state?.treeCommit ?? first?.treeCommit ?? '', runtime: first?.runtimeCommit ?? '' },
    path,
    refused,
    stages,
    decisions,
    sessions: [...sessions.values()],
    tools,
    gates: gateViews,
    files: runFiles(events),
    subject: runSubject(events),
  };
}
