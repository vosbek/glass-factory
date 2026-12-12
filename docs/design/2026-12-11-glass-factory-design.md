# Glass Factory: a faithful Open Factory Spec runtime on AWS, with a shared surface

Date: 2026-12-11
Status: approved by the owner (2026-12-11), with AgentCore-only hosting and spec tracking added
Working name: **Glass Factory** (my call; rename freely). Extension namespace: `x-glass-factory`.

## 1. Intent

Glass Factory is a teaching tool. It shows senior engineers how a software factory works by running the Warp Open Factory Spec (OFS) v0.1 faithfully on AWS, in a shared space where people can watch every part of it happen.

It answers three questions for anyone watching:

1. **What fired, and why?** Every component, step, model turn, tool call, check, gate and decision is visible as it happens, with the spec section it demonstrates.
2. **What changed in the factory, who changed it, and did it get better?** Improvements are proposed, compared and merged in the open, attributed to people.
3. **How much autonomy was this run given?** Supervised, twilight and dark runs are labelled and chosen per run.

The thesis behind the shared space: most agent tools are single-player. Here a group of people talks, watches and gives commands together; intent comes out of that conversation; the factory builds after it.

The deliverables the factories produce are deliberately modest. The factory is the subject. It must still be representative enough that the same pattern maps onto real software work.

## 2. Goals, non-goals, anti-goals

**Goals**

- Run OFS v0.1 trees with the spec's own execution model: the scope's worker drives, stages run inline or as child runs, transitions are judged in prose, gates wait for a person, scorers grade conversations, benchmarks compare configurations.
- Three factory trees on one generic runtime (section 6), including one that proves several workflows live in one blueprint.
- A shared surface with invite-link sign-in where every member sees everything, in plain language.
- Conformance checked at build, deploy and run time; every difference from the spec logged with a reason and an owner approval.
- An Architecture tab, generated from the code and the live stack, showing the spec's architecture next to ours. It cannot drift.
- Autonomy modes supervised, twilight and dark, expressed in the trees, selectable per run, all visible.
- Runs on AWS using AWS-native services; deployable by the owner from another machine with one onboarding prompt.
- Telemetry kept for the long term, so an agent can study many runs across factories and say what the next factory baseline should do better (section 7.2).
- Reusable: the runtime, checks and surface apply unchanged to new kinds of factory; only trees change.

**Non-goals**

- A product for customers. No billing, no tenancy beyond one shared space per deployment.
- Implementing features a sandbox cannot offer (macOS or Windows runners, GCP federation, `computerUse`, forges other than GitHub). These are refused in plain words and logged as limits.
- A polished deliverable. The drawing and the sample app only need to be good enough to show the factory working.

**Anti-goals (failure even if it works)**

- A runtime that only looks like OFS: a state machine or rules engine choosing edges, scripts standing in for agents, skills that never reach the model. This is what the previous build did; it is the thing to avoid.
- Anything hidden. A decision the surface cannot explain is a defect.
- A surface that looks generated: gradients, emoji, marketing voice, decorative cards. The house style is DevPin, enterprise SaaS.
- Any company name, company data or reference anywhere in the repo, the trees, the commits or the surface.
- Model access by bare model id or API key.

## 3. Constraints

- **Spec:** OFS v0.1, vendored unmodified and pinned (commit `a2e08ab586c0c962b19a74cec89781c8bd6f88fa`). The spec is the authority; Warp's product docs explain intent where the spec is silent but do not override it.
- **Repos:** three public GitHub repos under the owner's personal account for now, recreated later in the work organisation (section 9.3). No company references anywhere.
- **Models:** Amazon Bedrock only, through Application Inference Profile ARNs. Trees name logical models (`claude-sonnet-5-5`, `claude-haiku-5-5`); the runtime maps each to its ARN through SSM Parameter Store, so no account number appears in a public file.
- **Harness:** a real agent harness. Claude Code via the Claude Agent SDK is the default; pi is the second harness for benchmark comparisons (opencode if pi cannot use a profile ARN).
- **This machine has no AWS sandbox access and no Bedrock.** Everything is built and tested locally with scripted stand-ins, pushed, then deployed from the owner's other machine.
- **Cost:** a work sandbox. Show cost everywhere; stop runaways. Starting caps (my call, adjustable): $20 per run, $100 per day, $500 total, plus `maxTurns`, `maxBudgetUsd` and timeouts on every session.
- **House style:** DevPin (Geist, white ground, one brand blue, state colours, light and dark themes, at most five tabs, sentence case, figures before prose).
- **Licence boundary:** the spec is MIT; Glass Factory code is the owner's choice of licence (MIT suggested); the Pocket City kit is free for noncommercial use only and is not committed to the repo (section 6.1).

