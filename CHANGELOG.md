# Changelog

All notable changes to this package are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Milestone 1 groundwork for `@gtrabanco/pi-provider-core`: the package depends on the pinned core `1.11.0`, and the dormant `src/core-bridge.ts` module declares the qdiv0 profile (`activateProfile`) and maps the bundled `SNAPSHOT_MODELS` to the core's generated catalog entry shape through `setCatalogAdapter`, `setCatalogAccess` and `setCatalogMeta`. Nothing in the live request path imports the bridge yet; unmeasured qdiv0 gateway signals use explicit sentinels, never NaN's values.

## [0.35.0] - 2026-12-23

### Added

- Codemode integration: the 31 deferred qdiv0 tools now belong to Pi's `qdiv0` namespace (`{ name, description, instructions }`), while `qdiv0_read_document` and `qdiv0_web_search` keep no namespace. With Pi `codemode` active the plugin does not activate `tool_search` and makes no `setActiveTools` call; the `codemode` prompt section names the `qdiv0` namespace on one line and `api("qdiv0")` lists all 31 tool names. The check runs at `session_start` and again, idempotently, at `before_agent_start`, so turning codemode off mid-session restores today's `tool_search` (or direct) discovery. Older hosts keep registering every tool directly. See [docs/tool-exposure.md](docs/tool-exposure.md).
- Structured output: `qdiv0_web_search`, `qdiv0_gpus`, `qdiv0_models`, `qdiv0_balance`, `qdiv0_deployments`, `qdiv0_serving`, `qdiv0_spend` and `qdiv0_stats` declare an `outputSchema` and return matching `structuredContent`, so codemode scripts filter data without parsing text. Each carries every useful field of its text or `json: true` output, with one name per value and no credential or hidden field. `qdiv0_balance` returns `balance`, `accountId`, `credits` (`available`, `remaining`, `unit`, `allowance`, `reserved`, `consumed`, `periodEnd`), `resets`, `resetsTotal` and `resetsUnknown`; `null` means unknown, not zero. Sliced lists report `total` and `truncated`, and capped web search text yields matching `truncated` results. The web search schema adds a 118-byte codemode prompt note and a 194-byte `api()` type.

### Changed

- Every tool now marks a failed call with Pi's `isError: true` while keeping its text, so a codemode script rejects on HTTP and network errors, invalid arguments, timeouts, missing keys and declined, expired or impossible confirmations. Valid empty answers (no accounts found, no search results) and advisory warnings with a usable result (weak search provider, alpha-channel reference warning) stay non-errors. Doubtful cases: timeout/stopped waits and an ambiguous create or reset outcome are treated as errors; `qdiv0_spend` has no failure path.
- The final `codemode` tool result is no longer trimmed by the plugin's 16 KiB tool-result cap (Pi budgets scripts and saves the full text). Every other tool keeps the cap, including calls nested inside a script. See [docs/prompt-cache.md](docs/prompt-cache.md).
- HTTP 429 messages now read the provider's reason instead of assuming the plan limit: capacity responses (`429: {"message":"GPU selection or capacity is unavailable."}`, `video generation capacity exhausted`) say QDivZero has no capacity for this model right now and that it is not the plan limit; concurrency or simultaneous-request wording explains the per-account figures (Lite 2, Basic and Pro 5) without assuming the plan; any other 429 gets neutral text with the provider's reason. Chat errors keep `429` so Pi's automatic retry still applies; diagnostics separate `capacity_limit` from `concurrency_limit` and `rate_limit`; the video capacity error no longer suggests checking request fields. See [docs/models.md](docs/models.md) and [docs/failure-recovery.md](docs/failure-recovery.md).
- `qdiv0_balance` text names the unit of each figure (`qdiv0 balance: 12.5 (euro balance) (account acc_1)` and, separately, `AI credits (separate from the euro balance): … available · … remaining`) and says `Banked resets: unknown (the subscriptions lookup failed; this does not mean zero)` when the lookup fails.
- Banked resets when the provider omits the field: `GET /billing/subscriptions` omits `current.model_credit.banked_resets` when the account has none, so a missing field now means zero resets instead of an invalid payload. `qdiv0_balance` shows `Banked resets: 0` with no redeem hint and structured `resets: []`, `resetsTotal: 0`, `resetsUnknown: false`; `/qdiv0:balance use-reset` and `qdiv0_use_reset` answer `No banked resets available for this account; nothing was changed.` with no confirmation or POST; the 402 offer shows no modal and the automatic reset makes no redeem attempt and says once per failed request that 0 resets are left. The session still waits for AI credits (status `qdiv0: waiting for AI credits`) and resumes on its own when a new period starts or another session signals that credits are back. The out-of-credits message adds `AI credits renew on <period end>.` when the payload has `period_end` and there are no active resets. Unknown resets remain only for an HTTP or network error or a present but malformed `banked_resets` field. Resets keep working unchanged if the provider offers them again.
- Models included in the plan: a model the live credits list prices at 0 input and 0 output now counts 0 for cached input too, in Pi model cost, `/qdiv0:spend`, web search, document reading, `/qdiv0:stats` and the price list, which reads `included in the plan` (text and JSON `unit`). A `subscription:X` the list omits while `unlimited:X` is listed at 0 is included as well; when the read fails the bundled rates apply as before. Without live prices, a saved `0`/`0` counts as included for a model with a bundled rate, and `/qdiv0:stats` keeps the `usage.cost` recorded for usage that was charged before. Everything follows the provider; no plan, model or date is hardcoded. See [docs/models.md](docs/models.md) and [docs/local-stats.md](docs/local-stats.md).
- A session waiting for AI credits now resumes after a plan upgrade: a larger allowance with more available credits counts as credits coming back, even though spent credits do not drop.
- `package.json` and `package-lock.json` are bumped to 0.35.0.

## [0.34.0] - 2026-12-21

### Added

- Bundled offline snapshot completes the live chat catalog: adds `subscription:openai/gpt-6.3-astra` (1,050,000 context; 7,360 / 368 / 36,800 per million), `subscription:z.ai/glm-5.4`, `subscription:deepseek/deepseek-v4.1-flash-1214`, `subscription:qwen/qwen4-35-max-context` and `unlimited:qwen/qwen4-35b-cyber` with the live catalog values, adds the missing `context_length` 1,048,576 for `subscription:deepseek/deepseek-v4.1-flash` (no longer falls back to 131,072 offline) and aligns `deepseek-v4.1-flash-1017` to 1,048,576. Every snapshot row was re-checked against the live catalog through the plugin: `gpt-6.2-sol` (920 / 46 / 4,600) and `gpt-6.2-astra` (3,680 / 184 / 18,400) rates were corrected and `deepseek-v4.1-flash` gained the live `vision` capability. Stored catalogs from older versions are normalized on restore to the current `maxTokens` and `compat.maxTokensField: "max_tokens"`, so offline sessions behave the same. See [docs/models.md](docs/models.md).

### Fixed

- Output caps now reach the gateway: every qdiv0 chat request sends its cap as `max_tokens` instead of `max_completion_tokens`, which the gateway ignores. Mapped models declare `compat.maxTokensField: "max_tokens"` and the request sanitizer rewrites any stray `max_completion_tokens` to `max_tokens` (keeping `max_tokens` when both appear), so the plugin's declared caps actually apply. `subscription:openai/*` models now declare `maxTokens` 8192, the effective gateway default measured on `gpt-6.3-astra` before QDivZero's 2026-12-21 fix, so no user gets a larger effective cap than before; Qwen 4 models keep 65536 and every other model keeps 16384. `models.json` `modelOverrides[...].maxTokens` and per-request `maxTokens` overrides are respected. See [docs/models.md](docs/models.md).
- Oversized requests now trigger Pi compaction instead of a retried transient error: when the gateway answers a request estimated at 90% or more of the model's declared context window with the HTTP 503 HTML capacity page (`503 · Service unavailable | Valendra`), the provider rewrites it to the existing `context length exceeded` message Pi's `isContextOverflow` recognises and does not retry it (diagnostics record `termination context_overflow` and `recovery overflow_classified_no_retry`). The estimate mirrors pi-ai's content heuristic (3.5 characters per token for text, 4,800 chars per image or binary content part), so large base64 images and files no longer count as tokens. The threshold comes from measured probes: on a 1,048,576-token window a 300,026-token request succeeded while 1.06M and 1.25M-token bodies received the 503 page. A 503 HTML page on a normal-size request keeps the bounded transient retry. See [docs/failure-recovery.md](docs/failure-recovery.md).
- Cache warming now skips `subscription:openai/*` models (`stop` from the warming hook), so Pi's 1-token warm replay never sends `max_tokens: 1`: after QDivZero's 2026-12-21 billing fix those requests return HTTP 503 `Service unavailable` (billed 0) and would not warm the cache. Measured before QDivZero's 2026-12-21 fix, hitting `max_tokens` also billed the old hidden cut charge (`input × (input rate + output rate) + (max_tokens + 267) × output rate`). Normal requests and real-turn caching are unchanged. See [docs/prompt-cache.md](docs/prompt-cache.md).

