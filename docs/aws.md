# Glass Factory on AWS

How a deployment is laid out, how one run moves through it, and what it costs. Every name below is the default
`prefix` (`gf`); a deployment sets its own in `infra/deploy.config.json`, and its region too. The account is the one
the deploy credentials belong to. Neither is ever in the code.

## Topology

Five CloudFormation stacks, from `infra/lib/app.ts`. Arrows show who calls whom.

```
callers (signed with IAM)        webhook senders            EventBridge Scheduler
        |                               |                           |
        v                               v                           v
gf-api   HTTP API ---- entry, runs-api, answer-gate --+-- webhook --+-- schedule
         (IAM auth;  /hooks has no gateway auth)      |
                                                      v  StartExecution (one per matching automation)
gf-carrier  Step Functions "carrier" (Standard) -- invoke-driver, await-gate, publish-end
                                                      |
                                                      v  InvokeAgentRuntime
gf-agents   driver runtime (AgentCore, public network)
              |  one session.step call per step (D-22)
              v
            runner runtimes (AgentCore), one per runner + network policy
              in a VPC per enforced policy: NAT gateway, DNS Firewall, S3 and DynamoDB gateway endpoints
                                                      |
gf-models   Bedrock application inference profiles, one per logical model, named in SSM /gf/models/<model>;
            on the gateway route, the model gateway (AgentCore Gateway, one inference target), and its
            interceptor when modelGateway.interceptor is true
gf-data     KMS key; S3 trees, sessions, events (+ access logs); DynamoDB runs, ledger, events, deliveries;
            SQS events queue + DLQ, events-ingest Lambda; the monthly budget
```

What each resource carries is in the anchors view: every resource has a `glass-factory:anchor` tag, and
`gf anchors build` synthesizes the example deployment (`infra/deploy.config.example.json`, fixture trees only) into
`.glass/anchors-cdk.out` and reads its templates into the runtime graph. It never reads `infra/cdk.out`, so a real
deploy's names stay out of the repo. To see it, run `npm run gf -- anchors html --out .glass/anchors.html` and open
that file: the right column lists the AWS resources by stack, and selecting one shows its statements and logged
differences. `npm run gf -- anchors show S-042` does the same in the terminal.

The main ones:

