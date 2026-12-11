# Glass Factory runtime core (local) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run any OFS v0.1 tree end to end on this machine. A trigger is matched to an automation; the foreman drives the run through tools; the carrier checks every move against the pinned tree; stages run inline or as child runs; gates pause the run until a person answers; every step is an event written as JSONL telemetry. The harness is a scripted stand-in, and everything it produces is labelled "not spec semantics".

**Architecture:** A new package `@glass-factory/runtime` with ports and adapters. The parts that plan 4 replaces with AWS (event sink, run store, ledger store, harness, clock) are interfaces with local implementations. The carrier is pure: it validates moves and never chooses them. The run engine holds no AWS code, so the same engine runs on AgentCore later.

**Tech Stack:** Node 22, TypeScript 5.7+ (strict, NodeNext), vitest, `yaml` 2, npm workspaces; `@glass-factory/tree` from plan 1. No new runtime dependencies without a line in the task.

**Spec:** `docs/design/2026-12-11-glass-factory-design.md` (§5.1 one run end to end, §5.2 components, §5.3 conversation as context, §7.1 events, §7.2 telemetry, §9.2 milestone 2) and `vendor/open-factory-spec/SPEC.md` (§4, §5.2–§5.4). `conformance/statements.yaml` names every statement this plan turns from `planned` to `carried`.

## Global Constraints

- The spec wins. Where the design or this plan disagrees with `SPEC.md`, follow `SPEC.md` and log the difference in `DEVIATIONS.md` (approval rule: the owner has delegated approval to the build for this solo training project).
- The runtime names no tree, stage, worker or skill (`gf tree-names` enforces it). Spec words `foreman`, `start`, `end` are allowed.
- No AWS SDK, no model SDK, no network calls in this plan. Models are logical names only (`conformance/vocabulary.yaml` `models`).
- Every event the scripted harness produces has `source: 'scripted'`; the CLI prints "not spec semantics" beside it.
- Each foreman tool call carries a `reason` string (D-5). The run prompt is always the automation body; the triggering message and conversation excerpt travel beside it as `payload` labelled requester content (D-6). Gate answers record the approver (D-7).
- Caps (D-1): $20 per run, $100 per day, $500 total, `maxTurns` 50 per session, gate wait limit 7 days; a tree may lower them under `x-glass-factory.limits`.
- Event envelope `schemaVersion: 1`; changes are additive.
- Forbidden names never appear in tracked files, tests or commits; tests use invented names (`acmecorp`).
- Commits end with the session's Co-Authored-By and Claude-Session lines; push only the plan branch `plan-2-runtime-core`.

## Review Focus

1. A transition that skips an earlier conditional edge without judging it false: the carrier refuses it and says which edge was skipped (Task 3).
2. A gate answer that does not satisfy the gate's `outputs` vocabulary: refused with the allowed answers listed, the run stays paused (Task 3, Task 9).
3. A run resumed after the process restarts while paused at a gate: it continues from the saved state, with the same sessions (Task 9).
4. A stage-targeted automation entering a disconnected stage: allowed, and the scope still completes at `end` (Task 9).
5. A secret value appearing in a tool result: redacted before any event is written, and the redaction counted (Task 1, Task 7).

---

### Task 1: Package skeleton, event envelope and sinks

**Files:**
- Create: `packages/runtime/package.json` (`@glass-factory/runtime`, `type: module`, depends on `@glass-factory/tree`), `packages/runtime/tsconfig.json`, `packages/runtime/src/index.ts`
- Create: `packages/runtime/src/events/envelope.ts`, `packages/runtime/src/events/bus.ts`, `packages/runtime/src/events/redact.ts`
- Test: `packages/runtime/test/events.test.ts`

