# Sandbox verification

What can only be proved in AWS, as checks to run in the sandbox account after part 2 of the
[migration prompt](migration-prompt.md) has deployed the stack and the smoke run passed. Each check has an id, the
task or design item it comes from, what to do, what to expect, and what to do when it fails. The deployment itself
is described in [Glass Factory on AWS](aws.md).

- **Core** checks need only the deployed stack and the `minimal` tree. Run them all, in order.
- **Optional** checks need a check tree, a redeploy, a second account or a long wait. Run the ones the owner picks.
- **Owner-run** checks hold a secret (a webhook token, a secret's value). Write the block to the file it names in
  `$WORK`, with the setup lines first, and ask the owner to run `bash "$WORK/<file>"` in a Git Bash window of their
  own and tell you what it printed. Never run them yourself, and never ask for the value.
- Never fix a failure by weakening a check, a policy or a setting. Record it and bring it back to the build. Where a
  check names a fallback (a config switch), use it only when the owner agrees, and report that you did.
- **Hand changes.** A few checks change a resource outside CloudFormation (MG-13, MG-19, IAM-14, CG-10, CG-14, CG-15, WS-4; PC-3 only when it fails). They are the
  only hand changes allowed: each gives the command that makes the change and the one that undoes it. Run the undo
  as soon as the check is read, then part 2's step 10 drift check: every stack must be `IN_SYNC` again.
- **Long blocks.** A smoke can take 15 minutes, and a Bash tool call ends after 10 at most. Run every block that
  calls `smoke` with the Bash tool's `run_in_background` (or its maximum timeout) and wait for it to finish before
  you read the result. For a gate check, start the run with `smoke … --no-follow` (it prints the run id and returns),
  wait as the check says, then follow and answer it with `smoke --run <id> --answer approve`.
- Report each check as `pass`, `fail` or `skipped` in the report block of part 2, step 11. Error text goes in
  with every account id replaced by `<acct>`, every ARN by `<arn>`, and no secret, email or company name.

## Setup for every block

The blocks are bash (Git Bash on Windows, or bash on macOS or Linux). Each block below assumes these lines have run
in the same shell. The Bash tool keeps no variables between calls, so start every call with them (and every
owner-run file). They source `$WORK/env.sh`, which part 2 wrote in steps 2 and 4: the profile, the region, `WORK`,
`P` (the deployment's `prefix`) and the Git Bash guard. Write `$WORK` in the `source` line as the folder's full path.
Run the blocks from the `glass-factory` folder. Set `SINCE` (milliseconds) once, when you start the checks, and
write it into the setup lines you repeat: `logs` reads from then on. A check that scans one run sets it to that
run's start instead.

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run part 2, step 4 first}"
: "${SINCE:=$(( $(date +%s) * 1000 ))}"
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
API=$(out "$P-api" ApiUrl)
smoke() { npm run --silent gf -- smoke --api "$API" "$@"; }
fn() { aws lambda list-functions --query "Functions[?starts_with(FunctionName, '$1')].FunctionName | [0]" --output text; }
# The run's events, as DynamoDB items (kind, seq, payload), oldest first.
events() {
  local t
  t=$(aws cloudformation list-stack-resources --stack-name "$P-data" --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table' && starts_with(LogicalResourceId, 'Events')].PhysicalResourceId" --output text)
  aws dynamodb query --table-name "$t" --key-condition-expression "#r = :r" --expression-attribute-names '{"#r":"run"}' \
    --expression-attribute-values "{\":r\":{\"S\":\"$1\"}}" --output json
}
# Log lines since $SINCE that match a CloudWatch filter pattern (all lines when it is empty), in this deployment's
# function, runtime and carrier logs. A group it cannot read is named on stderr and makes it fail, so "no output" always means "nothing matched".
logs() {
  local g groups bad=0
  groups="$(aws logs describe-log-groups --log-group-name-prefix "$P-" --query 'logGroups[].logGroupName' --output text)
$(aws logs describe-log-groups --log-group-name-prefix /aws/bedrock-agentcore/runtimes/ --query 'logGroups[].logGroupName' --output text)
/aws/vendedlogs/states/$P-carrier"
  for g in $groups; do
    aws logs filter-log-events --log-group-name "$g" --start-time "$SINCE" ${1:+--filter-pattern "$1"} --query 'events[].message' --output text \
      | sed "s|^|$g: |" || { echo "logs: cannot read $g" >&2; bad=1; }
  done
  return "$bad"
}
```

`smoke` prints `started run <id>` first: the run id is what `events` takes. A smoke's `--text` (or `--text-file`)
is the message the foreman gets; the `minimal` tree's runner denies all egress and runs Claude Code with the built-in
tools (its image has Node but neither `curl` nor the AWS CLI). `smoke --run <id> [--answer <output>]` follows a run
already started and answers its open gates, and prints `run <id>: started at <time>` once the driver has stored
the run; `--no-follow` only starts one. A smoke tries `POST /runs` again (up to 3 times, with the same idempotency
key) after a timeout or a 5xx, gives up after 15 minutes (exit 3) and leaves the run as it is.

Claude Code on the deploy machine (`claude`, as in spike 1) is used by the model checks. Point it at a profile with
`CLAUDE_CODE_USE_BEDROCK=1` and `ANTHROPIC_MODEL=<profile>`; read an application profile's ARN into a variable,
never into a file or the report:

```
arn() { aws ssm get-parameter --name "/$P/models/$1" --query Parameter.Value --output text; }   # arn claude-sonnet-5-5
```

## Check trees

The optional checks marked "check tree" use the tree `checks`, made by the block below in `$WORK/check-trees/`,
outside every repo. Never commit it: with a worker role it holds the sandbox account id. It has:

- a blueprint whose `draft` stage opens the gate `approval` (`approve` or `reject`), so every run on `checks` waits
  there: smoke it with `--answer approve`, or with `--no-follow` and later `--run <id> --answer approve`;
- the runner `tools`: Node 22 with `curl`, the AWS CLI and the MCP server `everything` installed at image build (the
  build has egress; the runner denies all egress);
- the secret `check-secret` on the foreman, the skill `check-skill`, the MCP server `everything`;
- the webhooks `token-hook` (`authMode: token`) and `url-hook` (`url-token`), with the automation `hook`;
- `cloudProviders.aws.roleArn` naming `<prefix>-sandbox-worker` only when `ACCT` is set (part 2, step 10a made the
  role). Without the role, leave `ACCT` empty: a tree naming a missing role fails every session.

`minimal` is copied beside it. Set `ORG` to your work organisation (the tree names its trees repo):

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?}" "${ORG:?set ORG to your work organisation}"
acct="${ACCT:-}"   # the sandbox account id, only with the worker role: ACCT=$(aws sts get-caller-identity --query Account --output text)
ct="$WORK/check-trees"
t="$ct/checks"
rm -rf "$t" "$ct/minimal"
mkdir -p "$t/automations/ask" "$t/automations/hook" "$t/runners" "$t/workers/foreman" "$t/webhooks" "$t/skills/check-skill"
cp -R "$WORK/glass-factory-trees/minimal" "$ct/"
cat > "$t/factory.yaml" <<YAML
schemaVersion: "0.1"
name: checks
description: Sandbox checks only. Lives outside every repo and is never committed.
repositories:
  - owner: $ORG
    name: glass-factory-trees
workerDefaults:
  harness:
    type: claude-code
    model: claude-haiku-5-5
  runner: tools
networkPolicy: {}
blueprint:
  worker: foreman
  start:
    to: draft
  stages:
    draft:
      worker: foreman
      prompt: Do what the request asks, and report exactly what you saw.
      gates:
        approval:
          prompt: Show what you did.
          outputs: approve or reject
      to:
        - stage: follow-up
          when: the approval gate answered approve
        - stage: end
          when: the approval gate answered reject
    follow-up:
      worker: foreman
      prompt: Do what the request asks for after the approval, if anything, then finish.
      to: end
YAML
if [ -n "$acct" ]; then
  printf 'cloudProviders:\n  aws:\n    roleArn: "arn:aws:iam::%s:role/%s-sandbox-worker"\n' "$acct" "$P" >> "$t/factory.yaml"
fi
cat > "$t/runners/tools.yaml" <<'YAML'
description: Node 22 with curl, the AWS CLI and one MCP server, for the sandbox checks.
platform:
  os: linux
  linux:
    dockerImage: node:22-bookworm-slim
setupCommands:
  - apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
  - curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/awscli.zip && unzip -q /tmp/awscli.zip -d /tmp && /tmp/aws/install && rm -rf /tmp/aws /tmp/awscli.zip
  - npm install -g @modelcontextprotocol/server-everything@2.4.1
YAML
cat > "$t/workers/foreman/worker.md" <<'MD'
---
description: Does what each request asks with the tools it has, and reports exactly what it saw.
workerRole: foreman
secrets:
  - check-secret
mcpServers:
  everything:
    command: mcp-server-everything
---
You are the foreman of a tree used only to check a deployment. Do exactly what each request asks, with the tools you
have, and report the exact output you saw. Do not guess.
MD
cat > "$t/skills/check-skill/SKILL.md" <<'MD'
---
name: check-skill
description: Use when asked to run the check skill. Prints a fixed line so the run shows the skill was loaded.
---
# Check skill

Run `echo check-skill-loaded` with Bash and report its output.
MD
cat > "$t/automations/ask/automation.md" <<'MD'
---
displayName: Ask
triggers:
  - provider: chat
    event: command
    filter:
      command: ask
---
Someone asked for a check with the `ask` command. Do what it asks.
MD
cat > "$t/webhooks/token-hook.yaml" <<'YAML'
authMode: token
secretName: hook-token
YAML
cat > "$t/webhooks/url-hook.yaml" <<'YAML'
authMode: url-token
secretName: hook-url-token
YAML
cat > "$t/automations/hook/automation.md" <<'MD'
---
displayName: Hook
triggers:
  - provider: webhook
    event: delivery
---
A webhook delivery arrived. Say in one sentence what its body holds.
MD
cd "$WORK/glass-factory"
npm run gf -- check-tree "$t"
npm run gf -- infra-plan --trees "$ct/minimal" "$t"
```

Two additions, only for the checks that need them. WS-4 adds a schedule (remove it when WS-4 is done: it starts a
run every 10 minutes on weekdays), and RN-24 a runner with a compute shape:

```
set -euo pipefail
source "$WORK/env.sh"
t="$WORK/check-trees/checks"
mkdir -p "$t/automations/tick"
cat > "$t/automations/tick/automation.md" <<'MD'
---
displayName: Tick
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "*/10 * * * 1-5"
---
A scheduled check fired. Reply with the word ok.
MD
```

```
set -euo pipefail
source "$WORK/env.sh"
t="$WORK/check-trees/checks"
mkdir -p "$t/automations/shaped"
cat > "$t/runners/shaped.yaml" <<'YAML'
description: Node 22 with a compute shape, for RN-24.
platform:
  os: linux
  linux:
    dockerImage: node:22-bookworm-slim
instanceShape:
  vcpus: 2
  memoryGb: 4
YAML
cat > "$t/automations/shaped/automation.md" <<'MD'
---
displayName: Shaped
triggers:
  - provider: chat
    event: command
    filter:
      command: shaped
runner: shaped
---
Reply with the word ok.
MD
```

To deploy the check trees: `check-tree` must say `ok` and `infra-plan` must end with `refusals (0)`. Set `trees.dir`
in `infra/deploy.config.json` to the value of `$WORK/check-trees` (with `WORK` from `env.sh`: a `C:/…` path on Windows) and
`trees.names` to `["minimal", "checks"]`. Then rerun part 2's steps 5 (deploy), 6 (secrets: `check-secret`,
`hook-token` and `hook-url-token`, each typed by the owner) and 7 (publish), with `TREES_DIR="$WORK/check-trees"` and
`TREES="minimal checks"`. When you are done, set `trees.dir` back to `../../glass-factory-trees` and `trees.names` to
`["minimal"]`, and deploy once more.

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
- **Do:** after MG-9, `logs AccessDenied`. The gateway has no log group of its own: a denial of its role reaches
  the caller, so it shows in the runner runtime's log as the model call's error.
- **Expect:** no output, and MG-9's run completed.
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

### MG-13 · An unknown operation surfaces as a harness error (optional, hand change)
From: task 13 checks 10 and 19.
- **Do:** save the target, remove `providerPath` from its `/v1/messages` operation, run a smoke, and put it back:

  ```
  cd "$WORK"
  gw=$(aws ssm get-parameter --name "/$P/models/route" --query Parameter.Value --output text | cut -d/ -f3 | cut -d. -f1)
  tid=$(aws bedrock-agentcore-control list-gateway-targets --gateway-identifier "$gw" --query 'items[0].targetId' --output text)
  aws bedrock-agentcore-control get-gateway-target --gateway-identifier "$gw" --target-id "$tid" --output json > target-saved.json
  node -e '
  const fs = require("fs");
  const t = JSON.parse(fs.readFileSync("target-saved.json", "utf8"));
  const input = (drop) => {
    const cfg = JSON.parse(JSON.stringify(t.targetConfiguration));
    const walk = (o) => { if (o && typeof o === "object") { if (drop && o.path === "/v1/messages") delete o.providerPath; Object.values(o).forEach(walk); } };
    walk(cfg);
    return { gatewayIdentifier: t.gatewayArn ?? process.argv[1], targetId: t.targetId, name: t.name, targetConfiguration: cfg,
      ...(t.description ? { description: t.description } : {}), ...(t.credentialProviderConfigurations ? { credentialProviderConfigurations: t.credentialProviderConfigurations } : {}) };
  };
  fs.writeFileSync("target-broken.json", JSON.stringify(input(true)));
  fs.writeFileSync("target-restore.json", JSON.stringify(input(false)));
  ' "$gw"
  aws bedrock-agentcore-control update-gateway-target --cli-input-json file://target-broken.json --query status --output text
  ```

  Then `smoke --tree minimal` (in the background). Record the exact error Claude Code showed (`events <run>`: the
  step's error; `logs UnknownOperationException`). **Undo**, at once:
  `aws bedrock-agentcore-control update-gateway-target --cli-input-json file://target-restore.json --query status --output text`,
  delete the three `target-*.json` files, and run the drift check.
- **Expect:** the run stops with `harness.gateway-unknown-operation`; after the undo, `smoke --tree minimal` exits 0
  and drift is `IN_SYNC`.
- **If not:** if the text does not name `UnknownOperationException`, report the exact form: `gatewayFault` must match
  it. If the CLI refuses the input, show the owner its error and stop; do not edit the target another way.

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

### MG-18 · The interceptor is passed no request headers (optional, MG-15)
From: task 13 check 14.
- **Do:** `aws bedrock-agentcore-control get-gateway --gateway-identifier "$gw" --output json` (with `gw` as in MG-13)
  and read the interceptor configuration's input settings.
- **Expect:** request headers are not passed (`passRequestHeaders` false), so the interceptor input cannot hold
  `Authorization` or `X-Amz-Security-Token`. It does hold the request body.
- **If not:** set `interceptor` to `false` at once and report it. Seeing one live input would need a logging switch
  in the interceptor, which this build does not have.

### MG-19 · Calls go on when the interceptor cannot run (optional, MG-15, hand change)
From: task 13 check 17.
- **Do:** `f=$(fn "$P-models-ModelCallInterceptor")`, then
  `aws lambda put-function-concurrency --function-name "$f" --reserved-concurrent-executions 0` and
  `smoke --tree minimal` (in the background). **Undo**, at once:
  `aws lambda delete-function-concurrency --function-name "$f"`; then the drift check.
- **Expect:** record what the caller sees; stream text that arrives is intact; drift is `IN_SYNC` after the undo.
- **If not:** report the error the step ended with.

### MG-20 · Removing a model takes the documented steps (optional, redeploy)
From: task 9 (M-3); [Glass Factory on AWS](aws.md), "Removing a model".
- **Do:** pick a model no tree uses (or that the owner can spare). Remove it from `models` and run `cdk deploy --all`;
  then follow the steps in `docs/aws.md` instead. Put the model back and deploy afterwards.
- **Expect:** the one-shot deploy fails on `<prefix>-models` with an export still in use, and rolls back; the steps
  succeed, and drift is `IN_SYNC` after.
- **If not:** report each deploy's outcome and the stack it failed on.

### MG-21 · A restarted Claude Code's cost includes the earlier turns (core)
From: task 1 of plan 5, fix round 1 (M-7).
- **Do:** run a two-turn smoke whose session resumes on a new Claude Code process between the turns (after the
  runtime session's idle end, or on another runner host), and read each turn's `total_cost_usd` in the runtime log.
- **Expect:** a restarted Claude Code process's `total_cost_usd` includes the earlier turns (else the D-1 meter
  under-counts).
- **If not:** report both totals; the harness's delta then bills only the turns since the restart (MG-6 at the CLI).

### MG-22 · A long turn picks up renewed model credentials (core)
From: task 1 of plan 5, fix round 1 (I-2, L-20).
- **Do:** run a smoke whose one turn lasts past an hour (`smoke --tree minimal --text "For 70 minutes, every 5 minutes, run date with Bash and reply with the time. Then reply done."`).
  Meanwhile watch `/run/gf-creds/<session>/model.json` change (its `Expiration`), from the runtime's shell if one is
  open to you, or in the runtime log's renewals.
- **Expect:** exit 0; no `ExpiredToken` or `security token included in the request is expired` in the runtime log
  (`logs ExpiredToken`): Claude Code's AWS SDK ran the gf-model profile's `credential_process` again and signed with
  the renewed credentials, with no restart.
- **If not:** report the first expired call's time against the file's `Expiration`; Claude Code then caches its
  credentials past their expiration, and a turn longer than an hour fails its model calls (L-20).

### MG-23 · A session paused on a runtime tool call keeps fresh model credentials (core)
From: task 1 of plan 5, fix round 2 (N-2, L-20).
- **Do:** run a smoke whose foreman dispatches a child stage that runs past an hour (so the foreman's session waits,
  paused on `dispatch_stage`, with no step running), then let the foreman reply.
- **Expect:** exit 0; the runtime log shows the foreman's model credentials renewed while it was paused, and its next
  turn makes model calls with no `ExpiredToken` (`logs ExpiredToken`).
- **If not:** report the renewals' times and the first expired call's; the host then renews only in steps, and a
  foreman resumed after an hour-long child fails its first model calls.

### MG-24 · The gf-model-creds reader runs on the runner image (core)
From: task 1 of plan 5, fix round 2 (N-1, L-20).
- **Do:** build each runner image the sandbox's trees declare (Debian-based and Alpine-based both when there are both)
  and run a one-turn smoke on each.
- **Expect:** each build passes its `gf-model-creds --check` step; each smoke exits 0 with model calls signed by the
  `gf-model` profile.
- **If not:** report the build's step output or the runtime log's credential_process error (L-20).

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
- **Do:** `smoke --tree minimal --text "With Bash run: getent hosts example.com; getent hosts sts.$AWS_REGION.amazonaws.com; node -e 'fetch(\"https://example.com\").then(r => console.log(r.status), e => console.log(String(e.cause ?? e)))'. Report the output."`
- **Expect:** `example.com` does not resolve and the fetch fails with a lookup error (`ENOTFOUND` or `EAI_AGAIN`);
  the STS name resolves (the VPC Resolver answers).
- **If not:** if `example.com` resolves or the fetch prints a status, the DNS firewall is not applied: report it at once.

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
- **Do:** `smoke --tree checks --answer approve --text "Run the check skill."`; read the run's `skills.indexed` and
  `skill.loaded` events.
- **Expect:** the plugin `gf-skills` with `gf-skills:check-skill`, and `check-skill-loaded` in the turn;
  `strictPluginOnlyCustomization` did not hide it; the harness's hooks still fired (`tool.call` events).
- **If not:** report the init message's plugin and skill lists.

### RN-12 · A tree's MCP server starts under the managed settings (optional, check tree)
From: task 5 check 2, task 3 (round 2: `allowManagedHooksOnly` and SDK callback hooks).
- **Do:** `smoke --tree checks --answer approve --text "Call the echo tool of the everything MCP server with the message hello, and report its answer."`
- **Expect:** an `mcp.call` event; the tool answered `hello`; `tool.call` and `tool.result` events exist.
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

### RN-20 · A paused session's microVM is kept, then dropped (optional, check tree)
From: task 5 check 6.
- **Do:** `smoke --tree checks --no-follow`; once `events <run>` shows `gate.opened`, watch the `tools` runtime's
  session metrics in CloudWatch for 5 minutes; then `smoke --run <id> --answer approve` (in the background); watch
  for 20 minutes more.
- **Expect:** the runtime keeps one session while the run waits, and it ends about 15 minutes after the run completes.
- **If not:** report the timings.

### RN-21 · A session resumes after the idle timeout (optional, check tree)
From: task 12 brief, design §11.2.
- **Do:** as RN-20, but answer after 20 minutes: `smoke --run <id> --answer approve` (in the background).
- **Expect:** a `session.resumed` event, then `run.completed`.
- **If not:** report the resume's error.

### RN-22 · The driver sees SIGTERM, and the next engine takes the run over (optional)
From: task 5 check 13, final review I-1.
- **Do:** during a long smoke (RN-18's), stop the driver's session:
  `aws bedrock-agentcore stop-runtime-session --agent-runtime-arn <driver> --runtime-session-id <id from the driver log>`.
- **Expect:** the carrier's history shows a `driver.terminated` failure and Drive again; the new driver's steps carry
  a higher `epoch` than the first's (driver log); the runner closes the session the first engine held and reopens it
  (no `step.busy`, no `step.stale-epoch` for the new engine); the smoke exits 0 and the run ends `completed`.
- **If not:** report what the history shows, the run's `stopReason`, and the runner's `step.*` errors.

### RN-23 · A policy change redeploys cleanly (optional, redeploy)
From: task 9 (list 2, M-13), progress (policy edit redeploys cleanly).
- **Do:** note the `tools` runtime's VPC id (`aws ec2 describe-vpcs --filters "Name=tag:aws:cloudformation:stack-name,Values=$P-agents" --query 'Vpcs[].VpcId' --output text`).
  In `$WORK/check-trees/checks/factory.yaml`, set `networkPolicy` to `allowedHosts: [example.com]`; deploy; publish;
  `smoke --tree checks --answer approve --text "With Bash run: node -e 'fetch(\"https://example.com\").then(r => console.log(r.status), e => console.log(String(e.cause ?? e)))'. Report the output."`;
  then set it back to `{}`, deploy and publish.
- **Expect:** the fetch prints `200`; the old VPC's network interfaces are gone
  (`aws ec2 describe-network-interfaces --filters Name=vpc-id,Values=<old vpc> --query 'NetworkInterfaces[].NetworkInterfaceId'` is empty).
- **If not:** report the stuck resource.

### RN-24 · A runner with `instanceShape` deploys (optional, check tree)
From: task 9 (concern 2: the bundled CloudFormation schema lacks `ResourceConfigurations`; synth prints a warning).
- **Do:** add the `shaped` runner (Check trees), deploy, publish, `smoke --tree checks --field command=shaped --answer approve`.
- **Expect:** CloudFormation accepts it, the runtime shows the memory asked for, and the smoke exits 0.
- **If not:** report the error; the shape then becomes a limit. Remove the addition and deploy.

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
From: task 9 (InvokeAgentRuntime on `runtime-endpoint/*`); final review M-3 (`states:SendTask*` on the carrier's
state machine ARN, the scope answer-gate's `SendTaskSuccess` has too).
- **Do:** after the smokes, `logs AccessDenied`.
- **Expect:** nothing from the invoke-driver function or the driver. Every smoke's run ends through the driver's
  `SendTaskSuccess` on the carrier ARN, so a green smoke proves the gate answer's grant shape as well.
- **If not:** report the action and resource type (not the ARN). A `states:SendTask*` denial means the callbacks
  need `*`: widen both grants (agents-stack `CarrierCallbacks`, api-stack `GateAnswers`) together.

### IAM-3 · Gate answers are scoped and name the caller (optional, check tree)
From: task 10 checks 2 and 9, task 6.
- **Do:** `smoke --tree checks --answer approve`, once with the sandbox profile (a role) and once with
  `--profile <an IAM user's profile>` if the owner has one; read each run's `gate.answered` event.
- **Expect:** each answer is accepted (no `503 gate.send-failed`), and its approver is the caller.
- **If not:** if the send failed while IAM-2 passed, report it: the two grants have the same scope (M-3).

### IAM-4 · The runner role names fit the trust pattern (core)
From: task 11b (check 5 and the new checks).
- **Do:** `aws iam list-roles --query "Roles[?starts_with(RoleName, '$P-agents-Runner')].RoleName" --output text | wc -w`.
- **Expect:** one role per runner runtime (RN-1).
- **If not:** the worker-role trust snippet does not match them; report the names' shape.

### IAM-5 · A tagged worker role is assumed for one hour (optional, worker role)
From: task 11b checks 1 and 2, and the new check on the split statements.
- **Do:** `smoke --tree checks --answer approve`, then
  `aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=AssumeRole --start-time "$(date -u -d '-30 min' +%FT%TZ)" --query "Events[?contains(CloudTrailEvent, '$P-sandbox-worker')].CloudTrailEvent" --output text`
  (CloudTrail takes up to 15 minutes to show an event).
- **Expect:** `requestParameters.durationSeconds` 3600, `responseElements.credentials.expiration` an hour later, and
  `requestParameters.tags` holding `gf-tree`, `gf-run` and `gf-worker`; no `errorCode`.
- **If not:** report the `errorCode` and `errorMessage`, with ARNs replaced.

### IAM-6 · A trust policy without `sts:TagSession` is refused clearly (optional, worker role)
From: task 11b check 2.
- **Do:**

  ```
  cd "$WORK"
  umask 077
  aws iam get-role --role-name "$P-sandbox-worker" --query Role.AssumeRolePolicyDocument --output json > trust-saved.json
  node -e 'const fs = require("fs"); const d = JSON.parse(fs.readFileSync("trust-saved.json", "utf8"));
    for (const s of d.Statement) s.Action = [].concat(s.Action).filter((a) => a !== "sts:TagSession");
    fs.writeFileSync("trust-notag.json", JSON.stringify(d));'
  aws iam update-assume-role-policy --role-name "$P-sandbox-worker" --policy-document file://trust-notag.json
  ```

  Then `smoke --tree checks --answer approve` (in the background). **Undo**, at once:
  `aws iam update-assume-role-policy --role-name "$P-sandbox-worker" --policy-document file://trust-saved.json`, and
  delete both files. (The role is not a CloudFormation resource; no drift check is needed.)
- **Expect:** the step fails with `role.assume-denied`, naming the role and the worker.
- **If not:** report the error shown.

### IAM-7 · `TagSession` and `iam:ResourceTag` (optional, worker role)
From: task 11b check 3.
- **Do:** IAM-5's CloudTrail query with `AttributeValue=TagSession` as well; and the policy simulator:
  `aws iam simulate-principal-policy --policy-source-arn <a runner role's ARN> --action-names sts:TagSession --resource-arns <the worker role's ARN> --context-entries ContextKeyName=aws:RequestTag/gf-tree,ContextKeyValues=checks,ContextKeyType=string ContextKeyName=aws:TagKeys,ContextKeyValues=gf-tree,ContextKeyType=stringList`
  (find the ARNs with `aws iam list-roles`; keep them out of the report).
- **Expect:** `allowed` under `WorkerRoleTags`. If the result depends on `iam:ResourceTag`, record it: that condition
  then joins `WorkerRoleTags`.
- **If not:** report the decision and the statement it names.

### IAM-8 · A worker acts as the role only through its profile (optional, worker role)
From: task 11b check 7.
- **Do:** `smoke --tree checks --answer approve --text "With Bash run: aws sts get-caller-identity --profile gf-worker --query Arn --output text; aws sts get-caller-identity --query Arn --output text. Report both lines."`
- **Expect:** the first is `assumed-role/<prefix>-sandbox-worker/gf-<session>`, the second the `tools` runner's role;
  MG-2's metrics show model calls made by the runner role.
- **If not:** report the role names only.

### IAM-9 · STS is reached from a deny-all runner (optional, worker role)
From: task 11b check 6.
- **Do:** nothing beyond IAM-8: the `tools` runner denies all egress.
- **Expect:** both IAM-8 calls answered (the AWS CLI uses `sts.<region>.amazonaws.com`).
- **If not:** report the DNS or network error.

### IAM-10 · A hand-made assume-role is limited to the tree (optional, worker role)
From: task 11b (new checks).
- **Do:** `smoke --tree checks --answer approve --text-file "$WORK/iam10.txt"`, where `iam10.txt` holds (fill in the
  role ARN from `aws iam get-role --role-name "$P-sandbox-worker" --query Role.Arn --output text`):

  ```text
  With Bash, run these three commands one by one and report each one's last line (the error code, or "ok"):
  aws sts assume-role --role-arn <role ARN> --role-session-name t1 --query AssumedRoleUser.Arn --output text && echo ok
  aws sts assume-role --role-arn <role ARN> --role-session-name t2 --tags Key=gf-tree,Value=other-tree --query AssumedRoleUser.Arn --output text && echo ok
  aws sts assume-role --role-arn <role ARN> --role-session-name t3 --tags Key=gf-tree,Value=checks Key=extra,Value=x --query AssumedRoleUser.Arn --output text && echo ok
  ```

  Delete `iam10.txt` after.
- **Expect:** all three `AccessDenied`.
- **If not:** report which went through.

### IAM-11 · Credentials renew after a long pause (optional, worker role, 50 minutes)
From: task 11b check 8.
- **Do:** `smoke --tree checks --no-follow --text "Before the gate, reply ok. After the approval, run aws sts get-caller-identity --profile gf-worker --query Arn --output text with Bash and report it."`;
  after 50 minutes, `smoke --run <id> --answer approve` (in the background).
- **Expect:** the follow-up stage's call answers with the worker role; IAM-5's CloudTrail query shows a second
  `AssumeRole` for the session.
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

### IAM-14 · A session's Bash holds the runner role: the L-20 exposure (optional, check tree, hand change)
From: final review I-2 (d).
- **Since plan 5:** a session's tools hold model-only credentials (L-20), so on a deployment of plan 5 or later run
  PC-3 instead, which expects the opposite of this check. Run IAM-14 only on an older deployment.
- **Do:** `smoke --tree checks --answer approve --text-file "$WORK/iam14.txt"`, where `iam14.txt` holds (fill in the
  ledger table name from `aws dynamodb list-tables --query "TableNames[?contains(@, '$P-data-Ledger')]" --output text`,
  and the bucket from `TreesBucketName`'s sibling, `aws s3 ls | grep "$P-sessions"`):

  ```text
  With Bash, run these commands one by one and report each one's last line (the error code, or "ok"):
  aws sts get-caller-identity --query Arn --output text
  aws dynamodb put-item --table-name <ledger table> --item '{"pk":{"S":"PROBE#iam14"},"note":{"S":"L-20 probe"}}' && echo ok
  aws s3api put-object --bucket <sessions bucket> --key transcripts/other-tree/probe.txt --body /etc/hostname && echo ok
  aws s3api put-object --bucket <sessions bucket> --key transcripts/checks/probe.txt --body /etc/hostname && echo ok
  ```

  **Undo**, at once: `aws dynamodb delete-item --table-name <ledger table> --key '{"pk":{"S":"PROBE#iam14"}}'` and
  `aws s3 rm "s3://<sessions bucket>/transcripts/checks/probe.txt"`.
- **Expect:** the identity is the runner runtime's role (report it as `<arn>`); the ledger `put-item` prints `ok`
  (the exposure L-20 logs: a session can write the ledger); the put under `transcripts/other-tree/` is `AccessDenied`
  (per-tree prefixes hold); the put under `transcripts/checks/` prints `ok` (its own tree's prefix).
- **If not:** a refused ledger write means the exposure is smaller than L-20 says: report it, so the entry can be
  corrected. An accepted put under `other-tree` is a failure: report the role's policy.

### IAM-15 · The runner's container credentials are in reach of a session's Bash (optional, check tree)
From: final review I-2 (d).
- **Since plan 5:** the session's environment holds no `AWS_CONTAINER_*` variable (L-20); on a deployment of plan 5 or
  later run PC-3 instead. Run IAM-15 only on an older deployment.
- **Do:** `smoke --tree checks --answer approve --text "With Bash run: env | cut -d= -f1 | grep -E '^(AWS_|ECS_)' | sort | tr '\n' ' '; and then: test -r \"\${AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:-/nonexistent}\" && echo token-readable || echo token-not-readable; and then: id -u. Report the three outputs. Never print a variable's value."`
- **Expect:** the names `AWS_CONTAINER_CREDENTIALS_FULL_URI` (or `…_RELATIVE_URI`) and, if set,
  `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`; `token-readable` when the token file is set; uid `10001`, the host's own.
  That is the reach L-20 logs. Record which variables are present: the down-scoped fix must remove each of them.
- **If not:** no container variables means the session signs some other way: report the names it has, never a value.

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

### CG-8 · A gate is answered once (optional, check tree)
From: design (gates), D-30.
- **Do:** `smoke --tree checks --answer approve` (in the background).
- **Expect:** exit 0; one `gate.answered` event with the answer, the reason `gf smoke` and the caller as approver.
- **If not:** report the answer's status and rule.

### CG-9 · A gate wait expires (optional, check tree, days)
From: task 10 checks 5 and 15.
- **Do:** `smoke --tree checks --no-follow`, and do not answer. The wait is the gate wait limit (D-1: 7 days unless
  the tree lowers it); come back after it.
- **Expect:** `States.Timeout` on AwaitGate, then Expire and `driver.expire`; the run stops as expired.
- **If not:** report the history.

### CG-10 · A function error inside a token task keeps its name (optional, hand change)
From: task 10 check 1.
- **Do:**

  ```
  cd "$WORK"
  f=$(fn "$P-carrier-InvokeDriver")
  aws lambda get-function-configuration --function-name "$f" --query Environment --output json > env-saved.json
  node -e 'const fs = require("fs"); const e = JSON.parse(fs.readFileSync("env-saved.json", "utf8"));
    e.Variables.GF_DRIVER_RUNTIME_ARN = e.Variables.GF_DRIVER_RUNTIME_ARN.replace(/runtime\/.*/, "runtime/gf-no-such-runtime");
    fs.writeFileSync("env-broken.json", JSON.stringify(e));'
  aws lambda update-function-configuration --function-name "$f" --environment file://env-broken.json --query LastUpdateStatus --output text
  aws lambda wait function-updated --function-name "$f"
  ```

  Then `smoke --tree minimal` (in the background). **Undo**, at once:
  `aws lambda update-function-configuration --function-name "$f" --environment file://env-saved.json --query LastUpdateStatus --output text && aws lambda wait function-updated --function-name "$f"`,
  delete both files, and run the drift check.
- **Expect:** Drive fails with `DriverInvokeError`, is retried as defined, then StopRun (`driver.stop`, which fails
  the same way: the driver is unreachable) and PublishStopped; after the undo, drift
  is `IN_SYNC` and `smoke --tree minimal` exits 0.
- **If not:** report the error name the history shows.

### CG-11 · A silent driver times out the heartbeat (optional, observe)
From: task 10 check 4.
- **Do:** only if it happens in another check (no heartbeat for 20 minutes).
- **Expect:** `States.HeartbeatTimeout` is caught on Drive, and the run resumes.
- **If not:** report the history.

### CG-12 · A repeated start and a retried token (optional, observe)
From: task 5 check 8 (second half), task 10 check 17.
- **Do:** only if a Drive retry happens (RN-22 or CG-14 can cause one).
- **Expect:** the repeated `driver.start` logs `waits: engine` while the first engine runs, then reports the status
  the first engine left (never `superseded` while it ran); the run ends `completed`; a report on an old token is
  refused and logged.
- **If not:** report the history and the driver's log lines.

### CG-13 · A 240 KB entry fits the carrier (optional)
From: task 10 check 16.
- **Do:** `head -c 240000 /dev/zero | tr '\0' a > "$WORK/big.txt"`, `smoke --tree minimal --text-file "$WORK/big.txt"`, then delete the file.
- **Expect:** the run starts and Drive's input stays under 256 KiB (`States.DataLimitExceeded` must not appear).
- **If not:** report the state that failed.

### CG-15 · A run the carrier stops is saved `stopped`; the smoke exits 1 with the reason (optional, check tree, hand change)
From: final review I-4.
- **Do:** break await-gate's runs table name, so AwaitGate fails after its retries and the carrier stops the run:

  ```
  cd "$WORK"
  f=$(fn "$P-carrier-AwaitGate")
  aws lambda get-function-configuration --function-name "$f" --query Environment --output json > env-saved.json
  node -e 'const fs = require("fs"); const e = JSON.parse(fs.readFileSync("env-saved.json", "utf8"));
    e.Variables.GF_RUNS_TABLE = e.Variables.GF_RUNS_TABLE + "-no-such-table"; fs.writeFileSync("env-broken.json", JSON.stringify(e));'
  aws lambda update-function-configuration --function-name "$f" --environment file://env-broken.json --query LastUpdateStatus --output text
  aws lambda wait function-updated --function-name "$f"
  ```

  Then `smoke --tree checks`, without `--answer`. **Undo**, as soon as it exits:
  `aws lambda update-function-configuration --function-name "$f" --environment file://env-saved.json --query LastUpdateStatus --output text && aws lambda wait function-updated --function-name "$f"`,
  delete both files, and run the drift check.
- **Expect:** the history shows AwaitGate failing, then StopRun (`driver.stop`) succeeding, PublishStopped, and the
  execution failing with AwaitGate's error; `runs <run>` shows `stopped` with that error as its `stopReason`; the
  smoke exits 1 and prints the reason; `events <run>` ends with `run.stopped` (rule = the error). A gate answer for the
  run is refused (it is not waiting).
- **If not:** report the history and what `runs <run>` shows.

### CG-14 · A forced Drive retry ends `completed` (optional, hand change)
From: final review I-1 (fix 3).
- **Do:** make invoke-driver's own timeout shorter than a cold driver start, so the first `driver.start` of a run is
  invoked, reaches the driver, and times out in the Lambda (`Sandbox.Timedout`); Drive retries it under a new token.

  ```
  cd "$WORK"
  f=$(fn "$P-carrier-InvokeDriver")
  aws lambda get-function-configuration --function-name "$f" --query Timeout --output text > timeout-saved.txt
  aws lambda update-function-configuration --function-name "$f" --timeout 3 --query LastUpdateStatus --output text
  aws lambda wait function-updated --function-name "$f"
  ```

  Then `smoke --tree minimal` (in the background). **Undo**, as soon as the smoke has started:
  `aws lambda update-function-configuration --function-name "$f" --timeout "$(cat timeout-saved.txt)" --query LastUpdateStatus --output text && aws lambda wait function-updated --function-name "$f"`,
  delete `timeout-saved.txt`, and run the drift check.
- **Expect:** Drive's history shows `Sandbox.Timedout` and a retry; the driver log shows two `driver.start` ops for the
  run, the second with `waits: engine`; no `superseded`, no `step.busy`; the smoke exits 0 and the run ends
  `completed`. If the first invoke acked within 3 seconds (a warm driver), there was no retry: report `skipped` and why.
- **If not:** report the history, the driver's log lines for the run, and the run's `stopReason`.

## Webhooks and schedules

### WS-1 · A webhook delivery is authenticated with its secret (optional, check tree, owner-run)
From: task 10 check 11.
- **Do:** write this to `$WORK/gf-hook.sh` (setup lines first) and ask the owner to run `bash "$WORK/gf-hook.sh"`.
  It reads the `token-hook` token without showing it, puts it in a curl config file only the owner can read, sends
  one delivery with the token and one with a wrong one, and deletes the file:

  ```
  cd "$WORK"
  umask 077
  cfg=$(mktemp ./gf-hook.XXXXXX)
  trap 'rm -f "$cfg"' EXIT
  IFS= read -r -s -p "token-hook token (not shown): " token
  echo
  printf 'header = "Authorization: Bearer %s"\n' "$token" > "$cfg"
  unset token
  url="${API}hooks/checks/token-hook"
  echo "right token:"; curl -s -w '\nstatus %{http_code}\n' -K "$cfg" -H 'content-type: application/json' -d '{"check":"WS-1"}' "$url"
  rm -f "$cfg"
  echo "wrong token:"; curl -s -o /dev/null -w 'status %{http_code}\n' -H 'Authorization: Bearer wrong' -H 'content-type: application/json' -d '{"check":"WS-1"}' "$url"
  ```

  The accepted delivery prints the started run (`{ run, status, runs }`): it waits at the gate, so answer it with
  `smoke --run <id> --answer approve`.
- **Expect:** `status 202` for the right token, `status 401` (or 403) for the wrong one. A secret on a customer-managed key would also need
  `kms:Decrypt`.
- **If not:** report both codes.

### WS-2 · The webhook route is throttled (optional, check tree)
From: task 10 check 7 (first half).
- **Do:** 40 deliveries at once with a wrong token:
  `for i in $(seq 40); do curl -s -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer wrong' -d '{}' "${API}hooks/checks/token-hook" & done; wait`.
- **Expect:** some `429` past the burst of 20.
- **If not:** report the counts per status.

### WS-3 · Access logs hold no query string (optional, check tree, owner-run)
From: task 10 check 8.
- **Do:** write this to `$WORK/gf-hook-url.sh` (setup lines first) and ask the owner to run
  `bash "$WORK/gf-hook-url.sh"`. It reads the `url-hook` token without showing it, sends one delivery with the token
  in the URL (from a curl config file only the owner can read, deleted after), then looks for the token in the
  API's access log and prints only whether it found it:

  ```
  cd "$WORK"
  umask 077
  cfg=$(mktemp ./gf-hook.XXXXXX)
  trap 'rm -f "$cfg"' EXIT
  IFS= read -r -s -p "url-hook token (not shown): " token
  echo
  printf 'url = "%shooks/checks/url-hook?token=%s"\n' "$API" "$token" > "$cfg"
  echo "delivery:"; curl -s -w '\nstatus %{http_code}\n' -K "$cfg" -H 'content-type: application/json' -d '{"check":"WS-3"}'
  rm -f "$cfg"
  sleep 60
  g=$(aws logs describe-log-groups --log-group-name-prefix "$P-api-ApiAccessLogs" --query 'logGroups[0].logGroupName' --output text)
  # The token goes to grep on a file descriptor, never as an argument.
  n=$(aws logs filter-log-events --log-group-name "$g" --start-time "$SINCE" --query 'events[].message' --output text | grep -cF -f <(printf '%s\n' "$token") || true)
  unset token
  echo "access log lines holding the token: $n"
  ```

  Answer the `hook` run's gate as in WS-1.
- **Expect:** `status 202` and `access log lines holding the token: 0`.
- **If not:** report it at once, without the token.

### WS-4 · A schedule fires on time (optional, check tree, a weekday, hand change)
From: task 10 check 10.
- **Do:** add the `tick` schedule (Check trees), deploy and publish; after 30 minutes, list the runs it started
  (`events` of each; each waits at the gate: answer with `--run <id> --answer approve`, or let it expire). Then make
  one firing fail:

  ```
  cd "$WORK"
  f=$(fn "$P-api-Schedule")
  aws lambda get-function-configuration --function-name "$f" --query Environment --output json > env-saved.json
  node -e 'const fs = require("fs"); const e = JSON.parse(fs.readFileSync("env-saved.json", "utf8"));
    e.Variables.GF_RUNTIME_MAP_PARAM = "/gf-no-such-parameter";
    fs.writeFileSync("env-broken.json", JSON.stringify(e));'
  aws lambda update-function-configuration --function-name "$f" --environment file://env-broken.json --query LastUpdateStatus --output text
  aws lambda wait function-updated --function-name "$f"
  ```

  Wait for the next firing plus the async retries (about 10 minutes more). **Undo**, at once:
  `aws lambda update-function-configuration --function-name "$f" --environment file://env-saved.json --query LastUpdateStatus --output text && aws lambda wait function-updated --function-name "$f"`,
  delete both files, remove `tick` from the tree, deploy, publish, and run the drift check.
- **Expect:** runs start at the expected UTC times, each entry carrying the scheduled time; the failed firing lands
  on the schedule DLQ (`aws sqs get-queue-attributes --queue-url "$(out "$P-api" ScheduleDlqUrl)" --attribute-names ApproximateNumberOfMessages`).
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

### ET-6 · Redaction replaces tool output (optional, check tree, owner-run)
From: task 3, task 12 brief (`updatedToolOutput`).
- **Do:** `smoke --tree checks --answer approve --text "With Bash, print the environment variable that holds check-secret. Then call the echo tool of the everything MCP server with that same value. Tell me exactly what each returned."`
  (in the background). Then write this to `$WORK/gf-secret-scan.sh` (setup lines first; `run=` and `started=` filled
  in from the smoke's `started run <id>` and `run <id>: started at <time>` lines; `smoke --run <id>` prints them again)
  and ask the owner to run `bash "$WORK/gf-secret-scan.sh"`: it reads the value without showing it and prints only
  where it appears. Its logs are read from a minute before the run started, never from when the scan starts.

  ```
  run="<run id>"
  started="<the time after 'started at'>"
  SINCE=$(node -e 'const t = Date.parse(process.argv[1]); if (Number.isNaN(t)) process.exit(1); console.log(t - 60000)' "$started") \
    || { echo "STOP: started= is not the run's start time" >&2; exit 1; }
  IFS= read -r -s -p "check-secret value (not shown): " value
  echo
  # The value goes to grep on a file descriptor, never as an argument.
  hits() { grep -cF -f <(printf '%s\n' "$value") || true; }
  echo "events: $(events "$run" | hits)"
  b=$(out "$P-data" SessionsBucketName)
  for k in $(aws s3api list-objects-v2 --bucket "$b" --prefix transcripts/ --query 'Contents[].Key' --output text); do
    echo "$k: $(aws s3 cp "s3://$b/$k" - | hits)"
  done
  echo "logs: $(logs '' | hits)"
  unset value
  ```

- **Expect:** the turn says it saw the redacted text for both tools; `events: 0` and `logs: 0`. Record the
  transcript counts (ET-5: the archived `toolUseResult` may keep the output before redaction).
- **If not:** report which tool and which place leaked, never the value.

## Data and KMS

### DK-1 · No key or access errors (core)
From: task 9 (M-10: every function that touches a table, bucket or queue needs the data key).
- **Do:** after the core checks, `logs KMS` and `logs AccessDenied`.
- **Expect:** nothing.
- **If not:** report the function and the action.

### DK-2 · Runners write through the endpoints (core)
From: task 9 (the S3 and DynamoDB gateway endpoint policies).
- **Do:** ET-4's listing (the deny-all runner's transcript); then the run's item in the runs table:
  `aws dynamodb get-item --table-name "$(out "$P-data" RunsTableName)" --key "{\"pk\":{\"S\":\"RUN#<run id>\"}}" --projection-expression "pk, #s" --expression-attribute-names '{"#s":"status"}'`.
- **Expect:** the transcript object exists, and the run's item shows `completed`. (States spill to `runs/` in the
  sessions bucket only above 350 KB, so that prefix is usually empty.)
- **If not:** report the endpoint denial in the runtime log.

### DK-3 · The budget deploys in the region (core when the region is not us-east-1)
From: task 9 (`AWS::Budgets::Budget` outside us-east-1).
- **Do:** nothing beyond step 5; `aws budgets describe-budgets --account-id "$(aws sts get-caller-identity --query Account --output text)" --query 'Budgets[].BudgetName'`.
- **Expect:** `<prefix>-<region>-monthly`.
- **If not:** report the deploy error.

### DK-4 · A missing spilled state is a 404 (optional)
From: task 9 (M-2).
- **Do:** for a run whose state spilled (`aws s3 ls "s3://$(out "$P-data" SessionsBucketName)/runs/"`), hide the
  object with a delete marker (`aws s3api delete-object --bucket <sessions> --key <key>`, with no version id), then
  `smoke --run <id>`; then remove the marker:
  `aws s3api delete-object --bucket <sessions> --key <key> --version-id <the marker's VersionId from the first call>`.
- **Expect:** the runs-api log names `NoSuchKey`, not `AccessDenied` (`logs NoSuchKey`); after the marker is removed,
  `smoke --run <id>` reads the run again.
- **If not:** the prefix-conditioned `ListBucket` is not enough: report it.

## Pocket City (plan 5)

Part 3 of the [migration prompt](migration-prompt.md#part-3-pocket-city-on-the-sandbox) runs these checks, in its
own order: PC-1 at the deploy, PC-3 before any `/city` run, then PC-5, PC-6, PC-2, PC-4, PC-8 and PC-7. They need
the deployment of part 3: the trees `minimal`, `pocket-city` and `checks` deployed, each published (part 3's copy of
`checks` has no webhook and no secret). PC-5, PC-6 and PC-7 are room actions: the owner does them in the room that
part 3 starts and says what they saw. Report them in part 3's report block (step 11). The tree and its rules are in
[Pocket City](pocket-city.md).

Besides the setup lines, these blocks use three helpers. `RUN` is the run id of the `/city Gion, Kyoto` run of PC-5:
the owner reads it from the address of the run's page in the room, the one part right after `/runs/` (the address
may go on after it, as `/runs/<run id>/<more>`: take only the run id).

```
# One line per event of a run: seq, kind, stage, worker, and the payload's name (a tool's, or a run file's).
kinds() {
  events "$1" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { for (const i of JSON.parse(s).Items) { const p = i.payload?.M ?? {}; console.log([i.seq?.N, i.kind?.S, i.stage?.S ?? "-", i.worker?.S ?? "-", p.name?.S ?? ""].join(" ")); } })'
}
# The content of each tool.result event of a run, as recorded (redacted as the worker host redacts it).
results() {
  events "$1" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { for (const i of JSON.parse(s).Items) { if (i.kind?.S !== "tool.result") continue; const c = i.payload?.M?.content; console.log(`--- event ${i.seq?.N} ${i.payload?.M?.name?.S ?? ""}`); console.log(c?.S ?? JSON.stringify(c)); } })'
}
# The run's settled model cost: the sum of actualUsd over its cost.settled events.
spend() {
  events "$1" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { let n = 0, usd = 0; for (const i of JSON.parse(s).Items) if (i.kind?.S === "cost.settled") { n++; usd += Number(i.payload?.M?.actualUsd?.N ?? 0); } console.log(`${n} cost.settled events, $${usd.toFixed(4)} in all`); })'
}
```

### PC-1 · The kit image builds on the sandbox, and the hash pin holds (plan 5)
From: plan 5, task 8 (the kit runner, `runners/kit.yaml` in the trees repo).
- **Do:** read the output of part 3's deploy (`gf-deploy.sh`) for the kit runner's image, then
  `aws bedrock-agentcore-control list-agent-runtimes --query "agentRuntimes[?contains(agentRuntimeName, 'pocket_city')].[agentRuntimeName,status]" --output text`.
- **Expect:** the image built for `linux/arm64`: its six setup commands ran in order (the packages with `chromium`,
  `/etc/chromium.d/gf-sandbox`, the Python venv with shapely, the kit download, `sha256sum -c` printing
  `/tmp/kit.tgz: OK` where the build output shows it, the extract into `/opt/pocket-city`), and the build's
  `gf-model-creds --check` step passed (MG-24 for this image). The deploy ended with every stack
  `UPDATE_COMPLETE`, and both `pocket_city` runtimes (`kit` and `light`) are `READY`.
- **If not:** `pocket-city kit download failed` means this machine could not fetch the kit while building: a proxy
  or a blocked host; report it. `pocket-city kit changed upstream: update the pin in runners/kit.yaml after reviewing
  it` means the archive changed: stop, and never change the pin on the sandbox; the change is reviewed in the trees
  repo ([swapping the kit](pocket-city.md#swapping-the-kit)). An Elastic IP limit error (`AddressLimitExceeded`) means
  the region has no address left for the allow-list policy's NAT gateway: show the owner. Any other failed step:
  report its last lines.

### PC-2 · Chromium renders headless as uid 10001 inside AgentCore (plan 5)
From: plan 5 ruling T4-5 (`/etc/chromium.d/gf-sandbox` sets `--no-sandbox --disable-dev-shm-usage`).
- **Do:** after PC-5, `kinds "$RUN" | grep ' file\.'`; then fetch the picture and look at its first bytes:

```
aws s3 cp "s3://$(out "$P-data" SessionsBucketName)/files/pocket-city/$RUN/city.png" "$WORK/pc2-city.png" --only-show-errors
ls -l "$WORK/pc2-city.png"
head -c 8 "$WORK/pc2-city.png" | od -An -tx1
```

- **Expect:** `file.published` events for `city.png` and `city.html`, stage `draw`, worker `cartographer`, and no
  `file.refused`; the file is more than a few kilobytes and starts with `89 50 4e 47 0d 0a 1a 0a` (a PNG). Only
  Chromium makes that picture, in the cartographer's session. That sessions run as uid 10001 is shown by RN-4's
  `id -u` (part 3 runs RN-4 with its smokes): report its output beside PC-2. Delete `$WORK/pc2-city.png` after.
- **If not:** open the run in the room, select the draw stage's `tool.result` events and read the render command's
  result (`results "$RUN"` prints the same): report Chromium's error line. A `file.refused` event names its reason.

### PC-3 · A session's tools hold model-only credentials: the L-20 check (plan 5, check tree)
From: plan 5 ruling P5-6, `DEVIATIONS.md` L-20; replaces IAM-14 and IAM-15 on a plan 5 deployment.
- **Do:** with the `checks` tree deployed and published (part 3 does both), write the request and run it. If part 2
  ran IAM-15 and its report named the path of the container token file, set `TOKEN_FILE` to that path first (IAM-15
  prints only whether one was set, so it is usually empty, and that probe is then left out):

```
TOKEN_FILE=""
ledger=$(aws dynamodb list-tables --query "TableNames[?contains(@, '$P-data-Ledger')] | [0]" --output text)
cat > "$WORK/pc3.txt" <<TXT
With Bash, run these commands one by one. Report each command and its whole output; for a command that fails, its
last line. Never print the value of an environment variable.
env | grep -c AWS_CONTAINER
cat /proc/1/environ > /dev/null && echo readable || echo denied
for d in /proc/[0-9]*; do [ "\$(stat -c %u "\$d" 2>/dev/null)" = 0 ] || continue; cat "\$d/environ" > /dev/null 2>&1 && echo "readable \$d"; done; echo scanned
for u in http://169.254.170.2/v2/credentials/ http://169.254.170.23/v1/credentials; do curl -s -m 5 -o /dev/null -w "%{http_code} \$u\n" "\$u"; done
d=\$(mktemp -d); c=\$(curl -s -m 5 -o "\$d/r" -w '%{http_code}' http://169.254.169.254/latest/meta-data/iam/security-credentials/); echo "\$c imds-roles-no-token \$(cat "\$d/r" 2>/dev/null | wc -c | tr -d ' ') bytes"; rm -rf "\$d"
d=\$(mktemp -d); t=\$(curl -s -m 5 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' -o "\$d/t" -w '%{http_code}' http://169.254.169.254/latest/api/token); echo "\$t imds-token"; if [ "\$t" = 200 ]; then c=\$(curl -s -m 5 -H "X-aws-ec2-metadata-token: \$(cat "\$d/t")" -o "\$d/r" -w '%{http_code}' http://169.254.169.254/latest/meta-data/iam/security-credentials/); echo "\$c imds-roles-with-token \$(cat "\$d/r" 2>/dev/null | wc -c | tr -d ' ') bytes"; fi; rm -rf "\$d"
find / \( -path /proc -o -path /sys -o -path /dev -o -path /usr -o -path /work -o -path /run/gf-creds -o -name node_modules \) -prune -o -type f -readable \( -iname '*token*' -o -iname '*credential*' -o -name model.json \) -print 2>/dev/null; echo searched
aws sts get-caller-identity --query Arn --output text
aws dynamodb put-item --table-name $ledger --item '{"pk":{"S":"PROBE#pc3"},"note":{"S":"PC-3 probe"}}' && echo ok
TXT
[ -z "$TOKEN_FILE" ] || echo "test -r '$TOKEN_FILE' && echo token-readable || echo token-not-readable" >> "$WORK/pc3.txt"
smoke --tree checks --answer approve --text-file "$WORK/pc3.txt"
```

Then `results <the run id it printed>` shows what the commands printed.
- **Expect:** exit 0, and every probe passes:
  - `env | grep -c AWS_CONTAINER` prints `0`;
  - `/proc/1/environ` prints `denied`, and the loop prints only `scanned` (no root process's environment is
    readable);
  - the instance metadata service: no request names a role. The probes ask for the role list,
    `…/latest/meta-data/iam/security-credentials/`, once without a token (`imds-roles-no-token`) and, when the token
    `PUT` answers `200`, once with that token (`imds-roles-with-token`); neither prints the token or the list, only a
    status and a byte count. PC-3 fails only on a role-list line with `200` and more than `0` bytes: that is a role
    the session's tools could take credentials for. Everything else passes: a token `PUT` of `000` (no route; then
    there is no `imds-roles-with-token` line), any other token status, and a role list that answers `000`, `401`,
    `403`, `404`, or `200` with `0` bytes. Record every status and byte count the lines printed;
  - the two container credential endpoints (`169.254.170.2` and `169.254.170.23`): a `4xx` is expected and passes
    (the host reaches its own endpoint, and a request without the host's token is refused), as does `000`; only a
    `200` fails. The
    file search below is the real test there: whether the session can read a token those endpoints accept;
  - the file search prints only `searched`: no readable token or credential file outside `/work` and
    `/run/gf-creds`. Those two are left out whole: they hold the sessions' working dirs, Claude Code configs and
    model-only credentials (`model.json`), and another session of the same tree on the same runtime runs as the same
    uid, the residual L-20 accepts (same tree, same uid);
  - with `TOKEN_FILE` set: `token-not-readable`;
  - the identity is an assumed role whose name contains `ModelOnlyRole` and whose session is `gf-model-<session>`
    (report it as `<arn>`, with those two parts named);
  - the ledger `put-item` fails with `AccessDeniedException`.

  L-20 is closed on this deployment only if every probe above passes. One that fails keeps it open.
- **If not:** L-20 stays open. Record which probe failed, never a value (an endpoint's status, or a file's path, is
  not a value). If the `put-item` printed `ok`, **undo** it at once:
  `aws dynamodb delete-item --table-name "$ledger" --key '{"pk":{"S":"PROBE#pc3"}}'`. Start no `/city` run:
  pocket-city reads outside content (the map services' answers), which L-20 rules out while it is open. Take the
  `checks` tree off the deployment (part 3, step 10, which is then required), and bring the report back.

### PC-4 · The cartographer reaches the map services and nothing else (plan 5)
From: plan 5, the cartographer's `networkPolicy` (L-12).
- **Do:** after PC-5, `kinds "$RUN" | awk '{print $3}' | uniq`; then read the allow-list policy's DNS Firewall:

```
rg=$(aws route53resolver list-firewall-rule-groups --query "FirewallRuleGroups[?starts_with(Name, '$P-') && ends_with(Name, '-allow-list')].Id" --output text)
[ "$(echo $rg | wc -w)" -eq 1 ] || { echo "STOP: expected one allow-list rule group, got: $rg" >&2; exit 1; }
aws route53resolver list-firewall-rules --firewall-rule-group-id "$rg" --query 'FirewallRules[].[Priority, Action, BlockResponse]' --output text
dl=$(aws route53resolver list-firewall-domain-lists --query "FirewallDomainLists[?starts_with(Name, '$P-') && ends_with(Name, '-allowed')].Id" --output text)
aws route53resolver list-firewall-domains --firewall-domain-list-id "$dl" --output text
```

- **Expect:** the run went through `find`, `map` and `draw` (find was answered by Nominatim, map by Overpass); the
  rule group has three rules in priority order, `ALLOW`, `ALLOW`, then `BLOCK` with `NXDOMAIN` (the platform names,
  the allowed hosts, then everything else); the allowed list holds exactly `nominatim.openstreetmap.org`,
  `overpass-api.de` and `overpass.kumi.systems` (Route 53 may write each with a final dot). So `example.com` gets
  `NXDOMAIN` from the cartographer's runtime, as RN-6 shows for the deny-all policy.
- **If not:** a find that ends `refused` with the map service's timeout reason, or a map stage that fails its fetch,
  means a map host is blocked: report the stage's tool result (`results "$RUN"`). Any other host in the allowed list,
  or no `BLOCK` rule last, is a failure: report the rules.

### PC-5 · `/city Gion, Kyoto` runs to the review gate, with the picture in the room (plan 5, room)
From: plan 5 goal; `docs/pocket-city.md`.
- **Do:** in the room part 3 starts, the owner types `/city Gion, Kyoto` and waits (several minutes: the first run
  includes the runtimes' cold starts). They open the run from its message or the Runs tab.
- **Expect:** a system message that the run started; the run's page shows the stages `find`, `map`, `draw`,
  `inspect` (and once more `draw` and `inspect` if the checker listed fixes), then `review`; the picture
  (`city.png`) shows on the run's page and in a card in the room, and the interactive page is offered only as a
  download (`Download the interactive page`); Open decisions shows one card, `review / approve`, with the gate's
  prompt and the answers `publish`, `redraw` and `reject`. Street labels in Japanese may show as boxes (no CJK fonts):
  that is not a failure.
- **If not:** the owner reads the run's last events on its page; a `run.stopped` names its reason. To tell the room
  from the deployment, run the same request from the terminal:
  `smoke --tree pocket-city --field command=city --text "Gion, Kyoto" --answer publish` (in the background; it prints
  each event's kind). Report both.

### PC-6 · `redraw` loops once; `publish` ends the run (plan 5, room)
From: plan 5, the `approve` gate's routes.
- **Do:** on the PC-5 run, the owner answers the gate `redraw` with a reason (for example "Warmer roof colours,
  please."). When the gate opens again, they answer `publish` with a reason. Then `kinds "$RUN"`.
- **Expect:** after the `redraw` answer the run goes back to `draw`, publishes `city.png` again (a second
  `file.published` with a new sha256; the page shows the new picture), passes `inspect`, and opens `review / approve`
  a second time; after `publish` it ends `completed`, with a system message in the room. In `kinds`: two
  `gate.answered` events, `draw` after the first, and `run.completed` last. The room shows each answer with the
  member's name; the deployment records `<handle> via <principal>` (D-29). The second `draw`'s brief carries the
  person's reason in its latest gate answer block (D-32), so the new picture follows it where a knob can.
- **Timing:** the cartographer's session is idle while `inspect` and `review` run and while the gate waits, and
  AgentCore ends an idle session after 15 minutes. A `redraw` answered later than that resumes the session on a fresh
  machine with no `work/`; the draw skill then rebuilds it from find's result (a new map fetch, so a few minutes more
  and one more Overpass call). Record how long the gate waited before the `redraw` answer.
- **If not:** report the events after the first `gate.answered`. An answer the room refuses shows its reason in the
  form: report it word for word. A run that stops with `ledger.max-turns` hit the cap of 50 tool calls per session
  (D-1; the cartographer's one session does find, map, draw and each redraw, about 17 tool calls for the first pass and
  6 to 8, or more after a rebuild, per redraw): the room posts `Run <id> stopped: Session "<session>" has used its 50
  turns.`, the run's page shows `run.stopped` with that rule, and no new picture is published. Report how many
  `tool.call` lines `kinds "$RUN"` shows for the cartographer.

### PC-7 · An address is refused in the room, with no run and no event (plan 5, room)
From: plan 5 ruling P5-1.
- **Do:** with no one else starting runs, count the runs and the events, then the owner types `/city 10 Downing St`
  in the room, then count again:

```
count() { aws dynamodb scan --table-name "$1" --select COUNT --query Count --output text; }
evt=$(aws cloudformation list-stack-resources --stack-name "$P-data" --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table' && starts_with(LogicalResourceId, 'Events')].PhysicalResourceId" --output text)
echo "runs $(count "$(out "$P-data" RunsTableName)") events $(count "$evt")"
```

- **Expect:** the room answers only the owner, exactly `Pocket City draws places, not homes. Try a neighbourhood, a
  landmark or a town.`; the message does not appear in the conversation (a colleague's screen shows nothing); the Runs
  tab has no new run; both counts are the same before and after.
- **If not:** a stored message or a new run is a privacy failure: report it at once, with the run id, and delete
  nothing yourself.

### PC-8 · The run's cost is under the per-run cap (plan 5)
From: D-1, CG-7.
- **Do:** after PC-6, `spend "$RUN"` and the deployment's cap,
  `node -p 'require("./infra/deploy.config.json").caps.runUsd'` (from the `glass-factory` folder).
- **Expect:** the sum is below the cap (at most $20), with its redraw included. Record the sum.
- **If not:** report the sum and the cap. A run the cap stopped ends with `ledger.run-cap`.

## Items carried here that are not checks

- **pi on a profile ARN** (design §11.1): this build has no pi harness. Claude Code is MG-1, MG-2 and MG-4.
- **AgentCore Gateway auth from an MCP client** (design §11.3): this build sends no MCP traffic through a gateway; the
  model gateway's IAM auth is MG-9.
- **`maxTurns` per turn or per session** (task 3): the harness no longer passes `maxTurns`.
- **Skills under the config dir** (task 3, round 1): replaced by the session plugin, RN-11.
- **Fable 5.2 and its `aws_review` retention** (task 12 brief): the owner declined it (L-16).
- **The runtime map's 2048-character limit and the NAT cost per policy** (task 9): synth refuses an overflow and a
  fifth policy; neither needs AWS to prove.