## 4. Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| **A. New repo; port only the pieces that already follow the spec; every agent on AgentCore Runtime** | Most new work up front; every line traceable to the spec from the first commit; clean history for a public repo; one agent host | **Chosen by the owner** |
| B. Rework the existing repo in place | Keeps 483 tests and working chat, but the non-conforming runtime is its core, and its history carries the old name and decisions that would need scrubbing before going public | Rejected |
| C. Like A, foreman on AgentCore Runtime and stages on ECS Fargate | Fargate maps closely to runner files, but adds a second agent-hosting platform to build, secure and explain | Rejected by the owner (2026-12-11): one agent host only |

Within A, the design decisions recorded on the spec alignment review page (https://claude.ai/artifact/8iEjptprwMVYyGFJGxeoeD, "Why this design") stand: the foreman agent session drives each run; Step Functions only carries it; Claude Code first, pi second; every agent (foreman, stage workers, scorers, benchmark trials) runs on AgentCore Runtime. The earlier plan to run stages on ECS Fargate is dropped (owner, 2026-12-11): one agent host, and if AgentCore Runtime has a problem in the sandbox we fix it rather than add a second platform.

## 5. Architecture

### 5.1 One run, end to end

1. **Entry.** A trigger arrives: a chat command or mention (API Gateway WebSocket), a schedule (EventBridge Scheduler), or a signed webhook such as a GitHub issue (API Gateway HTTP + Lambda authorizer). It lands on an EventBridge bus.
2. **Matching.** A dispatcher Lambda matches it against every enabled automation in the pinned tree (filters are AND; absent keys are wildcards). The automation's body becomes the run prompt; its target is a worker (foreman by default) or a stage.
3. **Start.** Step Functions starts one execution of the single generic carrier state machine, pinned to the tree commit. The ledger reserves the per-run cap.
4. **The foreman drives.** A Claude Agent SDK session in AgentCore Runtime, one per run, with the foreman's `worker.md` body as its system prompt. It decides every move through tools: `dispatch_stage`, `transition`, `open_gate`, `ask_requester`, and `spawn_worker` for trees without a blueprint. Each call states its reason.
5. **The carrier checks, never chooses.** Step Functions validates each requested move against the pinned tree (the stage exists, the edge exists, no earlier edge in the ordered list was skipped without being judged, the spawn is allowed) and refuses anything else, visibly. It holds waits, task tokens, retries, timeouts and history.
6. **Stages.** A stage staffed by the scope's own worker runs inline in that worker's session. A stage staffed by another worker is a child run: a new AgentCore Runtime session on the runtime built for that worker's runner from `runners/<name>.yaml` (container image with its setup commands, VPC mode with egress limited to the runner's network policy), running the worker on its harness with a brief of stage prompt, `inputs` and expected `outputs`. Workers keep one session per run, saved to S3 and resumed if the same worker staffs a later stage.
7. **Gates.** The foreman opens a gate; the gate prompt is posted in the shared room; Step Functions waits on a task token. Any signed-in member answers; the answer must satisfy `outputs` (decision plus reason). The approver, time, answer and tree commit are recorded.
8. **End.** When the scope reaches `end`, the ledger settles; `run.completed` goes to EventBridge.
9. **After the run.** A sampler applies each scorer's `samplingRate`; scorer runs read the redacted transcript and return one label; verdicts are stored per tree version.

### 5.2 Components