### Changed

- `package.json` and `package-lock.json` are bumped to 0.34.0.

## [0.33.0] - 2026-12-21

### Added

- `/qdiv0:models` with no arguments now shows chat model prices instead of the raw catalog: only the chat models usable in Pi (`unlimited:` included/free and `subscription:` AI credits), cheapest first, each with display name (or the id when the API reports no name), full id, input, cached input and output price per 1M tokens, and the unit in the header. All rows are shown by default and `--limit` still works. Models hidden by the `/qdiv0:model-filter` file stay listed with a `hidden in /model` marker. A missing price shows as `unknown`, never `0`.
- `--public` (tool `public: true`) adds the `public:` euro-balance pay-per-use models in their own section with their own unit (`EUR per 1M tokens`), never mixed into the AI-credits column, with prices only when the serving catalog reports them.
- `--json` on the default view returns structured price rows (`id`, `name`, `lane`, `unit`, `input`, `cachedInput`, `output`, `hiddenInModelPicker`) plus data freshness (`source`, `fetchedAt`, `total`); optional query words filter rows by name or id (for example `/qdiv0:models deepseek 1214`).
- The default price view uses the chat account `tk_` key (the same source chat uses) and falls back to the last persisted Pi catalog (`models-store.json`) when the network fails, stating when it was fetched. The `--catalog` view is unchanged behind an explicit option.
- The `qdiv0_models` tool returns the same price rows, accepts `query` (for example `"deepseek 1214"`), `public`, `catalog`, `limit` and `json`, and its description names prices, costs, AI credits, per million tokens and chat models so Pi's `tool_search` finds it for `deepseek price` or `model cost`.
- `docs/models.md` documents the price view, lanes, unknown prices, hidden marker, JSON shape, offline fallback and key sources; README and `docs/tool-exposure.md` are updated.

### Changed

- **Behavior change:** `/qdiv0:models` and `qdiv0_models` used to print the raw `GET /v1/models` catalog (first 15 rows). That view is now available only with `--catalog` (tool `catalog: true`) and its text and `--json` output are unchanged. Scripts and users that want the raw catalog must pass `--catalog` / `catalog: true`.
- The `qdiv0_pricing` description, `/qdiv0:pricing` command description and its usage line state clearly that they show GPU deployment prices in €/hour, not chat prices, and point to `qdiv0_models` / `/qdiv0:models` for chat prices.
- `package.json` is bumped to 0.33.0.

## [0.32.0] - 2026-12-20

### Added

- Shared prompt-cache head across working directories: the sanitizer moves the `<cwd>` section verbatim from the leading system or developer message to the end of the first user message. Sessions with the same configuration in different directories now send a byte-identical system prompt and tool list and read the cached head; measured on Astra, the second fresh session in another directory went from 86.86 credits (full miss, `cacheRead` 0) to 4.73 credits (`cacheRead` 11,745 of 11,775 prompt tokens). See [docs/prompt-cache.md](docs/prompt-cache.md).
- Cache-safe cap on oversized new tool results while a qdiv0 model is active: Pi's `tool_result` hook caps the text of each new result at 16 KiB by default before it is persisted or sent, keeps the head for file/search results and the tail for shell/`codemode` results, preserves images and `structuredContent`, and never rewrites earlier turns, so cached prefixes keep hitting. `QDIV0_TOOL_RESULT_MAX_BYTES` overrides the limit (`512` or more) or turns it off (`0`, `off`, `false`, `disabled`); the truncation note states the cut and how to read the omitted part. Estimated ~5% Astra credit saving on the measured session mix (~25% on the synthetic stress session). See [docs/prompt-cache.md](docs/prompt-cache.md).

### Changed

- Shorter `qdiv0_read_document` and `qdiv0_web_search` descriptions, parameter descriptions, snippets and guidelines with every behavior rule kept: the direct qdiv0 tool surface drops from 8,102 to 6,310 bytes (−22.1%), measured on Astra as −363 input tokens on a cold request and −363 `cacheRead` tokens on a warm request. `test/tool-exposure.test.ts` pins the direct-surface budget. See [docs/tool-exposure.md](docs/tool-exposure.md).
- `package.json` and `package-lock.json` are bumped to 0.32.0.

## [0.31.0] - 2026-12-20

### Added

- `/qdiv0:stats [today|week|month|all] [model <substring>] [compare] [--project p_…] [--session s_…] [--agent <name>] [--json]` and the read-only `qdiv0_stats` tool report local qdiv0 usage aggregated across Pi sessions from session metadata. Default is local today; `week` covers the last seven local days, `month` the current local month and `all`/historical all recorded history; today/week/month include the previous adjacent period and comparison. Reports tokens, cache hit rate, estimated AI credits and cache savings baseline/amount/percent, rate reliability/source, failed requests, diagnostics and local scan counts per model and overall, with opaque project/session ids and attributable agent filters, and never exposes paths, transcripts, entry ids or response ids. No key, network or telemetry is used.
- `qdiv0_stats` accepts deterministic local natural-language `query` phrases (periods, model substrings, compare, opaque project/session and agent filters) without an external model or network, plus `json: true` / `--json` structured output. It registers deferred like the other infrequent qdiv0 tools and is discovered through Pi's `tool_search` (or direct fallback); the extension now exposes 33 qdiv0 tools (2 direct, 31 deferred).
- [docs/local-stats.md](docs/local-stats.md) documents the command, tool, query phrases, filters, report fields, estimates and rate reliability, privacy and limits; `docs/spend-control.md` and README cross-link it.

### Changed

- Local stats uses the currently available live, saved or bundled rates through the shared `priceTokenCounts` math in `src/spend.ts`; estimates are labelled local historical estimates, not billed charges or account balance. Missing rates, missing cache rates, partial pricing and zero-record periods are reported as unknown or partial, never as a known zero.
- `package.json` and `package-lock.json` are bumped to 0.31.0.

### Fixed

- Zero-record aggregation now keeps price reliability `unknown` instead of `reliable` (R4-001).
- Equal-token models are ordered by code point instead of locale-dependent collation, and records with non-finite timestamps are rejected during aggregation.
- The shared aggregator supports case-insensitive model substring filtering.

## [0.30.0] - 2026-12-20

### Added

- Automatic resets: when a qdiv0 request runs out of AI credits (HTTP 402 insufficient AI credits) and the new `autoReset` setting is on, the plugin redeems one banked reset by itself at the point where the reset modal appeared, then continues the interrupted task, with or without an interactive UI (print mode, RPC and subagents). It is off by default.
- `/qdiv0:auto-reset`: with no arguments a menu shows the state, the reserve and the banked reset count, and turns automatic resets on, changes the reserve or turns them off in one step. Typed forms `on <resets to keep>`, `off` and `keep <resets to keep>` work without a UI. The out-of-credits modal gains a third option, `Always reset automatically`.
- Turning automatic resets on always asks how many resets to keep in reserve and shows the current count; `Keep 0 — use as many as needed` is a first-class choice and the plugin sets no reserve of its own.
- Every automatic-reset notification states the resets used and left. When the reserve, a zero-spent period, a request larger than a full allowance or a safety guard stops it, the notification says why and the existing modal or hint is shown instead.
- Loop guards that never ration legitimate use: a 120-second cooldown after an automatic resume and at most 10 automatic resets per hour per session (`cooldownSeconds`, `maxPerHour`). The automatic redeem reuses the shared balance check, redeem signal and machine-wide lock from 0.29.0: only one Pi process redeems at a time, the redeem is skipped (and the task still resumes) when the read right before it shows spent credits dropped since the failure, and every other waiting session resumes without redeeming. After a redeem with an unknown outcome, no manual reset is offered for two minutes and the session keeps waiting for credits.
- `src/auto-reset.ts` (setting and policy), `src/auto-reset-command.ts` (menu, reserve question, command) and `test/auto-reset.test.ts`, which uses mocked gateway responses only.

### Changed

- The redeem path accepts an `auto` source that skips the confirmation dialog only when the caller passes the enabled `autoReset` consent; commands, the agent tool and the modal keep their confirmations. Its pre-redeem `guard` can now also block a redeem (reserve, zero-spent period, oversized request), not only skip it. No qdiv0 agent tool can turn automatic resets on.
- Saving the model filter now keeps the other keys of `qdiv0.json` (such as `autoReset`) instead of rewriting the file with only the filter lists, through the shared `src/qdiv0-config-file.ts`.
- `docs/credits-and-account.md` documents the consent rule, automatic resets, their guards and the setting; README and `docs/models.md` mention the setting and the command.
- `package.json` and `package-lock.json` are bumped to 0.30.0.

## [0.29.0] - 2026-12-20

### Fixed