**Interfaces:**
- Produces: `EVENT_KINDS` (the 35 kinds in design §7.1, as a `const` array) and `type EventKind`.
- Produces: `interface RunEvent { schemaVersion: 1; run: string; seq: number; time: string; tree: string; treeCommit: string; runtimeCommit: string; specCommit: string; mode: string | null; workflow: string | null; scope: string | null; stage: string | null; worker: string | null; session: string | null; harness: string | null; model: string | null; kind: EventKind; source: 'runtime' | 'harness' | 'scripted' | 'person'; spec: string[]; treeRef: { file: string; lines?: [number, number] } | null; component: string; payload: Record<string, unknown>; cost: { usd: number; inputTokens: number; outputTokens: number } | null; durationMs: number | null; outcome: string | null; redactions: number }`.
- Produces: `interface EventSink { write(e: RunEvent): void }`; `class MemorySink implements EventSink { events: RunEvent[] }`; `class JsonlSink implements EventSink { constructor(path: string) }` (appends one JSON object per line, creates directories).
- Produces: `class EventBus { constructor(base: Pick<RunEvent, 'run' | 'tree' | 'treeCommit' | 'runtimeCommit' | 'specCommit'>, sinks: EventSink[], opts: { secrets?: string[]; clock?: () => Date }); emit(e: EventInput): RunEvent; setSecrets(values: string[]): void }` where `EventInput` is `RunEvent` minus `schemaVersion | run | seq | time | tree | treeCommit | runtimeCommit | specCommit | redactions`, with every other field optional except `kind`, `source`, `component` (defaults: nulls, `spec: []`, `payload: {}`).
- Produces: `redact(value: unknown, secrets: string[]): { value: unknown; count: number }` — replaces every occurrence of each secret (length ≥ 4) and every email address in any string, deep, with `[redacted]`.

- [ ] **Step 1: Write failing tests:** `seq` starts at 1 and increments per bus; `time` comes from the injected clock as ISO; an unknown kind is a type error (`// @ts-expect-error`) and a runtime throw; a payload holding a secret value and an email is written with both replaced and `redactions: 2`; `JsonlSink` writes one parseable line per event; `EVENT_KINDS` has exactly the design's 35 kinds.
- [ ] **Step 2: Run** `npx vitest run packages/runtime/test/events.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the files above; add the package to the root `tsconfig` references so `npm run typecheck` covers it.
- [ ] **Step 4: Run** the test and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): event envelope, bus, redaction and JSONL telemetry sink`.

### Task 2: Dispatcher — trigger to automation

**Files:**
- Create: `packages/runtime/src/dispatch.ts`
- Test: `packages/runtime/test/dispatch.test.ts`

**Interfaces:**
- Consumes: `Tree` from `@glass-factory/tree`.
- Produces: `interface Entry { provider: string; event: string; fields: Record<string, string>; schedule?: string; text?: string; requester?: { id: string; name: string }; excerpt?: string[] }`.
- Produces: `type Target = { kind: 'worker'; worker: string } | { kind: 'stage'; stage: string }`; `interface Match { automation: string; target: Target; prompt: string; payload: { requesterContent: true; text: string | null; requester: Entry['requester'] | null; excerpt: string[] }; treeRef: { file: string } }`.
- Produces: `matchEntry(tree: Tree, entry: Entry): Match[]` — in automation name order.

Rules: an automation matches when it is enabled (`enabled` absent or `true`), and any trigger has the same `provider` and `event`, and every key in that trigger's `filter` matches `entry.fields[key]` (string equality; an array filter value matches if any element equals), absent keys are wildcards; for `schedule/cron_fired`, `entry.schedule` must equal the trigger's `schedule.name` (an unnamed schedule matches `entry.schedule` undefined). Target: `stage` if declared, else `worker`, else the foreman's directory name. `prompt` is the automation body, unchanged. The excerpt is capped at 20 lines.