| Layer | AWS | Carries (spec) |
|---|---|---|
| Tree store | GitHub (source) → snapshot Lambda on push → S3 + DynamoDB (immutable snapshot per commit) | §2 tree root, §3 file formats; runs pin the commit they started on |
| Entry | API Gateway WebSocket (chat), EventBridge Scheduler (cron), API Gateway HTTP + Lambda authorizer (webhooks: `token`, `url-token`, `signature`, delivery-id de-duplication in DynamoDB) | §5.4 automations, §5.6 webhooks |
| Dispatch | EventBridge bus + dispatcher Lambda | §5.4 targets, filters, `enabled` |
| Foreman | Claude Agent SDK in AgentCore Runtime, one session per run, state in S3 | §5.3 "the enclosing scope's worker drives execution"; §5.2 no-blueprint mode |
| Carrier | Step Functions Standard, one generic state machine for every tree | Waits, task tokens, history; move validation |
| Child runs | AgentCore Runtime, one runtime per runner file (image built from `dockerImage` + `setupCommands`, pushed to ECR), one session per child run; VPC mode with security groups and an egress proxy enforcing `networkPolicy` | §5.3 child runs, §5.5 runners, §5.1 `networkPolicy` |
| Harness | Claude Agent SDK (`claude-code`); pi adapter for benchmarks | §4 harness, model, auth (`environment`), `reasoningLevel` |
| Skills | Copied into the task; discovered by description; factory skills then worker skills over them | §4 skills precedence, `SKILL.md` convention |
| Tools | `mcpServers` from the tree through AgentCore Gateway | §4 `mcpServers` (replaces, never merges) |
| Secrets | Secrets Manager, injected by name as environment | §5.1 secrets are names only |
| Hooks | Agent SDK PreToolUse / PostToolUse: ledger reserve and settle, fences, leak scan, event tap | Runtime additions, logged (D-2) |
| Scorers | EventBridge `run.completed` → sampler Lambda → scorer run → DynamoDB verdicts | §5.7 |
| Benchmarks | Step Functions Map over tasks × configurations | §5.8 |
| Events | Capture → SQS FIFO → ingest Lambda (envelope, spec reference, redaction) → DynamoDB + S3 → API Gateway WebSocket push | Visibility layer (section 7) |
| Ledger | DynamoDB; reserve before each paid call, settle after; IAM deny at the cap | Runtime limits, logged (D-1) |
| Surface | CloudFront + S3 app; WebSocket API; sign-in by invite link | Runtime |
| Telemetry | Events to Amazon Data Firehose → S3 (Parquet, partitioned by date and tree) → Glue catalog → Athena; harness OpenTelemetry (Claude Code metrics and logs) through the ADOT collector to CloudWatch | Runtime (section 7.2) |

### 5.3 Shared conversation as context

The conversation influences a run (it is the request, and gates are answered in it) but cannot change how the factory works:

- The run prompt is always the automation body. The triggering message and a bounded excerpt of the conversation travel beside it as the event payload, labelled as requester content.
- Workers that need more of the conversation read it through a read-only MCP server declared in the tree under `mcpServers`, so the tree says who may read it.
- Every move is checked against the pinned tree. Chat cannot add a stage, change a worker, model or runner, or skip a gate.

How the payload reaches the run is not defined by the spec; it is logged as a gap-fill (D-6).

### 5.4 Autonomy modes

Modes live in the trees, not in a runtime switch (owner decision, 2026-12-11).

- **One automation per mode**, with `displayName` such as "Improve · supervised". Its body states the mode. A person picks the mode by picking which automation to start; the room offers them as commands.
- **Each mode has its own route.** Where possible each mode has its own entry stage, so routing by mode is structural rather than a model's judgment.
- **Supervised:** the route has an unconditional gate (no `when`) before anything is merged or published. A person decides; a worker then acts and writes the approver and reason into the pull request.
- **Twilight:** the route merges when the evidence passes (for the improvement loop: the candidate beats the current tree on the benchmark), and opens a gate only when a check fails. A merged change can be rolled back in one action. Merging by the factory goes beyond Warp's product and is logged (D-4).
- **Dark:** a scheduled automation whose body tells the worker to choose the work; the route contains no gate that can open, and the surface says so plainly on every dark run. Network policy, skills, caps and scorers still apply.
- For ordinary work (a drawing, an issue), the same three definitions apply: supervised = review gate before publishing or opening the pull request for merge; twilight = gate only when a check fails; dark = no gate. (My call, from the requirements review; owner to confirm.)
- Changes made in twilight or dark are attributed to the member who started or scheduled that mode.
- Supervised is built first; twilight and dark follow in the same design.

### 5.5 The improvement loop

Built only from spec parts (self-improvement itself is Warp product behaviour, outside v0.1):

