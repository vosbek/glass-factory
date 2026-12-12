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
gf-models   Bedrock application inference profiles, one per logical model, named in SSM /gf/models/<model>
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
| Runner roles | S-041 (secrets by name); S-046 (assume a tree's tagged worker role, D-27) |
| Egress VPC, DNS Firewall | S-042, S-044; names, not addresses (L-12) |
| Driver runtime | D-1 (caps and limits), D-22 (the step protocol) |
| Carrier, ledger table | D-1 (caps and limits) |
| answer-gate | D-7, D-15, D-29 (IAM principal as approver), D-30 (an answer binds to its gate opening) |
| webhook, deliveries table | S-110; signed webhooks later (L-15) |
| Everything else, the entry Lambda included | `support` (the entry's code is tagged D-29, and refuses `run.infra-stale` for D-22) |

## How a run flows

1. **Entry.** `POST /runs`, a webhook delivery or a schedule firing reaches its Lambda. It reads the tree at its
   published commit, refuses a tree whose `cloudProviders` this deployment cannot serve (`gcp`:
   `run.cloud-provider-unsupported`, L-3), matches the entry to automations, refuses a run whose runner is not deployed
   (`run.infra-stale`), and starts one carrier execution per match. A retried request with the same idempotency
   key (for a webhook, its delivery id; for a schedule, the firing time) names the same executions, so a retry
   starts nothing twice.
2. **Begin → Drive.** The carrier keeps the op to send (`driver.start` first) and invokes the driver with a task
   token. The driver answers at once, works in the background, beats a heartbeat every 5 minutes, and reports
   `{ status }` to the token when the run stops moving.
3. **The driver's work.** The engine drives the foreman's session. Each step of a worker's session is a call to that
   worker's runner runtime; Claude Code runs there, with the tree's hooks, and its own tools run in the sandbox. For a
   tree with `cloudProviders.aws.roleArn`, each worker session assumes that role first (see "Worker roles" below).
   Runtime tools (dispatch, gates, `finish`) come back to the driver. Each turn reserves its cost in the ledger first.
4. **Route.** On the reported status:
   - `waiting` → **AwaitGate**: the token is stored on the run; the timer is the gate's remaining wait from the tree.
     An answer (`POST /runs/{run}/gates/{stage}/{gate}`) becomes the next op, `driver.answer`, back to Drive. If the
     timer runs out, **Expire** sends `driver.expire`. No open gate → **Resume**, at most twice in a row.
   - `completed` or `stopped` → **PublishEnd** (`run.completed` / `run.stopped` on EventBridge) → **Done**.
   - `superseded` → **Resume**, at most 3 times in a row, then the run stops.
   - anything else → **UnknownStatus** → the run stops.
5. **Failures.** A driver that is terminated or goes silent (no heartbeat for 20 minutes) gets the same op again,
   twice in all (**Terminated**); a third time, or any other error, goes to **PublishStopped** (`run.stopped` with
   the error) → **RunFailed**. An answer for a gate opening that has since closed is dropped and the run resumes
   (`gate.answer-stale`, D-30).
6. **Events.** Every event goes through the SQS queue to the events table and the events bucket; `GET /runs/{run}/events`
   reads them back.

## What it costs

| Driver | What makes it grow | Cap |
|---|---|---|
| NAT gateway | Hourly, one per distinct enforced network policy (a policy of `{}`, allowed or denied hosts), plus data | At most 4 policies per deployment; `open` policies use none |
| AgentCore session time | Compute and memory while a session runs, the driver's and every runner's | Idle sessions end after 15 minutes; a session lives 8 hours at most |
| Bedrock tokens | Every model turn of every session | Per run $20, per UTC day $100, in total $500 (D-1); a deployment may lower them (`caps`), a tree too, never raise them; 50 tool calls per session; a gate waits 7 days at most |
| Everything else | Lambda, Step Functions, DynamoDB on demand, S3, SQS, logs | Small at training scale |

The monthly AWS budget (`budget.monthlyUsd`) emails `budget.email` at 80% and 100% of actual spend. It warns; it
does not stop anything. The cost caps above do stop runs.

## Before a deploy

- `npm run gf -- infra-plan --trees <dirs>` lists the runtimes, schedules, webhooks, secrets and models the trees
  need, and refuses what this deployment cannot give, in plain words (L-1, L-3, L-6 to L-8, L-13, L-14, L-16).
- `npm run synth -w @glass-factory/infra` builds the templates without AWS credentials, into `infra/cdk.out`.
- `DEVIATIONS.md` lists every limit and gap-fill above.

## Worker roles (`cloudProviders.aws.roleArn`)

A tree that declares `cloudProviders.aws.roleArn` gives each of its worker sessions that role's credentials (S-046):

- When a session opens on its runner, the runner calls `sts:AssumeRole` on the role, as its own execution role. The
  role session is named `gf-<session id>` and lasts one hour, the most a chained role session can (the runner's role
  is itself an assumed role). It is tagged `gf-tree`, `gf-run` and `gf-worker`, for the role's CloudTrail entries and
  for conditions in its policies.
- The credentials go to the session's own credentials file as the profile `gf-worker`, with mode 0600 (D-27). A tool
  acts as the role with `--profile gf-worker`; Claude Code's own Bedrock calls keep the runner's role. The values are
  never in the environment, an event or a log, and a tool that prints them has them redacted.
- Before each step, and when a paused session goes on, credentials that expire within 15 minutes are renewed and the
  file is replaced whole.
- A refusal fails the step with `role.assume-denied`, naming the role and the worker. Throttling and network errors
  are retried 3 times, then fail the step with `role.assume-failed`.

The runner roles may assume, and tag the session of, any role in any account that carries the tag
`glass-factory:worker-role=true`, and no other. The role's owner makes the role usable:

1. Tag the role `glass-factory:worker-role` = `true`.
2. Give it a trust policy that lets the deployment's runner roles assume it and tag the session. The runner roles are
   named by CloudFormation after the agents stack, so they start with `<prefix>-agents-`. Name the account in
   `Principal` and match the role names with `aws:PrincipalArn`. With the example account `111122223333` and the
   prefix `gf`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "AWS": "arn:aws:iam::111122223333:root" },
       "Action": ["sts:AssumeRole", "sts:TagSession"],
       "Condition": { "ArnLike": { "aws:PrincipalArn": "arn:aws:iam::111122223333:role/gf-agents-*" } }
     }]
   }
   ```

   For a role in another account, the `Principal` and the pattern name the deployment's account, not the role's.
3. Give the role the permissions the workers need, and no more. Under a deny-all network policy the runner reaches
   only the platform's endpoints (STS among them), so a tool can reach a service as the role only if the policy
   allows that service's host.

`cloudProviders.gcp` is refused, at `gf infra-plan` and at run start (L-3).