- [ ] **Step 1: Write failing tests** on small trees built in temp dirs: filter AND across two keys; absent key wildcard; array filter value; `enabled: false` never matches; omitted worker targets the foreman; stage target; two automations matching one entry both returned in name order; schedule name matching; the prompt equals the body exactly and the entry text is only in `payload`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `matchEntry`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): dispatcher matches triggers to automations`.

### Task 3: The carrier — move validation

**Files:**
- Create: `packages/runtime/src/carrier/graph.ts`, `packages/runtime/src/carrier/carrier.ts`
- Test: `packages/runtime/test/carrier.test.ts`

**Interfaces:**
- Produces: `interface Edge { to: string; when: string | null }` (a string edge is `{to, when: null}`); `interface Gate { name: string; prompt: string; outputs: string; when: string | null }`; `interface StageNode { name: string; scope: string; worker: string; prompt: { text: string } | { file: string } | null; inputs: string | null; outputs: string | null; gates: Gate[]; to: Edge[]; childScope: string | null }`; `interface ScopeNode { name: string; worker: string; start: Edge[]; stages: string[] }` (root scope name `root`; a nested scope is named after its stage).
- Produces: `compileGraph(tree: Tree): Graph | null` (`null` when the tree has no blueprint); `Graph = { scopes: Map<string, ScopeNode>; stages: Map<string, StageNode> }`.
- Produces: `type Verdict = { edge: number; holds: boolean; reason: string }`; `type Decision = { ok: true } | { ok: false; rule: string; message: string; spec: string }`.
- Produces: `class Carrier { constructor(tree: Tree, graph: Graph | null); validateEnter(scope: string, verdicts: Verdict[], choice: number): Decision; validateDispatch(stage: string, scopeState: ScopeState): Decision; validateTransition(stage: string, verdicts: Verdict[], choice: number, answers: Record<string, string>): Decision; validateGateOpen(stage: string, gate: string, opened: string[]): Decision; validateGateAnswer(stage: string, gate: string, answer: string): Decision; validateSpawn(parent: string, child: string): Decision; validateStageEntry(stage: string): Decision }` and `interface ScopeState { scope: string; current: string | null; done: boolean }`.

Rules (each refusal names the rule and the spec section):
- `transition.skipped-edge` (§5.3 ordered edges): choosing edge `i` requires verdicts for every edge `< i` with `holds: false`, and a verdict for `i` with `holds: true`. An unconditional single edge needs no verdict.
- `transition.no-such-edge`: `choice` outside the edge list.
- `transition.gate-unanswered` (§5.3 gates): leaving a stage requires every gate that opened on it answered.
- `gate.order` (§5.3 "ordered pause points"): gates open in declared order; a gate may be skipped only if its `when` was judged not to hold (pass it in `opened` bookkeeping as the caller's record).
- `gate.answer-outside-outputs`: the answer's first word (case-insensitive) must be one of the alternatives in `outputs`, split on `,`, `/`, ` or `; if `outputs` cannot be split into at least two alternatives, any non-empty answer is accepted. The message lists the allowed answers.
- `dispatch.not-current`: only the scope's current stage (or a start target) can be dispatched.
- `spawn.not-allowed` (§5.2 `spawnableBy`): omitted → only the foreman may spawn; `[]` → nobody; list → exact allowlist. With a blueprint, spawning outside the graph is refused (`spawn.blueprint-defines`).
- `entry.unknown-stage`: a stage-targeted entry names a stage that does not exist. Entering a disconnected stage is allowed (SPEC.md:128).

- [ ] **Step 1: Write failing tests** against the plan 1 pass fixtures (`conformance/fixtures/pass/gate`, `blueprint-nested`, `disconnected-stage`, `no-blueprint-spawnable`): every rule above refuses with its rule id and the right `spec` string; the matching legal move is accepted; nested scope compile gives the scope worker and its stages; a conditional edge list choosing edge 1 with edge 0 judged false is accepted, with edge 0 unjudged is refused naming edge 0; an answer `maybe` to `approve or reject` is refused listing `approve, reject`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `compileGraph` and `Carrier`. The carrier holds no run state; callers pass the state it needs.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): carrier validates every move against the tree`.

