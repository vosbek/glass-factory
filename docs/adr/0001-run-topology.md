# ADR 0001: Run topology — a driver, runners, and a step protocol between them

Status: accepted (plan 4, Task 2). Date: 2026-12-11.
## Context

A run needs one place that owns its state (`RunState`, outbox, ledger, carrier checks) and many places where sessions
run with their tools, each on its worker's runner runtime. AgentCore Runtime hosts both; Step Functions the lifecycle.

## Decision

**Two kinds of runtime.**
- The *driver runtime* (one per deployment) runs the engine: `startRun`, `answerGate` and `resumeRun`, the carrier's
  move checks, the `RunStore`, the ledger's reservations and the event outbox. It drives sessions through `RemoteHarness`.
- A *runner runtime* (one per `runners/<name>.yaml`) runs `WorkerHost` (`packages/agent-host`) and a session driver
  (the Claude Agent SDK; a scripted driver in tests). A session's own tools run there, behind the hooks.

**The step protocol** (`packages/runtime/src/harness/remote.ts`). The driver sends `session.step` with a message. The
runner runs the session until it calls a *runtime tool* (a foreman tool or `finish`) and returns that call, or until the
turn ends. The driver carries the call out and steps again with the result. Two reasons:
- AgentCore offers no inbound callback into a busy session. A runner cannot call the driver mid-turn and wait, and the
  driver cannot push a result into a session that is not in an invocation. So a runtime tool call ends the step.
- One event writer keeps `seq` ordered. A runner returns its hook events (`tool.call`, `tool.result`, egress) in the
  step response. The driver puts them through its own bus, so they get the run's next `seq` and enter the outbox with
  the run state. A runner never numbers events, and it may return only the kinds in `WORKER_EVENT_KINDS`.

**Step Functions holds the lifecycle, not every move:** Drive, AwaitGate, PublishEnd, with waits, task tokens, the
gate timeout, retries and history. Moves are checked in the driver's engine, against the pinned tree. Two reasons:
- AgentCore cannot be a `.waitForTaskToken` task: a Lambda invokes the driver with the token, and the driver ends with
  `SendTaskSuccess`.
- A state transition per tool call is slow, and with Standard workflows each transition is billed.

## Which component carries which design §5.2 row

Rows not listed (tree store, entry, dispatch, scorers, benchmarks, surface, telemetry) are outside this decision.

| §5.2 row | Carried by |
|---|---|
| Foreman | A session on the foreman's runner runtime, stepped by the driver engine through `RemoteHarness` |
| Carrier | Move checks: the driver engine's `Carrier`. Waits, tokens, timeouts, history: Step Functions |
| Child runs | Sessions on their worker's runner runtime, one per worker per run (D-21), stepped by the same driver |
| Harness | The session driver on the runner (Claude Agent SDK, Task 3) |
| Hooks | Own tools: `WorkerHost` (leak, tap, ledger turn, fences, egress). Runtime tools: the engine's `runHooks`. Reserve and settle: the driver's `send` |
| Ledger | One `LedgerPort`, one table. Turns: the runner counts own tools, the driver runtime tools. The driver reserves and settles |
| Events | The driver's bus and outbox. Runner events arrive in step responses |
| Skills, Tools, Secrets | The runner: skills copied in, `mcpServers`, secret values injected and redacted before events leave |

## Consequences

- **The run stopped mid-turn** (a gate opened, a finish, a stop): the next `tool-result` carries `hold`, and the runner
  refuses the turn's further tools with `move.rejected` (`run.not-running`), as the engine does.
- **A runner refused a call at its turn cap** (`ledger.max-turns` in the `tool.result` verdicts): the driver stops the run.
- **A failed step** (an invoker error; no response within `stepTimeoutMs`, 14 minutes by default; `step.busy`; a tool
  call for a tool that is not a runtime tool of the turn, `step.forbidden-tool`). The turn fails, nothing more runs on
  the driver, the reservation settles at $0 and the run stops with `harness.error`.
- **One step per session at a time, and one engine per session.** Every step carries the epoch of the engine that
  sends it: the run version it loaded (0 for the start). An engine that loads the run later loads a higher version,
  because the engine before it saved before its first step. A step with a lower epoch than the session's is refused
  (`step.stale-epoch`). A step with a higher one closes the session the runner holds, whether it waits, is paused on a
  runtime call or is in a step, and reopens it from `req.state`: a resumed engine takes its sessions over (I-1 of the
  plan 4 review). With the same epoch, a second step, or a message to a session paused on a runtime call, gets
  `step.busy`: a paused turn is never dropped or replayed for its own engine. The run's version check still settles
  which engine wins the run.
- **One engine per run per driver.** Every op of a run reaches the run's one driver session, and the driver runs one
  engine call per run at a time: an op that arrives while an engine of its run is running there (a retried Drive
  task) waits for it and reports the status it leaves. A resumed engine claims the run (a save) before it settles
  reservations left open, so an engine that loaded the run before another saved it loses before it zeroes a live
  engine's reservation.
- **The runner keeps live sessions in memory.** One waiting for its next turn goes after 15 idle minutes, one paused on
  a runtime call after `PAUSED_SESSION_MS`. A session it does not hold is resumed from `req.state`.
- **Keep-alive.** While it holds a paused session (the driver may be in a long child run), the runner keeps its AgentCore
  session alive: `/ping` reports `HealthyBusy`, or `idleRuntimeSessionTimeout` exceeds the longest child run (Tasks 3, 9).
