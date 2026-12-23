# Prompt cache and warming

qdiv0 caches prompt prefixes automatically and bills cached input at the `cached_input_per_million` rate.

## Mid-session system notes

When Pi adds a `system` message mid-session (a prompt amendment or a tool change), the plugin rewrites it before it reaches pi-ai: every system message after the first non-system message becomes its own user message marked `[System note]`, at the same position, while the leading system prompt (safety rules, tools) stays untouched.

An in-place or merged system message is treated as part of the head by the measured qdiv0 models, so both shapes rewrite the request prefix that the cache keys on and the note turn loses the whole conversation cache; sending the note as a user message keeps that prefix stable (measured on 2026-12-13: glm-5.3-flash and deepseek-v4.1-flash kept full cache hits on the note turn through the plugin's real request path). The rewrite is deliberately universal: the gateway itself moves mid-conversation system messages to the start for at least some models (the Qwen family, per the gateway owner, 2026-12-13) for chat-template compatibility, so a user message is used because it never depends on where the gateway places a system message.

qdiv0 now returns `usage.prompt_tokens_details.cached_tokens`, which pi-ai maps to cache reads without extra plugin code.

## Shared head across working directories

Pi's leading system prompt includes a `<cwd>` section. Two sessions with the same configuration but different working directories (for example one worktree per worker) therefore sent different head bytes, and the gateway billed the second session's first request as a full miss (measured on 2026-12-20, Astra: 11,777 uncached tokens and `cacheRead` 0 for the second session in another directory).

The sanitizer moves the `<cwd>` section verbatim from the leading system or developer message to the end of the first user message. The model still reads the exact working directory; only its position changes. With the same configuration, the leading system prompt and tool list are now byte-identical across directories, so a session in another directory reads the cached head (measured on 2026-12-20, Astra: second session of 11,775 prompt tokens had `cacheRead` 11,745 and 30 uncached tokens (11,780 total including 5 output tokens)).

What the plugin cannot normalize, and why a cold miss can still happen:

- Configuration differences (`addendum`, `rules`, `skills`, `project_context`, and the tool list) change the head bytes. A dynamic line injected into the addendum, or a changed extension/tool set, is outside the sanitizer's knowledge.
- The `model` section names the active model; a different model is a different head.
- The trailing `codemode` section reflects MCP server connection state at session start (`connecting` vs connected descriptions), which varies with connection timing before the request reaches the plugin.
- The `docs` section carries absolute Pi documentation paths, which are stable on one machine and differ across install locations.

`prompt_cache_key` is not added. A live probe on 2026-12-20 on Astra `/chat/completions` showed the gateway accepts the field without error, but a shared head-derived key gave the same cross-session `cacheRead` as no key (3,020 of 3,048 tokens in both cases), so it did not measurably help cold starts.

## Smaller fixed head

The plugin's two direct tools (`qdiv0_read_document` and `qdiv0_web_search`) are the only qdiv0 text in the first-request head. Their descriptions, parameter descriptions, snippets and guidelines stay compact while keeping every behavior rule: the direct qdiv0 tool surface drops from 8,102 to 6,310 bytes, measured on Astra as 363 fewer input tokens on a cold request and 363 fewer `cacheRead` tokens on a warm request. Deferred tools do not appear in the head. See [tool-exposure.md](tool-exposure.md).

## Keeping the prompt cache warm

The gateway reuses a cached prefix only when the request bytes for the unchanged part of the conversation are identical, so the plugin keeps every request stable. Before a request is sent, it removes fields that can differ between two sends of the same conversation (`store`, `reasoning_details`, unknown content parts, an empty `tools` list) and gives empty tool-call ids a fixed id built from their position. The model name comes from the bundled snapshot, so a catalog refresh no longer changes the system prompt in the middle of a session.

The plugin also sends the `tools` list sorted by tool name. Pi sends tools in the order they were registered, and that order follows extension loading and MCP connection timing, so the same tools can arrive in a different order after a restart or `/resume`. Tools sit at the start of the prompt, so a new order would miss the whole cached prefix. Each tool definition is sent unchanged.

Every qdiv0 model, paid `subscription:` and free `unlimited:` alike, declares a prompt cache lifetime of 9 minutes (`promptCache.short` = 540 s). Real sessions measured on 2026-12-15 (matching the qdiv0 dashboard) show the gateway drops a cached prefix after about 10 minutes idle: breaks under 10 minutes almost never missed the cache, 10–15 minutes missed 3 of 6, 15–20 minutes 3 of 4, and over 20 minutes 4 of 4. The 1-hour tier stays undeclared until the gateway's long retention is confirmed.

How the plugin keeps the cache warm:

- Pi replays the last request with a 1-token answer at `min(0.9 × lifetime, lifetime − 10 s)`, so about 8 minutes after the last request, then again every 8 minutes. Pi stops 30 minutes after the last real request while idle (at most 3 replays per break) and 60 minutes into an active run. A new real request restarts the schedule.
- On its own, Pi sends a replay only when it expects to save at least `0.05` in the model's cost units, assuming a 15% chance that you continue while idle. Free `unlimited:` models cost 0, so Pi would never warm them, and cheap paid models rarely pass the threshold. The plugin therefore registers Pi's `cache_warming_decision` hook and answers `warm` for qdiv0 models only, except `subscription:openai/*` models, which always answer `stop`. Other providers keep Pi's own decision.
- The hook answers `stop` while another qdiv0 request from this process is in flight (a chat turn, a subagent, a document read or a web-search model call), so a warm replay never takes a request slot a real request needs. The in-flight count covers the whole stream and is released only when the request really ends: closing a stream early closes the underlying request, and an aborted or abandoned stream never lets a warm replay take its slot. If acquiring the underlying stream fails, the slot is released at once. It also answers `stop` for `subscription:openai/*` models (see the cost section below).
- To turn warming off, set Pi's `cacheWarming` setting to `off` (or `streaming` to warm only during active runs). Pi then never asks the plugin.
- Leave `PI_CACHE_RETENTION` unset (or `short`) for qdiv0 models. With `long`, Pi looks for the 1-hour lifetime, which these models do not declare, so it never warms them, and pi-ai adds `prompt_cache_key` and `prompt_cache_retention: "24h"` to the request, which the qdiv0 gateway is not confirmed to support.

## Cost of a warm replay

On every other qdiv0 model, a replay costs one cache read of the prompt plus one output token. On free `unlimited:` models that is 0 credits. On paid models it is the cached-input price (usually 10–20% of the input price) of the prompt, up to 3 times per idle break, against a miss that bills the whole prompt at the full input price.

`subscription:openai/*` models are still not warmed. After QDivZero's 2026-12-21 billing fix, a request on those models with `max_tokens: 1` (the warm replay's cap) returns HTTP 503 `Service unavailable` (verified on `gpt-6.3-astra`, 3 of 3 attempts, billed 0), so the replay would fail and never refresh the cache. The same fix made cap hits end with `finish_reason: length`, real usage and normal billing, and cut streams bill 0.

