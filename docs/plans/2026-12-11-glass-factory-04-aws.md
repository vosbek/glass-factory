# AWS stack (plan 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Glass Factory runs for real on AWS: every agent session on AgentCore Runtime, using Bedrock through application inference profiles, with each run's lifecycle and gate waits held by Step Functions, plus a durable ledger, events and secrets. All of it deploys from one config file, with a migration prompt the owner runs on the work machine and a smoke run of the `minimal` tree.

**Architecture:** The engine from plan 2 is unchanged in behaviour and runs in a *driver* AgentCore runtime. Every worker session runs in a *runner* AgentCore runtime built from its tree's runner file (one per runner and network policy).

The driver talks to a session one *step* at a time:
- A step runs the model until it either calls a runtime tool (a foreman move, which the driver's engine carries out) or ends its turn.
- The session's own tools (shell, files, MCP) run in the runner sandbox, behind the same hook pipeline.
- The step's events are returned to the driver, so the run keeps one ordered event stream.

Around the runtimes:
- **Step Functions** starts the driver, waits on task tokens for the driver's outcome and for gate answers, and applies the gate-wait timeout.
- **DynamoDB** holds run state, behind a version check that acts as the run lease. It also holds the ledger, using conditional updates, and the event index.
- **SQS FIFO** carries events to an ingest Lambda.
- **S3** holds tree snapshots, session transcripts and event archives.
- **SSM** maps logical model names to inference-profile ARNs, and holds the model route (`direct`, or the AgentCore Gateway URL once the sandbox spike in Task 13 passes). Application inference profiles stay in both routes: they are AWS's cost-attribution unit.

**Tech Stack:** Node 22, TypeScript strict NodeNext, vitest. The exact pins:
- `aws-cdk-lib` 2.279.0, `constructs` 10.x, `cdk-nag` 3.1.0 (v3 `Validations` API) and the `aws-cdk` CLI 2.1150.0;
- AWS SDK v3 clients at 3.1189.0 (`client-bedrock-agentcore`, `client-dynamodb` + `lib-dynamodb`, `client-sqs`, `client-s3`, `client-ssm`, `client-secrets-manager`, `client-sfn`, `client-sts`);
- `aws-sdk-client-mock` 4.x for tests;
- `@anthropic-ai/claude-agent-sdk` 0.3.341 with `zod` 4.

**Spec:** `docs/design/2026-12-11-glass-factory-design.md` §5 (architecture, components), §7.1–7.2 (events, telemetry), §8.2 (deploy checks), §9.3 (configuration, migration), §11 (verify in the sandbox). `vendor/open-factory-spec/` is the authority for every behaviour a statement names.

**Anchors (from `gf anchors gaps --milestone 4` on main 92a6231):** this plan carries 18 planned statements. Each one ends the plan as `carried` with its tests, or as `limit` or `gap-fill` with an approved DEVIATIONS entry.

| Statement | Spec node | Task |
|---|---|---|
| S-029 | `spec:field:common#/$defs/harnessCommon/properties/reasoningLevel` | 3 |
| S-030 | `spec:field:common#/$defs/harnessAuth/properties/source` | 3 |
| S-041 | `spec:section:SPEC.md#51-factory-factoryyaml` (secrets) | 3, 4 |
| S-042 | `spec:section:SPEC.md#51-factory-factoryyaml` (networkPolicy `{}`) | 8, 9 |
| S-044 | `spec:field:common#/$defs/networkPolicy/properties/allowedHosts`, `…/deniedHosts` | 8, 9 |
| S-046 | `spec:def:factory#/$defs/cloudProviders` | 3, 9 |
| S-069 | `spec:section:docs/blueprints.md#overview` (child runs on their own runners) | 2, 8 |
| S-092 | `spec:section:SPEC.md#55-runners-runnersnameyaml` | 5, 8 |
| S-093 | `spec:section:docs/runners.md#runners-runnersnameyaml` | 8, 9 |
| S-095 | `spec:field:runner#/properties/platform/properties/linux/properties/registryCredentialSecretName` | 11 (L-14) |
| S-096 | `spec:field:runner#/properties/setupCommands` | 5 |
| S-097 | `spec:field:runner#/properties/instanceShape` | 8, 9 |
| S-098 | `spec:field:runner#/properties/platform/properties/arch` | 5, 9 |
| S-104, S-105 | `spec:section:SPEC.md#56-webhooks-webhooksnameyaml` | 7 |
| S-109 | `spec:field:webhook#/properties/enabled` | 7 |
| S-110 | `spec:section:docs/webhooks.md#overview` | 7 |
| S-127 | `spec:section:docs/skills.md#skills-skills--workersnameskills` | 3 |

Existing limits this plan keeps as they are: L-1 (harness auth from a named secret; Bedrock uses the runtime role), L-3, L-4, L-5, L-6, L-7 and L-8. New ids start at D-22 and L-12. New runtime-graph nodes: the packages `harness-claude`, `aws`, `agent-host` and `infra`, every module in them tagged, and (Task 11) every CDK resource.

## Global Constraints

- No company or employer name anywhere. Never open `.forbidden-names`. Fixtures use invented names.
- **No AWS calls from this machine.** Tests use `aws-sdk-client-mock`, in-process fakes and CDK `Template.fromStack`. The CI step `cdk synth` runs with no credentials (env-agnostic stacks, no `fromLookup`). Anything that can only be proved in AWS goes on the sandbox verification list in Task 12, never into a test that needs credentials.
- **Models:** Bedrock only, through application inference profiles. Trees and code name logical models (`claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`). Mapping to ARNs happens only at runtime, through SSM `/<prefix>/models/<logical>`. Never write a bare provider model id, an ARN or an API key into code, trees, tests or docs, except as a value in `deploy.config.example` marked "example".
- **One agent host:** AgentCore Runtime only. No ECS, Fargate or EC2 for agents.
- **Environment values are configuration:** account, region, prefix, GitHub owner, repo names, caps, budget email and model sources live in `deploy.config.json` (schema-checked) and SSM. Nothing environment-specific is hard-coded.
- **Containers run as a non-root user.** The SDK refuses `bypassPermissions` as root.
- **Runtime image architecture:** ARM64 unless the runner declares `platform.arch: x86_64`, which needs AgentCore platform version V2.
- **Ports stay ports:**
  - `packages/runtime` gains no AWS dependency;
  - AWS adapters live in `packages/aws`;
  - the Agent SDK adapter lives in `packages/harness-claude`;
  - containers live in `packages/agent-host`;
  - CDK lives in `infra/`.
- Every behaviour change logs a DEVIATIONS entry, and its approval uses the delegated line. Every new module is tagged for anchors (`// @anchor …`), and every CDK resource carries the tag `glass-factory:anchor`, set to statement or deviation ids or `support`.
- Commits: author `Matt <3382084+vosbek@users.noreply.github.com>`, the trailers `Co-Authored-By: <your model> <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_018C6dP9hNhWwhvjUEW6KTSR`, and `core.autocrlf` false.

## Review Focus

1. **Two engine instances act on one run.** This can happen when a driver is retried by Step Functions while a gate answer arrives. A save with a stale version must fail with `run.conflict` and leave stored state unchanged, and the loser must stop without emitting further events. (Task 1, Task 6)
2. **A step response is lost, or a runner session times out mid-turn** (AgentCore idle timeout, a 424 error). The driver must end the turn as a harness error, stopping the run with `harness.error`. It must not hang, and it must not double-charge: an open ledger reservation settles at $0. (Task 2, Task 5)
3. **A gate is answered after its wait expired, or answered twice.** The second `SendTaskSuccess` fails with `TaskTimedOut` or `InvalidToken`, and the API returns 409 with a plain message. It is never a 500. (Task 6)
4. **A webhook delivery repeats its delivery id**, or arrives for a disabled webhook or with a wrong token. Each is refused before any run starts: duplicates with 200 and `duplicate`, disabled with 404, a bad token with 401. Its body never reaches a worker. (Task 7)
5. **A tree change needs infrastructure** (a new runner, network policy, schedule or webhook) but has not been redeployed. A run that needs a runtime that does not exist is refused at start with `run.infra-stale`, naming what is missing. It must not fail mid-run. (Task 3, Task 8)

---

## How a run flows (shared context for every task)

```
entry (API POST /runs, webhook, schedule)
  → entry Lambda: load pinned tree snapshot, matchEntry, create RunState (version 0), StartExecution(runId)
  → Step Functions "carrier" (Standard):
       Drive:   Lambda invoke-driver .waitForTaskToken → InvokeAgentRuntime(driver, op start|answer|resume|expire, token)
                driver acks at once, works in the background (/ping = HealthyBusy), ends with SendTaskSuccess({status})
       Choice:  waiting → AwaitGate: Lambda await-gate .waitForTaskToken (stores token on the run), TimeoutSeconds = gateWaitDays
                          answered → Drive(op answer)   timed out → Drive(op expire)
                completed | stopped → PublishEnd (EventBridge run.completed / run.stopped) → Succeed
  → driver engine: drive the foreman's session via RemoteHarness; each step = InvokeAgentRuntime(runner runtime for that worker, op session.step)
  → runner host: Claude Agent SDK session; runtime tools pause the step and return to the driver; own tools run here behind hooks
```

Step protocol (types in `packages/runtime/src/harness/remote.ts`):

```ts
export interface StepRequest {
  op: 'session.step';
  run: string; worker: string; session: string;            // session = engine session id (also the AgentCore runtimeSessionId, ≥33 chars)
  spec: SessionSpec;                                       // first step of a session, and every resume
  state?: SessionState;                                    // when resuming from a saved session
  input:
    | { kind: 'message'; text: string; tools: ToolDef[] }  // starts a turn
    | { kind: 'tool-result'; result: ToolResult };          // answers the runtime tool call the previous step paused on
}
export type StepResponse =
  | { kind: 'tool-call'; call: ToolCall; events: EventInput[] }          // a runtime tool: the driver runs it via its ToolHost, then steps again
  | { kind: 'turn-end'; outcome: TurnOutcome; state: SessionState; events: EventInput[] };
export interface AgentInvoker { invoke(target: { runtime: string; session: string }, body: StepRequest): Promise<StepResponse> }
```

A *runtime tool* is any tool in `toolsFor(...)`: the foreman tools and `finish`. A session's other tools run in its sandbox.

---

### Task 1: Async ports, versioned run state, secrets and pricing deps

**Files:**
- Modify: `packages/runtime/src/{store.ts,ledger.ts,events/envelope.ts,events/bus.ts,hooks.ts,engine.ts,run-state.ts,index.ts}`, `tools/run/commands.ts`, the tests that call these
- Create: `packages/runtime/src/pricing.ts`
- Test: `packages/runtime/test/{store,ledger,hooks,engine}.test.ts` (extend), `packages/runtime/test/pricing.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface RunStore { save(s: RunState): Promise<void>; load(id: string): Promise<RunState | null>; list(): Promise<RunState[]> }
  // save is compare-and-set on s.version: stored version must equal s.version - 1 (or absent when s.version === 1); else throws RunConflict
  export class RunConflict extends Error { readonly rule = 'run.conflict' }
  export interface LedgerPort {
    reserve(run: string, usd: number): Promise<Decision>;
    settle(run: string, reservedUsd: number, actualUsd: number): Promise<void>;
    turn(session: string, maxTurns: number): Promise<Decision>;
    settleStale(run: string): Promise<number>;        // settles every open reservation of the run at $0, returns how many
    snapshot(): Promise<LedgerState>;
  }
  export class Ledger implements LedgerPort { constructor(store: LedgerStore, limits: Limits, clock: () => Date) }  // unchanged rules, async
  export interface EventSink { write(e: RunEvent): Promise<void> }
  export interface Hook { name: string; quiet?: boolean; pre?(ctx, c): Promise<HookVerdict>; post?(ctx, c, r): Promise<ToolResult> }
  export interface EngineDeps { /* plan 2 fields */ ledger: LedgerPort; secrets?: () => Promise<string[]>; pricing?: Pricing }
  export interface Pricing { reserveUsd(model: string | null, reasoningLevel: string | null): number }  // default: DEFAULT_PRICING
  export const DEFAULT_PRICING: Pricing  // haiku 0.25, sonnet 1, opus 2, fable 4 (USD per turn reservation); unknown → 1
  ```
  `RunState` gains `version: number`. A new run starts at 0, and every save increments it before writing. `EventBus` flushes in order: `emit` stays synchronous and queues, `await bus.flush()` writes the queue sequentially, and the engine flushes before every `save`. On resume, a run stored as `completed` with no `run.completed` event (`state.completionEmitted !== true`) emits it once (plan 2 parked item N5). `RunState` gains `completionEmitted?: boolean`.

- [ ] **Step 1: Write failing tests:**
  - `MemoryRunStore and FileRunStore reject a stale version with run.conflict and keep the stored state`: save v1, then save another copy that also says v1, which throws `RunConflict`, and load returns the first. (Review Focus 1)
  - `startRun saves version 1 first and increments on each save`.
  - `a run whose save conflicts stops emitting`: inject a store that throws `RunConflict` on the 3rd save. `startRun` rejects with `RunConflict` and the sink receives no event after the conflicting save.
  - `reservation follows the session's model`: a run whose session model is `claude-opus-5-5` reserves 2 (`cost.reserved` payload `usd: 2`).
  - `secrets from deps are redacted in events and tool results`: `deps.secrets` returns `['s3cr3t-value']`. A scripted tool result containing it is redacted in `tool.result` and in the session's message (plan 2 M2 follow-up).
  - `resume emits a missing run.completed once`: a stored completed state without `completionEmitted` gets exactly one `run.completed` on resume. A second resume emits none.
  - Every existing runtime and CLI test still passes after it is converted to `await`. No assertion changes, except where an API became async.
- [ ] **Step 2:** Run `npx vitest run packages/runtime tools/run`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. `Ledger` keeps its rules and becomes async over an async `LedgerStore` (`load(): Promise<LedgerState>`, `save(s): Promise<void>`). Each ledger operation is one load-modify-save under an in-process mutex, and `packages/aws` replaces the store wholesale (Task 4). Update the DEVIATIONS D-1 wording so reservations are sized by model.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Expected: all pass. Run `npm run gf -- run --tree examples/trees/gate-demo …` exactly as in `docs/migration-prompt.md` step 11. Expected: the same exit codes (10, then 0).
- [ ] **Step 5:** Commit: `refactor(runtime): async ports, versioned run state, model-sized reservations, secrets dep`.

### Task 2: The step protocol and the remote harness

**Files:**
- Create: `packages/runtime/src/harness/remote.ts`, `packages/agent-host/` (new workspace package: `package.json`, `tsconfig.json`, `src/worker.ts`, `src/session-driver.ts`, `src/scripted-driver.ts`)
- Test: `packages/runtime/test/remote.test.ts`, `packages/agent-host/test/worker.test.ts`

**Interfaces:**
- Consumes: Task 1 ports; `Harness`, `Session`, `SessionSpec`, `ToolHost`, `runHooks`, `wrapHost` from `@glass-factory/runtime`.
- Produces:
  - `RemoteHarness implements Harness`: `new RemoteHarness({ invoker: AgentInvoker; runtimeFor: (spec: SessionSpec) => string; host: ToolHost; source: 'harness' | 'scripted'; emit: (e: EventInput) => void; type: string })`. Its `Session.send(message, tools)` loops: invoke with `message`, run each `tool-call` through `host.call(sessionId, call)`, invoke again with `tool-result`, until `turn-end`. It emits every returned event, in order, through `emit`, and returns the outcome.
  - `SessionDriver` (worker side): `start(spec, sessionId, sandboxHost: ToolHost): Promise<LiveSession>` and `resume(spec, state, sandboxHost)`. `LiveSession.step(input): Promise<StepResponse>`, where the driver-specific session pauses on a runtime tool call and continues on the next `tool-result`. `save(): Promise<SessionState>`.
  - `WorkerHost`: `new WorkerHost({ driver: SessionDriver; hooks: (spec) => Hook[]; ledger: LedgerPort; secrets: () => Promise<string[]>; clock })` with `handle(req: StepRequest): Promise<StepResponse>`. It keeps live sessions in a `Map` keyed by session id. A session it does not hold is resumed from `req.state`. Calls to the session's own tools pass through `wrapHost` with the hooks: ledger turn, fence, egress, leak and a collecting tap. The tap's events go into the step's `events`.
  - `ScriptedSessionDriver`: the plan 2 scripted script format, run behind the step protocol. It lets the engine tests run end to end through `RemoteHarness` → `WorkerHost` with a `LocalInvoker` (an in-process `AgentInvoker`).
- [ ] **Step 1: Write failing tests:**
  - `the gate-demo run gives the same events through the step protocol`: run `examples/scripts/gate-approve.yaml` on `examples/trees/gate-demo` once with `ScriptedHarness` (plan 2) and once with `RemoteHarness` + `LocalInvoker` + `WorkerHost(ScriptedSessionDriver)`. The ordered event kinds are equal, and the final statuses are equal.
  - `a runtime tool call pauses the step and is carried out by the driver`: a scripted `dispatch_stage` reaches the engine's `call` (a `dispatch.validated` event). A scripted `bash` call does not reach the engine host, and its `tool.call`/`tool.result` events arrive via `events`.
  - `an invoker error ends the turn as harness.error and settles the reservation at 0` (Review Focus 2): the invoker throws on the second step, the run stops with `stopReason` containing `harness.error`, and the ledger snapshot has no open reservation.
  - `the worker host resumes a session it does not hold from req.state`.
  - `own-tool hooks run on the worker side`: a fence-denied call in the worker gives `tool.result` with `ok:false` and the fence rule, inside `events`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. `packages/agent-host/package.json` gets `"name": "@glass-factory/agent-host"`, depends on `@glass-factory/runtime` and `@glass-factory/tree`, and is added to the root workspaces and to `tsc -b` references.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Write `docs/adr/0001-run-topology.md` (≤60 lines). Cover:
  - the driver and runner runtimes;
  - why there is a step protocol: AgentCore offers no inbound callback into a busy session, and one event writer keeps `seq` ordered;
  - why Step Functions holds the lifecycle rather than every move: AgentCore cannot be a `.waitForTaskToken` task, and a state transition per tool call is slow and costly;
  - which component carries which design §5.2 row.
- [ ] **Step 6:** Commit: `feat(runtime,agent-host): step protocol, remote harness and worker host`.

### Task 3: Claude Agent SDK session driver

**Files:**
- Create: `packages/harness-claude/` (workspace package `@glass-factory/harness-claude`, with `src/{driver.ts,tools.ts,schema-to-zod.ts,hooks.ts,skills.ts,archive.ts,env.ts}`)
- Test: `packages/harness-claude/test/*.test.ts`

**Interfaces:**
- Consumes: `SessionDriver`, `LiveSession` and `StepResponse` from Task 2; `SessionSpec` and `SkillRef` from the runtime.
- Produces:
  - `ClaudeSessionDriver implements SessionDriver`: `new ClaudeSessionDriver({ query: typeof import('@anthropic-ai/claude-agent-sdk').query; models: ModelResolver; archive: SessionArchive; workdir: string; region: string; extraEnv?: Record<string,string> })`. `query` is injected so tests can pass a fake.
  - `type ModelRoute = { mode: 'direct'; arn: string } | { mode: 'gateway'; url: string; model: string }`.
  - `interface ModelResolver { route(logical: string): Promise<ModelRoute> }`. It refuses (`model.unknown`) any name it does not map, and any value that is not a logical name. Plan 4 implements `direct` only. `gateway` is typed here so Task 13 adds it without changing this port.
  - `interface SessionArchive { put(session: string, file: string): Promise<string>; get(key: string, file: string): Promise<void> }`.
  - `jsonSchemaToZod(schema: object): ZodRawShape` covers the subset used by `ToolDef.inputSchema`: object with properties, string, number, boolean, enum, array of those, required/optional and description. Anything else throws `schema.unsupported`.
  - `effortFor(reasoningLevel: string | null): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined`. It is the identity on those five values, `null` gives `undefined`, and anything else throws `harness.reasoning-level`. This carries S-029.
  - `sessionEnv(spec, route: ModelRoute, secrets: Record<string,string>, roleCreds?)`: refuses `route.mode === 'gateway'` with `model.route-unsupported` until Task 13. For `direct` it returns `process.env` merged with `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION`, `ANTHROPIC_MODEL=<arn>`, and `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_OPUS_MODEL` each set to a profile ARN, never a short name (the spike showed Claude Code rewrites short names to `us.` system profiles, which bypasses ours). It also sets a request timeout and a retry cap (the spike saw one uncapped call hang for over 4 minutes), using the env var names Claude Code documents at implementation time, `CLAUDE_CONFIG_DIR=<workdir>/.claude-config`, each declared secret as an env var with the same name, and, when the worker has `cloudProviders.aws.roleArn`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` from the assumed role. Carries S-030, S-041, S-046.

Behaviour:
- **One `query` per live session,** in streaming-input mode, with `cwd = <workdir>/<session>` and `systemPrompt` = the spec's system prompt as a plain string (the worker body is the system prompt, SPEC §3). Further options:
  - `permissionMode: 'bypassPermissions'` with `allowDangerouslySkipPermissions: true`; the sandbox is the runner, and the hooks below are the guardrails, D-2;
  - `settingSources: ['project']`;
  - `maxTurns` from limits;
  - `effort` from `effortFor`;
  - `mcpServers: { rt: createSdkMcpServer({ tools: runtimeTools, alwaysLoad: true }) }`.
- **Runtime tools.** Each runtime tool handler returns a promise that the step loop resolves with the driver's `tool-result`. The step that reached it returns `{ kind:'tool-call' }` with the call, and the tool name is mapped back from `mcp__rt__<name>` to `<name>`.
- **Own tools.** These are the SDK built-ins and the tree's `mcpServers`. A `PreToolUse` hook calls the worker's pre hooks and returns a `deny` with the rule and message on refusal. A `PostToolUse` hook calls the post hooks and returns `updatedToolOutput` with the redacted result. The hooks also feed the tap events.
- **Skills (S-127).** Before the first step, copy every `SkillRef` directory to `<cwd>/.claude/skills/<name>/`, so Claude Code loads each one on demand by its description.
- **Turn end.** A turn ends at the next `result` message. `usage.usd` is the delta of the cumulative `total_cost_usd`; the tokens are the result's `usage`; `final` is the result's structured output if any, else null; `text` is the result text.
- **`save()`** copies `<CLAUDE_CONFIG_DIR>/projects/**/<sdkSessionId>.jsonl` to the archive. It returns `SessionState.data = { sdkSessionId, archiveKey }`.
- **`resume`** restores that file to the same relative path and starts `query` with `resume: sdkSessionId`.
- [ ] **Step 1: Write failing tests** with a fake `query`: an async generator driven by a script of SDK messages.
  - `a runtime tool call pauses the step`: the fake model calls `mcp__rt__dispatch_stage`. `step(message)` resolves `{kind:'tool-call', call:{name:'dispatch_stage', …}}`, and `step(tool-result)` lets the fake continue to `result`.
  - `PreToolUse deny comes from the fence hook`: a `Bash` call matching a fence returns `permissionDecision: 'deny'`, and the step's events hold `tool.result` `ok:false`.
  - `PostToolUse redacts`: a tool output containing a secret value comes back as `updatedToolOutput` with `[redacted]`.
  - `usage is the delta of cumulative cost`: two turns reporting cumulative costs 0.30 and 0.50 give `usd` 0.30, then 0.20.
  - `skills are placed under .claude/skills`.
  - `sessionEnv maps model, secrets and role credentials`, and `never contains a key named ANTHROPIC_API_KEY`.
  - `effortFor rejects unknown levels`.
  - `jsonSchemaToZod covers every FOREMAN_TOOLS input schema` and `throws schema.unsupported on oneOf`.
  - `save then resume restores the transcript path and passes resume`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(harness-claude): Agent SDK session driver over Bedrock profiles, with hooks, skills and transcripts`.

### Task 4: AWS adapters

**Files:**
- Create: `packages/aws/` (workspace package `@glass-factory/aws`, with `src/{run-store.ts,ledger-store.ts,sinks.ts,archive.ts,secrets.ts,models.ts,trees.ts,invoker.ts,index.ts}`)
- Test: `packages/aws/test/*.test.ts` (with `aws-sdk-client-mock`)

**Interfaces:**
- Consumes: the Task 1 ports, `ModelResolver` and `SessionArchive` (Task 3), and `AgentInvoker` (Task 2).
- Produces:
  - `DynamoRunStore(table, client)`. Item `{ pk: 'RUN#<id>', version, state (JSON string), status, tree, startedAt }`. `save` is a conditional `PutItem`: `attribute_not_exists(pk) OR version = :prev`. A `ConditionalCheckFailedException` becomes `RunConflict`. `list` uses a GSI `byStart` (`gsi1pk = 'RUN'`, `gsi1sk = startedAt#id`).
  - `DynamoLedgerStore`. Each `Ledger` operation becomes one `TransactWriteItems` over the items `RUN#`, `DAY#`, `TOTAL` and `SESSION#`, with a condition that each item's version is unchanged. On conflict, retry up to 5 times, then refuse with `ledger.busy`. The cap rules stay in `Ledger`.
  - `SqsFifoSink(queueUrl, client)`: `MessageGroupId = run` and `MessageDeduplicationId = run#seq`.
  - `S3SessionArchive(bucket, prefix)`.
  - `SecretsManagerSecrets(prefix)`, with `values(names): Promise<Record<string,string>>` and `all(): Promise<string[]>` for redaction. Secret ids are `<prefix>/<tree>/<name>`.
  - `SsmModelResolver(prefix)`. It reads `/<prefix>/models/route` (`direct` or a gateway URL) and `/<prefix>/models/<logical>` (profile ARN), caches each value for 5 minutes, and refuses an unknown name.
  - `S3TreeSource(bucket)`, with `fetch(tree, commit, dir)`. It downloads the snapshot written by `gf publish-tree` (Task 8) and checks its manifest hash.
  - `AgentCoreInvoker(client)`, implementing `AgentInvoker`. It sends `InvokeAgentRuntimeCommand` with `runtimeSessionId = session` and the payload as JSON, and parses the response with `transformToString()`. A 424 error or a stream error becomes `Error('harness.remote: …')`.
- [ ] **Step 1: Write failing tests:**
  - `DynamoRunStore maps a conditional failure to RunConflict` (Review Focus 1).
  - `the ledger retries a transaction conflict and refuses with ledger.busy after 5`.
  - `the ledger never lets the day total pass dayUsd under two concurrent reserves`. Simulate two interleaved transactions on the mock; exactly one succeeds.
  - `SqsFifoSink sets group and dedup ids`.
  - `SsmModelResolver refuses an unmapped name and never returns a non-ARN`.
  - `S3TreeSource rejects a snapshot whose manifest hash differs`.
  - `AgentCoreInvoker turns a RuntimeClientError into harness.remote`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(aws): DynamoDB, SQS, S3, SSM, Secrets Manager and AgentCore adapters`.

### Task 5: The agent host containers

**Files:**
- Create: `packages/agent-host/src/{server.ts,driver-ops.ts,config.ts,main.ts}`, `packages/agent-host/Dockerfile.driver`, `packages/agent-host/src/runner-dockerfile.ts`
- Test: `packages/agent-host/test/{server,driver-ops,runner-dockerfile}.test.ts`

**Interfaces:**
- Consumes: the engine (`startRun`, `answerGate`, `resumeRun`, plus `expireRun`, added here to the runtime), `WorkerHost` (Task 2), `ClaudeSessionDriver` (Task 3) and the adapters (Task 4).
- Produces:
  - `createServer(handlers): http.Server`, listening on `0.0.0.0:8080`. `GET /ping` returns `{status: busy ? 'HealthyBusy' : 'Healthy'}`. `POST /invocations` dispatches on `body.op`.
  - Driver ops: `driver.start {run}`, `driver.answer {run, stage, gate, answer, approver, reason}`, `driver.resume {run}` and `driver.expire {run}`, each with `taskToken`. The op replies `{accepted:true}` at once, runs the engine call in the background and ends with `SendTaskSuccess(taskToken, {status, stopReason?})`, or `SendTaskFailure` on an engine error. A `RunConflict` ends with success `{status:'superseded'}` and no further events (Review Focus 1).
  - Runner op: `session.step`, which runs `WorkerHost.handle` synchronously.
  - `expireRun(deps, runId)` in `engine.ts`: it stops a waiting run whose gate wait has passed, with rule `gate.expired` (D-1). This replaces relying only on the next engine call.
  - `loadConfig(env): HostConfig`, read from env vars set by CDK: `GF_PREFIX`, `GF_ROLE` (`driver` or `runner`), the table, queue and bucket names, `GF_RUNTIME_MAP` (JSON map of runner and policy key to runtime ARN, driver only), and `AWS_REGION`.
  - `renderRunnerDockerfile(runner: { dockerImage: string; arch: 'aarch64' | 'x86_64'; setupCommands: string[] }): string`. It builds `FROM --platform=<linux/arm64|linux/amd64> <dockerImage>`, then one `RUN` per setup command (S-096), copies a pinned Node 22 binary and the bundled `agent-host` from a builder stage, adds user `agent` (uid 10001) and `USER agent`, sets `EXPOSE 8080` and `CMD ["node","/opt/gf/main.js"]`. Carries S-092, S-096, S-098.
  - `Dockerfile.driver`: `node:22-bookworm-slim`, non-root.
- [ ] **Step 1: Write failing tests:**
  - `/ping reports HealthyBusy while a driver op runs`.
  - `driver.start acks immediately and calls SendTaskSuccess with the final status` (with the SFN client mocked and scripted sessions).
  - `a RunConflict ends as superseded without events after it`.
  - `a lost step ends the run with harness.error` (Review Focus 2): the runner invoker times out.
  - `expireRun stops a waiting run with gate.expired and emits run.stopped once`.
  - `renderRunnerDockerfile renders setup commands in order, a non-root user and the arch platform`. Its snapshot uses `node:22-bookworm-slim` and the `x86_64` variant.
  - `config refuses a missing variable by name`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. `main.ts` wires the real adapters and is not unit-tested (it is covered by the sandbox smoke run, Task 12). The bundle is built with `esbuild` 0.25.x (pinned) into `packages/agent-host/dist/main.js` by `npm run build -w @glass-factory/agent-host`.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`, then `npm run build -w @glass-factory/agent-host`. Expected: PASS, and a bundle exists.
- [ ] **Step 5:** Commit: `feat(agent-host): driver and runner containers with the AgentCore HTTP contract`.

### Task 6: Run lifecycle Lambdas and the gate answer path

**Files:**
- Create: `packages/aws/src/lambdas/{entry.ts,invoke-driver.ts,await-gate.ts,answer-gate.ts,publish-end.ts,runs-api.ts}`
- Test: `packages/aws/test/lambdas/*.test.ts`

**Interfaces:**
- Consumes: `matchEntry` and `explainMatch` (runtime), `S3TreeSource` and `DynamoRunStore` (Task 4), and the SFN, AgentCore and EventBridge clients.
- Produces (each handler exported as `handler`, deps injected through a `make<Name>(deps)` factory for tests):
  - **entry:** `{ tree, entry: Entry, requester?: { id, name } }`. Loads the tree at its published commit (SSM `/<prefix>/trees/<tree>/commit`). Refuses `run.infra-stale` when the matched worker's runtime key is missing from the deployed runtime map (Review Focus 5). Otherwise creates the run state, starts the execution named after the run id, and returns `{ run, status:'running' }`. No match returns 422 with the `explainMatch` text.
  - **invoke-driver:** the SFN task input `{ op, run, taskToken, … }` → `InvokeAgentRuntime(driver runtime, session = run id padded to 33 chars, op payload)`.
  - **await-gate:** stores `{ taskToken }` on the run item (`gateToken`) and returns.
  - **answer-gate:** `POST /runs/{run}/gates/{stage}/{gate}` with body `{ answer, reason }`. The approver is the caller identity from the request context (IAM principal ARN → `{ id: arn, name: <session name or role name> }`; plan 3 adds member identity). It validates the answer the way `answerGate` does: `Carrier.gateAlternatives`, a non-empty reason and an approver. Then it calls `SendTaskSuccess(gateToken, {answer…})`. `TaskTimedOut`, `InvalidToken` or `TaskDoesNotExist` return 409 `{ error: 'gate.closed', message }` (Review Focus 3). An answer that does not match returns 422 with the alternatives.
  - **publish-end:** `PutEvents` with source `glass-factory`, detail-type `run.completed` or `run.stopped`, and detail `{ run, tree, status, stopReason }`.
  - **runs-api:** `GET /runs` (newest first, at most 100), `GET /runs/{run}`, `GET /runs/{run}/events?after=<seq>` (from the events table) and `GET /conformance`. The conformance response is `{ specCommit, runtimeCommit, vocabulary, limits, deviations: [approved ids] }`, built at synth time into the Lambda's env, and it serves the design §8.2 self-description check.
- [ ] **Step 1: Write failing tests:**
  - `entry refuses run.infra-stale naming the missing runner`.
  - `entry returns 422 with explainMatch for no match`.
  - `answer-gate maps TaskTimedOut to 409 gate.closed`.
  - `answer-gate refuses an answer outside the gate's alternatives with 422`.
  - `answer-gate records the IAM caller as approver`.
  - `invoke-driver pads the session id to at least 33 characters, deterministically`.
  - `conformance lists only approved deviation ids`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(aws): run lifecycle Lambdas, gate answers, runs and conformance API`.

### Task 7: Webhooks and schedules

**Files:**
- Create: `packages/aws/src/lambdas/{webhook.ts,schedule.ts}`
- Test: `packages/aws/test/lambdas/{webhook,schedule}.test.ts`

**Interfaces:**
- Consumes: the tree's `webhooks/*.yaml` and schedule automations, `SecretsManagerSecrets`, and the entry handler's `startRunFromEntry(deps, tree, entry)` (exported by Task 6).
- Produces:
  - **webhook:** `POST /hooks/{tree}/{webhook}`.
    - A missing webhook, or `enabled: false`, returns 404 before any secret is read (S-109).
    - `token` mode compares `Authorization: Bearer <t>` against the secret (S-104).
    - `url-token` mode compares the `?token=` query value (S-105).
    - `signature` mode returns 501 `webhook.signature-later`, logged as L-15 until plan 6 brings GitHub signatures.
    - All comparisons use constant-time compare.
    - When `deliveryIdHeader` is set, a delivery id is recorded in DynamoDB with a conditional put and a 7-day TTL. A repeat returns 200 `{status:'duplicate'}` and starts nothing.
    - The body becomes the entry payload for automations whose trigger provider is this webhook.
    - Refusals never forward the body (S-110). Every refusal is logged with the rule, never with the body.
  - **schedule:** an EventBridge Scheduler target. Its input is `{ tree, automation }`, and it starts a run with a schedule entry.
- [ ] **Step 1: Write failing tests:**
  - `disabled webhook → 404 and no secret read`.
  - `wrong token → 401`.
  - `url-token accepted`.
  - `duplicate delivery id → 200 duplicate and no run` (Review Focus 4).
  - `signature → 501`.
  - `a refused request's body is not logged` (spy on the logger).
  - `schedule starts the named automation`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(aws): token and url-token webhooks with delivery de-duplication; schedules`.

### Task 8: Infrastructure plan from trees, and tree publishing

**Files:**
- Create: `tools/infra/{plan.ts,publish.ts,commands.ts}`
- Modify: `tools/commands.ts`
- Test: `tools/infra/{plan,publish}.test.ts`

**Interfaces:**
- Consumes: `loadTree` and `resolveWorker` (`@glass-factory/tree`).
- Produces:
  - `planInfra(trees: Tree[]): InfraPlan`, where:
    ```ts
    interface InfraPlan {
      runtimes: { key: string; tree: string; runner: string; dockerImage: string; arch: 'aarch64' | 'x86_64';
                  setupCommands: string[]; shape: { vcpus: number; memoryGb: number } | null;
                  policy: { key: string; mode: 'open' | 'deny-all' | 'allow-list'; allowedHosts: string[]; deniedHosts: string[] } }[];
      schedules: { tree: string; automation: string; cron: string; timezone: string | null }[];
      webhooks: { tree: string; name: string; authMode: string; secretName: string; enabled: boolean }[];
      secrets: { tree: string; name: string }[];
      models: string[];                       // logical names used by any worker
      refusals: { rule: string; where: string; message: string }[];   // limit features, in plain words
    }
    ```
    The runtime key is `<tree>-<runner>-<policyKey>`. `policyKey` is the first 8 hex characters of the sha256 of the canonical policy JSON. One runtime is planned per distinct (runner, resolved network policy) pair across the tree's workers.
    - `networkPolicy: {}` maps to `deny-all` (S-042); null or omitted maps to `open`; `allowedHosts` and `deniedHosts` are copied literally (S-044).
    - Refusals, worded as limits: macOS runners (L-6), Windows runners (L-7), `computerUse` (L-8); and `instanceShape` above 8 vCPU / 32 GB (L-13, outside AgentCore V2 limits).
    - S-093 is carried because every worker's sessions run on its runner's runtime. S-069 is carried because a child-run worker with a different runner gets that runner's runtime.
  - `gf infra-plan --trees <dirs…> [--json]` prints the plan, and exits 1 when there are refusals.
  - `gf publish-tree --tree <dir> --out <dir>` writes a snapshot. It contains the files of the SPEC §2 layout and a `manifest.json` of `{ tree, treeCommit (the plan-2 pin rule), files: [{path, sha256}], hash }`. The owner's deploy step uploads it with `aws s3 sync` (Task 12). This tool makes no AWS call.
- [ ] **Step 1: Write failing tests:**
  - `minimal plans one deny-all runtime on light/aarch64` (S-042, from the real trees repo fixture copy).
  - `two workers on one runner with different policies plan two runtimes`.
  - `allowedHosts are kept literally, never normalised` (S-044).
  - `a macOS runner is refused as L-6 and computerUse as L-8`.
  - `x86_64 is kept for platform V2`.
  - `publish-tree's manifest hash changes when a stage prompt changes and not when a file outside the layout changes`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, then `npm run gf -- infra-plan --trees ../glass-factory-trees/minimal`. Expected: one runtime and no refusals.
- [ ] **Step 5:** Commit: `feat(tools): infra plan from trees and tree snapshots`.

### Task 9: CDK app: data, models, agents

**Files:**
- Create: `infra/` (workspace package `@glass-factory/infra`, with `bin/app.ts`, `lib/{config.ts,data-stack.ts,models-stack.ts,agents-stack.ts,network.ts,anchors.ts}`, `deploy.config.example.json` and `deploy.config.schema.json`)
- Test: `infra/test/*.test.ts` (`Template.fromStack`)

**Interfaces:**
- Consumes: `planInfra` (Task 8), the agent-host bundle and `renderRunnerDockerfile` (Task 5).
- Produces (stack names `<prefix>-data`, `<prefix>-models`, `<prefix>-agents`):
  - **config.ts:** `loadDeployConfig(file): DeployConfig`, validated by ajv against the schema. Fields:
    - `prefix`, `region`;
    - `trees: { dir, names[] }`;
    - `caps: { runUsd, dayUsd, totalUsd }`, each ≤ the D-1 defaults;
    - `budget: { monthlyUsd, email }`;
    - `models: { <logical>: { copyFrom: <system-defined inference profile id> } }`; `deploy.config.example.json` lists Haiku, Sonnet and Opus 5.5 only (L-16);
    - `modelRoute: 'direct'` (the only value accepted until Task 13 adds `'gateway'`);
    - `github: { owner, runtimeRepo, treesRepo }`.
    
    Errors name the field.
  - **data-stack:** a KMS key; buckets `trees`, `sessions` and `events` (all encrypted, TLS-only, block public access, versioned; events lifecycle 365 days); DynamoDB tables `runs` (pk, GSI `byStart`, PITR), `ledger`, `events` (pk run, sk seq, TTL off) and `deliveries` (TTL); an SQS FIFO events queue with a DLQ; the events-ingest Lambda (SQS → events table + `s3://events/<date>/<tree>/<run>.jsonl` append object per batch); an AWS Budgets monthly budget with an email alert at 80% and 100%.
  - **models-stack:** for each logical model in config, a `CfnApplicationInferenceProfile` named `<prefix>-<logical>`, with `modelSource.copyFrom` built from the region, the account and `copyFrom`, an SSM `StringParameter` `/<prefix>/models/<logical>` set to its ARN, and `/<prefix>/models/route` set to `modelRoute`.
  - **agents-stack:**
    - one driver `agentcore.Runtime` (asset from `Dockerfile.driver`, public network, lifecycle idle 15 minutes, max 8 hours);
    - one runner `agentcore.Runtime` per `InfraPlan.runtimes` entry, built from a generated Dockerfile written to `cdk.out` staging, with platform V2 when `x86_64` and resource configuration from `shape` (S-097);
    - network: `open` uses public mode; `deny-all` and `allow-list` use VPC mode in a VPC with one NAT gateway and a Route 53 Resolver DNS Firewall rule group, which allows `*.amazonaws.com` (platform) and, for allow-list, the `allowedHosts`, and blocks everything else (S-042, S-044; direct-IP egress is not blocked and is logged as L-12);
    - IAM: runners get `bedrock:InvokeModel*` on the profile ARNs (plus `GetInferenceProfile`), DynamoDB, SQS and S3 on the stack's resources, `secretsmanager:GetSecretValue` on `<prefix>/*`, and `sts:AssumeRole` on roles tagged `glass-factory:worker-role=true` (S-046); the driver gets `bedrock-agentcore:InvokeAgentRuntime` on runner runtimes and `states:SendTask*`;
    - env vars as `loadConfig` expects, with `GF_RUNTIME_MAP` on the driver.
  - **anchors.ts:** `anchor(construct, ids: string[] | 'support')` sets the tag `glass-factory:anchor` to the ids joined by space. Every resource gets one.
  - cdk-nag: `Validations.of(app).addPlugins(new AwsSolutionsChecks(app))`. Each acknowledgement carries a reason.
- [ ] **Step 1: Write failing tests:**
  - `config refuses a cap above the D-1 default, naming the field`.
  - `one inference profile and SSM parameter per configured model, no ARN literal in the template`.
  - `minimal gives one runner runtime in VPC mode with a DNS firewall that blocks all but *.amazonaws.com`.
  - `an x86_64 runner uses platform V2`.
  - `every resource has a glass-factory:anchor tag` (walk the template).
  - `no cdk-nag error without an acknowledgement`.
  - `runner role may assume only tagged worker roles`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. `npm run synth -w @glass-factory/infra` uses `deploy.config.example.json` and the trees fixture, with no credentials.
- [ ] **Step 4:** Run `npm test` and `npm run synth -w @glass-factory/infra`. Expected: PASS, synth exit 0.
- [ ] **Step 5:** Commit: `feat(infra): data, model profiles and AgentCore runtimes per runner and network policy`.

### Task 10: CDK app: carrier and API

**Files:**
- Create: `infra/lib/{carrier-stack.ts,api-stack.ts}`
- Modify: `infra/bin/app.ts`, `.github/workflows/ci.yml` (add `npm run synth -w @glass-factory/infra`)
- Test: `infra/test/{carrier,api}.test.ts`

**Interfaces:**
- Consumes: the Task 6 and Task 7 Lambdas, and the Task 9 stacks' exports.
- Produces:
  - **carrier-stack:** a Standard state machine `<prefix>-carrier` with the states in "How a run flows" above:
    - `Drive` (LambdaInvoke `WAIT_FOR_TASK_TOKEN`, heartbeat 9 hours, retry on `Lambda.ServiceException` ×2);
    - `Route` (Choice on `$.status`);
    - `AwaitGate` (LambdaInvoke `WAIT_FOR_TASK_TOKEN`, `taskTimeout` from `limits.gateWaitDays` in config, catching `States.Timeout` → `Drive` with op `expire`);
    - `PublishEnd`;
    - `Succeed`;
    - a `Fail` for a driver `SendTaskFailure`, which still publishes `run.stopped`.
    
    Logging is ALL to a log group with 365 days' retention, and X-Ray is on.
  - **api-stack:** an HTTP API.
    - With IAM auth: `POST /runs`, `GET /runs`, `GET /runs/{run}`, `GET /runs/{run}/events`, `POST /runs/{run}/gates/{stage}/{gate}` and `GET /conformance`.
    - Unauthenticated at the gateway, with auth in the Lambda: `POST /hooks/{tree}/{webhook}`, throttled to 10 rps with burst 20.
    - One EventBridge Scheduler schedule per `InfraPlan.schedules` entry.
    - Outputs `ApiUrl`.
- [ ] **Step 1: Write failing tests:**
  - `the state machine's AwaitGate times out after gateWaitDays and routes to Drive expire`.
  - `the Drive task uses waitForTaskToken`.
  - `hooks route has no IAM authorizer and is throttled`.
  - `one schedule per schedule automation with its timezone`.
  - `every resource anchored`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test` and the synth. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(infra): Step Functions carrier, runs API, webhooks and schedules`.

### Task 11: AWS resources in the anchors graph; conformance and deviations

**Files:**
- Modify: `tools/anchors/runtime-graph.ts`, `tools/anchors/check.ts`, `architecture/*.graph.json`, `conformance/statements.yaml`, `DEVIATIONS.md`, `tools/conformance/deviations.test.ts`, `docs/conformance.md`
- Create: `docs/aws.md`
- Test: `tools/anchors/runtime-graph.test.ts`, `tools/anchors/check.test.ts`

**Interfaces:**
- Consumes: the synthesized templates in `infra/cdk.out/*.template.json`, which `gf anchors build` makes by running the synth first, and the Task 9 tag format.
- Produces:
  - In the runtime graph: `rt:aws:<stack>/<logicalId>` nodes (kind `aws`, `data.type` = the CloudFormation type). The stack's package `contains` them, and they have `carries` or `realizes` edges from their anchor tag.
  - A new check rule, `anchors.aws-untagged`, an error.
  - Statements S-029, S-030, S-041, S-042, S-044, S-046, S-069, S-092, S-093, S-096, S-097, S-098, S-104, S-105, S-109, S-110 and S-127 move to `carried`, with test ids, or to `limit`/`gap-fill`, each with a DEVIATIONS entry:
    - L-12: egress allow-lists enforced at DNS, not direct IP.
    - L-13: `instanceShape` above AgentCore limits.
    - L-14: private registry credentials for runner images are used at deploy time by the deploy machine's `docker login`, not by the runtime (S-095).
    - L-15: `signature` webhooks arrive with plan 6.
    - L-16: `claude-fable-5-2` is in the vocabulary, but no deployment provisions it. Bedrock serves it only under the account-wide `aws_review` data-retention mode, which the owner declined (2026-12-11). A worker naming it is refused at run start with `model.unknown`, naming L-16.
    - D-22: one runtime per runner and network policy, plus the step protocol (gap-fill, where the spec is silent on hosting).
    - D-23: reservations sized by model (D-1 amendment if a separate entry is not warranted).
    - D-24: `reasoningLevel` values map to the harness effort levels, and other values are refused.
    
    Each entry is approved with the delegated line.
  - `docs/aws.md` (≤120 lines): the topology diagram as text; what each resource carries, linked to the anchors view; how a run flows; cost drivers (NAT gateway, AgentCore session time, Bedrock tokens) with the caps.
- [ ] **Step 1: Write failing tests:**
  - `a CDK resource without the tag gives anchors.aws-untagged`.
  - `the graph has rt:aws nodes with carries edges for S-042`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement, then run `npm run gf -- anchors build`.
- [ ] **Step 4:** Run `npm test`, `npm run gf -- anchors check --strict`, `statements --strict`, `deviations --strict`, `forbidden-names` and `tree-names --trees ../glass-factory-trees/minimal`. Expected: all exit 0.
- [ ] **Step 5:** Commit: `feat(conformance): AWS resources anchored; milestone 4 statements carried or logged`.

### Task 12: The migration prompt's AWS half, sandbox verification and smoke run

**Files:**
- Modify: `docs/migration-prompt.md`
- Create: `docs/sandbox-verification.md`, `tools/infra/smoke.ts` (`gf smoke`)
- Test: `tools/infra/smoke.test.ts`

**Interfaces:**
- Produces:
  - `gf smoke --api <url> --tree minimal [--answer approve]`. It signs requests with SigV4, using the default credential chain on the deploy machine, through `@aws-sdk/signature-v4`. It starts the minimal automation, polls `GET /runs/{run}` every 5 seconds for up to 15 minutes, and prints each new event's kind. It exits 0 when the run completed, 1 when it stopped, and 3 on timeout. Tests use a fake fetch.
  - **migration-prompt.md** gains part 2, "Stand up the AWS sandbox". Each step is a `set -euo pipefail` block with checks, and the prompt names no company. The steps:
    1. Prerequisites: Docker with buildx for arm64, the AWS CLI v2, a logged-in profile, and Node 22.
    2. Identity and region check: `aws sts get-caller-identity` and the region; the owner confirms the sandbox account.
    3. Bedrock model access for the four logical models, with the check `aws bedrock get-inference-profile --inference-profile-identifier <the global system profile id of claude-sonnet-5-5>`. Fable 5.2 also needs its data retention setting; the prompt stops and asks the owner if this fails.
    4. Write `deploy.config.json` from the example, asking the owner for prefix, budget email and caps.
    5. `cdk bootstrap`, then `cdk deploy --all --require-approval broadening`. The owner approves IAM changes.
    6. Create secrets for any tree secrets and webhooks with `aws secretsmanager create-secret`. Values are typed by the owner, never echoed.
    7. Publish the trees: `gf publish-tree`, then `aws s3 sync`, then `aws ssm put-parameter /<prefix>/trees/<tree>/commit`.
    8. Smoke run: `gf smoke`, expecting exit 0.
    9. Conformance self-description: `GET /conformance` must match `gf deviations` locally.
    10. Drift check: `aws cloudformation detect-stack-drift` for each stack, expecting `IN_SYNC`.
    11. Report back: the prompt tells Claude on the work machine to paste a summary for the owner to bring back here.
  - **sandbox-verification.md:** design §11's eight checks, rewritten for this build, each with the exact command or console step, the expected result and what to do if it fails. It adds:
    - Fable 5.2, only if the owner enables `aws_review` data retention (see spike 1);
    - `effort` is honoured: compare reasoning usage at `low` and `high` on one prompt (spike 1 could not see it in the JSON);
    - `effort` is honoured on profile ARNs;
    - the cost reported for ARN-addressed models is accurate;
    - `updatedToolOutput` replaces tool output;
    - AgentCore session resume after the 15-minute idle timeout.
- [ ] **Step 1: Write failing tests** for `gf smoke` with a fake fetch:
  - `exits 0 on completed`;
  - `exits 3 on timeout with the last event kind printed`;
  - `signs every request` (asserts an `authorization` header with `AWS4-HMAC-SHA256`).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Write the two documents. Update the migration prompt header to name this plan's merge base.
- [ ] **Step 4:** Run `npm test`, `npm run typecheck`, `npm run gf -- forbidden-names` and `npm run gf -- anchors check --strict`. Expected: all exit 0.
- [ ] **Step 5:** Commit: `docs: AWS half of the migration prompt, sandbox verification list, gf smoke`.

### Task 13: Model gateway route (runs only if the owner's sandbox spike passes)

**Gate: passed.** `docs/sandbox/spike-01-report.md` (2026-12-11) shows that Claude Code works through the gateway, that a target accepts an application profile ARN, and that CloudFormation supports inference targets. This task is built, and once it is, `gateway` becomes the default route in `deploy.config.example.json`. `direct` stays as the fallback.

**Files:**
- Modify: `packages/harness-claude/src/env.ts`, `packages/aws/src/models.ts`, `infra/lib/{config.ts,models-stack.ts}`, `infra/deploy.config.schema.json`, `docs/aws.md`, `DEVIATIONS.md`
- Test: `packages/harness-claude/test/env.test.ts`, `packages/aws/test/models.test.ts`, `infra/test/models.test.ts`

**Interfaces:**
- Consumes: `ModelRoute` and `ModelResolver` (Task 3), `SsmModelResolver` (Task 4) and the models stack (Task 9).
- Produces:
  - `sessionEnv` for `{ mode: 'gateway' }` is the direct env, plus `ANTHROPIC_BEDROCK_BASE_URL=<gateway url>/inference`. Model names stay profile ARNs (`ModelRoute.gateway.model` holds the ARN; the gateway has no name mapping). Signing is normal SigV4, so it never sets `CLAUDE_CODE_SKIP_BEDROCK_AUTH` and never sets `ANTHROPIC_API_KEY`.
  - In the models stack, when `modelRoute: 'gateway'`: an AgentCore Gateway with IAM inbound auth, and ONE provider inference target (`AWS::BedrockAgentCore::GatewayTarget`, `TargetConfiguration.Inference.Provider`: endpoint bedrock-runtime for the region; operations for `/model/{model}/invoke`, `/model/{model}/invoke-with-response-stream` and `/v1/messages` with `ProviderPath: /anthropic/v1/messages`; `Models` set to the configured profile ARNs; outbound auth `GATEWAY_IAM_ROLE`; and a token-limit policy on the target). The gateway role's IAM policy allows `bedrock:InvokeModel*` on those profile ARNs ONLY. The spike showed the target's model list is not an allowlist, so IAM is the real limit. With one target, there is no cross-target routing; the gateway has no model fallback setting, so no worker's declared model can be swapped. The `global.` cross-region profile already handles regional failover for the same model. SSM `/<prefix>/models/route` is set to the gateway URL. Runner roles get permission to invoke the gateway in place of `bedrock:InvokeModel*`.
  - A response interceptor Lambda that emits a `model.call` telemetry record (model, tokens, latency, run and session from request headers) to the events queue. It is tagged `support`.
  - D-25 (gap-fill): model calls go through one gateway; the spec is silent on how models are reached; cross-model fallback is off.
- [ ] **Step 1: Write failing tests:**
  - `gateway route env sets ANTHROPIC_BEDROCK_BASE_URL and profile ARNs for every ANTHROPIC_*MODEL variable, never a short name, an API key or CLAUDE_CODE_SKIP_BEDROCK_AUTH`.
  - `a 200 response whose body is an UnknownOperationException is a harness error` (spike surprise).
  - `the gateway stack has one provider target listing exactly the configured profile ARNs, with the messages ProviderPath and a token limit`.
  - `the gateway role may invoke only the configured profile ARNs`.
  - `runner roles cannot call bedrock:InvokeModel directly when the route is gateway`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, the synth and `gf anchors check --strict`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(infra,harness-claude): model gateway route with per-model inference targets`.

