# 0018. Serve platform-funded Claude from Amazon Bedrock; retire the Claude Platform on AWS

Date: 2026-12-03

## Status

Accepted.
Supersedes [0004](0004-anthropic-claude-platform-migration.md) on where platform-funded Claude runs;
0004's reasons for the Anthropic Messages API (native `search_result` citations, prompt caching, thinking) still hold, and Bedrock keeps every one of them.
Amends [0014](0014-bedrock-models-alongside-claude.md): Claude now runs on the same Bedrock key as the non-Claude models.

## Context

Platform-funded Claude ran on the Claude Platform on AWS (0004).
We asked Anthropic for zero data retention (ZDR) on that workspace, and the request was not approved (issue #776).
Amazon Bedrock already served the platform's other models (0014) under a Bedrock API key, and AWS does not store or use the prompts and answers it serves.

Bedrock serves Claude through the Anthropic Messages API (InvokeModel with an Anthropic request body),
and the Anthropic SDK's `AnthropicBedrock` client accepts the Bedrock API key as a bearer token.
Measured on 2026-12-03 in us-east-2 and us-east-1, through `us.anthropic.claude-haiku-5-5`, `us.anthropic.claude-sonnet-5-5` and `us.anthropic.claude-opus-5-5`:
native citations from `search_result` blocks, 5-minute and 1-hour prompt caching (with cache reads reported), adaptive thinking with `output_config.effort`, each model's thinking-off type, tool use and streaming all work,
and the response reports the first-party model id, so cost tables and metrics need no change.
The `global.` inference profiles are denied by the account's service control policy, and a bare `anthropic.` id is refused for on-demand throughput, so the `us.` profiles are the ones to call.
Claude Fable 5.1 is refused ("data retention mode 'default' is not available for this model"); it is not offered.
Bedrock Mantle (`bedrock-mantle.<region>.api.aws/anthropic`) lists only older Claude models, so it was not used.

## Decision

A setting, `CLAUDE_BACKEND`, names where platform-funded Claude runs:

- `bedrock` (the default): `create_anthropic_llm`'s server mode returns `BedrockChatAnthropic`
  (or `CachingBedrockChatAnthropic`), a `ChatAnthropic` whose clients are `AnthropicBedrock` and `AsyncAnthropicBedrock` on `AWS_BEARER_TOKEN_BEDROCK` and `BEDROCK_REGION`,
  and which names the model by its `us.anthropic.` inference profile.
- `claude_platform_aws`: the retired Claude Platform on AWS path, unchanged and still selectable, but not used.
  Its `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_WORKSPACE_ID` are read only when it is selected.

Routing asks `Settings.serves_platform_claude` whether the platform can pay for Claude, instead of whether `ANTHROPIC_API_KEY` is set.
The request's provider stays `"anthropic"` (the Messages API), so native citations, images and caching behave as before.
A caller's own Anthropic key and a community's own key (`anthropic_api_key_env_var`) still go to `api.anthropic.com`.

## Consequences

- One AWS key now pays for every platform-funded model, and platform traffic no longer leaves AWS for an Anthropic-operated workspace.
- Model invocation logging, if turned on in the AWS account, stores the prompts and answers of every Bedrock caller there, Claude included, in that account's own CloudWatch Logs.
  It was turned on on 2026-10-06 (issue #578) for debugging; whether to keep it is a separate decision.
- A new Claude generation needs Bedrock to carry it under a `us.anthropic.` profile before it can be offered.
- The retired path is kept so the move can be undone by setting one variable, at the cost of code that is not exercised in production.
- A rollback to an image older than 0.8.23 (`deploy/auto-update.sh --rollback`) returns platform Claude to the Claude Platform on AWS path, using whatever `ANTHROPIC_*` values Infisical still holds; with none left, that image serves no platform Claude.