History: measured before QDivZero's 2026-12-21 fix, hitting `max_tokens` on those models returned an SSE error with usage 0 and billed a hidden charge of `input × (input rate + output rate) + (max_tokens + 267) × output rate` (the whole replayed prompt was billed at the output rate again: about 3,980 credits per idle refresh for a 90k-token Astra replay). The hook therefore answers `stop` for these models, so no warm replay is sent and normal requests are unaffected; real turns still populate and read the prompt cache.

## Bounding large new tool results

Large tool results (whole-file reads, long shell output, broad searches) enter the transcript as new input on the next request, and every later request re-reads them at the cached rate. The plugin caps the text of each **new** tool result while a qdiv0 model is active, in Pi's `tool_result` hook, before the result is persisted or sent. Results already in the transcript are never rewritten: the prompt prefix stays byte-identical, so earlier requests keep their cache hits. The cap is deterministic (it depends only on the result text and the byte limit, never on history, counters or time), so a retry or branch produces the same bytes.

- Default limit: `16 KiB` of UTF-8 text (about 4,096 tokens at the 4-bytes-per-token estimate), including the note that explains the cut. Set `QDIV0_TOOL_RESULT_MAX_BYTES` to another whole number of bytes (`512` or more), or to `0`, `off`, `false` or `disabled` to turn the cap off. Unset, blank or invalid values use the default.
- Side: `read`, `grep`, `find`, `ls`, `mem_search`, web-search and other search-style results keep their **head** (the model can continue with `read` offset/limit or a narrower search). `bash`, `bash_background`, `powershell` and a nested `codemode` call keep their **tail**, where errors and final lines are.
- The final `codemode` result is never capped by the plugin: Pi has its own output budget for scripts and saves the full text when it truncates. Every other tool keeps the cap, including calls nested inside a script.
- The truncation note is added only when a result is actually cut, so the system prompt and tool definitions gain no head tokens. It states the original size, the cap, which side was kept, and how to get the omitted part.
- Pi's `structuredContent` is carried over when the tool supplied it; `details`, `isError` and `usage` are left untouched. Non-text blocks (images) are not counted or dropped.
- The cap applies only when the active model's provider is `qdiv0`; sessions on other providers are left alone.

This is not a cache-aware compaction: it does not summarize old turns or change what was already sent. It only prevents a single oversized result from adding tens of thousands of tokens at once. The synthetic before/after benchmark lives in `scripts/cache-bounded-reads-bench.ts` (`node scripts/cache-bounded-reads-bench.ts`).

## Does it really cache?

The free `unlimited:` models now cache on the gateway too: `unlimited:fusion` sessions report cache reads (observed 2026-12-15). Earlier, on 2026-12-13, the gateway reported `cached_tokens` 0 for them.

The cached tokens reach Pi as cache reads, so the result appears in Pi's session report as a cache hit rate.

## What is not known yet

- The exact gateway lifetime (about 10 minutes is a measurement, not a published value).
- Whether a 1-token replay resets that lifetime.
- Whether a replay reaches the same gateway replica as the real request.
