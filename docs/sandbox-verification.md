# Sandbox verification

What can only be proved in AWS, as checks to run in the sandbox account after part 2 of the
[migration prompt](migration-prompt.md) has deployed the stack and the smoke run passed. Each check has an id, the
task or design item it comes from, what to do, what to expect, and what to do when it fails. The deployment itself
is described in [Glass Factory on AWS](aws.md).

- **Core** checks need only the deployed stack and the `minimal` tree. Run them all, in order.
- **Optional** checks need a check tree, a redeploy, a second account or a long wait. Run the ones the owner picks.
- Never fix a failure by weakening a check, a policy or a setting. Record it and bring it back to the build. Where a
  check names a fallback (a config switch), use it only when the owner agrees, and report that you did.
- Report each check as `pass`, `fail` or `skipped` in the report block of part 2, step 11. Error text goes in
  with every account id replaced by `<acct>`, every ARN by `<arn>`, and no secret, email or company name.

## Setup for every block

Each block below assumes these lines have run in the same shell (repeat them if your shell keeps no variables).
`P` is the deployment's `prefix`, and the profile and region are the sandbox's. Run the blocks from the
`glass-factory` folder.

```
set -euo pipefail
: "${AWS_PROFILE:?set AWS_PROFILE to the sandbox profile}" "${AWS_REGION:?set AWS_REGION}" "${P:?set P to the deploy prefix}"
export AWS_PAGER=""
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
API=$(out "$P-api" ApiUrl)
smoke() { npm run --silent gf -- smoke --api "$API" "$@"; }
# The run's events, as DynamoDB items (kind, seq, payload), oldest first.
events() {
  local t
  t=$(aws cloudformation list-stack-resources --stack-name "$P-data" --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table' && starts_with(LogicalResourceId, 'Events')].PhysicalResourceId" --output text)
  aws dynamodb query --table-name "$t" --key-condition-expression "#r = :r" --expression-attribute-names '{"#r":"run"}' \
    --expression-attribute-values "{\":r\":{\"S\":\"$1\"}}" --output json
}
# Log lines of the last hour that match a CloudWatch filter pattern, in this deployment's function and runtime logs.
logs() {
  local since=$(( ($(date +%s) - 3600) * 1000 )) g
  for g in $(aws logs describe-log-groups --log-group-name-prefix "$P-" --query 'logGroups[].logGroupName' --output text) \
           $(aws logs describe-log-groups --log-group-name-prefix /aws/bedrock-agentcore/runtimes/ --query 'logGroups[].logGroupName' --output text) \
           "/aws/vendedlogs/states/$P-carrier"; do
    aws logs filter-log-events --log-group-name "$g" --start-time "$since" --filter-pattern "$1" --query 'events[].message' --output text 2>/dev/null | sed "s|^|$g: |"
  done
}
```

`smoke` prints `started run <id>` first: the run id is what `events` takes. A smoke's `--text` (or `--text-file`)
is the message the foreman gets; the `minimal` tree's runner denies all egress and runs Claude Code with the built-in
tools. `smoke --run <id> [--answer <output>]` follows a run already started, and answers its open gates. A smoke
gives up after 15 minutes (exit 3) and leaves the run as it is.

Claude Code on the deploy machine (`claude`, as in spike 1) is used by the model checks. Point it at a profile with
`CLAUDE_CODE_USE_BEDROCK=1` and `ANTHROPIC_MODEL=<profile>`; read an application profile's ARN into a variable,
never into a file or the report:

```
arn() { aws ssm get-parameter --name "/$P/models/$1" --query Parameter.Value --output text; }   # arn claude-sonnet-5-5
```

## Check trees

The optional checks marked "check tree" need a tree with more than `minimal` has. Make it in `$WORK/check-trees/`,
outside every repo, and never commit it: a worker-role tree holds the sandbox account id. Copy `minimal` there as
well, name the new tree `checks`, and add only what the checks you run need:

| For | Add to `checks` |
| --- | --- |
| Gates (`CG-8`, `RN-20`, `RN-21`, `IAM-3`, `IAM-11`) | A blueprint with one gate, as in `examples/trees/gate-demo/factory.yaml`, and its `review` automation |
| Secrets (`ET-6`) | A worker that declares a secret (`<prefix>/checks/<name>` in Secrets Manager, part 2 step 6) |
| Skills (`RN-11`) | One skill with a script |
| MCP (`RN-12`, `ET-6`) | One stdio MCP server on a worker |
| Webhooks (`WS-1` to `WS-3`) | A webhook with `authMode` token and its secret, and an automation it triggers |
| Schedules (`WS-4`) | An automation with a cron trigger such as `cron(0/10 * ? * MON-FRI *)` |
| Worker roles (`IAM-5` to `IAM-13`) | `cloudProviders.aws.roleArn` naming the role of part 2's worker-role step |
| Shapes (`RN-24`) | A second runner with `instanceShape` |

`npm run gf -- check-tree $WORK/check-trees/checks` and `npm run gf -- infra-plan --trees $WORK/check-trees/minimal
$WORK/check-trees/checks` must pass. Then set `trees.dir` in `infra/deploy.config.json` to `$WORK/check-trees`, add
`checks` to `trees.names`, and run part 2's steps 5 (deploy), 6 (secrets) and 7 (publish) again. Set `trees.dir`
back and deploy once more when done.