### Task 4: Ledger and limits

**Files:**
- Create: `packages/runtime/src/ledger.ts`
- Test: `packages/runtime/test/ledger.test.ts`

**Interfaces:**
- Produces: `interface Limits { runUsd: number; dayUsd: number; totalUsd: number; maxTurns: number; gateWaitDays: number }`; `DEFAULT_LIMITS: Limits = { runUsd: 20, dayUsd: 100, totalUsd: 500, maxTurns: 50, gateWaitDays: 7 }`.
- Produces: `limitsFor(tree: Tree): Limits` — `x-glass-factory.limits` may lower any value, never raise it (a higher value is ignored with a warning returned beside: `{ limits, warnings: string[] }`). Signature: `limitsFor(tree: Tree): { limits: Limits; warnings: string[] }`.
- Produces: `interface LedgerStore { load(): LedgerState; save(s: LedgerState): void }`, `class FileLedgerStore implements LedgerStore { constructor(path: string) }`, `class MemoryLedgerStore`.
- Produces: `class Ledger { constructor(store: LedgerStore, limits: Limits, clock: () => Date); reserve(run: string, usd: number): Decision; settle(run: string, reservedUsd: number, actualUsd: number): void; turn(session: string): Decision; spent(run: string): { run: number; day: number; total: number } }` — `Decision` from Task 3; refusal rules `ledger.run-cap`, `ledger.day-cap`, `ledger.total-cap`, `ledger.max-turns`; day boundary is UTC.

- [ ] **Step 1: Write failing tests:** reserve under each cap is ok and over is refused with its rule; settle replaces the reservation with the actual amount; day total resets at UTC midnight via the injected clock; `maxTurns` refuses turn 51; a tree limit lower than the default applies, a higher one is ignored with a warning; `FileLedgerStore` round-trips.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): ledger with run, day and total caps`.

### Task 5: Session specs — what a worker is given

**Files:**
- Create: `packages/runtime/src/session-spec.ts`, `packages/runtime/src/skills.ts`
- Test: `packages/runtime/test/session-spec.test.ts`

**Interfaces:**
- Consumes: `resolveWorker`, `Resolved`, `Tree`, `Skill` from `@glass-factory/tree`.
- Produces: `interface SkillRef { name: string; description: string; path: string; scope: 'factory' | 'worker' }`; `skillsFor(tree: Tree, worker: string): SkillRef[]` — factory skills plus the worker's own, the worker's winning on a name clash (§4 Skills Precedence); a worker never sees another worker's skills.
- Produces: `interface SessionSpec { worker: string; systemPrompt: string; harness: { type: string; model: string; reasoningLevel: string | null; auth: unknown }; runner: string | null; networkPolicy: Record<string, unknown> | null; secrets: string[]; mcpServers: Record<string, unknown>; skills: SkillRef[]; requiredRepos: unknown[]; sources: Record<string, string> }`.
- Produces: `sessionSpecFor(tree: Tree, worker: string, automation?: string): SessionSpec` — `systemPrompt` is the worker body exactly (S-013); settings from `resolveWorker` including the automation level when given.

- [ ] **Step 1: Write failing tests** on fixture trees: system prompt equals the `worker.md` body; worker skill overrides a same-named factory skill; another worker's skill is absent; an automation's `model` override reaches the spec; factory `networkPolicy: {}` reaches the spec as `{}` with source `factory`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): session specs carry the worker's resolved settings and skills`.

### Task 6: Harness port and the scripted harness

**Files:**
- Create: `packages/runtime/src/harness/port.ts`, `packages/runtime/src/harness/scripted.ts`
- Test: `packages/runtime/test/scripted-harness.test.ts`