- A banked reset restores credits for the whole account, but other Pi sessions on the same account stayed paused on their own reset modal until someone clicked it. Now, after a 402, a session re-reads the balance first and resumes without a modal when credits are already back. Otherwise it waits for credits whatever happens to the modal (open, `Not now`, dismissed, or no UI), shows `qdiv0: waiting for AI credits` in the footer, and resumes on its own when a reset lands in any Pi session (a local signal file, checked every second) or credits come back elsewhere (a balance re-read from 30 seconds, backing off to 5 minutes). An open modal is closed through Pi's dialog abort signal. Only a new turn or closing the session ends the wait; an aborted run never waits.
- `Use 1 reset` on a stale modal re-reads the balance right before redeeming and spends nothing when credits already rose; the redeem holds a machine-wide lock file so two sessions clicking at once spend one reset.
- A 402 within two minutes of a confirmed reset in the same session no longer leaves that session paused silently: the modal stays hidden, but the session resumes or waits like any other. A balance read cached before credits came back is discarded, so a request that keeps failing cannot resume in a loop.
- The wait loop cannot stall: every balance check, credential read included, settles within the lookup timeout, and a redeem signal whose balance check failed is retried after 5 seconds instead of being dropped until the next slow balance poll.

### Changed

- Every redeem that may have applied (confirmed or unknown outcome) from the modal, `/qdiv0:balance use-reset` or `qdiv0_use_reset` writes `qdiv0-reset-signal.json` in Pi's agent directory.
- `docs/credits-and-account.md` documents several Pi sessions on one account.
- `package.json` and `package-lock.json` are bumped to 0.29.0.

## [0.28.0] - 2026-12-20

### Added

- Chat failure recovery in the qdiv0 streaming path: silent stream termination (`finish_reason` missing), non-recoverable output-limit truncation, context-length overflow, reasoning-only responses with no final answer and empty successful responses now end in clear actionable errors instead of hangs, loops or deceptive empty successes. Recoverable `length` stops are left for Pi's one-shot compact-and-retry, and context-overflow guidance keeps the phrase Pi's own overflow detection recognizes. Existing concurrency (HTTP 429/409) and insufficient-credit (HTTP 402) messages stay unchanged.
- Bounded pre-stream recovery: one retry (two HTTP attempts total) for transient statuses 408, 500, 502, 503, 504 and 529 before any response stream starts, honoring `retry-after-ms` or `retry-after` (seconds or HTTP-date) up to a 30-second cap, with a bounded 500 ms default backoff and no retry when the requested wait exceeds the cap or once stream content began. Terminal failure wording avoids Pi's automatic retry patterns so retries are not multiplied, and tests assert Pi's retry classifier leaves those errors non-retryable.
- `/qdiv0:diagnostics [--json]` shows sanitized metadata for the last 20 chat attempts in memory: attempt number, HTTP status, exposed request id, response id, retry-after and waited delay, stream phase/termination, finish/stop reason and response shape/category. Unavailable values show as `unavailable` (JSON `null`). Credentials, private headers, prompts, tool payloads and response text are never stored; token-like values are redacted. The command needs no key and no network.

### Changed

- `src/provider.ts` wraps the pi-ai stream options with the recovery fetch and stream-event observer while preserving caller hooks, the payload sanitizer and the spend soft-budget gate; new recovery and diagnostics logic lives in `src/failure-recovery.ts`, and the extension registers `/qdiv0:diagnostics` alongside the merged spend, budget, image-edit and deferred-tool commands and tools.
- README, `docs/README.md` and the new `docs/failure-recovery.md` document the handled failure modes, observed Pi retry/compaction semantics, diagnostic fields, redaction and unverified gateway-shape limitations.
- `package.json` and `package-lock.json` are bumped to 0.28.0.

### Fixed

- Aborted chat results, including abort before the first token and results without `errorMessage`, keep `stopReason: "aborted"` and record aborted diagnostics instead of empty-response guidance.
- Recovery retries are tracked separately from pi-ai's configured retries: sequences such as 429, 429, 200 and 429, 503, 200 remain honored, while a response after the wrapper's own recovery retry or cap/body skip is marked non-retryable for pi-ai so that wrapper-owned response is never retried again.

## [0.27.0] - 2026-12-20

### Added

- `qdiv0_image_edit` and `/qdiv0:image-edit` edit a local reference photo through the documented `POST /v1/images/edits` multipart endpoint: required `model`, `prompt` and `image`; optional `mask`, `strength` (0–1), `size`, `seed`, `num_inference_steps` (1–200) and `guidance_scale` (0–20). `image` and `mask` are local `png`, `jpg`, `jpeg` or `webp` files (readable regular files up to a 50 MiB client cap) validated before any request with a warning and `Nothing was sent.` The response `b64_json` images are decoded and saved to `outputPath` or numbered files, reporting each path and byte size; no file is written on error. Auth, `X-Account-Id`, personal-key 401/403 messages, 402/balance billing hints naming the complementary serving variant, clear timeout errors and no-retry behavior match `qdiv0_image`.
- `qdiv0_image` and `qdiv0_image_edit` resolve short model aliases through `GET /v1/serving-endpoints` with the shared preference order (`subscription:`, unprefixed, `public:`, `unlimited:`); exact endpoint names and names containing `:` are used as-is, and ambiguous or unmatched aliases fail before any paid request listing the candidates. `qdiv0_image` keeps its JSON request body and defaults unchanged.
- Both image tools show in their result text the resolved serving name, the billing lane and, only when the serving catalog reports `public_image_price_tiers_eur` for that endpoint, the matching per-image price tier for the requested output area (`generation_per_image` or `editing_per_image`) and the total for the number of images, labelled as an estimate from the serving catalog. Missing tiers or sizes report that no price is reported and never block the call; `/qdiv0:serving` output and `--json` keep their shape.

### Changed

- The tool descriptions, prompt guidelines, `docs/media.md`, `docs/README.md` and the README tool and command tables document image editing, image model aliases and image price visibility.
- `package.json` and `package-lock.json` are bumped to 0.27.0.

## [0.26.0] - 2026-12-20

### Added

- `qdiv0_video` and `/qdiv0:video` accept the remaining documented video-jobs request fields and send them in the multipart body with their exact names: `seed` (integer >= 0), `width` and `height` (integers from 256 to 5760, provided together), `num_inference_steps` (integer from 1 to 200), `flow_shift` (number >= 0) and `audio_flow_shift` (number >= 0). Every new field is omitted when unset, so a call without new fields sends the same multipart fields in the same order as before. Command flags are `--seed`, `--width`, `--height`, `--num-inference-steps`, `--flow-shift` and `--audio-flow-shift`.
- `references` now also accepts local video files (`mp4`, `mov`, `webm`, `m4v` or `mkv`, each up to 50 MB) in addition to images (each up to 30 MB), and a new `audio_reference` field / `--audio-reference <path>` attaches a local `wav`, `mp3`, `m4a`, `ogg` or `flac` reference (up to 15 MB) as `audio_reference`. The documented limits are enforced locally before any request with `Nothing was sent.` warnings: `fl2va` up to 2 images; `ref2va` up to 9 images, 3 videos and 12 references in total; video references and `audio_reference` only with `ref2va`; `audio_reference` requires at least one image or video reference; references plus audio reference at most 64 MB.
- `qdiv0_video` with `action: "list"` (no `jobId`) and `/qdiv0:video --list` list the account's recent video jobs from `GET /video-jobs` (up to 100), printing each job's id, status, model when returned and created time, plus a hint to check one with `--job <id>`; empty lists and gateway errors are reported clearly. Existing `jobId` actions stay unchanged.
- `docs/video.md` documents the new fields, reference limits, listing example and `GET /video-jobs`; the tool description, prompt guidelines, usage text and README tables cover the new fields and `--list`.

### Changed

- `package.json` and `package-lock.json` are bumped to 0.26.0.

## [0.25.0] - 2026-12-20

### Added

- `/qdiv0:spend [--json]` and the `qdiv0_spend` tool show a local, in-memory spend view per turn/task and as a session total. The breakdown separates chat, auxiliary calls (`qdiv0_read_document`, `qdiv0_web_search`), media and deployments, and reports input, cached-input, output and reasoning tokens plus AI-credit and EUR totals separately. Costs come only from gateway-reported usage and official token prices (live credit catalog or bundled snapshot); free `unlimited:` models cost 0 and missing prices or unmeasured actions are marked `unpriced` instead of inventing an amount. Duplicate retries with the same request/response id are counted once, and failed or cancelled requests that report usage are counted once. No key, file or network request is needed, and no secret is stored.
- `/qdiv0:budget [<ai credits>|off]`, the `qdiv0_budget` tool and the `QDIV0_SOFT_BUDGET` environment variable configure an AI-credit soft budget for the session. Paid chat requests estimate cost from the request payload and official token prices in the provider payload hook before `fetch`; paid document/web-search model calls, billable subscription media actions and over-budget chat ask for confirmation with the known spend and estimate or an explicit unknown-cost note. Declining sends no paid request and leaves spend counters unchanged; free `unlimited:` usage is never blocked. Deployments keep their confirmation and show the known hourly price or price cap; euro-balance actions are not gated by the AI-credit budget and their spend rows stay unpriced rather than guessed.
- `docs/spend-control.md` documents the spend report, soft budget, confirmation paths and known pricing limitations; README, media, video, deployments, documents, web-search and credits docs describe spend tracking and budget behavior.