1. Every sampled run is graded by scorers; verdicts are stored per tree version.
2. A scheduled automation per mode starts an improvement worker. It reads failing verdicts through an MCP tool and looks for a repeated failure.
3. It opens a pull request on the tree's own repository: a change to a skill, a stage prompt or a worker body. The pull request body carries the verdicts that prompted it.
4. A benchmark replays the tree's suite on the base commit and on the candidate, and posts pass rate, time and cost for both. Comparing two tree versions is outside §5.8 and is logged (D-3).
5. Supervised: a gate in the room; a person decides with a reason; a worker merges. Twilight: the factory merges if the candidate wins.
6. A merge is a new tree version; later runs pin it; the surface plots pass rate by version and shows who approved each change and why.

GitHub branch protection requires the conformance check on the tree repository in every mode, so no agent can merge a tree that fails the spec or adds an unapproved extension.

## 6. The three factory trees

All three live in the `glass-factory-trees` repo, one directory each, on the one runtime. Each tree lists that repo under `repositories` so its improvement worker can check it out and open pull requests on it. The runtime code names no tree, stage, worker or skill; CI enforces this.

### 6.1 `pocket-city` (drawing)

A person in the room names a place; the factory researches it, checks the request, maps it and draws it as an isometric scene with the Pocket City kit by April Zhu, then checks the drawing and publishes it.