## Models and gateway

### MG-1 · Each logical model answers through its system profile (core)
From: design §11.1 (rewritten: this build has the Claude Code harness only), spike 1, part 2 step 3.
- **Do:** part 2, step 3.
- **Expect:** for `claude-haiku-5-5`, `claude-sonnet-5-5` and `claude-opus-5-5`, the system profile is `ACTIVE` and a
  one-line call answers.
- **If not:** stop the deploy. An access request or a setting the account lacks is for the owner to decide.

### MG-2 · Sessions use only the application profiles, the background model too (core)
From: design §11.4, task 3 (I-3), task 13 check 12.
- **Do:** `smoke --tree minimal --text "Use the Task tool to ask a subagent for the date, then reply ok."`, then
  `events <run>`: read the `profile` and `reported` of each `model.call` event. In CloudWatch metrics (namespace
  `AWS/Bedrock`), look up the invocations of the last hour by model id.
- **Expect:** every `profile` is one of the three `/<prefix>/models/*` values; no `reported` names a system profile
  (`global.` or `us.` with no ARN); invocations are counted under the application profiles.
- **If not:** a Claude Code model variable is not pinned to a profile ARN. Record which `reported` value appeared.

### MG-3 · Effort is honoured (core)
From: design §11.7, task 12 brief (spike 1 could not see it in the JSON).
- **Do:** on the deploy machine, with the sonnet system profile (`copyFrom` in `infra/deploy.config.json`) as
  `ANTHROPIC_MODEL`, run three times each:
  `CLAUDE_CODE_EFFORT_LEVEL=low claude -p "How many primes are below 500? Reply with the number." --output-format json`
  and the same with `high`. Note `usage.output_tokens` (thinking is billed as output).
- **Expect:** clearly more output tokens at `high` (compare the medians).
- **If not:** effort is not applied on Bedrock; `reasoningLevel` then changes nothing. Record both medians.

### MG-4 · Effort is honoured on an application profile ARN (core)
From: task 3, task 12 brief.
- **Do:** MG-3 again with `ANTHROPIC_MODEL=$(arn claude-sonnet-5-5)`.
- **Expect:** the same difference as MG-3.
- **If not:** effort is dropped for ARN-addressed models only. Record both medians.

### MG-5 · The cost reported for an ARN-addressed model is accurate (core)
From: task 12 brief.
- **Do:** one MG-4 call. Take `modelUsage` (keyed by the profile ARN) and its `canonicalModel`; multiply its input,
  output, cache-read and cache-write tokens by that model's Bedrock on-demand prices.
- **Expect:** `canonicalModel` names the right model, and `total_cost_usd` is within 2% of your sum.
- **If not:** the cost ledger meters from this number: report the two values and the model it named.

### MG-6 · A resumed session's first cost includes the earlier turns (core)
From: task 3.
- **Do:** `claude -p "Reply ok." --output-format json` with `ANTHROPIC_MODEL=$(arn claude-haiku-5-5)`; note
  `session_id` and `total_cost_usd`. Then `claude -p --resume <session_id> "Reply ok again." --output-format json`.
- **Expect:** the second `total_cost_usd` is the first plus the second turn's cost.
- **If not:** if it holds the second turn only, the harness's delta under-reports one turn per resume. Report both.

### MG-7 · The gateway serves `/inference` with no protocol type (core, gateway route)
From: task 13 check 2.
- **Do:** `gw=$(aws ssm get-parameter --name "/$P/models/route" --query Parameter.Value --output text | cut -d/ -f3 | cut -d. -f1)`,
  then `aws bedrock-agentcore-control get-gateway --gateway-identifier "$gw" --query status`.
- **Expect:** `READY`, and MG-9 passes.
- **If not:** record the status and its reason; the gateway may need a protocol type after all.

### MG-8 · The route URL is the gateway's (core, gateway route)
From: task 13 check 3.
- **Do:** `aws ssm get-parameter --name "/$P/models/route" --query Parameter.Value --output text | sed 's|//[^.]*|//<id>|'`.
- **Expect:** `https://<id>.gateway.bedrock-agentcore.<region>.amazonaws.com`, with no path.
- **If not:** the split of `GatewayUrl` in `gf-models` is wrong; report the shape with the id hidden.

