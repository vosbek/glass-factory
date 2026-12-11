# Deviations from Open Factory Spec

This file lists every way Glass Factory differs from Open Factory Spec v0.1 at the commit pinned in `vendor/open-factory-spec/PINNED.yaml`, however small. A difference is anything a reader of the spec would not expect from a runtime that follows it: a feature the spec defines that this runtime does not offer (a limit, logged as `L-n`); a choice the runtime has to make because the spec is silent or contradicts itself (a gap-fill); something the runtime adds beside the spec, usually under the `x-glass-factory` key (an extension); or behaviour that goes against or beyond what the spec describes (a deviation). Each entry says what differs, why, which statements in `conformance/statements.yaml` it touches, and whether it is approved.

An entry is approved by a commit, not a review: a commit by a code owner (`CODEOWNERS`) that sets the entry's `- **Status:** approved` and adds its `- **Approved by:** <name>, <YYYY-MM-DD>, <where>` line. Until then the entry is proposed. This is a solo training project, and the owner has delegated approval to the build: the build's agents may approve entries and merge on the owner's behalf, and their commits are authored as the owner. Every entry below was approved that way, on the owner's instruction. `npm run gf -- deviations` checks the format of every entry, that every statement marked limit, gap-fill, extension or deviation points at an entry that lists it, and, with `--trees`, that trees use only the names published in `conformance/vocabulary.yaml`. A proposed entry is a warning; with `--strict` it is an error, so an unapproved difference cannot ship. `npm run gf -- deviations-approvals` checks, for every entry that `deviations` reads as approved, that the commit that last changed its Status and Approved by lines was authored by a code owner, looked up through the GitHub API. In CI a missing GitHub token is an error; locally it is a warning. In a pull request the code owners are read from the base branch's `CODEOWNERS` when it has one.

