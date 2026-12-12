# Sandbox spike 1: models, profiles and the model gateway

Run this once, on the machine that has access to the AWS sandbox account. It decides two things in plan 4:

- whether every logical model works through an application inference profile;
- whether Task 13 (the AgentCore Gateway route for model calls) is built.

It creates a few small resources, uses them for a handful of short model calls (well under one dollar), and deletes everything it created.

**How to run it:** open Claude Code on that machine, in any empty folder, with a logged-in AWS CLI profile for the sandbox account. Paste everything in the box below as one message.

---

```text
You are running a short, careful AWS spike in a sandbox account. Before any command that creates
something, show me the command and the region, and wait for my "go". Keep every resource you create
named with the prefix gf-spike- and delete all of them at the end, even if a step fails. Never print
secret values. Never name any company or employer in anything you write.

Context: we are building a runtime that runs Claude agents (Claude Code via the Claude Agent SDK) on
Amazon Bedrock AgentCore Runtime. All model calls must go through Bedrock application inference
profiles; there is no direct Anthropic API key. We want to know whether an AgentCore Gateway
inference target can sit in front of those profiles, as one place where every model call is seen.

Step 0. Run `aws sts get-caller-identity` and `aws configure get region`. Show me the account and
region and ask me to confirm this is the sandbox account. Stop if I say no.

Step 1. Model access. List the system-defined inference profiles for these models and note the
profile id you would copy from for each (prefer the global. profile, else us.):
  claude-haiku-5-5, claude-sonnet-5-5, claude-opus-5-5, claude-fable-5-2
  (A model's global system profile id is its Bedrock model id with a `global.` prefix; infra/deploy.config.example.json, marked example, shows them.)
Record any model that is missing or needs an access request or a data-retention setting
(Fable 5.2 may need one), and tell me exactly what to click if so.

Step 2. Application inference profiles. For each available model, create an application inference
profile named gf-spike-<model> that copies from the profile in step 1, with the tag
project=gf-spike. Then call each one once with `aws bedrock-runtime converse` and a one-line prompt
("Reply with the word ok."), and record: worked yes/no, the error if not, and the usage tokens.

Step 3. Claude Code on a profile ARN. Using the sonnet profile ARN, run Claude Code headless:
  CLAUDE_CODE_USE_BEDROCK=1 AWS_REGION=<region> ANTHROPIC_MODEL=<arn> \
  ANTHROPIC_DEFAULT_HAIKU_MODEL=<haiku arn> claude -p "Reply with the word ok." --output-format json
Record whether it worked, total_cost_usd and the usage it reports. Then repeat with
CLAUDE_CODE_EFFORT_LEVEL=low and with =high and record whether the output shows the effort level
was applied (for example different usage or a field in the JSON). Repeat once with the fable ARN.

Step 4. The gateway. Read the current AWS docs for Amazon Bedrock AgentCore Gateway inference
targets (the LLM inference / "/inference" endpoint, added in 2026). Then:
  a. Create a gateway gf-spike-gw with IAM (SigV4) inbound auth.
  b. Add a Bedrock inference target whose outbound auth is the gateway IAM role, and try to make it
     point at the sonnet APPLICATION inference profile ARN from step 2, with the model name
     claude-sonnet-5-5. Record whether a target can point at an application profile, or only at
     base models / system profiles, and how the model name mapping works.
  c. Call the gateway's Anthropic-messages path (/inference/v1/messages) or its Bedrock
     InvokeModel path with a one-line prompt, signed with SigV4. Record what worked.
  d. Try to point Claude Code at the gateway. Try, in this order, and record each result:
     - CLAUDE_CODE_USE_BEDROCK=1 with ANTHROPIC_BEDROCK_BASE_URL=<the gateway's Bedrock-style URL>
       and ANTHROPIC_MODEL=claude-sonnet-5-5 (or whatever model name the target expects);
     - the same with CLAUDE_CODE_SKIP_BEDROCK_AUTH=1 if signing is the problem;
     - ANTHROPIC_BASE_URL=<gateway>/inference with an auth token, only if the gateway can issue
       one without creating a user pool (skip this if it needs Cognito).
  e. Check whether CloudFormation supports inference targets: run
     `aws cloudformation describe-type --type RESOURCE --type-name AWS::BedrockAgentCore::GatewayTarget`
     and look in the schema for inference / LLM target properties. Record the property names.
  f. Look up how the gateway is priced for inference calls, and whether model fallback can be
     turned off or is off by default.

Step 5. Clean up: delete the gateway target, the gateway, any role you created, and every
gf-spike- application inference profile. List what you deleted and confirm nothing gf-spike-
remains.

Step 6. Write the report below, filled in, as your last message. Replace the account id with
<acct> and shorten ARNs to their last segment. I will paste it back to the build.

GF-SPIKE-1 REPORT
region:
models (step 1): haiku=<ok|missing|needs X>  sonnet=  opus=  fable=
profiles (step 2): haiku=<ok|error>  sonnet=  opus=  fable=
claude code on profile (step 3): works=<y/n>  cost_reported=<value or none>  effort_applied=<y/n/unclear>  fable=<y/n>
gateway target on app profile (4b): <yes|only base or system profiles|error: ...>
gateway call (4c): messages_path=<y/n>  invoke_path=<y/n>
claude code via gateway (4d): <which env form worked, or none, with the error>
cloudformation (4e): <supported: property names | not supported>
pricing and fallback (4f): <one line each>
cleanup (5): <all deleted | what remains>
anything surprising:
```
