# AI Providers

Shared inference uses **Vercel AI Gateway**. DeepSeek V4.1 Flash 1214 handles
Instant with reasoning off, Thinking with `xhigh` reasoning, structured work
and research. Kimi K3.1 Pro writes tasks at `high` effort. DeepSeek checks
readiness and assesses network intent.

Every Vercel inference request sets `providerOptions.gateway.zeroDataRetention`
to `true`. This applies to streaming, retries, search, exact model selections
and each Jobs embedding batch. Caller options cannot turn it off. Catalogue
and credit checks are metadata reads without inference payloads. Separate
services below have their own retention policies.

All shared requests require zero retention, including Docs and background
workers. Ambient cannot receive them. If the legacy backup switch and key
are both set, a blocked fallback returns `inference_zdr_fallback_forbidden`
with the original gateway error as its cause. Historical completions keep
their recorded provider.

## Models

| Workload | Model on Vercel AI Gateway |
| --- | --- |
| Instant (reasoning off), Team Context | `deepseek/deepseek-v4.1-flash-1214` |
| Thinking (`xhigh`), structured work, research, former GLM workers | `deepseek/deepseek-v4.1-flash-1214` |
| Task generation (personal and network) | `moonshotai/kimi-k3.1-pro`, `high` effort |
| Task readiness review | `deepseek/deepseek-v4.1-flash-1214` |
| Help, memory, short narration | `deepseek/deepseek-v4.1-flash-1214` |
| Evidence images | `moonshotai/kimi-k2.7-code` |

DeepSeek V4.1 Flash accepts text and images and produces text. It does not
generate images. Instant and Thinking keep it for image input; text-only models
switch to the vision model when images are present. Files are extracted locally with byte,
page, archive-entry, and expansion limits before inference.

## Shared Routing

`server/inference.js` owns dispatch, with policy, protocol, transport, text, and
usage helpers beside it. Team Context's `vercel-inference.js` wrapper
also dispatches through it. Several adapters retain legacy provider names.

Each request has a bounded attempt deadline covering headers and body reads.
A stream that produced no first byte is retried once. Invalid input, rejected
schemas, truncated output, and caller cancellation are returned as errors.
A configured key is not proof of successful authentication or available model
capacity.

## Gateway Credits And Task Generation

The gateway answers `402` when the team balance or a budget is exhausted
(2026-11-06 incident: every task request failed for ~6.5 hours). Task Node now:

- reports each task-generation credential's balance from `GET /v1/credits` in
  `/api/readiness` under `llm.gatewayCredits` (cached, bounded wait, never the
  key itself), with `lowBalance` and a `llm.warnings` entry below
  `TASKNODE_GATEWAY_CREDIT_LOW_BALANCE_USD` (default 25);
- shows users "task generation is temporarily unavailable" instead of the raw
  `inference_http_402`, which stays in `task_requests.last_error` and logs;
- parks 402-failed task requests and network generation jobs instead of failing
  them, stops sending task generation to the provider while the balance is $0,
  re-checks the balance on a backoff, and releases everything parked as soon as
  credits return. Requests that failed with a 402 within
  `TASKNODE_TASKGEN_CREDIT_REQUEUE_LOOKBACK_HOURS` (default 72) are re-queued
  once. Parked work fails after `TASKNODE_TASKGEN_CREDIT_WAIT_MAX_HOURS`
  (default 48);
- records each task-generation completion against the account it served as a
  zero-amount `taskgen_inference` billing ledger entry carrying provider, model,
  tokens and the gateway-reported cost. Users are not debited and the entries
  are omitted from the user billing ledger.

Fallback providers for task generation are a separate, unshipped proposal:
[taskgen-fallback-provider.md](../../proposals/taskgen-fallback-provider.md).

## Configuration

