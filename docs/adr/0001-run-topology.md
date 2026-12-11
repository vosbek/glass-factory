# ADR 0001: Run topology — a driver, runners, and a step protocol between them

Status: accepted (plan 4, Task 2). Date: 2026-12-11.

## Context

A run needs one place that owns its state (the `RunState` and its event outbox, the ledger, the carrier's checks) and
many places where agent sessions run with their tools, each on the runtime built for its worker's runner. AgentCore
Runtime hosts both. Step Functions holds the run's lifecycle.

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

**Step Functions holds the lifecycle, not every move.** It runs Drive, AwaitGate, and PublishEnd. It holds
waits, task tokens, the gate timeout (`gateWaitDays`), retries and history. Moves are checked in the driver's
engine, against the pinned tree. Two reasons:
- AgentCore cannot be a `.waitForTaskToken` task: a Lambda invokes the driver with the token, and the driver ends with
  `SendTaskSuccess`.
- A state transition per tool call is slow, and with Standard workflows each transition is billed.

## Which component carries which design §5.2 row

| §5.2 row | Carried by |
|---|---|
| Foreman | A session on the foreman's runner runtime, stepped by the driver engine through `RemoteHarness` |
| Carrier | Move checks: the driver engine's `Carrier`. Waits, tokens, timeouts, history: Step Functions |
| Child runs | Sessions on their worker's runner runtime, one per worker per run (D-21), stepped by the same driver |
| Harness | The session driver on the runner (Claude Agent SDK, Task 3) |
| Hooks | Own tools: `WorkerHost` (leak, tap, ledger turn, fences, egress). Runtime tools: the engine's `runHooks`. Reserve and settle: the driver's `send` |
| Ledger | One `LedgerPort`, one table. The runner counts turns; the driver reserves and settles |
| Events | The driver's bus and outbox. Runner events arrive in step responses |
| Skills, Tools, Secrets | The runner: skills copied in, `mcpServers`, secret values injected and redacted before events leave |

## Consequences

- **The run stopped mid-turn.** A gate opened, or the run finished or was stopped. The next `tool-result` carries `hold`,
  and the runner refuses every further tool of that turn with `move.rejected` (`run.not-running`), as the engine does.
- **A runner refused a call at its turn cap.** The driver sees `ledger.max-turns` in the `tool.result` verdicts and stops
  the run (D-1).
- **A lost step response, an invoker error, or `stepTimeoutMs`.** The turn fails: the reservation settles at $0 and the
  run stops with `harness.error`. A runner session left paused drops that turn on its next message and goes on from the
  state the driver saved.
- **The runner keeps live sessions in memory.** It drops them after 15 idle minutes, the AgentCore idle timeout. A
  session it does not hold is resumed from `req.state`.