## D-1 · Cost caps and run limits
- **Class:** extension, gap-fill
- **What differs:** The runtime enforces run, day and total cost caps, `maxTurns`, `maxBudgetUsd`, timeouts, and a 7-day limit on how long a gate may stay open. A tree may set its own limits under `x-glass-factory.limits`. A run that reaches a cap ends there, outside the blueprint graph, not through an edge to `end`.
- **Why:** To stop a runaway run or a runaway bill. The spec has none of these fields and does not say how a run ends other than through its edges.
- **Statements:** S-003, S-072
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-2 · Fences enforced by harness hooks
- **Class:** extension
- **What differs:** Fences (the home rule and a leak scan) block tool calls through harness hooks. A tree declares them under `x-glass-factory.fences`. The same checks are also shipped as skill scripts, so a worker can run them itself. Egress checks inspect only `url` and `host` arguments, which is best-effort; network-level enforcement arrives with the runner sandbox in plan 4.
- **Why:** None of the spec's controls (network policy, secrets, MCP servers, skills) can block a single tool call.
- **Statements:** S-003
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-3 · Benchmarks compare two tree versions
- **Class:** deviation
- **What differs:** A benchmark run can compare two versions of the same tree (the current one and a candidate) on the same tasks, not only configurations of one tree.
- **Why:** SPEC.md §5.8 configurations vary only `model` or `harness` for named workers. The improvement loop has to show whether a changed tree does better than the tree it replaces.
- **Statements:** S-121, S-125
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-4 · In twilight mode the factory merges its own tree change
- **Class:** deviation
- **What differs:** In twilight mode, when the evidence passes (the candidate tree beats the current one on the benchmark), the factory merges its own change to its tree without asking a person; a gate opens only when a check fails. A merged change can be rolled back in one action.
- **Why:** Twilight mode exists so that a change that proves itself on the benchmark lands without waiting for a person. The spec does not forbid this, but Warp's product never merges on its own, so it is logged rather than presented as spec behaviour.
- **Statements:** none
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-5 · Orchestration tools and stated reasons in the foreman's prompt
- **Class:** extension, deviation
- **What differs:** The foreman is given runtime tools for moving a run through the blueprint, and the runtime adds an instruction to its prompt to state a reason with every move. The foreman's system prompt is therefore its `worker.md` body plus that added text.
- **Why:** The runtime checks every move against the pinned tree and shows the reason in the run's trace. SPEC.md §3 says the worker body is the system prompt, so adding to it is a difference.
- **Statements:** S-013
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-6 · Event payload beside the run prompt
- **Class:** gap-fill
- **What differs:** The run prompt is always the automation body, unchanged. The triggering message and a bounded excerpt of the conversation travel beside it as the event payload, labelled as requester content.
- **Why:** SPEC.md §3 makes the automation body the run prompt but does not say how the event that fired the trigger reaches the run. Keeping the payload apart and labelled means a chat message cannot change how the factory works.
- **Statements:** S-014
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-7 · Approver recorded on gate answers
- **Class:** extension
- **What differs:** When a person answers a gate, the runtime records who answered alongside the answer, in its own run record. The tree and the gate's `outputs` are unchanged.
- **Why:** Supervised mode has to say who approved a merge or a publish. The spec only says that the stage waits until a response satisfies `outputs`.
- **Statements:** S-079
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-8 · `${NAME}` placeholders resolved from SSM
- **Class:** gap-fill
- **What differs:** Strings in tree files may contain `${NAME}` placeholders for values that change per deployment, such as the conversation MCP server URL and Gateway endpoints. The runtime replaces them at run start with values from AWS Systems Manager Parameter Store. A file with placeholders must still pass the unmodified schemas.
- **Why:** The trees are public and one tree can be deployed in more than one place, so these values cannot be written into the files. The spec has no substitution and treats every string as its literal value.
- **Statements:** none
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-9 · Factory-level secrets, MCP servers and network policy start both inheritance chains
- **Class:** gap-fill
- **What differs:** The top-level `secrets`, `mcpServers` and `networkPolicy` in `factory.yaml` are the root level of both inheritance chains: factory → `workerDefaults` → worker → automation, and factory → `scorerDefaults` → scorer. Lower levels replace them as SPEC.md §4 describes.
- **Why:** SPEC.md §4 starts the chains at `workerDefaults` and `scorerDefaults`, while factory.schema.json carries these three keys at the top level without saying who inherits them. Making them the root of both chains means a factory-wide deny-all (`networkPolicy: {}`) cannot fail open for scorers.
- **Statements:** S-019, S-045
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-10 · null on `harness.model` inherits
- **Class:** gap-fill
- **What differs:** `harness.model: null` inherits the model from the level above; it does not clear it.
- **Why:** The texts disagree. SPEC.md §4 (line 77) says `null` on a nullable override such as `model` inherits, and the `harness.model` property's own description says the same; common.schema.json's `clearableString`, which that property refers to, says `null` clears. The resolver follows the §4 prose.
- **Statements:** S-028
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-1 · Harness credentials from a managed secret
- **Class:** limit
- **What differs:** A tree may set `harness.auth.source: secret` with a `secretName`. This runtime does not offer it; harness credentials come from the runtime environment only. A tree that uses it is valid but refused at deploy, with the reason given in plain words.
- **Why:** By design, models are reached only through Amazon Bedrock application inference profiles, never with a direct API key, so there is no harness credential to keep in a secret.
- **Statements:** S-031
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-2 · Code forges other than GitHub
- **Class:** limit
- **What differs:** A tree may name any code forge in `codeForges`. This runtime prepares repositories through GitHub only, so a tree whose repositories are on another forge is valid but cannot be deployed here.
- **Why:** The first build supports one forge, and GitHub is where the trees and their repositories live.
- **Statements:** S-037
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-3 · GCP workload identity federation
- **Class:** limit
- **What differs:** `cloudProviders.gcp` is valid in a tree but not offered; a run gets no GCP credentials.
- **Why:** The runtime runs on AWS and has no GCP project to federate with.
- **Statements:** S-047
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-4 · Factory `integrations`
- **Class:** limit
- **What differs:** `integrations` attach external providers to a factory by `type`. They are valid in a tree, but this runtime refuses any integration.
- **Why:** This runtime takes events only from its own providers (chat, schedule, GitHub and webhooks, as published in `conformance/vocabulary.yaml`) and has no integration provider to attach.
- **Statements:** S-048
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-5 · Runner instance shape on AgentCore
- **Class:** limit
- **What differs:** A runner's `instanceShape` applies to every worker run, the foreman's included. Runs are hosted on AgentCore Runtime, which does not offer the spec's `instanceShape` sizes as such, so a shape it cannot honour is not met; the deploy check says so in plain words.
- **Why:** AgentCore Runtime is the only agent host (owner decision), and it does not offer the spec's sizes as such.
- **Statements:** S-099
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-6 · macOS runners
- **Class:** limit
- **What differs:** A runner with `platform.os: macos` is valid in a tree but not offered.
- **Why:** The sandbox has no macOS hosts.
- **Statements:** S-101
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-7 · Windows runners
- **Class:** limit
- **What differs:** A runner with `platform.os: windows` is valid in a tree but not offered.
- **Why:** The sandbox has no Windows hosts.
- **Statements:** S-102
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## L-8 · GUI and computer-use tooling in runners
- **Class:** limit
- **What differs:** `capabilities.computerUse` asks for GUI tooling in the sandbox. It is valid in a tree but not offered in the first build.
- **Why:** The first build has no GUI sandbox, and none of its trees needs one.
- **Statements:** S-103
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-11 · A scorer's runner must exist
- **Class:** gap-fill
- **What differs:** `check-tree` fails a tree in which a scorer or `scorerDefaults` names a runner that has no `runners/<name>.yaml` (rule `runtime.runner-missing`). The spec accepts such a tree.
- **Why:** SPEC.md §5.2 requires the runner a worker names to exist but says nothing about scorers. A scorer runs on its runner, so a missing one could only fail when the scorer runs; the runtime refuses the tree up front instead.
- **Statements:** none
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-12 · A benchmark suite's target must exist
- **Class:** gap-fill
- **What differs:** `check-tree` fails a benchmark suite whose `worker` has no `workers/<name>/` directory, or whose `stage` is not a stage of the blueprint (rule `runtime.benchmark-target-missing`). The spec accepts such a tree.
- **Why:** SPEC.md §5.8 requires a suite to name exactly one target but not that the target exists. A suite whose target does not exist could never run, so the runtime refuses it up front.
- **Statements:** none
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-13 · `model:` shorthand clears an inherited reasoningLevel and auth
- **Class:** gap-fill
- **What differs:** `model: <id>` on a worker, automation or `workerDefaults` selects `<id>` on the default harness (`claude-code`) and clears the `reasoningLevel` and `auth` inherited from the level above, instead of keeping them.
- **Why:** SPEC.md §4 says `model: <id>` is shorthand for selecting `<id>` on the runtime's default agent harness, but not what happens to the inherited harness's other fields. They belong to the harness being replaced, which may be of another type, so keeping them could apply one harness's settings to another.
- **Statements:** S-026
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge

## D-14 · Credential-bearing header names for `deliveryIdHeader`
- **Class:** gap-fill
- **What differs:** A webhook's `deliveryIdHeader` is refused when it is `Authorization`, `Proxy-Authorization`, `Cookie` or `Set-Cookie`, or contains `api-key`, `apikey`, `auth-token`, `authtoken`, `secret` or `password`, in any case.
- **Why:** SPEC.md §5.6 forbids naming a credential-bearing header and gives only `Authorization` and `Cookie` as examples ("such as"). The rest of the list is this runtime's reading of that phrase.
- **Statements:** S-108
- **Status:** approved
- **Approved by:** owner, 2026-12-11, owner instruction: solo training tool, agents may approve and merge