- `VERCEL_AI_GATEWAY_API_KEY`, or alias `AI_GATEWAY_API_KEY`, configures inference. `VERCEL_KIMI_API_KEY` and `VERCEL_ASTRA_API_KEY` are dedicated keys for those models.
- `VERCEL_AI_GATEWAY_BASE_URL` defaults to `https://ai-gateway.vercel.sh/v1`.
- `INFERENCE_CHAT_ENABLED=false` disables chat inference.
- Capability overrides: `INFERENCE_MODEL_INSTANT`, `INFERENCE_MODEL_FAST_TEXT`, `INFERENCE_MODEL_REASONING`, `INFERENCE_MODEL_STRUCTURED`, `INFERENCE_MODEL_RESEARCH`, and `INFERENCE_MODEL_VISION`.
- Task generation: `TASKNODE_TASKGEN_MODEL` and `TASKNODE_NETWORK_TASKGEN_MODEL` (default Kimi K3.1 Pro), `TASKNODE_TASKGEN_REASONING_EFFORT` and `TASKNODE_NETWORK_TASKGEN_REASONING_EFFORT`.
- `INFERENCE_AMBIENT_BACKUP_ENABLED=true` cannot override zero retention.

### Emergency Flash rollback

Set `INFERENCE_FLASH_EDITION=1017` and restart the app and all workers on
the same release. This single setting redirects Flash defaults, aliases and
explicit 1214 settings, including Stress Zero and Context Briefings. Both
editions support image input. Zero retention and historical cost records stay
intact. Unset the setting and restart all processes to restore 1214.

By default, the 1017 edition, unversioned V4.1 Flash, V4 Flash
(including 0731) and registered GLM 5.2 and 5.3 aliases resolve to 1214.
Completed runs keep their original provider, model and cost. Profile snapshot
lookups and task replay keys use the resolved model for new requests. Changing
the writer changes the replay key. Changing only the reviewer leaves it intact.
The shared structured-model override applies to reviews. Writer selection
uses the task-generation settings above.

## Search, Usage, And Persistence

Context Rewrite uses Vercel's server-executed search tools. Search counts and provider costs come from
provider metadata when reported; missing wholesale costs remain unknown.
The [Vercel model catalogue](https://ai-gateway.vercel.sh/v1/models) supplies live
pricing and capability information with a short cache and last-known-good data.
The December 22 catalogue lists a 1,048,576-token context and a 262,144-token
output limit for 1214. Individual features retain smaller output caps. Base
rates per million tokens are $0.25 input, $0.005 cached input and $1 output.
Board Manager uses the recorded edition's input and output rates for estimates
when provider cost is unavailable.

User chat tariffs remain separate from wholesale provider costs. This migration
does not change user tariffs. Existing provider/model history is retained;
new database defaults use Vercel. The shared completion carries actual provider
and model metadata, and Team Context stores per-member inference metadata.
Feature adapters must preserve actual provider/model metadata during fallback.
The obsolete Hive Task Manager adapter and accounting-harvester inference
path have been removed. NFT privacy retains its independent structured
reviewer and mechanical literal checks.

The shared inference modules use typed JSON/XML parsing and ordinary text
parsers. Regex is prohibited throughout LLM call paths by workspace policy.
`npm run inference-no-regex-check` covers direct inference callers and an
explicit helper inventory; it does not yet prove transitive JS, Rust or shell
call-path coverage. Passing that check must not be described as whole-system
compliance.

## Separate Services

Retrieval retains local `deterministic-bag-of-words-v1` embeddings at 1536
dimensions by default. Optional semantic embeddings use the gateway. External
research jobs, Campaign Tracker summaries through Corbanu, the board terminal
and its backup, and pinned DeepInfer governance replay use separate systems.

Profile NFT preparation and image review are pinned to `moonshotai/kimi-k3.1-pro` on Vercel with `providerOptions.gateway.zeroDataRetention=true`, using the account's existing ZDR setup. Ambient fallback is prohibited for this pipeline, even when Vercel is unavailable. Kimi reads bounded canonical task history and produces an independently reviewed anonymous Techno Mordor art spec. Only that anonymous spec reaches the isolated `gpt-image-2.5-sunburst` OpenAI Images renderer; raw history, evidence refs and account identity do not. `PROFILE_NFT_OPENAI_API_KEY` belongs only to the renderer. The separate OpenAI account's retention controls are independent of Vercel ZDR. See [Profile](../surfaces/profile.md#techno-mordor-art-and-privacy).

## Verification

Run `npm run inference-failover-smoke`, `npm run inference-no-regex-check`, and
`npm run provider-egress-check` for the shared boundary. Feature smoke tests
cover chat, attachment extraction, task evidence, Hive, profiles, and Team
Context persistence. Synthetic live calls require valid provider credentials;
fixture success alone does not prove production availability.