### Changed

- Tool exposure covers the two new spend-control tools too: `qdiv0_spend` and `qdiv0_budget` register as deferred like the other infrequent qdiv0 tools while `qdiv0_read_document` and `qdiv0_web_search` stay direct. The plugin now exposes 31 qdiv0 tools in total (2 direct, 29 deferred) with the same `tool_search` activation and direct fallback introduced in 0.24.0.
- Document and web-search usage records can carry a response id (`requestId`) so retries are not double counted in the spend view.
- `package.json` and `package-lock.json` are bumped to 0.25.0.

### Fixed

- `qdiv0_budget` tool changes now require `confirmed: true` and Pi's interactive confirmation dialog, so a model cannot silently enlarge or disable the soft budget; conflicting `limit` and `off: true` input is rejected without changing state, while the human-typed `/qdiv0:budget` command stays direct.
- Soft-budget gating now treats prior unpriced AI-credit usage conservatively: after an unknown-cost AI-credit action, later billable actions ask for confirmation again instead of relying only on the known priced total.

## [0.24.0] - 2026-12-20

### Added

- Smaller default tool surface: `src/tool-exposure.ts` applies Pi's documented `exposure` contract to the qdiv0 agent tools. Only `qdiv0_read_document` and `qdiv0_web_search` are declared to the model by default; the other 27 qdiv0 tools keep their names, parameters, results and confirmations but register with `exposure: "deferred"`.
- On `session_start` the plugin activates Pi's built-in `tool_search` tool (only when it is registered and declares `reachesTools`), so the agent can discover and load a deferred tool on demand. When `tool_search` is missing, excluded or cannot be activated, the plugin re-registers the deferred tools with `exposure: "direct"` at session start; hosts without Pi's discovery surface keep every tool direct, as before.
- New [docs/tool-exposure.md](docs/tool-exposure.md) page and README notes explain which tools are visible by default, how the others are discovered, the fallback behavior, and the deterministic before/after measurement: 29 active tools with 31,607 schema bytes and 8,731 prompt bytes become 2 active qdiv0 tools with 4,951 schema bytes and 3,151 prompt bytes (4.98x smaller with prompt metadata; 6.38x smaller for schemas alone; 4.59x with the active `tool_search` included).
- `test/tool-exposure.test.ts` covers registration exposure, active-set stability, discovery of every deferred tool through Pi's built-in `tool_search`, the direct fallback when discovery is missing or fails, legacy hosts without discovery hooks, and the measurement.

### Changed

- `package.json` is bumped to 0.24.0.

## [0.23.1] - 2026-12-18

### Fixed

- `/qdiv0:me`, `qdiv0_me`, `/qdiv0:accounts`, `qdiv0_accounts` and `/qdiv0:account-use` now work with a personal API key when the gateway rejects keys on the session-only `GET /v1/auth/me` and `GET /v1/accounts` routes. Identity and the current account come from the key-compatible `GET /v1/accounts/current` and `GET /v1/accounts/current/members` routes, shared with `/login qdiv0` in `src/account-current.ts`. A wrong or revoked key still reports the personal-key error when both routes reject it, and secrets stay redacted.
- `/qdiv0:accounts` shows the current account with a note that the full list needs the web when the full list is unavailable, and warns instead of reporting an empty `qdiv0 accounts: 0` success when no account can be found.

### Changed

- `/qdiv0:me` also shows the current account; `--json` returns `{ "user": …, "account": … }`. Limited `/qdiv0:accounts --json` returns `limited`, `source`, `note`, `current_account` and `memberships`.
- README and `docs/credits-and-account.md` document the API-key fallback for `/qdiv0:me`, `/qdiv0:accounts` and `/qdiv0:account-use`.
- `package.json` and `package-lock.json` are bumped to 0.23.1.

## [0.23.0] - 2026-12-18

### Added

- `/login qdiv0` now walks through a one-key sign-in. It opens the personal key page (`https://platform.qdiv0.com/en/settings/user/api-keys`) and shows the URL, then asks for one key. A personal key (`uk_…`) is checked immediately with `GET /v1/auth/me` (with a `GET /v1/accounts/current` fallback when that endpoint rejects API keys) and greets the user by email. When the user belongs to several accounts, login asks which account the models are billed to and selects it like `/qdiv0:account-use`. It then offers to create the models key (`tk_…`) with the suggested, editable description `Pi · <hostname without .local> · <YYYY-MM-DD>` through `POST /v1/api-keys` with `X-Account-Id`, stores it as the account key and never prints it. Declining stores only the personal key and says chat needs a models key. The login closes with a summary naming the user, the account and the created key.
- A pasted models key (`tk_…`) is detected by prefix and stored as the account key, with a plain explanation that commands and tools need the personal key. Any other value, a rejected key (401/403) or a network error shows a clear message and stores nothing.
- Existing users with both keys stored see their per-key status marks and can replace one key without losing the other; pasting a models key manually stays available as the advanced option. A created key whose secret is missing from the response, or whose save fails, is named in the message so it can be revoked in the QDivZero console under <https://platform.qdiv0.com/en/account/api-keys>.

### Changed

- The login flow lives in `src/login.ts`, reuses `src/http.ts`, and the shared in-memory active account moved to `src/active-account.ts` (still re-exported from `src/accounts.ts`). `src/provider.ts` login options accept `hostname`, `now` and `selectAccount` for tests.
- README onboarding, the `/login qdiv0` help and error text in the README and the new login section in `docs/credits-and-account.md` describe the one-key flow and the console URLs.
- `package.json` and `package-lock.json` are bumped to 0.23.0.

## [0.22.0] - 2026-12-18

### Added

- `qdiv0_video` and `/qdiv0:video` accept an optional local `audio` file (`wav`, `mp3`, `m4a`, `ogg` or `flac`) and combine it with the saved video using ffmpeg: `audioMode` `mix` (default) mixes the voice at 1.0 with the video's own audio at `videoAudioVolume` (0–1, default `0.35`); `replace` drops the native video audio. Both copy the video stream, encode AAC 192k stereo 48 kHz and use the shortest duration. The final file is saved beside the video (`<name>-with-audio.mp4`) or at `outputPath` and reported with path, byte size and duration. Audio path, format, mode and volume are validated before any request or ffmpeg call; a missing ffmpeg or an ffmpeg failure returns a clear error and leaves no partial combined file.
- `qdiv0_video`, `qdiv0_speech` and `qdiv0_transcribe` accept short model aliases: names containing `:` or exact serving endpoint names are used as-is; other names resolve through `GET /v1/serving-endpoints` by model/family suffix, preferring the `subscription:` endpoint (AI credits), then an unprefixed deployment, then `public:`. Ambiguous or unmatched aliases fail before any paid request and list the candidate names.
- `qdiv0_speech` with `list_voices: true` and `/qdiv0:speech --voices <model>` call `GET /v1/audio/voices?model=<resolved name>` and report voices and languages without generating audio.
- `qdiv0_speech` and `qdiv0_transcribe` accept `timeoutMs` / `--timeout-ms` (integer clamped to 5000–1800000, default 120000, validated before any request); the timeout error names the elapsed time.
- `docs/video.md` documents the audio fields, the ffmpeg requirement and the video with a voice-over recipe; `docs/media.md` documents model aliases, voice listing, timeouts and the pronunciation tip (`pi-qdiv0-provider` heard as "PD Video Provider").

### Changed

- `qdiv0_video`, `qdiv0_speech` and `qdiv0_transcribe` tool descriptions, prompt guidelines, usage text and README command rows cover audio mixing, aliases, voice listing and timeouts.
- `package.json` and `package-lock.json` are bumped to 0.22.0.

## [0.21.0] - 2026-12-18

### Added