- Shows: leaf stages, child runs and one inline stage, ordered conditional edges and a loop (check → redraw), a review gate in supervised runs, scorers on a stage, `networkPolicy` allowing only the hosts the kit needs (OpenStreetMap, elevation tiles), two runners (a light one and one with the kit's Python, Node and Chromium), a stage benchmark.
- Safety checks to demonstrate: refuse private homes (the existing home-rule detector), never store typed addresses (sealed, redacted before the first write), leak scan on everything published.
- Licence: the kit is free for noncommercial use and is not committed to the repo. The kit runner's image downloads it at build time from the author's published URL, with its licence, and the README says so. The owner has cleared use in this noncommercial demo.
- The skill is rebuilt from the original kit (re-fetched if needed); the earlier prototype's copy is reference only.

### 6.2 `issue-desk` (software)

A GitHub issue on the sample web app ("add a dark mode toggle", "fix the footer link") goes in; a pull request with a preview link comes out.

- The sample app: a small static web app in its own public repo. Previews are built by the factory and served from S3 behind CloudFront under a per-pull-request path (my call).
- GitHub access through a GitHub App whose private key lives in Secrets Manager; issue and review events arrive as signed webhooks (`signature` auth).
- **Proves several workflows in one blueprint:** conditional `start` edges (change request vs question), a disconnected chain entered by a stage-targeted automation (review feedback on an open pull request), and the improvement loop. All three are named workflows on the surface.
- Also shows: `codeForges`, `repositories` with a `deferred` repo, `requiredRepos`, `secrets`, a nested scope driven by its own worker, worker-level `mcpServers`, `reasoningLevel`, and a benchmark with `startingRepoRefs`.

### 6.3 `minimal` (no blueprint)

A foreman and three workers, no blueprint. The foreman routes by judgment and can start only the workers each `spawnableBy` allows; the carrier enforces it. Also the smoke-test tree for every deploy.

### 6.4 `observatory` (baseline review) and `baseline/` (starter tree)

See section 7.2. `observatory` is a scheduled, read-only analysis factory; `baseline/` is the starter tree it helps improve, from which new factories (including work-specific ones later) are copied.

## 7. The surface

One shared space per deployment, joined by invite link. Every member sees everything. DevPin throughout; at most five top-level tabs. Proposed tabs (builder may refine): **Room**, **Runs**, **Factory**, **Improvement**, **Architecture**.

- **Room.** The shared conversation. Commands start automations (mode chosen by command). Gate prompts appear as cards anyone can answer; answers show who, when, the decision and the reason. The foreman posts here.
- **Runs.** Every run, filterable by tree, workflow, mode and status. A run opens to:
  - a timeline of every event in order, grouped by stage;
  - foreman decisions: for each edge, the `when` text, the verdict, the stated reason, and the carrier's check;
  - per-worker transcripts: system prompt, brief, every turn, every skill loaded;
  - tool-call cards: tool, arguments, result, time, cost, and the hook verdicts (fence, leak scan, ledger);
  - the mode badge and, for dark runs, the plain statement that no gate can open;
  - a teaching panel on every event: the spec section it demonstrates, the tree file and lines that caused it, and the runtime component that carried it.
- **Factory.** Each tree as files, annotated with the spec sections each key exercises; its versions; who changed what and why (from Git and the pull requests); its automations grouped by mode.
- **Improvement.** Scorer verdicts by tree version, open proposals with their benchmark comparison, decisions and who made them, rollbacks.
- **Architecture.** Generated, never drawn by hand (section 8.3): the spec's architecture next to the deployed architecture, linked statement by statement, with live component state lighting up as events arrive, the deviation log, and the conformance scorecard.
- **Cost** is a persistent meter in the header: this run against its cap, today, total.

**Local mode.** On a machine without Bedrock, the runtime runs end to end with scripted stand-ins for the model. Every event a stand-in produces is labelled "not spec semantics" on the surface. A demo seed fills the surface with sample runs so the whole app can be seen locally.

### 7.1 Events

Every visible thing is an event. Envelope: run, sequence, time, tree commit, scope, stage, worker, session, kind, source, spec references, tree file and lines, AWS component, payload, cost, redaction count.

Kinds (from the target design; builder may extend): `entry.received`, `automation.matched`, `run.started`, `runner.started`, `runner.setup`, `session.started`, `session.resumed`, `skills.indexed`, `turn`, `skill.loaded`, `tool.call`, `tool.result`, `mcp.call`, `egress.allowed`, `egress.denied`, `dispatch.validated`, `stage.inline`, `child.completed`, `transition.judged`, `transition.validated`, `transition.rejected`, `gate.opened`, `gate.answered`, `spawn.validated`, `spawn.refused`, `cost.reserved`, `cost.settled`, `run.completed`, `run.stopped`, `scorer.sampled`, `scorer.verdict`, `benchmark.trial`, `improvement.proposed`, `tree.changed`, `infra.state`, `move.rejected`, `scope.entered`, `gate.skipped`, `requester.asked` (these four added with the foreman tools: a refused foreman move other than a transition or spawn, a scope entered by a start edge, a conditional gate judged not to open, a question to the requester), `model.call` (added with the model gateway, D-25: a session's model call as its harness reports it).

Privacy: typed text that could identify a person is sealed with KMS and never stored in an event; agents see a handle; the ingest Lambda redacts a second time before the first write; scorers read the redacted transcript.

### 7.2 Telemetry for long-term evaluation (owner requirement, 2026-12-11)

The event stream is the one source of truth, for the live surface and for later study. Nothing is logged twice by hand.

- **Kept for analysis.** Every redacted event also goes to Amazon Data Firehose, which writes Parquet to S3 partitioned by date and tree, catalogued in Glue and queryable with Athena. Kept for a year by default (configurable). Local mode writes the same records as JSONL files, so analysis can be built and tested without AWS.
- **Stable and versioned.** The event envelope carries `schemaVersion`; changes are additive, and a breaking change bumps the version with a migration note. Every record carries tree name, tree commit, runtime commit, spec commit, mode, workflow, worker, harness, logical model, cost, tokens, duration and outcome, so runs can be compared across factories and versions.
- **Harness telemetry.** Claude Code's OpenTelemetry metrics and logs (turns, tool use, tokens, errors) are exported through the AWS Distro for OpenTelemetry collector to CloudWatch, joined to events by run and session id.
- **Derived views** (Athena views, also shown on the Improvement tab): cost and time per stage and per workflow; turns per stage; tool failures and refusals; fence and egress denials; gate wait times and decisions; edge choices and how often the carrier rejected a move; scorer pass rate by tree version; benchmark results by harness and model; improvement proposals and their outcomes; deviations and limits actually hit.
- **The baseline review is a factory too.** A fourth small tree, `observatory`, runs on a weekly schedule. Its worker reads the derived views through a read-only Athena MCP tool and opens a pull request on `glass-factory-trees` adding `reports/<date>-baseline-review.md`. The report lists what worked, what cost the most, where people had to step in, and concrete changes for a **factory baseline**: a starter tree (`baseline/`) that new factories of any kind begin from. Changes to `baseline/` go through the same gates as any tree change. This keeps the evaluation inside the factory pattern, visible and attributable like everything else.

## 8. Conformance and the deviation log

### 8.1 Artefacts (in the repo, outside every tree root)

- `vendor/open-factory-spec/`: the spec, byte-identical to the pinned commit.
- `conformance/statements.yaml`: one entry per normative statement or behaviour in SPEC.md, the schemas and the docs (seeded from the 122-point table). Each entry: id, file and line, verbatim quote, kind, covering tests, carrying component, status (carried, limit, gap-fill, extension, deviation).
- `DEVIATIONS.md`: every difference from the spec, however small. Each entry: id, what differs, why, statements affected, class, approved by, date. Approval is a commit by a code owner that sets the entry's status to approved (GitHub does not let a pull request's author approve it, and there is one maintainer); for this solo training project the owner has delegated approval to the build, whose commits are authored as the owner. CI checks the commit's author through the GitHub API. Required code-owner review is turned on once there is a second maintainer.
- `architecture/spec.graph.json` and `architecture/runtime.graph.json` (plan 9a): generated, committed graphs. The spec graph is the vendored spec's structure (sections from its markdown syntax tree, schema resources and fields, every statement and deviation); the runtime graph is our code's (packages, modules, symbols, ports, tests, from the TypeScript syntax trees), linked to the spec graph by `carries`, `proves` and `realizes` edges. Every module under `packages/*/src` and `tools/` (tests and fixtures aside) is a statement's carrier itself or is tagged `// @anchor support: …` or `// @anchor deviation D-n: …`; a package named as a carrier does not exempt its modules. Runtime nodes name their file, never a line, so moving code does not change the committed graph. Plan 4 adds the AWS resources from the synthesized CDK template to the runtime graph. See `architecture/README.md`.

### 8.2 Checks

| When | Check | Fails if |
|---|---|---|
| Build | Vendored spec integrity | Spec files differ from the pin, or a quote no longer matches its line |
| Build | Tree validation | Any tree fails the unmodified schemas, the cross-file rules, or duplicate-key and frontmatter rules |
| Build | Negative fixtures | An invalid fixture tree (one per MUST) is accepted, or rejected for the wrong reason |
| Build | Execution tests (scripted harness) | Inline vs child run, edge order, gate pause, `spawnableBy`, §4 inheritance, stage-targeted entry or benchmark behaviour is wrong |
| Build | Coverage | A MUST has no test; a statement has no carrier |
| Build | Deviation lint | A non-carried statement has no approved entry; a tree uses an `x-` key, provider, event, filter key or harness type outside the published vocabulary; runtime code names a tree's stage, worker or skill |
| Build | Architecture | A module is untagged; a regenerated graph (`architecture/*.graph.json`) differs from the committed one (`gf anchors check`) |
| Deploy | Tree deploy check | The validator fails on the exact commit, or the tree uses a limit feature (refused in plain words) |
| Deploy | Self-description | `GET /conformance` does not return the pinned spec commit, runtime commit, vocabulary, limits and approved deviation ids matching the build |
| Deploy | Drift | CloudFormation drift detection finds live resources that differ from the template |
| Deploy | Smoke run | The `minimal` tree, run for real, produces a trace that breaks an invariant |
| Run | Pin and record | A run starts without recording tree, runtime and spec commits |
| Run | Move validation | The driving worker asks for a move the pinned tree does not allow (refused and shown) |
| Run | Invariant monitor | A stage advanced past an open gate; resolved settings differ from the §4 resolver; a secret value appears in an event |
| After run | Transition-compliance scorer (a native §5.7 scorer, `scopeMode: task`) | It grades a prose-judged transition as wrong (flags; cannot prove) |

"100% anchored" is defined as: every normative statement mapped, tested where testable, and every exception approved. `when` conditions are judged by a model, so their correctness is evidenced, not proved; the surface says so.

### 8.3 The Architecture tab

Left: the spec's architecture, rendered from `architecture/spec.graph.json` (the pinned spec's sections, schemas, statements and deviations). Right: our architecture, rendered from `architecture/runtime.graph.json` of the deployed build (with the AWS resources plan 4 adds), overlaid with live stack state. Lines between them are the graphs' `carries`, `proves` and `realizes` edges. The tab shows the deployed runtime commit against the repo head, so being behind is visible.