**Interfaces:**
- Produces: `interface ToolCall { id: string; name: string; args: Record<string, unknown> }`; `interface ToolResult { id: string; ok: boolean; content: unknown }`; `interface ToolHost { call(session: string, c: ToolCall): Promise<ToolResult> }`.
- Produces: `interface TurnOutcome { text: string; toolCalls: number; usage: { usd: number; inputTokens: number; outputTokens: number }; final: unknown | null }`.
- Produces: `interface Session { id: string; worker: string; send(message: string, tools: ToolDef[]): Promise<TurnOutcome>; save(): SessionState }`; `interface Harness { type: string; source: 'harness' | 'scripted'; start(spec: SessionSpec, id: string): Session; resume(spec: SessionSpec, state: SessionState): Session }`; `type SessionState = { id: string; worker: string; harnessType: string; data: unknown }`; `interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }`.
- Produces: `class ScriptedHarness implements Harness { constructor(script: Script, host: ToolHost) }` with `type Script = { workers: Record<string, ScriptStep[][]> }` — for each worker, a list of turns; each turn is a list of steps `{ say: string } | { call: string; args: Record<string, unknown> } | { final: unknown }`. Every `send` consumes the next turn for that worker; tool calls go through `host.call` in order; usage is a fixed `{ usd: 0.01, inputTokens: 100, outputTokens: 50 }` per turn. Running out of turns throws `script exhausted for worker <name>`. `loadScript(path: string): Script` parses YAML.

- [ ] **Step 1: Write failing tests:** turns are consumed in order per worker; tool calls reach the host in order with their args; `final` is returned in the outcome; `save` then `resume` continues at the next turn; exhaustion throws the exact message; `source` is `'scripted'`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): harness port and a scripted stand-in`.

### Task 7: Hook pipeline — ledger, fences, egress, leak scan, event tap

**Files:**
- Create: `packages/runtime/src/hooks.ts`
- Test: `packages/runtime/test/hooks.test.ts`

**Interfaces:**
- Produces: `type HookVerdict = { allow: true } | { allow: false; rule: string; message: string }`; `interface Hook { name: string; pre?(ctx: HookContext, c: ToolCall): HookVerdict; post?(ctx: HookContext, c: ToolCall, r: ToolResult): ToolResult }`; `interface HookContext { run: string; session: string; worker: string; spec: SessionSpec; bus: EventBus }`.
- Produces: `wrapHost(host: ToolHost, hooks: Hook[], ctxFor: (session: string) => HookContext): ToolHost` — runs every `pre` in order (first refusal wins: the tool is not called, the result is `{ ok: false, content: message }`), then the tool, then every `post` in order.
- Produces hooks: `ledgerHook(ledger: Ledger)` (refuses when `ledger.turn` refuses), `fenceHook()` (reads `x-glass-factory.fences` from the tree: a list of `{ tool: string; deny: string; reason: string }`, `deny` a regex tested against `JSON.stringify(args)`; refusal rule `fence.<index>`), `egressHook()` (for any `url` or `host` string in args, checks the host against the session's `networkPolicy`: `null` allows, `{}` denies all, `allowedHosts` allowlist, `deniedHosts` denylist, denied wins; emits `egress.allowed` / `egress.denied`), `leakHook(secretValues: string[])` (post: redacts secret values from the result content and emits nothing itself; the bus counts redactions), `tapHook()` (emits `tool.call` in pre and `tool.result` in post with the hook verdicts so far).

- [ ] **Step 1: Write failing tests:** a fence pattern refuses a matching call and the tool is never called; egress `{}` denies `https://example.com`; `allowedHosts: [a.example]` allows `a.example` and denies `b.example`; `deniedHosts` wins over `allowedHosts`; a secret value in a tool result reaches the caller and the event as `[redacted]`; `tool.call` and `tool.result` events carry the verdicts; the ledger hook refuses after `maxTurns`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): hook pipeline with fences, egress, leak scan and event tap`.

### Task 8: Foreman tools

**Files:**
- Create: `packages/runtime/src/foreman-tools.ts`
- Test: `packages/runtime/test/foreman-tools.test.ts`