- `/qdiv0:serving` and the `qdiv0_serving` tool now classify every serving endpoint as `chat`, `embedding`, `image`, `video`, `audio` or `other` from the API type fields (`workload_kind`, model `endpoint_type`) and, when absent, from the served model name or family; unknown endpoints stay `other` and are never guessed as `chat`. Media endpoints include their billing lane when the serving name does not already state it and point at the command and tool that use them (image → `/qdiv0:image` / `qdiv0_image`, video → `/qdiv0:video` / `qdiv0_video`, speech → `/qdiv0:speech` / `qdiv0_speech`, transcription → `/qdiv0:transcribe` / `qdiv0_transcribe`). `--json` keeps every raw endpoint field and adds `kind`, plus `media_kind`, `billing_lane`, `command` and `tool` for media endpoints. Media models are still not registered as selectable chat models in Pi.
- `qdiv0_image` agent tool and `/qdiv0:image` command generate images through QDivZero's `POST /v1/images/generations` JSON API (`model`, `prompt`, `n`, `size`, `quality`, `style`, `seed`, `width`, `height`, `num_inference_steps`, `guidance_scale`), decode the confirmed `data[].b64_json` payloads, save the files locally (`outputPath`, or numbered files when several images are returned) and report each saved path and byte size. Validation failures warn and send nothing; needs a personal `uk_` key and sends `X-Account-Id`; a failed request never claims success.
- `qdiv0_speech` agent tool and `/qdiv0:speech` command turn text into narration audio through QDivZero's `POST /v1/audio/speech` JSON API (`model`, `text` sent as `input`, `voice`, `language`, `instructions`, `response_format` default `mp3`, `speed`, `seed`), save the returned audio bytes and report path and byte size.
- `qdiv0_transcribe` agent tool and `/qdiv0:transcribe` command transcribe a local audio file through QDivZero's `POST /v1/audio/transcriptions` multipart API (`model`, `file`, `language`, `response_format` `json`/`verbose_json`/`diarized_json`, `timestamp_granularities`), print the transcript and optionally save it with `outputPath`.
- Media tools name the complementary billing variant when a balance or credits failure occurs and the serving catalog reports one (for example `public:h3-image` → `subscription:minimax/h3-image`), and fall back to pointing at `/qdiv0:balance` and `/qdiv0:credits`; they never retry or claim success.
- `docs/media.md` documents serving endpoint classification, media billing lanes and the image, speech and transcription tools with their confirmed API fields.

### Changed

- README documents that image, video, speech and transcription models are available through the plugin commands and tools even though Pi does not list them in the chat model picker.
- `package.json` and `package-lock.json` are bumped to 0.21.0.

## [0.20.0] - 2026-12-18

### Added

- `qdiv0_create` / `/qdiv0:create` now start a newly created deployment when the create response reports a state other than `starting` or `running` (for example `non_bootstrap` with `started_at: null`), keeping the single confirmation; a failed automatic start reports the exact `/qdiv0:start <id>` command.
- Video-generation models use a 3600 s default idle timeout on create unless `--idle-timeout` / `idle_timeout_seconds` is passed, shown in the confirmation summary and still configurable.
- `qdiv0_video` warns when a reference PNG has an alpha channel (transparent PNG), still submits it, and documents the flatten-onto-opaque workaround; a failed job whose error mentions balance or billing appends a hint naming the `subscription:` variant of the same model and that it uses AI credits, without retrying or resubmitting.
- `docs/video.md` documents that `public:` video models bill against the euro balance while `subscription:` models bill against AI credits, with the observed `Insufficient balance or video billing unavailable` error and the recommendation to use the subscription variant when the account has credits.

### Changed

- `qdiv0_models` and `/qdiv0:models` call `GET /v1/models` (OpenAI-style `data` payload, legacy `models` payload also accepted) instead of `/v1/models/fixed`, and include the `subscription:`/`unlimited:` model catalog details.
- `qdiv0_accounts`, `/qdiv0:accounts` and `/qdiv0:account-use` send the active account as `X-Account-Id`, matching the other personal-key tools.
- The ambiguous create message now says the outcome is unknown and a deployment may or may not exist, and tells the user to run `/qdiv0:deployments` to confirm before retrying; it never claims a deployment exists.
- An HTTP 400 `invalid GPU selection` from create adds a hint that the chosen GPU or price cap is not compatible with this model and to raise `max_price` or pick a compatible GPU id from `/qdiv0:gpus`.

### Fixed

- `qdiv0_create` / `/qdiv0:create` no longer leaves a new deployment in `non_bootstrap` for a separate manual start, and video jobs are less likely to be cut off by the 900 s default idle timeout.
- `qdiv0_models` / `/qdiv0:models` and `qdiv0_accounts` / `/qdiv0:accounts` no longer return 401 while other personal-key tools work: the models path and the accounts account header now match the working endpoints.

## [0.19.0] - 2026-12-18

### Added

- `qdiv0_video` agent tool and `/qdiv0:video` command generate video through QDivZero's video-jobs API. With `model` (a video serving name such as `h3-release-video` or `public:h3-lite`) and `prompt` the tool submits a multipart job with one fresh `Idempotency-Key` UUID per submit, waits for it, downloads the MP4 and reports its size and saved path (`outputPath`, or a temp folder when omitted). Options: `task` (`t2va` default, `fl2va`, `ref2va`), `duration` (integer 4–15, default 5), `aspect_ratio` (default `16:9`), `short_edge` (`480` or `768`, only valid with `adaptive`), `references` (local images attached in order as `input_reference`, each readable and at most 30 MB), `wait` (default true) and `timeoutMs` (default 600000, clamped 5000–1800000). For an existing job, `jobId` with `action` `status`, `cancel` or `download`. Validation failures warn and send nothing. A failed job reports its `error` and never claims success, and a wait timeout reports the still-running job id and how to check it later without cancelling or resubmitting. Needs a personal `uk_` key resolved through the shared helper and sends the active account as `X-Account-Id`.
- `docs/video.md` documents the video tool and command, the API fields and limits, task meanings, `short_edge` with `adaptive`, the transparent-PNG pitfall, observed timings and the idle-timeout note, serving-name model ids, listing them with `/qdiv0:serving` and `/qdiv0:deployments`, and per-second billing while a deployment is active.

### Changed

- README agent-tool and command tables, the documentation index, the `QDIV0_USER_API_KEY` row, troubleshooting rows and the tool description and prompt guidelines now cover `qdiv0_video`.

## [0.18.1] - 2026-12-18

### Changed

- The 402 insufficient-credits reset offer is now short and plain. The modal has at most three lines: `Out of AI credits — use a banked reset?`, `6 resets available · next expires Dec 20, 7:00 PM GMT-5` (singular for one, local time with zone, year only outside the current year) and, only when credits were spent, `Restores up to 7,234 spent credits.` (whole credits with thousands separators, up to two decimals only under 100). The period-end line, the `(what a reset restores)` parenthesis and the "cannot tell whether one would cover it" paragraph are gone. `/qdiv0:balance use-reset` and `qdiv0_use_reset` use the same short confirmation titled `Use 1 banked reset?` with the warning `Nothing was spent this period; a reset would be wasted.` when consumed credits are zero; all safeguards and when a redeem is allowed are unchanged.
- When the interactive modal will be shown, the 402 error text keeps the gateway message unchanged. Without an interactive UI and with at least one active reset, the error adds one line: `You have 6 banked resets (next expires Dec 20, 7:00 PM GMT-5). Run /qdiv0:balance use-reset to restore spent credits.` When credits consumed are zero, no modal appears and the error adds `A reset would not help: no credits were spent this period.`

### Fixed

- One failed 402 request now performs at most one reset lookup: the error rewrite and the modal share a short (30 s) lookup cache instead of sending two independent `GET /billing/subscriptions` with stacked waits.
- README and `docs/credits-and-account.md` no longer say the 402 hint is appended with zero resets or a failed lookup, and the provider's stream rewrite comment now names insufficient-credits errors too.

## [0.18.0] - 2026-12-18

### Added

- Chat requests on `qdiv0` models that fail with HTTP 402 "insufficient AI Credits" now tell you about your banked resets. With an interactive Pi session and at least one active reset, one modal shown after the run settles asks `Insufficient AI credits — use a banked reset now?` and shows the active reset count, the nearest expiry in local time with zone, the credits consumed this period (what a reset can restore), the period end, and an honest line when a reset will not help (consumed is 0) or cannot tell (required amount not exposed). Choosing `Use 1 reset` runs the existing redeem flow immediately with all its safeguards and no second dialog; a redeem confirmed by the post-redeem re-read resumes the interrupted task with an English message, while an ambiguous or failed redeem never resumes. `Not now` stays silent until the next turn and no offer repeats on retries within one minute; new signals are ignored for two minutes after a confirmed reset.
- Without an interactive UI, with zero active resets, or when the optional reset lookup fails or times out (about 3 seconds, personal `uk_` key only, never blocking the error), the 402 error text keeps the gateway message and adds the reset count, nearest expiry, the honesty line and `Run /qdiv0:balance use-reset to restore spent credits, or pick an included unlimited: model.` Other 402 reasons (such as insufficient euro balance) and other errors stay unchanged. `/qdiv0:balance use-reset` and the `qdiv0_use_reset` tool keep their current confirmation. The hook pattern (`after_provider_response`, `agent_end`, `turn_start`, `agent_settled`) mirrors `cristian055/pi-zai-reset`; the exact 402 body beyond the message is unverified.

### Documentation

- The README now opens with what the plugin gives you and a copy-paste quick start, then covers models, commands, plans and costs, configuration, troubleshooting and the offline fallback. Detailed reference material moved to `docs/`: documents, web search, deployments, credits and account, models, prompt cache and migration from `qdivzero-cli`.