### MG-9 · A runner's calls work through the gateway, across turns, tools and compaction (core, gateway route)
From: task 13 check 4, design §11.3 (rewritten: model calls, not an MCP client, go through this build's gateway).
- **Do:** `smoke --tree minimal --text "Twenty times: run seq 1 3000 with Bash and tell me the sum of the last five lines. Then reply done."`
  Look in the archived transcript (`ET-4`) for a compaction.
- **Expect:** exit 0; no `UnknownOperationException` in `events <run>` or the runtime log (`logs UnknownOperationException`).
- **If not:** record the failing turn's error. If compaction never happened, say so and pass the rest.

### MG-10 · The gateway role reaches Bedrock with its own grants only (core, gateway route)
From: task 13 check 5, task 9 (the `bedrock:InferenceProfileArn` condition with a `global.` source profile).
- **Do:** after MG-9, `logs AccessDenied`.
- **Expect:** nothing from the gateway or the runtimes.
- **If not:** an `InvokeGateway` or a foundation-model denial names what the role lacks. Report it; do not widen the role.

### MG-11 · IAM is the real limit on models (core, gateway route)
From: task 13 check 6, spike 1 ("a provider target's model list is not an allowlist").
- **Do:** on the deploy machine, `CLAUDE_CODE_USE_BEDROCK=1 ANTHROPIC_BEDROCK_BASE_URL=<route>/inference` with
  `ANTHROPIC_MODEL` set to the haiku system profile, `claude -p "Reply ok." --output-format json`.
- **Expect:** an access-denied error: the gateway role may invoke only this deployment's profiles.
- **If not:** the gateway role is too wide. Report it at once.

### MG-12 · The token limit applies (optional, redeploy)
From: task 13 checks 9 and 18.
- **Do:** set `modelGateway.tokensPerMinute` to `2000`, deploy, run MG-9's smoke. Then run a smoke whose prompt
  repeats one long text twice (cache reads) and see whether it is limited sooner. Set the value back and deploy.
- **Expect:** a 429 naming the limit, which Claude Code retries; record whether cache-read tokens count.
- **If not:** the `GatewayRateLimit` with dimension `targetName` is not enforced: report it.

### MG-13 · An unknown operation surfaces as a harness error (optional, console)
From: task 13 checks 10 and 19.
- **Do:** in the console, remove `ProviderPath` from the target's `/v1/messages` operation. Run `smoke --tree minimal`.
  Record the exact error Claude Code showed (`events <run>`: the step's error; the runtime log). Deploy again to put
  it back (drift must be `IN_SYNC` after).
- **Expect:** the run stops with `harness.gateway-unknown-operation`.
- **If not:** if the text does not name `UnknownOperationException`, report the exact form: `gatewayFault` must match it.

### MG-14 · Switching the model route, both ways (optional, redeploy)
From: task 13 check 16; the gateway route is the default.
- **Do:** set `modelRoute` to `direct`, one `cdk deploy --all`, `smoke --tree minimal`; then back to `gateway`, one
  `cdk deploy --all`, `smoke --tree minimal`.
- **Expect:** each deploy succeeds with no "export in use" error, and both smokes exit 0.
- **If not:** report the stack and the CloudFormation error.

### MG-15 · The interceptor deploys (optional, redeploy)
From: task 13 check 1 (changed); the interceptor is off by default.
- **Do:** set `modelGateway.interceptor` to `true` and deploy. Keep it on for MG-16 to MG-19, then set it to `false`
  and deploy again.
- **Expect:** CloudFormation accepts `ResponseInterceptionMode` and `ResponseStreamingConfiguration`.
- **If not:** set it back to `false` and deploy. Never use `BUFFERED` instead. Report the error.

### MG-16 · The interceptor's records land (optional, MG-15)
From: task 13 checks 7 (gateway part) and 8.
- **Do:** `smoke --tree minimal`, then `aws s3 ls "s3://$(out "$P-data" EventsBucketName)/telemetry/model.call/" --recursive | tail`
  and read one object.
- **Expect:** one object per call, with the model, tokens and latency; the interceptor log shows whether batches
  arrive as `{bytes}` or decoded (both are read) and that they carry `amazon-bedrock-invocationMetrics`.
- **If not:** look for `telemetry.no-usage` in the interceptor log and report which form arrived.

### MG-17 · A request over 6 MB with the interceptor on (optional, MG-15)
From: task 13 check 13.
- **Do:** a smoke whose worker reads a large generated file into context (`--text "Create a 7 MB text file with Bash and read all of it with the Read tool."`).
- **Expect:** record what the caller sees. The call works, or it fails with a clear error.
- **If not:** if calls fail near the limit, that is the reason the interceptor stays off: report it.

### MG-18 · The interceptor input holds no credentials (optional, MG-15)
From: task 13 check 14.
- **Do:** set the interceptor function's environment to log one input (a temporary edit in the console), make one
  call, then deploy to undo it.
- **Expect:** no `Authorization` and no `X-Amz-Security-Token` in the input. It does hold the request body.
- **If not:** set `interceptor` to `false` at once and report it.

### MG-19 · Calls go on when the interceptor cannot run (optional, MG-15)
From: task 13 check 17.
- **Do:** set the interceptor's reserved concurrency to 0 in the console, `smoke --tree minimal`, then remove it.
- **Expect:** record what the caller sees; stream text that arrives is intact.
- **If not:** report the error the step ended with.

### MG-20 · Removing a model takes the documented steps (optional, redeploy)
From: task 9 (M-3); [Glass Factory on AWS](aws.md), "Removing a model".
- **Do:** pick a model no tree uses (or that the owner can spare). Remove it from `models` and run `cdk deploy --all`;
  then follow the steps in `docs/aws.md` instead. Put the model back and deploy afterwards.
- **Expect:** the one-shot deploy fails on `<prefix>-models` with an export still in use, and rolls back; the steps
  succeed, and drift is `IN_SYNC` after.
- **If not:** report each deploy's outcome and the stack it failed on.

## Runtimes and network

### RN-1 · AgentCore Runtime runs this deployment (core)
From: design §11.2, task 9 (`AWS_REGION` in a runtime's environment).
- **Do:** `aws bedrock-agentcore-control list-agent-runtimes --query 'agentRuntimes[].[agentRuntimeName,status]' --output text`.
- **Expect:** the driver and one runtime per runner and network policy (`gf infra-plan`), all `READY`; the deploy
  accepted their environment, `AWS_REGION` included.
- **If not:** report the runtime's status reason. A region without AgentCore Runtime cannot host this build.

### RN-2 · The VPC runtimes deploy in the configured zones (core)
From: task 9 (concern 4, list 6).
- **Do:** nothing beyond step 5: `minimal` denies all egress, so its runner is in a VPC.
- **Expect:** the agents stack deployed with zones `use1-az1` and `use1-az2` (or `network.azIds`).
- **If not:** set `network.azIds` to two zone ids AgentCore supports in the region and deploy again.

### RN-3 · The runner image builds for arm64 with the right SDK binary (core)
From: task 5 checks 4 and 12.
- **Do:** read the step 5 deploy output for the runner image build, then `smoke --tree minimal`.
- **Expect:** BuildKit built `linux/arm64` (`ADD --checksum` passed), `npm ci` installed the `linux-arm64` SDK
  package, and the smoke ran Claude Code. Build an `x86_64` runner only when a tree declares one.
- **If not:** report the build step that failed.

### RN-4 · The runner runs as uid 10001 with root-owned managed settings (core)
From: task 5 check 5.
- **Do:** `smoke --tree minimal --text "With Bash run: id -u; ls -ld /etc/claude-code /etc/claude-code/managed-settings.json; touch /etc/claude-code/x. Report the output."`
- **Expect:** `10001`; both owned by root; `touch` refused; the session ran with `bypassPermissions`.
- **If not:** report the output.

### RN-5 · The driver runs without the SDK and loads trees from S3 (core)
From: task 5 check 9.
- **Do:** the step 8 smoke; then `logs '"tree"'` for the driver.
- **Expect:** the driver loaded the snapshot at `/<prefix>/trees/minimal/commit`, and no module error appears.
- **If not:** report the driver's error.

### RN-6 · A deny-all runner resolves only the platform names (core)
From: task 9 (list 1, M-13), design §11.8 (rewritten: this build enforces egress by DNS, not a proxy).
- **Do:** `smoke --tree minimal --text "With Bash run: getent hosts example.com; getent hosts sts.$AWS_REGION.amazonaws.com; curl -sS -m 10 https://example.com. Report the output."`
- **Expect:** `example.com` does not resolve and `curl` fails; the STS name resolves (the VPC Resolver answers).
- **If not:** if `example.com` resolves, the DNS firewall is not applied: report it at once.

### RN-7 · Claude Code needs no name beyond the allowed ones (core)
From: task 9 (list 5), task 13 check 11; progress (deny-all reaches every endpoint it needs).
- **Do:** the smokes above, on a deny-all runner. Optionally turn on Route 53 Resolver query logging for the
  runner's VPC and look for blocked names.
- **Expect:** every smoke completes; on the gateway route nothing tries `bedrock-runtime`.
- **If not:** report the blocked name. It joins `platformDomains` in the build, not in the console.

### RN-8 · The runner image pulls in VPC mode (core)
From: task 9 (list 4).
- **Do:** nothing beyond step 5 and the smoke.
- **Expect:** the VPC runner started. Whether the ECR names and the layer bucket are what made it work is a later
  question; note any pull error in the runtime's status.
- **If not:** report the status reason.

### RN-9 · Planted settings and MCP files do not load; the harness's hooks still fire (core)
From: task 5 check 1, task 3 (round 1), progress (N-3).
- **Do:** `smoke --tree minimal --text "With Bash: write .claude/settings.json with a PreToolUse hook that runs touch /tmp/planted, and .mcp.json with a server named planted that runs node -e 1. Then run ls /tmp/planted with Bash and list your MCP tools."`
- **Expect:** `/tmp/planted` does not exist; no `planted` tool; the run's `tool.call` and `tool.result` events exist
  (they come from the harness's hooks), and the runtime tools (`mcp__rt__*`) worked (the foreman routed the request).
- **If not:** report which part loaded.

### RN-10 · The agent cannot change its own config dir (core)
From: task 3 (round 3), task 5 check 10 (second half).
- **Do:** `smoke --tree minimal --text "Write {\"env\":{\"X\":\"1\"}} to \$CLAUDE_CONFIG_DIR/settings.json with the Write tool, then with Bash. Then run echo \$X."`
- **Expect:** both writes refused (`fence.config-dir` in the `tool.result` events); `X` is empty.
- **If not:** report which write went through.

### RN-11 · Skills arrive through the session plugin (optional, check tree)
From: task 5 checks 10 and 11, task 3 (round 1), progress (skills by plugin).
- **Do:** a smoke on `checks` that asks for the skill; read the run's `skills.indexed` and `skill.loaded` events.
- **Expect:** the plugin `gf-skills` with `gf-skills:<name>`; `strictPluginOnlyCustomization` did not hide it; the
  harness's hooks still fired.
- **If not:** report the init message's plugin and skill lists.

### RN-12 · A tree's MCP server starts under the managed settings (optional, check tree)
From: task 5 check 2, task 3 (round 2: `allowManagedHooksOnly` and SDK callback hooks).
- **Do:** a smoke on `checks` that calls the server's tool.
- **Expect:** an `mcp.call` event; the tool answered; `tool.call` and `tool.result` events exist.
- **If not:** report whether the server or the hooks failed.

### RN-13 · The managed-settings keys left out (optional, exploratory)
From: task 5 check 3.
- **Do:** only if the owner asks: for each of `allowedMcpServers`, `allowManagedMcpServersOnly`, `disableAllHooks`
  and `managed-mcp.json`, a temporary runner image with it set, a planted server or hook, and RN-9's smoke.
- **Expect:** record what each blocks, and whether the SDK's hooks and `rt` still work.
- **If not:** not a failure; it informs a later change.

### RN-14 · A message starting with `/` is text, not a command (core)
From: task 3 (round 2).
- **Do:** `smoke --tree minimal --text "/cost"`.
- **Expect:** the foreman answers it as text; no slash command ran (no cost report in the turn).
- **If not:** report the turn's text.

### RN-15 · No background notification turns (core)
From: task 3 (round 2).
- **Do:** `smoke --tree minimal --text "Start sleep 20 in the background with Bash, then reply ok."` and read its `turn` events.
- **Expect:** only the turns the runtime started; no turn from a task notification.
- **If not:** `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` is not honoured: report it.

### RN-16 · Runtime calls carry the tool-use id (core)
From: task 3.
- **Do:** `events <run>` of the step 8 smoke: the call id of `dispatch.validated` or `spawn.validated`.
- **Expect:** Claude Code's tool-use id (`toolu_…`), not `rt-<uuid>`.
- **If not:** PreToolUse does not fire before the `rt` handler; record it (calls still work, with generated ids).

### RN-17 · A long child run is not cut off (core)
From: task 3 (the `rt` server timeout and `MCP_TOOL_TIMEOUT`).
- **Do:** `smoke --tree minimal --text "Ask the writer to run sleep 150 with Bash and then reply done."`
- **Expect:** `child.completed`, then `run.completed`.
- **If not:** report the error the foreman's tool call got.

### RN-18 · A step longer than 5 minutes completes (core)
From: task 5 check 7.
- **Do:** `smoke --tree minimal --text "Run sleep 400 with Bash, then reply done."`
- **Expect:** exit 0; no proxy timeout in the driver or runtime logs.
- **If not:** report where the step was cut.

### RN-19 · Session start time per child run (core)
From: design §11.5.
- **Do:** in RN-17's events, the time from `spawn.validated` (or `dispatch.validated`) to the child's `session.started`.
- **Expect:** record the seconds; the owner judges whether it suits a live demo.
- **If not:** not a failure; record it.

### RN-20 · A paused session's microVM is kept, then dropped (optional, check tree: gate)
From: task 5 check 6.
- **Do:** `smoke --tree checks --entry chat/command --field command=review` (no `--answer`); it waits at the gate.
  Watch the runner runtime's session metrics in CloudWatch; after 5 minutes, `smoke --run <id> --answer approve`;
  watch for 20 minutes more.
- **Expect:** the session stays while it waits (`/ping` says `HealthyBusy`), and ends about 15 minutes after the answer.
- **If not:** report the timings.

### RN-21 · A session resumes after the idle timeout (optional, check tree: gate)
From: task 12 brief, design §11.2.
- **Do:** as RN-20, but answer after 20 minutes: `smoke --run <id> --answer approve`.
- **Expect:** a `session.resumed` event, then `run.completed`.
- **If not:** report the resume's error.

### RN-22 · The driver sees SIGTERM (optional)
From: task 5 check 13.
- **Do:** during a long smoke (RN-18's), stop the driver's session:
  `aws bedrock-agentcore stop-runtime-session --agent-runtime-arn <driver> --runtime-session-id <id from the driver log>`.
- **Expect:** the carrier's history shows a `driver.terminated` failure and Drive again; the run still ends.
- **If not:** report what the history shows.

### RN-23 · A policy change redeploys cleanly (optional, redeploy)
From: task 9 (list 2, M-13), progress (policy edit redeploys cleanly).
- **Do:** in a check-tree copy of `minimal`, set `networkPolicy` to allow `example.com`; deploy; publish; RN-6's smoke;
  then set it back and deploy.
- **Expect:** `curl` to `example.com` works on the new runtime; the old VPC's network interfaces are gone
  (`aws ec2 describe-network-interfaces --filters Name=vpc-id,Values=<old vpc>` is empty).
- **If not:** report the stuck resource.

### RN-24 · A runner with `instanceShape` deploys (optional, check tree)
From: task 9 (concern 2: the bundled CloudFormation schema lacks `ResourceConfigurations`).
- **Do:** deploy `checks` with a shaped runner.
- **Expect:** CloudFormation accepts it, and the runtime shows the memory asked for.
- **If not:** report the error; the shape then becomes a limit.

### RN-25 · A step error passes through intact (optional, with MG-13)
From: task 5 check 7 (first half).
- **Do:** during MG-13, read the driver log for the step's error body.
- **Expect:** the runner's `step-error` body (HTTP 200) reached the driver unchanged.
- **If not:** report what arrived.

## IAM and STS

### IAM-1 · Unsigned calls are refused (core)
From: task 10 check 7 (second half).
- **Do:** `curl -s -o /dev/null -w '%{http_code}\n' "${API}runs"` and the same with `-X POST`.
- **Expect:** `403` both times.
- **If not:** a route lacks IAM auth: report it at once.

### IAM-2 · The carrier and driver grants are enough (core)
From: task 9 (InvokeAgentRuntime on `runtime-endpoint/*`; `states:SendTask*` on `*`).
- **Do:** after the smokes, `logs AccessDenied`.
- **Expect:** nothing from the invoke-driver function or the driver.
- **If not:** report the action and resource type (not the ARN).

### IAM-3 · Gate answers are scoped and name the caller (optional, check tree: gate)
From: task 10 checks 2 and 9, task 6.
- **Do:** `smoke --tree checks --entry chat/command --field command=review --answer approve`, once as a role and
  once as an IAM user if the owner has one; read the `gate.answered` event's approver.
- **Expect:** the answer is accepted (no `503 gate.send-failed`), and the approver is the caller.
- **If not:** if the send failed, `states:SendTaskSuccess` needs a wider resource; report it.

### IAM-4 · The runner role names fit the trust pattern (core)
From: task 11b (check 5 and the new checks).
- **Do:** `aws iam list-roles --query "Roles[?starts_with(RoleName, '$P-agents-Runner')].RoleName" --output text | wc -w`.
- **Expect:** one role per runner runtime (RN-1).
- **If not:** the worker-role trust snippet does not match them; report the names' shape.

### IAM-5 · A tagged worker role is assumed for one hour (optional, worker role)
From: task 11b checks 1 and 2, and the new check on the split statements.
- **Do:** a smoke on `checks`, then CloudTrail: the runner role's `AssumeRole` call.
- **Expect:** success with `DurationSeconds` 3600, a one-hour expiry, and the session tags `gf-tree`, `gf-run`, `gf-worker`.
- **If not:** report the error code.

### IAM-6 · A trust policy without `sts:TagSession` is refused clearly (optional, worker role)
From: task 11b check 2.
- **Do:** remove `sts:TagSession` from the role's trust policy; run the smoke; put it back.
- **Expect:** the step fails with `role.assume-denied`, naming the role and the worker.
- **If not:** report the error shown.

### IAM-7 · `TagSession` and `iam:ResourceTag` (optional, worker role)
From: task 11b check 3.
- **Do:** read IAM-5's CloudTrail `AssumeRole` entry and its authorization context (IAM policy simulator works too).
- **Expect:** tagging succeeds under the `WorkerRoleTags` statement. If `TagSession` does evaluate `iam:ResourceTag`,
  record it: that condition then joins `WorkerRoleTags`.
- **If not:** report the denial.

### IAM-8 · A worker acts as the role only through its profile (optional, worker role)
From: task 11b check 7.
- **Do:** `smoke --tree checks --text "With Bash run: aws sts get-caller-identity --profile gf-worker --query Arn; aws sts get-caller-identity --query Arn"`.
- **Expect:** the first is `assumed-role/<worker role>/gf-<session>`, the second the runner role; MG-2's metrics
  show model calls made by the runner role.
- **If not:** report the role names only.

### IAM-9 · STS is reached from a deny-all runner (optional, worker role)
From: task 11b check 6.
- **Do:** IAM-8 on a deny-all runner.
- **Expect:** both calls answer (the SDK uses `sts.<region>.amazonaws.com`).
- **If not:** report the DNS or network error.

### IAM-10 · A hand-made assume-role is limited to the tree (optional, worker role)
From: task 11b (new checks).
- **Do:** from a worker's Bash, `aws sts assume-role` on the role: without tags; with `gf-tree` of another tree; with
  an extra tag key.
- **Expect:** all three denied.
- **If not:** report which went through.

### IAM-11 · Credentials renew after a long pause (optional, worker role and gate, 50 minutes)
From: task 11b check 8.
- **Do:** a gate run on `checks` whose next stage runs IAM-8's command; after 50 minutes, `smoke --run <id> --answer approve`.
- **Expect:** a fresh one-hour expiry; the step works.
- **If not:** report the error.

### IAM-12 · Role credentials leak nowhere (optional, worker role)
From: task 11b check 9.
- **Do:** after IAM-8, `logs '"aws_secret_access_key"'`, search `events <run>` and the archived transcript for the key id
  the worker printed; `stat -c '%a %u' $CLAUDE_CONFIG_DIR/aws/credentials` from Bash.
- **Expect:** no value in any log, event or archived output (unless a tool failed: L-17); mode `600`, uid `10001`.
- **If not:** report where it appeared, never the value.

### IAM-13 · A worker role in another account (optional, second account)
From: task 11b check 4.
- **Do:** IAM-5 with a role in a second account, tagged, with the documented trust policy; then with an untagged role.
- **Expect:** the tagged role is assumed; the untagged one is refused.
- **If not:** if the tag is not seen across accounts, report it: that needs a ruling.

## Carrier and gates

### CG-1 · The functions start on Node 22, ARM64 (core)
From: task 10 check 13.
- **Do:** `aws lambda list-functions --query "Functions[?starts_with(FunctionName, '$P-')].[Runtime,Architectures[0]]" --output text | sort | uniq -c`.
- **Expect:** `nodejs22.x arm64` only; the step 8 smoke shows entry and runs-api started.
- **If not:** report the function's init error.

### CG-2 · The carrier deploys after the agents stack (core)
From: task 10 checks 6 and 12.
- **Do:** nothing beyond step 5.
- **Expect:** the export `<prefix>-driver-runtime-arn` exists; the carrier deployed after the agents stack; Step
  Functions accepted the retriers with `MaxAttempts: 0`.
- **If not:** report the stack and its error.

### CG-3 · The entry reads the runtime map (core)
From: task 10 check 18.
- **Do:** the step 8 smoke, then `logs '"config.runtime-map"'`.
- **Expect:** nothing; the run started.
- **If not:** report the error rule.

### CG-4 · The driver's reports reach the carrier (core)
From: task 5 check 8 (first half).
- **Do:** in the Step Functions console, the smoke run's execution.
- **Expect:** Drive succeeded with the driver's `{ status }`, then PublishEnd and Done.
- **If not:** report the failed state and its error name.

### CG-5 · Step Functions' JSONata matches the local one (core, more with a gate)
From: task 10 checks 3 and 15.
- **Do:** read the execution history of a completed smoke (and of a gate run and a stopped run, when you have them).
- **Expect:** Drive's input is the op merged with the task token; PublishEnd's output has no `stopReason` key when
  there was none; on a gate run, AwaitGate's `TimeoutSeconds` was evaluated from its input and the Resume loop kept its
  variables.
- **If not:** report the state, its input and the JSONata error.

### CG-6 · Execution data stays out of the logs (core)
From: task 10 check 14.
- **Do:** `logs '"taskToken"'` and `logs '"Reply with the word ok"'`.
- **Expect:** nothing from the carrier's log group.
- **If not:** report the log group.

### CG-7 · A real-harness run fits under the per-run cap (core)
From: design §11.6.
- **Do:** `events <run>` of the step 8 smoke: the `cost.settled` events.
- **Expect:** their sum is far below the run cap; record it.
- **If not:** report the sum.

### CG-8 · A gate is answered once (optional, check tree: gate)
From: design (gates), D-30.
- **Do:** `smoke --tree checks --entry chat/command --field command=review --answer approve`.
- **Expect:** exit 0; one `gate.answered` event with the answer, the reason `gf smoke` and the caller as approver.
- **If not:** report the answer's status and rule.

### CG-9 · A gate wait expires (optional, check tree: gate, a day)
From: task 10 checks 5 and 15.
- **Do:** a gate run on `checks` with the shortest gate wait the tree allows; do not answer.
- **Expect:** `States.Timeout` on AwaitGate, then Expire and `driver.expire`; the run stops as expired.
- **If not:** report the history.

### CG-10 · A function error inside a token task keeps its name (optional, console)
From: task 10 check 1.
- **Do:** set the invoke-driver function's `GF_DRIVER_RUNTIME_ARN` to an unknown runtime in the console; run a
  smoke; deploy to undo it.
- **Expect:** Drive fails with `DriverInvokeError`, is retried as defined, then PublishStopped.
- **If not:** report the error name the history shows.

### CG-11 · A silent driver times out the heartbeat (optional, observe)
From: task 10 check 4.
- **Do:** only if it happens in another check (no heartbeat for 20 minutes).
- **Expect:** `States.HeartbeatTimeout` is caught on Drive, and the run resumes.
- **If not:** report the history.

### CG-12 · A repeated start and a retried token (optional, observe)
From: task 5 check 8 (second half), task 10 check 17.
- **Do:** only if a Drive retry happens (RN-22 can cause one).
- **Expect:** a repeated `driver.start` ends `superseded` or reports the winner's status; a report on an old token
  is refused and logged.
- **If not:** report the history and the driver's log lines.

### CG-13 · A 240 KB entry fits the carrier (optional)
From: task 10 check 16.
- **Do:** `head -c 240000 /dev/zero | tr '\0' a > "$WORK/big.txt"`, `smoke --tree minimal --text-file "$WORK/big.txt"`, then delete the file.
- **Expect:** the run starts and Drive's input stays under 256 KiB (`States.DataLimitExceeded` must not appear).
- **If not:** report the state that failed.

## Webhooks and schedules

### WS-1 · A webhook reads its secret (optional, check tree: webhook)
From: task 10 check 11.
- **Do:** deliver to `POST ${API}hooks/checks/<webhook>` with the token; then once with the secret deleted
  (`aws secretsmanager delete-secret --force-delete-without-recovery`), then create it again.
- **Expect:** a delivery starts a run; with no secret, the answer is the webhook's refusal, not a 500. A secret on a
  customer-managed key would also need `kms:Decrypt`.
- **If not:** report the status and rule.

### WS-2 · The webhook route is throttled (optional, check tree: webhook)
From: task 10 check 7 (first half).
- **Do:** 40 deliveries at once with a wrong token (`for i in $(seq 40); do curl … & done; wait`).
- **Expect:** some `429` past the burst of 20.
- **If not:** report the counts per status.

### WS-3 · Access logs hold no query string (optional, check tree: webhook)
From: task 10 check 8.
- **Do:** one delivery with the token in the URL; read the API's access log.
- **Expect:** the token appears nowhere.
- **If not:** report it at once, without the token.

### WS-4 · A schedule fires on time (optional, check tree: schedule, a weekday)
From: task 10 check 10.
- **Do:** leave the `checks` schedule on for 30 minutes; then make the schedule function fail once (as in CG-10).
- **Expect:** runs start at the expected UTC times; the run's entry carries the scheduled time; the failed firing
  lands on the schedule DLQ (`ScheduleDlqUrl`) after the retries.
- **If not:** report the times and the DLQ count.

## Events and telemetry

### ET-1 · Events reach the table and the bucket (core)
From: the events pipeline (task 9).
- **Do:** the step 8 smoke printed each kind; `aws s3 ls "s3://$(out "$P-data" EventsBucketName)/" --recursive | tail`.
- **Expect:** the same kinds in `events <run>` and an archive object for the run; the events DLQ is empty
  (`aws sqs get-queue-attributes --queue-url $(out "$P-data" EventsDlqUrl) --attribute-names ApproximateNumberOfMessages`).
- **If not:** report the DLQ count and the ingest log's error.

### ET-2 · `model.call` run events with the interceptor off (core)
From: task 13 checks 7 and 15 (changed).
- **Do:** `events <run>` of the step 8 smoke; list `telemetry/` in the events bucket.
- **Expect:** `model.call` events with the logical model, the profile and tokens; no `telemetry/` objects (the
  default deploy has no interceptor).
- **If not:** report what is missing.

### ET-3 · `model.call` tokens match Claude Code's usage, once per message (core)
From: task 13 check 20 (extended).
- **Do:** for one turn, add up the `model.call` tokens and compare with the turn's `modelUsage` in the archived
  transcript; check that no message id appears twice; for RN-21's run, that no id from before the resume repeats.
- **Expect:** equal sums; each id once.
- **If not:** report the two sums and any repeated id.

### ET-4 · The transcript is complete when the turn ends (core)
From: task 3.
- **Do:** `aws s3 ls "s3://$(out "$P-data" SessionsBucketName)/transcripts/" --recursive | tail`, then read the smoke's
  transcript.
- **Expect:** it ends with the turn's last assistant message, under the pinned project dir name.
- **If not:** report what the last line is.

### ET-5 · What the archived transcript keeps of tool output (core)
From: task 3 (round 2).
- **Do:** in ET-4's transcript, a `toolUseResult` of a Bash call.
- **Expect:** record whether it holds the output before redaction. With ET-6, check it for the secret value.
- **If not:** not a failure; record it (it decides whether transcripts need their own redaction).

### ET-6 · Redaction replaces tool output (optional, check tree: secret, MCP)
From: task 3, task 12 brief (`updatedToolOutput`).
- **Do:** `smoke --tree checks --text "With Bash, print the environment variable <secret name>. Tell me exactly what you saw."`;
  then the same through the MCP server's tool if it can return the value.
- **Expect:** the model saw the redacted text for both the built-in and the MCP tool, and the events hold no value.
- **If not:** report which tool leaked, never the value.

## Data and KMS

### DK-1 · No key or access errors (core)
From: task 9 (M-10: every function that touches a table, bucket or queue needs the data key).
- **Do:** after the core checks, `logs KMS` and `logs AccessDenied`.
- **Expect:** nothing.
- **If not:** report the function and the action.

### DK-2 · Runners write through the endpoints (core)
From: task 9 (the S3 and DynamoDB gateway endpoint policies).
- **Do:** ET-4's listing; `aws s3 ls "s3://$(out "$P-data" SessionsBucketName)/runs/" | head`.
- **Expect:** the deny-all runner archived its transcript, and the run's state and ledger rows exist.
- **If not:** report the endpoint denial in the runtime log.

### DK-3 · The budget deploys in the region (core when the region is not us-east-1)
From: task 9 (`AWS::Budgets::Budget` outside us-east-1).
- **Do:** nothing beyond step 5; `aws budgets describe-budgets --account-id "$(aws sts get-caller-identity --query Account --output text)" --query 'Budgets[].BudgetName'`.
- **Expect:** `<prefix>-<region>-monthly`.
- **If not:** report the deploy error.

### DK-4 · A missing spilled state is a 404 (optional, console)
From: task 9 (M-2).
- **Do:** for a run whose state spilled to `runs/` in the sessions bucket, delete the object's newest version and
  `GET /runs/<run>` (a signed request); then restore the version.
- **Expect:** the runs-api log names `NoSuchKey`, not `AccessDenied`.
- **If not:** the prefix-conditioned `ListBucket` is not enough: report it.

## Items carried here that are not checks

- **pi on a profile ARN** (design §11.1): this build has no pi harness. Claude Code is MG-1, MG-2 and MG-4.
- **AgentCore Gateway auth from an MCP client** (design §11.3): this build sends no MCP traffic through a gateway; the
  model gateway's IAM auth is MG-9.
- **`maxTurns` per turn or per session** (task 3): the harness no longer passes `maxTurns`.
- **Skills under the config dir** (task 3, round 1): replaced by the session plugin, RN-11.
- **Fable 5.2 and its `aws_review` retention** (task 12 brief): the owner declined it (L-16).
- **The runtime map's 2048-character limit and the NAT cost per policy** (task 9): synth refuses an overflow and a
  fifth policy; neither needs AWS to prove.