### 8.4 Tracking the spec as it changes (owner requirement)

OFS is a moving target (v0.1 today). The spec lives in the `glass-factory` repo, and any change upstream is noticed, explained and adopted deliberately.

- **Vendored and pinned.** `vendor/open-factory-spec/` holds the spec byte for byte, with a `PINNED` file naming the upstream repo (https://github.com/warpdotdev/open-factory-spec), the commit, the date and the `schemaVersion`. Nothing outside it may change those files; CI checks.
- **Watched.** A scheduled GitHub Action (daily) compares the pin with upstream `main` and its tags.
- **Reported.** If upstream moved, a report script produces a spec change report and opens a pull request that updates the vendored copy. The report gives:
  - the commits and files changed, and whether `schemaVersion` changed (for example 0.1 → 0.2);
  - a plain-language summary of each change;
  - which entries in `conformance/statements.yaml` no longer match their quoted line (changed, moved or removed), and which new normative statements have no entry yet;
  - which tests, runtime components, deviation entries and tree files those statements touch;
  - schema changes run against all three trees and the negative fixtures: what would now fail;
  - what we must change, ranked: breaking, new feature to carry or log as a limit, wording only.
- **Adopted on purpose.** The pin moves only when the owner merges that pull request. Until then the runtime keeps running the pinned version, and the Architecture tab shows "spec update available" with a link to the report. A new `schemaVersion` means trees and runtime move together in one approved change.
- **History.** Each report is kept in `conformance/spec-changes/` so the record of how the spec evolved, and how we followed it, stays in the repo.

### 8.5 Initial deviation log

Approved by the owner on 2026-12-11. The record is the approval commit in `DEVIATIONS.md` (§8.1): a commit by a code owner; for this solo training project the owner has delegated approval to the build.

| Id | Difference | Why | Class |
|---|---|---|---|
| D-1 | Run, day and total cost caps; `maxTurns`, `maxBudgetUsd`, timeouts; a 7-day gate limit. Tree-set limits under `x-glass-factory` | Prevent runaways; the spec has no such fields and a cap ends a run outside the graph | Extension / gap-fill |
| D-2 | Fences (home-rule, leak scan) enforced by harness hooks, declared under `x-glass-factory`, also present as skill scripts | The spec's controls do not include blocking a tool call | Extension |
| D-3 | Benchmarks compare two tree versions | §5.8 configurations vary only model or harness; the improvement loop needs old vs new | Deviation |
| D-4 | In twilight, the factory merges its own tree change; one-action rollback | Not forbidden by the spec; goes beyond Warp's product, which never merges | Deviation |

To add during the build, each needing owner approval: D-5 orchestration tools and the "state your reason" instruction added to the foreman's prompt (§3: the worker body is the system prompt); D-6 how event payloads reach a run; D-7 approver identity recorded on gate answers (runtime record only); limits L-1… for macOS and Windows runners, GCP federation, `integrations`, `computerUse`, secret-sourced harness auth, forges other than GitHub, and the foreman's instance shape on AgentCore.

## 9. Delivery

### 9.1 What carries over from the earlier prototype

Reference only, ported deliberately with tests and review, never copied wholesale: the tree loader, schema and cross-file checks, the §4 resolver (fix on port: it drops `networkPolicy`), the cost ledger, invite sign-in and the privacy and home-rule code, the vendored DevPin assets. Nothing named after the earlier prototype or any company comes across. The earlier prototype's chat work (uncommitted, unreviewed) is read as a reference for the room, not ported.

### 9.2 Order of work (milestones)

Build order (owner direction, 2026-12-11: "architecture tab should be near the surface so we can have an ast graph of the spec, and our architecture and use those as anchors to do the remaining build too"): 1, 2, **9a** (architecture anchors: the spec and runtime graphs, `gf anchors`), 4 (AWS), 3 with 9b (the surface with the Architecture tab, reviewed by the owner before it is finalized), 5, 6, 7, 8. Every plan from 9a on lists in its header the anchor nodes it adds and the statements it carries (`gf anchors gaps --milestone <n>`). The numbered list below keeps the milestone numbers.

1. Repo, vendored spec with its pin and the spec watch and change report, `statements.yaml`, `DEVIATIONS.md`, CI conformance checks, the `minimal` tree.
2. The runtime core running locally with a scripted harness: dispatcher, foreman driving, carrier validation, inline and child runs, gates, events.
3. The surface locally: Room, Runs, Factory; demo seed; invite sign-in.
4. The AWS stack in CDK: AgentCore Runtime for every agent (one runtime per runner), carrier, event pipeline, ledger; the sandbox onboarding prompt.
5. `pocket-city` end to end in supervised mode.
6. `issue-desk` with the sample app, GitHub App, previews, three workflows.
7. Scorers, benchmarks, the supervised improvement loop; the Improvement tab; telemetry export, derived views, the `observatory` tree and `baseline/`.
8. Twilight and dark modes.
9. The generated Architecture tab live against the deployed stack.

### 9.3 Repos, and moving to the work environment (owner decision, 2026-12-11)

Three repos, built first under the owner's personal GitHub account (`vosbek`):

| Repo | Holds | Who may merge |
|---|---|---|
| `glass-factory` | Runtime, CDK, surface, vendored spec, `conformance/`, `DEVIATIONS.md`, CI | The owner only |
| `glass-factory-trees` | The three factory trees | The owner; the factory's GitHub App opens pull requests, and merges in twilight |
| `glass-factory-sample-app` | The small web app `issue-desk` changes | The factory's GitHub App, after a gate or in twilight |

The split keeps the factory's write access on its own trees and the sample app, never on the runtime code or the deviation log.

**Everything is built and tested here; nothing is deployed from here.** When it is ready, the owner recreates the three repos in the work GitHub organisation on the work machine and deploys to the work AWS sandbox. So:

- Nothing environment-specific is hard-coded: GitHub owner, repo names, AWS account, region, profile ARNs, domain and caps are all configuration (one `deploy.config` file plus SSM). The runtime and trees must work unchanged after the move.
- The repo ships a **migration and onboarding prompt** for Claude Code on the work machine that: creates the three repos in the work organisation and pushes clean history (no personal account names carried in files); checks the AWS identity and region; runs the sandbox checks in section 11; creates the Application Inference Profiles and writes their ARNs to SSM; bootstraps and deploys CDK; creates the GitHub App and stores its key; sets branch protection and code owners; runs the smoke run; creates the owner's first invite.
- Whether GitHub may deploy to the sandbox automatically (an OIDC deploy role scoped to the stack) is decided on the work side. The design supports both: with the role, a merged tree change that needs infrastructure (a new runner, schedule or webhook) redeploys by itself; without it, the surface shows that change as "waiting for deploy". Prompt, skill and worker changes take effect on merge either way.

## 9.4 Settled after the builder review (my calls unless marked)

- **Each factory improves only itself.** `pocket-city` and `issue-desk` each carry their own improvement workflow (improvement worker, one automation per mode, benchmark suite, gate). A factory never edits another factory; the spec does not describe that. `minimal` has no improvement loop. `pocket-city`'s loop is built first, because the drawing makes the effect of a change easy to see.
- **One agent host: AgentCore Runtime (owner decision).** No fallback platform. A run longer than one AgentCore session (up to 8 hours) or waiting on a gate is resumed from the session state saved in S3, which the design needs anyway.
- **Runner `instanceShape`.** AgentCore Runtime does not offer the spec's sizes as such; any shape it cannot honour is logged as a limit, and the deploy check says so in plain words.
- **Per-deployment values in public tree files.** URLs that change per deployment (the conversation MCP server, Gateway endpoints) are written as `${NAME}` placeholders that the runtime resolves from SSM at run start. The spec treats the string as literal, so this is logged as gap-fill D-8.
- **Members and GitHub identities.** Members do not need a GitHub account. When a worker merges after a gate, it writes the approver into the pull request body and adds `Approved-by:` and `Requested-by:` commit trailers. A twilight or dark change is credited to the member who started that mode's automation. For a schedule, that is the author of the commit that last changed the automation file.
- **Cost caps.** Where this document's numbers differ from the earlier review page, this document wins.

## 10. Left to the builder

- Exact names of workers, stages, skills and scorers in each tree.
- Sign-in mechanism behind the invite link (Cognito preferred if it keeps the flow simple; porting the existing invite code is acceptable).
- Front-end stack within the DevPin rules.
- Event schema details beyond the envelope.
- How runner `instanceShape` maps onto what AgentCore Runtime offers; egress proxy choice.

## 10.1 Later, not now

- Review the Pocket City skill and the drawings it produces so they look good (owner, 2026-12-11; well after the factory works).

## 11. To verify in the sandbox (not provable from here)

1. pi accepts an inference-profile ARN (else opencode).
2. AgentCore Runtime: availability in the sandbox region, one runtime per custom image, VPC mode with restricted egress, session resume from saved state after long waits. If any check fails, we fix the cause; there is no second platform.
3. AgentCore Gateway auth from the harness's MCP client.
4. Claude Code's background model can be set to a profile ARN.
5. AgentCore session start time per child run is acceptable for a live demo.
6. A real-harness run fits under the per-run cap.
7. `reasoningLevel` maps to an effort setting on Bedrock.
8. Skill scripts honour the egress proxy.