## [0.17.1] - 2026-12-18

### Fixed

- Balance text, balance JSON, the redeem hint, confirmation and the post-redeem report now count only active banked resets (remaining greater than 0 and expiry strictly in the future). Expired entries are listed separately as expired and are never counted as usable; with only expired entries the balance shows `Banked resets: 0` and `use-reset` refuses without sending anything.
- An ambiguous redeem outcome (timeout, network error or HTTP 5xx) now compares the active reset count before and after and reports only what is known: unchanged, decreased by exactly one (consistent with this request being applied, not proof; check the QDivZero console to confirm), or changed in a way that cannot be attributed to this request. It never claims success or failure and never retries automatically.
- The redeem flow now takes a fresh clock sample right after confirmation, refuses without sending the request when the resets expired while confirming, and computes "expires in" text at display time.
- The balance docs and the 0.17.0 changelog entry no longer claim that a `tk_`-only setup preserves balance output while the subscriptions read fails: balance needs a personal `uk_` key, and with it a failed extra subscriptions read (404, network error or unexpected shape) leaves the existing balance output unchanged and omits the reset lines.

## [0.17.0] - 2026-12-18

### Added

- `/qdiv0:balance` and the `qdiv0_balance` tool now also read `GET /v1/billing/subscriptions` and show banked resets (remaining, local expiry with time zone, "expires in …") plus credits consumed this period and the period end. When resets exist, the default call adds one hint line for `/qdiv0:balance use-reset`. With a personal `uk_` key, if the extra read fails (404, network error or unexpected shape), the existing balance output is unchanged and the reset lines are omitted. `--json` adds `banked_resets`, `credits_consumed`, `period_end`, `allowance`, `available`, `reserved` and `unit` under the existing redaction and 8000-character cap.
- `/qdiv0:balance use-reset` (tool `qdiv0_use_reset` with `confirmed: true`) redeems one banked reset after an explicit confirmation that shows the fresh reset count, nearest expiry, credits consumed this period, period end and the full-allowance warning when consumed is zero. It never sends the redeem request with zero resets or without confirmation, sends the active account as `X-Account-Id` and one fresh UUID `Idempotency-Key` per user action, maps 409 to "No banked resets available", maps 401/403 to a message pointing to the `Use 1 reset` console button, re-reads `/billing/subscriptions` and `/billing/balance` on success, and re-reads and reports without retrying on an ambiguous outcome.
- Tool descriptions and prompt guidelines tell agents never to redeem a reset unless the user explicitly asks and confirms. `/v1/billing/subscriptions` and its redeem endpoint are not in the public API reference and could change; real-key redeem is unverified until the owner runs it.

## [0.16.5] - 2026-12-18

### Fixed

- Closing a stream early now closes the underlying request and keeps the in-flight request count until the request really ends. The wrapped stream forwards `return()` and `throw()` to the underlying iterator, so an aborted or abandoned stream never lets cache warming take its slot, and repeated closes never count down below zero. If acquiring the underlying iterator fails, the slot is released at once, and a rejected forwarded `throw()` closes the underlying iterator before rethrowing.
- The concurrency error detector now also recognizes "concurrency" and plural "rate limits", together with other close variants, so a non-429 error such as `409: concurrency limit exceeded` gets the plain-language Unlimited Lite explanation. Unrelated errors stay unchanged.
- Web search keeps the baseline retry for transient HTTP 5xx responses before applying the concurrency message. A 500 or 503 whose body mentions a rate limit or too many requests is retried once as before; the concurrency message appears only after the retries are exhausted, while HTTP 429 still gets it immediately.

## [0.16.4] - 2026-12-18

### Added

- Plain-language error for qdiv0's simultaneous-request limit (Unlimited Lite: 2): HTTP 429 and concurrency-style errors now say the plan allows only a limited number of simultaneous requests, that another request (a subagent or a background task) may be using the slot, and to wait for it or retry. Other errors are unchanged. Cache warming stops while another qdiv0 request from this process is in flight, so a warm replay never takes a slot a real request needs. The exact gateway response shape for the limit is unverified.

### Changed

- `unlimited:fusion` is now displayed as `Fusion (paid specialists cost AI Credits)`. The README Fusion section explains that paid specialists consume AI Credits at their own rates, and to ask Fusion to use included models only to avoid that.
- `unlimited:qwen/qwen-3.8-27b` stays registered as an alias served by Qwen 4 35B-A3B and is labelled `Qwen 3.8 27B (alias of Qwen4 35B-A3B)`.

## [0.16.3] - 2026-12-17

### Changed

- `qdiv0_read_document` without a `prompt` (or with a blank one) no longer asks the model to summarize. It sends an exact-reading instruction and returns a structural map: sheets or pages, column headers and row counts where visible, with the first rows of each sheet or page quoted verbatim, never rounded or paraphrased. The backlog B4 spike measured 0 of 5 exact cell values with the old summary default. A caller that wants a summary asks for one in `prompt`; a caller's `prompt` is still sent unchanged and the answer is returned unchanged.
- The tool description, the `prompt` parameter description, the prompt guidelines and the README now tell agents to pass their exact question and describe the no-prompt structural map.

### Fixed

- When the gateway reports that a document does not fit the model's context window (`context_length_exceeded`, as a top-level or nested `code`, or a context-window message), `qdiv0_read_document` now says the document does not fit, suggests splitting the file or asking a narrower question, and names the paid 1M-context model `subscription:z.ai/glm-5.3-flash` with its AI-credit cost, instead of the generic HTTP 400 message.

## [0.16.2] - 2026-12-17

### Added

- The Qwen 4 LoRA harness variants `unlimited:qwen/qwen4-35b-pi` (`Qwen4 35B-A3B Pi`), `unlimited:qwen/qwen4-35b-hermes` (`Qwen4 35B-A3B Hermes`) and `unlimited:qwen/qwen4-35b-opencode` (`Qwen4 35B-A3B OpenCode`) are included in the bundled snapshot with `context_length: 262144` and the `completion`, `tools` and `vision` capabilities. `unlimited:qwen/qwen4-35b-cyber` stays live-only until it has a name in the credits list.
- `unlimited:` models now expose the `xhigh` thinking level: Pi `xhigh` maps to provider `reasoning_effort` `xhigh`. The accepted values are `none`, `low`, `medium`, `high` and `xhigh`; `minimal` and `max` remain rejected.
- Qwen 4 family models (`unlimited:qwen/qwen4-35b` and every `unlimited:qwen/qwen4-35b-*` variant) now use an output cap (`maxTokens`) of 65536; every other model keeps 16384.

## [0.16.1] - 2026-12-16

### Fixed

- Models from the live qdiv0 catalog are now saved and listed at session start, so a default model missing from the bundled snapshot is found. The saved catalog is unfiltered; the `qdiv0.json` model filter is still applied whenever the list is exposed.

## [0.16.0] - 2026-12-17

### Added

- `/qdiv0:model-filter` with no arguments in an interactive Pi session opens a menu. It lists the qdiv0 models (the bundled snapshot, the live catalog models Pi already knows, and every id in `hiddenModels`) with their state, such as `[visible] deepseek-ai/DeepSeek-V4-Flash` or `[hidden] moonshotai/Kimi-K2`. Picking a model hides or shows that exact id and saves `qdiv0.json` at once; `Show all models` clears both lists; `Done` closes the menu and shows the effective state. A model hidden by a wildcard pattern or left out by `visibleModels` is labelled with that filter and is not changed by a pick. An invalid filter file is reported and the menu does not open.

### Changed

- The `/qdiv0:model-filter` status text now ends with a line that lists the subcommands. Subcommands, and the status text in non-interactive runs, work as before.

## [0.15.0] - 2026-12-16

### Added

- A per-user model filter: `visibleModels` and `hiddenModels` in `qdiv0.json` inside Pi's agent directory choose which qdiv0 models Pi lists. Entries are exact ids or `*` wildcard patterns, matched without case; hidden entries always win, and a non-empty visible list keeps only the models it matches. The filter applies to the bundled snapshot, to the live catalog refresh and to the legacy fallback registration, and is read again each time, so a change applies the next time the model picker opens or after `/reload`. A missing, unreadable or invalid file lists every model as before.
- `/qdiv0:model-filter` shows the filter, and `hide`, `show`, `only` and `all` (or `clear`) edit it. `/qdiv0:models` still shows the raw API catalog.

## [0.14.0] - 2026-12-15

### Added

- The plugin registers Pi's `cache_warming_decision` hook and answers `warm` for qdiv0 models only, so Pi keeps their prompt cache warm during idle breaks even when its own economics check would skip it (free `unlimited:` models cost 0, and cheap paid models rarely reach Pi's 0.05 expected-saving threshold). Other providers keep Pi's decision. Pi's own limits still apply: replays stop 30 minutes after the last real request while idle and 60 minutes into an active run, and `cacheWarming: "off"` disables warming entirely. A replay costs one cache read of the prompt plus one output token (0 credits on free models).