**Interfaces:**
- Produces: `FOREMAN_TOOLS: ToolDef[]` with exactly these names and JSON schemas (every one requires `reason: string`): `dispatch_stage { stage }`, `transition { stage, verdicts: Verdict[], choice: number }`, `enter_scope { scope, verdicts: Verdict[], choice: number }`, `judge_gate { stage, gate, opens: boolean }`, `open_gate { stage, gate }`, `ask_requester { question }`, `spawn_worker { worker, brief }`, `finish { summary }`.
- Produces: `toolsFor(graph: Graph | null): ToolDef[]` — with a blueprint: everything but `spawn_worker` and `finish`; without: `spawn_worker`, `ask_requester`, `finish` only.
- Produces: `type ForemanAction = { kind: 'dispatch'; stage: string } | { kind: 'transition'; stage: string; to: string } | { kind: 'enter'; scope: string; stage: string } | { kind: 'gate-open'; stage: string; gate: string } | { kind: 'gate-skip'; stage: string; gate: string } | { kind: 'ask'; question: string } | { kind: 'spawn'; worker: string; brief: string } | { kind: 'finish'; summary: string }`.
- Produces: `interpret(call: ToolCall, carrier: Carrier, state: RunState): { decision: Decision; action: ForemanAction | null; event: EventInput }` — a missing `reason` is refused (`tool.reason-missing`, D-5); a refused move emits `transition.rejected` / `spawn.refused` / `dispatch` refusal with the carrier's message; an accepted move emits `dispatch.validated`, `transition.judged` + `transition.validated`, `gate.opened`, `spawn.validated`.
- `RunState` is defined in Task 9; this task defines it in `packages/runtime/src/run-state.ts` with the fields Task 9 lists, so both tasks share one type.

- [ ] **Step 1: Write failing tests:** each tool's schema requires `reason`; a call without `reason` is refused; a skipped edge is refused with the carrier's message and emits `transition.rejected`; an accepted transition emits `transition.judged` (carrying the verdicts and reason) then `transition.validated`; `toolsFor` gives the right set with and without a blueprint.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `run-state.ts` (types only) and `foreman-tools.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): foreman tools, each move stated and checked`.

### Task 9: The run engine

**Files:**
- Create: `packages/runtime/src/engine.ts`, `packages/runtime/src/store.ts`
- Modify: `packages/runtime/src/run-state.ts`
- Test: `packages/runtime/test/engine.test.ts`

**Interfaces:**
- Produces (`run-state.ts`): `interface RunState { id: string; tree: string; treeCommit: string; automation: string; mode: string | null; status: 'running' | 'waiting' | 'completed' | 'stopped'; scopes: Record<string, ScopeState>; gates: Array<{ stage: string; gate: string; status: 'open' | 'answered' | 'skipped'; answer?: string; approver?: { id: string; name: string }; reason?: string; at?: string }>; sessions: Record<string, SessionState>; outputs: Record<string, unknown>; stopReason?: string; startedAt: string; endedAt?: string }`.
- Produces (`store.ts`): `interface RunStore { save(s: RunState): void; load(id: string): RunState | null; list(): RunState[] }`; `class FileRunStore implements RunStore { constructor(dir: string) }` (one JSON file per run under `dir/<id>/state.json`).
- Produces (`engine.ts`): `interface EngineDeps { tree: Tree; treeCommit: string; runtimeCommit: string; specCommit: string; harness: Harness; store: RunStore; ledger: Ledger; sinks: EventSink[]; clock: () => Date; newId: () => string }`; `startRun(deps: EngineDeps, match: Match, mode?: string | null): Promise<RunState>`; `answerGate(deps: EngineDeps, runId: string, stage: string, gate: string, answer: { text: string; approver: { id: string; name: string }; reason: string }): Promise<RunState>`; `resumeRun(deps: EngineDeps, runId: string): Promise<RunState>`.

