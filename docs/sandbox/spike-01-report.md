# Sandbox spike 1: report (2026-12-11)

The owner ran this in the sandbox account, region us-east-1. Every resource it created was deleted afterwards, and the account's data-retention setting was left unchanged (`inherit`).

## Results

| Check | Result |
|---|---|
| Models through system profiles | Haiku 5.5, Sonnet 5.5 and Opus 5.5 work through their `global.` system profiles. Fable 5.2's profile exists and the account is authorized for it, but calls fail with `data retention mode 'default' is not available for this model`. Fable needs the account-wide, per-region `aws_review` retention mode, which keeps prompts and outputs inside AWS for up to 30 days for possible human review. It can only be set through the API (`aws bedrock put-account-data-retention`). The spike skipped it. |
| Application inference profiles | Haiku, Sonnet and Opus: created, and each called once successfully. |
| Claude Code on a profile ARN | Works. `total_cost_usd` is reported, and `modelUsage` is keyed by the profile ARN, with `canonicalModel`. `CLAUDE_CODE_EFFORT_LEVEL` is read (the prompt size changes), but whether effort was applied could not be seen in the JSON. |
| Gateway target on an application profile | Yes. A provider target (endpoint bedrock-runtime, outbound `GATEWAY_IAM_ROLE`) accepts the full profile ARN as a model. There is no friendly-name-to-ARN mapping: a call to `claude-sonnet-5-5` returns 404. Clients send the ARN, or `<target>/<ARN>`. |
| Calls through the gateway | `POST /inference/v1/messages` with the profile ARN as model, signed SigV4 for service `bedrock-agentcore`: 200. The Bedrock `invoke-model` path, called with `--endpoint-url <gw>/inference`: 200. Converse: 400, not supported. CloudWatch counted the invocations under the profile, so cost attribution holds. |
| Claude Code through the gateway | Works with `CLAUDE_CODE_USE_BEDROCK=1`, `ANTHROPIC_BEDROCK_BASE_URL=https://<gw-id>.gateway.bedrock-agentcore.<region>.amazonaws.com/inference` and `ANTHROPIC_MODEL=<profile ARN>`, with normal SigV4 signing. Cost is reported. Setting `ANTHROPIC_MODEL` to a short name makes Claude Code rewrite it to a `us.` system profile, which bypasses the application profile. `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` gets a 403, because IAM inbound auth needs signing. One call with no retry cap hung for more than 4 minutes, then ended in `ECONNRESET`. |
| CloudFormation | Supported: `AWS::BedrockAgentCore::GatewayTarget`, `TargetConfiguration.Inference`, one of `Connector{Source{ConnectorId}}` or `Provider{Endpoint, ModelMapping{ProviderPrefix{Strip, Separator}}, Operations[{Path, ProviderPath, Models[{Model}]}]}`. Outbound auth is set through `CredentialProviderConfigurations` (`GATEWAY_IAM_ROLE`). |
| Pricing | $0.005 per 1,000 gateway API invocations. There is no per-token gateway charge; Bedrock bills the tokens to the application profile. |
| Fallback | No fallback setting exists in the API, the CLI, CloudFormation or the docs. When several targets match a model, the gateway prefers the Bedrock target and otherwise picks one at random (connector) or round-robin (provider). To pin one, use `<target>/<model>`. |

## Surprises and how plan 4 handles them

- **A provider target's model list is not an allowlist.** A target listing one ARN still advertised the whole Bedrock catalog. **Handling:** the gateway role's IAM policy is the real limit, so it is scoped to our profile ARNs only.
- **The messages path needs a provider path.** `/v1/messages` on a bedrock-runtime provider target needs `providerPath=/anthropic/v1/messages`. Without it, a call returned HTTP 200 with an `UnknownOperationException` body. **Handling:** the target sets `providerPath`, and the harness treats such a body as an error.
- **Claude Code rewrites short model names.** **Handling:** set `ANTHROPIC_MODEL` and every `ANTHROPIC_DEFAULT_*_MODEL` to profile ARNs, in both routes.
- **Streams have no service limit on length or size.** **Handling:** add a token-limit policy on the inference target, and set a request timeout and retry cap in the harness env.
- **Claude Code's JSON reports per-model cost keyed by the profile ARN.** **Handling:** the harness meters from it in both routes.