### Changed

- Every qdiv0 model, including the free `unlimited:` models and paid models without a cached-input price, now declares a short prompt cache lifetime of 540 seconds (9 minutes) instead of 1800 seconds only on models with a cached-input price. Real sessions show the gateway drops a cached prefix after about 10 minutes idle, so the old 30-minute value scheduled Pi's first warm replay at 27 minutes, long after the entry was gone; Pi now replays at about 8 minutes idle. The long tier stays undeclared.

### Documentation

- The README prompt-cache section explains the 9-minute lifetime and the measured eviction data, the warming override and its cost, how to turn warming off, and the open questions (exact gateway lifetime, whether a 1-token replay resets it, replica affinity). It no longer says the free `unlimited:` models do not cache: they now report cache reads.

### Notes

- This version is not published to npm yet; publishing waits until the version is solid and stable (owner decision).

## [0.13.1] - 2026-12-15

### Changed

- `qdiv0_read_document` now steers agents to itself. Its tool description, prompt snippet and prompt guidelines say that for local PDF, DOCX, PPTX, XLSX (including multi-sheet workbooks) and CSV this tool is the first choice: do not shell out to python, pdftotext, openpyxl, libreoffice or a parsing script while the tool is available, and when a call fails, call it again first (one file per call, a higher `timeoutMs`, a narrower prompt) and say why before falling back to another tool.
- Every failure the model can act on now names `qdiv0_read_document` as what to retry and tells the model not to switch to another tool without explaining why: timeouts, every HTTP error (400, 401, 403, 413, 429, 5xx and other statuses), missing, unreadable, directory or empty files, invalid or empty responses, network errors, too many files and the 50 MiB total size limit. Request behaviour is unchanged: same endpoint, request body, limits, timeout math and file handling.

### Documentation

- The README document section tells readers (and models reading it) to use `qdiv0_read_document` rather than local scripts, and explains the retry-first rule in plain words.

## [0.13.0] - 2026-12-15

### Added

- `qdiv0_web_search` now guards the raw-results lane against weak providers. When every raw result is tagged with the weak provider (`searxng`), or the returned text shares no meaningful query term (a query word of 3 characters or more, matched as a whole word after ignoring case and accents), the output is treated as suspect and is never returned silently: the raw lane is retried once with the same parameters, then the tool falls back to the inference path, and only if that also fails is the suspect raw output returned with an explicit warning naming the weak provider and saying the results may be unrelated.
- Every successful `qdiv0_web_search` result begins with one short header line naming the route and the provider, for example `Route: raw (tavily)` or `Route: model (unlimited:qwen/qwen4-35b)`; raw output without provider tags yields `Route: raw`. When the route changed because the raw lane failed or was suspect, the line says why in a few words, for example `Route: model (unlimited:qwen/qwen4-35b) — raw lane: weak provider (searxng)`. Validation warnings and error results keep their own text and carry no Route line.

### Changed

- `timeoutMs` (then `QDIV0_WEB_SEARCH_TIMEOUT_MS`, then the 90 s default) is now one total time budget for the whole `qdiv0_web_search` call: raw attempts and inference retries share a single deadline, and when it passes the tool returns the existing timeout error without starting another request. Before, a search could take up to three times its timeout across lanes.
- The 12,000-character output cap now applies to the whole returned text, Route header line included, and is shaped per result: every returned result keeps its numbered entry, title and `URL:` line, only its snippet is cut, and a visible truncation note says so. With `topn` results, no URL is lost to truncation unless the result count itself cannot fit; the note then says how many results were shown of how many.
- `qdiv0_web_search` tool description, prompt snippet and prompt guidelines now mention the weak-provider guard and the total time budget in plain words.

### Documentation

- The README web-search section documents the route header, the weak-provider guard, the total time budget (including every retry), the per-result output shaping, `topn` `1`–`10`, `language` passed through, and the current limits: a single page only (no cursor pagination yet), no `site:`, date or domain filters, and service-side provider selection (results may come from a weak provider, handled by the guard).

### Notes

- This version is not published to npm yet; publishing waits until the version is solid and stable (owner decision).

## [0.12.0] - 2026-12-15

### Added

- `qdiv0_web_search` now uses a fast raw-results lane through the personal `uk_` key when available (`POST /v1/tools/web_search/try`), returning numbered results with URLs without model inference. When there is no personal key, or the raw call fails for any reason (auth, non-200, timeout, network error, empty output, or `No search results found`), it transparently falls back to `/v1/responses` with the free `unlimited:qwen/qwen4-35b` model (0 AI credits).
- `qdiv0_web_search` accepts optional `language` (non-empty string), `topn` (integer `1`–`10`) for the raw lane, and `timeoutMs` (integer `1000`–`1800000` ms). Invalid values return a warning and make no request.
- `qdiv0_web_search` reports token usage defensively through `pi.appendUsage` when present, matching `qdiv0_read_document`, with 0 cost for free models.

### Changed

- `qdiv0_web_search` inference path now retries one transient failure (timeout, network error, HTTP 5xx, or HTTP 429, honoring `Retry-After` when it is 30 seconds or less), warns explicitly when the service answers `No search results found`, caps returned text at 12,000 characters with a visible truncation notice, and resolves the timeout as explicit `timeoutMs` > `QDIV0_WEB_SEARCH_TIMEOUT_MS` (clamped to `1000`–`1800000`) > `90000` ms default.
- `qdiv0_web_search` tool description, prompt snippet and prompt guidelines now identify it as the default web search, explain the fast raw-results lane with URLs and the free-model fallback, and mention the timeout, `language` and `topn` options.
- The `tools` list is sent sorted by tool name, so the same tools always reach the gateway in the same order. Before, the order followed extension loading and MCP connection timing, and a restart or `/resume` could miss the whole cached prefix.

### Documentation

- The README explains when Pi actually warms the qdiv0 cache (0.05-credit threshold, no idle warming for models whose cached price is 20% of input), why `PI_CACHE_RETENTION=long` disables warming for qdiv0 models, and that the free `unlimited:` models do not cache.
- The README web-search section documents the default tool, the personal-key raw-results lane and transparent fallback, `language`/`topn`/`timeoutMs`, `QDIV0_WEB_SEARCH_TIMEOUT_MS` and its precedence and bounds, the single retry behavior, the no-results warning, truncation, and usage reporting.

## [0.11.0] - 2026-12-14

### Added

- `qdiv0_read_document` now derives its default timeout from the request when neither `timeoutMs` nor `QDIV0_DOCUMENT_TIMEOUT_MS` is set: `clamp(120000 + 30000 * max(0, files - 1) + floor(300000 * bytes / 1048576), 120000, 1800000)` milliseconds. A single small file keeps the 120 s base, each additional file adds 30 s and each MiB of decoded input adds 300 s, capped at 30 minutes, so the two 0.75 MiB multi-sheet workbooks from issue #18 get 375 s instead of timing out at 120 s. Precedence is unchanged: explicit `timeoutMs` > `QDIV0_DOCUMENT_TIMEOUT_MS` > automatic (#18).

### Changed