| Resource | Carries |
|---|---|
| Runner runtimes | S-069, S-092, S-093, S-096, S-098; one runtime per runner and policy (D-22); memory only, up to 8 vCPU and 32 GB (L-13) |
| Runner roles | S-041 (secrets by name); S-046 (assume the tree's tagged worker role, D-27: [worker roles](aws-worker-roles.md)); spilled states and transcripts of the runner's own tree only; no model grant; held by the host only, never the session's tools (L-20, pending sandbox check PC-3) |
| Model-only role | L-20: assumed per session by the runners; model calls only (through the gateway on the gateway route), the session's only AWS credentials, read by credential_process |
| Egress VPC, DNS Firewall | S-042, S-044; names, not addresses (L-12) |
| Model gateway, its target and token limit | D-25 (every model call through one gateway, no cross-model fallback) |
| Driver runtime | D-1 (caps and limits), D-22 (the step protocol) |
| Carrier, ledger table | D-1 (caps and limits) |
| answer-gate | D-7, D-15, D-29 (IAM principal as approver; `<handle> via <principal>` for a room member, P5-5), D-30 (an answer binds to its gate opening) |
| webhook, deliveries table | S-110; signed webhooks later (L-15) |
| Everything else, the entry Lambda included | `support` (the entry's code is tagged D-29, and refuses `run.infra-stale` for D-22) |

## How a run flows

1. **Entry.** `POST /runs`, a webhook delivery or a schedule firing reaches its Lambda. It reads the tree at its
   published commit, refuses a tree whose `cloudProviders` this deployment cannot serve (`gcp`:
   `run.cloud-provider-unsupported`, L-3), matches the entry to automations, refuses a run whose runner is not deployed
   (`run.infra-stale`; the runtime map is kept 60 seconds and read again before that refusal), or a worker model the
   deployment does not provision (`run.infra-stale` too, from `/<prefix>/deployed`), and starts one carrier execution
   per match. A webhook delivery for a webhook the deployment does not have is refused the same way, before any
   secret is read; a schedule the deployment lacks never fires, so `gf publish-tree --deployed <file>` warns about it
   (and the rest) before publishing. A retried request with the same idempotency
   key (for a webhook, its delivery id; for a schedule, the firing time) names the same executions, so a retry
   starts nothing twice.
2. **Begin → Drive.** The carrier keeps the op to send (`driver.start` first) and invokes the driver with a task
   token. The driver answers at once, works in the background, beats a heartbeat every 5 minutes, and reports
   `{ status }` to the token when the run stops moving.
3. **The driver's work.** The engine drives the foreman's session. Each step of a worker's session is a call to that
   worker's runner runtime; Claude Code runs there, with the tree's hooks, and its own tools run in the sandbox. For a
   tree with `cloudProviders.aws.roleArn`, each worker session assumes that role first
   ([worker roles](aws-worker-roles.md)).
   Runtime tools (dispatch, gates, `finish`) come back to the driver. Each turn reserves its cost in the ledger first.
   Claude Code's model calls go the deployment's [model route](#the-model-route).
4. **Route.** On the reported status:
   - `waiting` → **AwaitGate**: the token is stored on the run; the timer is the gate's remaining wait from the tree.
     An answer (`POST /runs/{run}/gates/{stage}/{gate}`) becomes the next op, `driver.answer`, back to Drive. An
     answer whose `openedAt` (the room sends it) is not the open gate's is refused at once, 409 `gate.answer-stale`
     (ruling T6-4). If the timer runs out, **Expire** sends `driver.expire`. No open gate → **Resume**, at most twice
     in a row.
   - `completed` or `stopped` → **PublishEnd** (`run.completed` / `run.stopped` on EventBridge) → **Done**.
   - `superseded` → **Resume**, at most 3 times in a row, then the run stops. The driver reports `superseded` only
     when another engine won the run and no engine of the run is running in the driver (an op that arrives while one
     is, waits for it and reports the status it leaves), and the run stayed `running` for 10 minutes: its engine has
     died, or runs in a driver session that ended. The resume is safe either way: it claims the run by its version
     before it settles anything, and its steps carry a newer epoch, so a runner closes the sessions an older engine
     held and reopens them from the run's saved state (I-1, L-19).
   - anything else → **UnknownStatus** → the run stops.
5. **Failures.** A driver that is terminated or goes silent (no heartbeat for 20 minutes) gets the same op again,
   twice in all (**Terminated**); the new engine takes over the run's sessions on the runners (their steps carry its
   epoch, the run version it loaded); a third time, or any other error, goes to **StopRun**: the fifth driver op,
   `driver.stop`, saves the run `stopped` with the error as its `stopReason` (settling stale reservations; a run never
   saved, such as a start refused before its first save, gets a minimal stopped record), so `GET /runs/{run}` and
   `gf smoke` (exit 1, with the reason) agree with the carrier. Then **PublishStopped** (`run.stopped` with the error)
   → **RunFailed**; a `driver.stop` that fails goes there too. A run end that cannot be published fails the execution
   (**PublishFailed**), naming the run's own end. An answer for a gate opening that has since closed is dropped and the run resumes
   (`gate.answer-stale`, D-30).
6. **Events.** Every event goes through the SQS queue to the events table and the events bucket; `GET /runs/{run}/events`
   reads them back.
7. **Run files (D-31).** A session publishes a file by writing it to `gf-out/` in its working dir. After each step the
   runner checks the first 32 entries by name and puts the ones that pass in the sessions bucket at
   `files/<tree>/<run>/<name>`, with a `file.published` event (name, content type, bytes, sha256, stage, worker);
   anything else gets one `file.refused` (`name`, `type`, `size`, `count`, `not-regular` or `store`) and is not kept.
   A run file is named like `city.png` or `city.html` (`^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$`), is at most 4 MiB (the
   API answers it base64 in one Lambda response, capped at 6 MB), and a run holds at most 8: a file put past 8 in a race
   with another session is deleted again. A store error never fails the step (`store`; tried again later). Before each turn
   the runner places the run's files in the session's `gf-in/`, read-only, so a later session of the run (another
   worker, on another runner of the same tree) reads them there. The runner reads `gf-out/` and writes `gf-in/` never
   through a link (L-20). A runner role may put, get, delete and list only its own tree's files. The runs API serves them, reading only the run's tree:
   `GET /runs/{run}/files` lists `{ name, contentType, bytes }`, and `GET /runs/{run}/files/{name}` answers the bytes.
   HTML (the kit's page runs script) goes only as a download: `Content-Disposition: attachment`,
   `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. A PNG goes with `nosniff` and
   `Cache-Control: private, max-age=300`. A bad name is 400 `files.bad-name`; a missing file is 404 `files.not-found`.

## What plan 5 changed

Plan 5 brings the `pocket-city` tree ([Pocket City](pocket-city.md)) to a deployment. A deployment made before it
takes these with one `cdk deploy --all` (part 3 of the [migration prompt](migration-prompt.md)):

- **Run files (D-31).** Two new routes on the runs API, `GET /runs/{run}/files` and `GET /runs/{run}/files/{name}`,
  served by the runs-api function, which reads only the run's `tree` from its item. Each runner role may put, get,
  delete and list `files/<tree>/*` of its own tree in the sessions bucket. Limits: a name matching
  `^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$`, at most 4 MiB, at most 8 files a run; HTML only as a download. How a file
  moves: step 7 of [How a run flows](#how-a-run-flows).
- **The model-only role (L-20).** One `ModelOnlyRole` per deployment, trusted only by the runner roles, allowed model
  calls and nothing else; the runner roles lose their own model grants and gain `sts:AssumeRole` on it. A session's
  own tools hold only its credentials: [the model route](#the-model-route), "The model-only role". Sandbox check PC-3
  confirms it on a deployed runner; until then, L-20 stays pending.
- **`for` on gate answers (D-29, P5-5).** `POST /runs/{run}/gates/{stage}/{gate}` takes an optional `for`: a room
  member's handle (`member-` and 6 of `a-z2-7`). The approver's id stays the signed principal's ARN, and its name
  becomes `<handle> via <principal name>`; a `for` that is not a handle is refused, 400 `gate.bad-for`. The body may
  also name the gate opening it answers (`openedAt`); an answer for another opening is refused, 409
  `gate.answer-stale` (D-30, ruling T6-4). The room sends both.
- **The room against a deployment (L-21).** `gf surface serve --api <ApiUrl>` drives the runs API from the operator's
  machine with the operator's credentials ([surface.md](surface.md#drive-a-deployment)). Nothing new is deployed
  for it.
- **The kit runner.** `pocket-city`'s `kit` runner adds a runtime with an allow-list egress policy
  (`nominatim.openstreetmap.org`, `overpass-api.de`, `overpass.kumi.systems`), so a second VPC with its own NAT
  gateway (see [What it costs](#what-it-costs)). Its image downloads the kit at build time, pinned by sha256; the kit
  is never committed.

## The model route

`modelRoute` in the deploy config says how sessions reach Bedrock. Both routes use the application inference profiles
of `gf-models`, and every model variable of a session is a profile ARN (Claude Code rewrites a short name to a system
profile, which would bypass ours).

- **`gateway`** (the default, D-25). Every Claude Code model call goes through the
  deployment's AgentCore Gateway, `gf-models`, with
  IAM (SigV4) inbound auth. `/gf/models/route` holds its URL, and the harness sets
  `ANTHROPIC_BEDROCK_BASE_URL=<url>/inference`; calls are signed as usual (never `CLAUDE_CODE_SKIP_BEDROCK_AUTH`, which
  the gateway answers 403). Its one inference target, `bedrock-profiles`, forwards Bedrock InvokeModel (and its stream)
  and the Anthropic messages API (provider path `/anthropic/v1/messages`) to Bedrock runtime, signed by the gateway's
  own role, which may invoke this deployment's profiles, and their source models only through them: the target's model
  list does not limit anything by itself. The model-only role (below) may invoke the gateway
  (`bedrock-agentcore:InvokeGateway`, on the ARN pattern of its name, `gateway/<prefix>-models-??????????`: a gateway id
  is its name, a hyphen and 10 characters) and read the profiles, and not invoke Bedrock; a VPC runner
  resolves the gateway's name (`*.gateway.bedrock-agentcore.<region>.amazonaws.com`), not Bedrock runtime's. One
  target and no routing rule: no cross-model fallback, so a worker's declared model is never swapped; a profile copied
  from a `global.` profile fails over between regions for the same model. The target passes at most
  `modelGateway.tokensPerMinute` tokens a minute (default 1,000,000): a limit on the rate of new calls, not on a stream
  already running. Size it for the sessions you run at once; whether cached input counts towards it is a sandbox
  check. A target that lacked an operation would answer 200 with an `UnknownOperationException` body; the harness
  reads Claude Code's error text and ends the step as `harness.gateway-unknown-operation`.
- **Model calls in the run's events.** On both routes the harness reports each model call Claude Code answers as a
  `model.call` run event: the logical model and its profile, input, output, cache-read and cache-write tokens, and the
  run, session and worker of the envelope (no latency: the SDK gives none per call). It goes through the worker host's
  redaction like every session event. The cost ledger still meters from Claude Code's totals.
- **The gateway interceptor (`modelGateway.interceptor`, default false).** Set it to true to see the gateway's
  interception, for teaching: a response interceptor (`ModelCallInterceptor`) then sends one `model.call` record per
  call (model from the request path, tokens, latency; no run or session, since it is passed no request headers, which
  hold the caller's signature and token) to the events queue, and the events ingest writes each to
  `telemetry/model.call/<date>/<message id>.json` in the events bucket. It also turns the 200
  `UnknownOperationException` answer into a 400 with the same body. **When it is on, it is passed every request body,
  that is every prompt** (the gateway's only payload filter excludes the response body, which STREAM mode does not
  take), **and a request near Lambda's 6 MB invoke limit may not reach it**: what the gateway then does with the call
  is unverified until sandbox checks 13 and 14. If CloudFormation refuses its streaming settings
  (`ResponseInterceptionMode`, `ResponseStreamingConfiguration`, which the CDK's bundled schema does not know yet), set
  it back to false and deploy again.
- **The model-only role (L-20).** Claude Code never signs model calls with the runner's role. Each session assumes
  `ModelOnlyRole` (one per deployment, trusted by the runner roles only, its ARN in each runner's `GF_MODEL_ROLE_ARN`)
  as a role session of its own, `gf-model-<session>`, for an hour (AssumeRole tried up to three times on throttling or a
  5xx). The host keeps its credentials in `/run/gf-creds/<session>/model.json` (root-owned, the file mode 0644), which
  the session's `gf-model` profile reads by `credential_process` (`/usr/local/bin/gf-model-creds <session>`, a
  root-owned `/bin/sh` reader the image build checks); it renews them when the session opens, before each step, and
  every 15 minutes for as long as it holds the session (in a step, paused on a runtime tool call, or between turns),
  once they are 55 minutes old, so a turn longer than an hour goes on with new ones (sandbox check MG-22) and Claude
  Code is never restarted for them. The runner roles hold no model grant of
  their own. The role's inline policy allows, on the direct route, `bedrock:InvokeModel`,
  `bedrock:InvokeModelWithResponseStream` and `bedrock:GetInferenceProfile` on this deployment's profiles (their models
  only through them); on the gateway route, `bedrock-agentcore:InvokeGateway` on the gateway and
  `bedrock:GetInferenceProfile` on the profiles; nothing else. They are the session's only AWS credentials: its
  environment keeps only `PATH`, `HOME`, `LANG` and `TZ` of the host and holds no AWS key, so no `AWS_CONTAINER_*`
  variable reaches it, and Claude Code and its tools run as `agent` (uid 10001) through the `setpriv` wrapper
  `/usr/local/bin/gf-claude` while the host runs as root. `/work`, `/var/lib/gf/plugins`, `/var/lib/gf/trees` (the tree
  snapshots) and `/run/gf-creds` are root-owned; the host gives the agent only each session's working and config dirs,
  and writes in them as the agent, never through a link. A session's tools can still make model calls with the
  model-only credentials, outside the ledger (on the gateway route only through the gateway), and read and write the
  files of the container's other sessions (their working dirs, transcripts and credentials), of the same tree. Sandbox check PC-3 confirms that no tool reaches the runner's role.
- **Switching routes** is one `cdk deploy --all` either way: `gf-agents` imports only the profiles' ARNs from
  `gf-models`, which both routes keep, never the gateway's.
- **`direct`**. Sessions call Bedrock runtime themselves; the model-only role invokes the profiles (and their source
  models, only through them), and a VPC runner resolves `bedrock-runtime.<region>.amazonaws.com`. No gateway and no
  gateway records; the harness's `model.call` events are the same.

## What it costs

| Driver | What makes it grow | Cap |
|---|---|---|
| NAT gateway | Hourly, one per distinct enforced network policy (a policy of `{}`, allowed or denied hosts), plus data | At most 4 policies per deployment; `open` policies use none |
| AgentCore session time | Compute and memory while a session runs, the driver's and every runner's | Idle sessions end after 15 minutes; a session lives 8 hours at most |
| Model gateway | $0.005 per 1,000 calls through it; no charge per token. With `modelGateway.interceptor` on, a Lambda call per batch of up to 200 streamed events | The gateway route only |
| Bedrock tokens | Every model turn of every session (billed to the application profile on either route) | Per run $20, per UTC day $100, in total $500 (D-1); a deployment may lower them (`caps`), a tree too, never raise them; 50 tool calls per session; a gate waits 7 days at most |
| Everything else | Lambda, Step Functions, DynamoDB on demand, S3, SQS, logs | Small at training scale |

The monthly AWS budget (`budget.monthlyUsd`) emails `budget.email` at 80% and 100% of actual spend. It warns; it
does not stop anything. The cost caps above do stop runs.

## Before a deploy

- `npm run gf -- infra-plan --trees <dirs>` lists the runtimes, schedules, webhooks, secrets and models the trees
  need, and refuses what this deployment cannot give, in plain words (L-1, L-3, L-6 to L-8, L-13, L-14, L-16).
- `npm run synth -w @glass-factory/infra` builds the templates without AWS credentials, into `infra/cdk.out`.
- `DEVIATIONS.md` lists every limit and gap-fill above.
- **Untrusted input waits for sandbox check PC-3 (L-20).** A session's own tools now hold model-only credentials, not
  the runner's role, which can write the ledger (and so reset the D-1 caps) and read every run's item. Until PC-3
  shows on a deployed runner that no tool reaches that role, keep every tree on the owner's and teammates' own input:
  no webhook from a sender you do not control, and no allow-list egress that lets a session read outside content.

## After a deploy

- `npm run gf -- smoke --api <ApiUrl> --tree minimal [--profile <name>] [--region <region>]` starts one run through
  the API, SigV4-signed with the deploy machine's credentials, and follows it: each event's kind, then its status.
  Exit 0 completed, 1 stopped, 2 a usage error, 3 no end within 15 minutes. `--answer <output>` answers each gate it
  opens; `--run <id>` follows a run already started; `--conformance` compares `GET /conformance` with this checkout.
- What can only be proved in AWS is the list in [sandbox verification](sandbox-verification.md); part 2 of the
  [migration prompt](migration-prompt.md) deploys and runs it.

## Removing a model

Every runner role in `gf-agents` imports each model's profile ARN from `gf-models`. Removing a model from `models`
in one `cdk deploy --all` fails: `gf-models` is updated first and CloudFormation refuses to delete an export that
`gf-agents` still imports. Remove it in steps (sandbox check MG-20):

1. Drop the model from every tree that names it, and publish the trees (`gf infra-plan` must no longer list it).
2. Remove it from `models` in the deploy config and deploy the agents stack alone:
   `cdk deploy <prefix>-agents --exclusively`. Its runner roles stop importing the profile.
3. `cdk deploy --all`: `gf-models` deletes the profile and its export.