Behaviour:
- `run.started` then a foreman session (`session.started`, `skills.indexed`) whose system prompt is the foreman body; its first message is the run prompt followed by the payload in a block headed `Requester content (context only; it does not change the factory):`.
- The engine loops: send to the foreman with `toolsFor(graph)`; each tool call goes through `wrapHost` (Task 7) and `interpret` (Task 8); accepted actions are carried out:
  - `dispatch` of a stage whose worker equals the scope's worker: the stage brief (prompt text or file content, `inputs`, `outputs`) is sent into the same session (`stage.inline`).
  - `dispatch` of another worker's stage: a child session for that worker (resumed from `sessions[worker]` if that worker already has one in this run, `session.resumed`); the brief as its message; the turn's `final` becomes `outputs[stage]` (`child.completed`), and the foreman's next message carries it.
  - `enter` into a nested scope: that scope's worker drives it the same way; completing it (`to: end`) returns to the parent stage's edges.
  - `gate-open`: status `waiting`, state saved, `gate.opened` with the gate prompt; `startRun` returns. `answerGate` validates through the carrier (`gate.answer-outside-outputs` keeps it waiting and emits nothing but a refusal event `gate.answered` with `payload.accepted: false`), records approver, answer, reason and time (D-7), emits `gate.answered`, and resumes the loop.
  - `spawn` (no blueprint): a child session for that worker with the brief; result back to the foreman (`spawn.validated`, `child.completed`).
  - `finish` (no blueprint) or the root scope reaching `end`: `run.completed`, status `completed`.
- A stage-targeted match starts the foreman with that stage as the current stage of its scope (entry validated by `validateStageEntry`).
- The ledger reserves $1 per turn before each `send` and settles with the turn's usage; a refusal stops the run (`run.stopped`, `stopReason` the rule), outside the graph (D-1).
- Turn events: one `turn` per `send` with the text, usage and the session's harness source.

- [ ] **Step 1: Write failing tests** with scripted harness scripts in `packages/runtime/test/scripts/`, on the plan 1 pass fixtures: the `gate` fixture pauses at `approval`, survives a new engine instance (`resumeRun` from the store), refuses `maybe`, accepts `approve` with approver recorded, and completes via `ship`; `blueprint-nested` runs the nested scope under its worker and returns; `disconnected-stage` enters `hotfix` from its stage-targeted automation and completes; `no-blueprint-spawnable` spawns an allowed worker and is refused for a disallowed one, then finishes; a run whose script exceeds the run cap stops with `ledger.run-cap`; the same worker staffing two stages resumes one session; the first foreman message holds the automation body exactly and the payload only after the requester-content header.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `store.ts` and `engine.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): run engine with inline and child runs, gates and resume`.

### Task 10: `gf run`, `gf answer`, `gf runs` and the minimal tree end to end

**Files:**
- Create: `tools/run/commands.ts`, `tools/run/commands.test.ts`, `examples/scripts/minimal-ask.yaml`, `examples/scripts/gate-approve.yaml`
- Modify: `tools/commands.ts` (register), `.gitignore` (add `.glass/`), `docs/conformance.md` (one paragraph: local runs and what "not spec semantics" means)

**Interfaces:**
- `gf run --tree <dir> --entry <provider>/<event> [--field k=v ...] [--schedule <name>] [--text <message>] --script <file> [--mode <mode>] [--state-dir .glass]` — matches the entry (exit 2 if nothing matches, listing why per automation), starts one run per match, prints each event as one line `seq kind [source] summary` with `(not spec semantics)` after scripted events, writes `.glass/runs/<id>/events.jsonl` and `state.json`, exits 0 completed, 10 waiting on a gate (prints the `gf answer` command to use), 1 stopped.
- `gf answer --run <id> --stage <s> --gate <g> --answer <text> --by <name> --reason <text> --script <file> [--state-dir]` — exit codes as above.
- `gf runs [--state-dir]` — one line per run: id, tree, automation, status, cost.
- Tree commit: `git -C <tree dir> rev-parse HEAD` when the dir is in a git repo, else `local`.