- `qdiv0_read_document` tool description, `timeoutMs` parameter description and `promptGuidelines` now explain that the default timeout is automatic, that several small files can be sent together, and that heavy multi-sheet workbooks (a ~20-sheet workbook measured 2–4 minutes) should be sent one file per call with a raised timeout.
- `qdiv0_read_document` timeout errors now state whether the limit was automatic or explicit together with the value used, and suggest sending one file at a time (especially heavy multi-sheet workbooks), narrowing the request, or raising the limit, while keeping the seconds, file count, MiB and exact byte size (#18).
- The README documents the automatic timeout formula with a worked example, the unchanged precedence, the measured guidance for multi-sheet workbooks, and the new timeout error advice (#18).

## [0.10.1] - 2026-12-14

### Added

- `qdiv0_read_document` timeout is now configurable via the optional `timeoutMs` parameter (integer, `1000`–`1800000` ms) and the `QDIV0_DOCUMENT_TIMEOUT_MS` environment variable, with precedence `timeoutMs` > `QDIV0_DOCUMENT_TIMEOUT_MS` > `120000` ms (120 s) default. Out-of-range numbers clamp to the bounds and invalid values fall back deterministically so the timeout is never disabled.

### Fixed

- `qdiv0_read_document` timeout errors now report the effective limit in seconds, the number of files sent, and the total MiB and exact byte size, with actionable next steps (narrow the request first, or raise the limit).
- `qdiv0_read_document` now gives an actionable HTTP 400 error message when dense input exceeds what the model can process, distinct from HTTP 401/403 authentication rejections.
- Fixed three edge-case defects in `qdiv0_read_document`: non-finite `stat` sizes now report that the size could not be determined instead of claiming 0 bytes, the 50 MiB limit message reports exact bytes instead of contradicting itself at 50 MiB + 1 byte (`50.00 MiB`), and HTTP error details now scrub the API key before truncating at 200 characters so a key straddling position 200 cannot leak a prefix.

## [0.10.0] - 2026-12-13

### Added

- Models with a cached-input price declare a 30-minute prompt cache lifetime, so Pi keeps the qdiv0 prompt cache warm between turns. The 1-hour tier stays undeclared until the gateway's long retention is confirmed.

### Changed

- The request body is now identical every time the same conversation is sent: fields that could differ between sends (`store`, `reasoning_details`, unknown content parts, an empty `tools` list) are removed, and empty tool-call ids get a fixed id built from their position. The gateway prefix cache can now hit on every replay.
- The model name comes from the bundled snapshot, so a catalog refresh no longer renames the model inside the system prompt and drops the cache mid-session.

### Fixed

- The provider failed to start against current pi-ai versions (1.8.0 and 1.10.0), which do not export the completions api from the package root. It now also finds the api where those versions export it.

## [0.9.0] - 2026-12-13

### Added

- Mid-session system notes are sent as marked user messages (`[System note]`) instead of system messages, so the qdiv0 prompt cache survives the turn that adds a note. The leading system prompt is untouched, the transcript order is preserved, and tool changes stay on their content-free system message. Applied to every qdiv0 model, because the gateway itself moves mid-conversation system messages to the start for at least some models (the Qwen family, per the gateway owner, 2026-12-13), and a user message never depends on where the gateway places a system message.

## [0.7.0] - 2026-12-12

### Added

- `qdiv0_read_document` agent tool for reading and analyzing local documents (PDF, DOCX, PPTX, XLSX, CSV, and other supported formats) via `POST /v1/responses` with `store: false`, defaulting to `unlimited:qwen/qwen4-35b` (0 AI credits).
- Client-side validation for 1–10 files, 50 MiB total decoded size limit, empty/missing/directory/unreadable file checks, and Pi 1.10.0 `promptSnippet` / `promptGuidelines` metadata plus defensive `pi.appendUsage` reporting.
- `qdiv0_web_search` agent tool backed by `POST /v1/responses` (`tools: [{ type: "web_search" }]`, `store: false`), defaulting to the 0-credit `unlimited:qwen/qwen4-35b` model with optional `model` override.
- Pi 1.10.0 tool metadata on `qdiv0_web_search` (`executionMode: "sequential"`), key resolution matching chat and `/qdiv0:credits` (works with both `tk_` and `uk_` keys), and clean handling of timeouts, aborts, HTTP 429 `Retry-After`, auth/server errors, and secret redaction.

## [0.6.0] - 2026-12-12

### Added

- `subscription:openai/gpt-6.2-sol`, `subscription:openai/gpt-6.2-astra` and `subscription:thinkingmachines/inkling-2-small` in the bundled offline snapshot, with their AI-credit prices.
- Pi 1.10.0 `label` and `rank` metadata on every mapped model: `unlimited:` models are labeled `unlimited` with rank `0` and `subscription:` models are labeled `subscription` with rank `1`, so `/model`, `/scoped-models`, `--list-models` and a fuzzy `--model` match put the 0-credit models first among similar matches.

### Changed

- The bundled snapshot follows the live `/v1/models` catalog: `unlimited:qwen/qwen-3.8-27b` and `unlimited:qwen/qwen4-35b` now have a 262144-token context (`qwen3.6-35b` keeps 256000), and all four `unlimited:` entries report the `vision` capability. The explicit image-input override stays as a fallback for catalogs that omit it.

## [0.5.0] - 2026-12-07

### Added

- `/qdiv0:create --gguf-file <file>` (tool `gguf_file`) sends `gguf_model_path`, which qdiv0 requires for GGUF repos; a `GGUF model_path required` answer now adds a hint. `/qdiv0:update` and `/qdiv0:preview` accept the same flag.
- `/qdiv0:create --context-size <tokens>` (tool `context_size`) sends `runtime_config.context_size`; the created line shows `est_vram=<n> GB` when qdiv0 reports it.
- `/qdiv0:gpus` and `qdiv0_gpus` end every offer line with ` · id=<public_gpu_id>`, the value `--gpu` needs.
- The create confirmation shows the serving name, GGUF file and context size.

### Changed

- `/qdiv0:create` needs `--gpu` (manual scheduling) or `--max-price` (qdiv0 picks a compatible GPU under the cap, smart scheduling); with neither it warns before any confirmation or API call.
- `serving_name` is always sent: it defaults to `--name`, or to the repo id's last segment, and is normalised to lowercase `[a-z0-9._/-]`.

### Fixed

- `/qdiv0:create` failed against the live API with `serving_name required` and `gpu_preferences required`, and could not create GGUF deployments at all.
- Serverless and the idle timeout requested at create time are now applied: qdiv0 ignored them on create, so the plugin sends the same follow-up update `/qdiv0:update` uses and reports the outcome.

## [0.4.0] - 2026-12-07

### Added

- Fusion support: `unlimited:fusion` (`Fusion`) now appears in the live catalog and in the offline snapshot with a 262144-token context and a `0`/`0` credit entry, and image input is enabled for it even though `/v1/models` does not report the `vision` capability. Consultations it makes to paid specialist models are billed in AI credits at the specialist's rate, which Pi cannot predict in advance.

## [0.3.0] - 2026-12-06

### Added

- CLI parity: every `qdivzero-cli` command except chat and password login is now a Pi command and an agent tool. New commands: `/qdiv0:me`, `:accounts`, `:account-use`, `:models`, `:serving`, `:serving-create`, `:deployment`, `:create`, `:start`, `:stop`, `:delete`, `:update`, `:preview`, `:scale`, `:keys`, `:key-create`, `:key-revoke`.
- Extras the CLI lacks: `/qdiv0:balance`, `/qdiv0:pricing` (public prices, no key), `/qdiv0:usage` and `/qdiv0:wait` (poll until an instance is running or stopped).
- Matching agent tools (`qdiv0_me`, `qdiv0_create`, `qdiv0_delete`, and so on) on Pi builds that support `registerTool`.
- Confirmation for every action that costs money or cannot be undone (create, start, stop, delete, update, scale, serving-create, key-create, key-revoke): Pi's confirm dialog is always shown, the action is refused when no interactive UI exists, and write tools additionally require `confirmed: true`, which never skips the dialog.
- `/qdiv0:account-use` selects the account sent as `X-Account-Id`; the choice lives in memory only.

### Changed

- Deployments and GPUs requests go through a shared HTTP helper with the same behavior and messages.

## [0.2.0] - 2026-12-05

### Added

- `/qdiv0:credits` command showing your AI-credit allowance in the reported unit, plus the available balance, reserved amount, subscription status and current billing-period end when the API reports them.
- `/qdiv0:deployments` command listing your GPU deployments (name, serving name, state, GPU id and count, hourly price, failure reason) and `/qdiv0:gpus` command listing the GPU catalog cheapest first, with `--tier`, `--min-vram`, `--limit` and `--refresh` filters.
- Personal `uk_` key support: `/login qdiv0` can store it next to the account `tk_` key and `QDIV0_USER_API_KEY` can supply it, so deployments and GPUs work without an account key.
- `/login qdiv0` now asks which key to add (`tk_` or `uk_`) and shows whether each one is saved or comes from the environment, keeping the key you do not re-enter.
- `qdiv0_deployments` and `qdiv0_gpus` read-only agent tools on Pi builds that support `registerTool`, returning the same text as the matching commands.
- `/qdiv0:gpus` keeps the downloaded catalog in memory for 10 minutes, marks it `fresh` or `cached <n> min ago`, and shares one download between concurrent calls.

### Changed

- Development workflow: GitHub Actions CI on Node 22 and 24, a `npm run typecheck` script, a `CONTRIBUTING.md` with the version-bump rule, and a CI version guard that requires the bump when `src/` changes.

### Fixed

- Image input is now enabled for `unlimited:qwen/qwen4-35b`, `unlimited:qwen/qwen3.6-35b` and `unlimited:qwen/qwen-3.8-27b`, which `/v1/models` does not report as vision-capable.
- `/qdiv0:credits` requires only `allowance` in the API payload and omits fields the endpoint does not report instead of failing.
- `/qdiv0:gpus` uses a 60 s request timeout for the ~3.8 MB catalog, so the download no longer aborts; deployments keep 10 s.
- A deployments or GPUs request whose abort signal is already aborted is not sent, so no Bearer request leaves Pi.
- A stored qdiv0 key is kept when Pi's credential reader misses the entry, and a corrupt `auth.json` reports a fixed message instead of parser output that could echo file content.

## [0.1.0]

Initial public release: registers the `qdiv0` OpenAI-compatible provider with stored-credential and `QDIV0_API_KEY` auth, live catalog refresh with `unlimited:`/`subscription:` tier filtering, AI-credit cost mapping, reasoning-level mapping and a bundled offline fallback, under the MIT license.