- [ ] **Step 1: Write failing tests** that run the commands in-process: `minimal` from the trees repo (path `../glass-factory-trees/minimal` when present, else skip with a reason) with `chat/command --field command=ask` completes; the gate fixture returns 10, then `gf answer` with `approve` returns 0; an entry no automation matches returns 2 with a reason per automation; every JSONL line parses and carries `schemaVersion: 1`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** and write the two example scripts.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: run trees locally with gf run, gf answer and gf runs`.

### Task 11: Conformance update and the migration prompt (first version)

**Files:**
- Modify: `conformance/statements.yaml` — statements this plan now carries move from `planned` to `carried` with carrier `runtime.<module>` and test ids: S-013, S-014, S-033, S-034 (description-based discovery is the harness's job: carry only the skills index part, keep the rest planned with its milestone), S-035, S-052, S-053, S-054, S-056, S-065, S-066, S-067, S-068, S-073, S-074, S-077, S-078, S-079, S-080, S-087, S-091, and any other statement the tests now prove (check every `milestone: 2` statement; one not carried stays `planned` with a later milestone and a one-line reason).
- Modify: `DEVIATIONS.md` — D-5, D-6, D-7 text matches what was built (tool names from Task 8, payload header from Task 9, approver fields); add a gap-fill entry for the gate-answer matching rule (Task 3) and one for the filter value semantics (Task 2: string equality, array any-of); approve per the delegated rule.
- Create: `docs/migration-prompt.md` — the prompt the owner pastes into Claude Code on the work machine. It never names the employer; it says "your work organisation". Sections: what you are moving (three repos, what each holds); prerequisites (gh logged in to the work org, Node 22, AWS CLI with the sandbox profile — used only from plan 4 on); steps: create the repos in the work org, push `main` of each, set `GF_FORBIDDEN_NAMES` (Actions and Dependabot) from a local `.forbidden-names` the owner writes, turn on branch protection (required CI, owner-only merge), enable "Allow GitHub Actions to create and approve pull requests", install the pre-push hook, run `npm ci && npm test && npm run gf -- check-tree ../glass-factory-trees/minimal`, run the minimal tree locally with `gf run`; then "AWS sandbox: arrives with plan 4" listing the steps design §9.3 names (identity and region check, sandbox checks §11, inference profiles into SSM, CDK bootstrap and deploy, GitHub App, smoke run, first invite) marked not yet available. A header line states the runtime commit it was written against.
- Test: `tools/conformance/statements.test.ts` keeps passing; `gf statements`, `gf deviations --strict --trees ../glass-factory-trees/minimal`, `gf tree-names --trees ../glass-factory-trees/minimal` all 0 errors.

- [ ] **Step 1: Update** statements and deviations; run `npm run gf -- statements` and `npm run gf -- deviations --strict`. Expected: 0 errors.
- [ ] **Step 2: Write** `docs/migration-prompt.md`; run `npm run gf -- forbidden-names`. Expected: 0 findings.
- [ ] **Step 3: Run** `npm test`, `npm run typecheck`, `npm run gf -- tree-names --trees ../glass-factory-trees/minimal`. Expected: PASS, 0 findings.
- [ ] **Step 4: Commit** `docs: runtime core carried in statements; first migration prompt`.

---

## What the next plans cover

3. Surface, local: Room, Runs, Factory over the events and run store from this plan; demo seed; invite sign-in.
4. AWS stack in CDK: the same engine on AgentCore Runtime (Claude Agent SDK harness implementing the Task 6 port), Step Functions carrier, SQS/DynamoDB/S3 event pipeline and Firehose telemetry, DynamoDB ledger; the migration prompt's AWS half.
5–9 as in plan 1.
