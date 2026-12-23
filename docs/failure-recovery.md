# Chat failure recovery and sanitized diagnostics

The qdiv0 provider wraps Pi's OpenAI-completions stream to turn confirmed chat
failure modes into clear outcomes instead of hangs, loops or deceptive empty
successes, and to keep a short, sanitized history of recent attempts for
`/qdiv0:diagnostics`.

## Confirmed failure modes and what the plugin does

These behaviors were verified against the installed `@earendil-works/pi-ai`
OpenAI-completions adapter (`dist/api/openai-completions.js`) and
`@earendil-works/pi-coding-agent` agent-session retry logic
(`dist/core/agent-session.js`) with stub HTTP/SSE responses in
`test/failure-recovery.test.ts`. No paid or live request was used.

| Failure | What Pi/pi-ai does today | What the qdiv0 provider does |
| --- | --- | --- |
| Silent termination: HTTP 200 SSE closes without a `finish_reason` | pi-ai raises `Stream ended without finish_reason` | Replaces it with an actionable terminal error: the stream closed before `finish_reason`, the reply may be incomplete, no automatic retry was attempted to avoid a duplicate billed request, and `/qdiv0:diagnostics` shows the attempt. It does not retry after content started, and the wording avoids Pi's automatic retry patterns. |
| Truncated response: `finish_reason: "length"` | pi-ai maps it to `stopReason: "length"`. Pi's agent-session can compact once and retry when the output stayed below the model's declared output cap | When the output is below `model.maxTokens`, the `length` stop is left untouched so Pi's bounded compaction still runs. When the output reached or exceeded `model.maxTokens` (or the model cap is unknown), the provider returns a terminal error that names the output token limit and suggests a smaller step or `/compact`. |
| Context-length overflow: HTTP 400/413 body matching a known overflow pattern (`maximum context length`, `context length exceeded`, `prompt is too long`, `request_too_large`, and similar) | pi-ai returns an error message; Pi's `isContextOverflow` can trigger its one-shot compaction | Rewrites the message to include "context length exceeded" plus `Run /compact or reduce the context`, preserving the original body and keeping the phrase Pi's `isContextOverflow` detects so ordinary compaction still works. No retry. |
| Oversized request answered with the HTTP 503 HTML capacity page (`503 · Service unavailable \| Valendra`) | pi-ai returns an opaque 503 error that neither the plugin nor Pi's `isContextOverflow` treats as a context overflow, so Pi never compacts | When the request is estimated at 90% or more of the model's declared context window using pi-ai's content heuristic (3.5 characters per token for text and 4,800 chars per image or other binary content part, matching `pi-ai/dist/utils/estimate.js`, so base64 images and files do not inflate the estimate), rewrites the failure to the same `context length exceeded` guidance above, does not retry it, and records the attempt with `termination context_overflow` and `recovery overflow_classified_no_retry`. The threshold comes from the measured probes: on a 1,048,576-token window a 300,026-token request succeeded, while 1.06M and 1.25M-token bodies (6.36 MB and 7.5 MB) received the 503 HTML page. |
| User cancellation: abort before or after the first token | pi-ai emits `stopReason: "aborted"` (the `errorMessage` may be absent) | Preserved unchanged as `aborted` with aborted diagnostics; never converted into an empty or reasoning-only model failure. |
| Reasoning-only response: `finish_reason: "stop"` with only reasoning/thinking and no answer text or tool call | pi-ai finishes with `stopReason: "stop"`, which is an empty success | Converts it to a terminal error: the model returned only reasoning and no final answer; retry with a lower thinking level or another model, and check `/qdiv0:diagnostics`. No retry. |
| Empty successful response: `finish_reason: "stop"` with no content at all | pi-ai finishes with `stopReason: "stop"`, which is an empty success | Converts it to a terminal error: the model produced an empty response; retry once or switch models, and check `/qdiv0:diagnostics`. No retry. |
| Transient pre-stream HTTP status: 408, 500, 502, 503, 504 or 529 (except the oversized 503 HTML capacity page above) | pi-ai returns an error status message; Pi may retry retryable wording with its own settings | Makes at most **one** retry (two HTTP attempts total) before any response stream starts. The retry honors `retry-after-ms` or `retry-after` (seconds or HTTP-date), capped at 30 seconds; without a header it waits a bounded 500 ms backoff. If the server asks for more than 30 seconds, the provider does not wait or retry. After the bounded retry or cap skip, it returns a terminal error with manual-retry guidance; the wording avoids Pi's retry patterns so the attempts are not multiplied. |

Existing behavior stays in place:

- **Limit failures (HTTP 429 or 409):** not retried by this layer. The message
  reads the provider's reason: capacity says QDivZero has no capacity for this
  model right now and that it is not the plan limit; a reason naming concurrency
  or simultaneous requests explains the per-account plan figures (Lite 2, Basic
  and Pro 5) without assuming the plan; any other 429 gets neutral text with the
  provider's reason. Chat errors keep `429` so Pi's automatic retry still applies.
- **Insufficient AI credits (HTTP 402):** never retried; the existing reset hint
  and modal path are unchanged.
- **Other HTTP errors (for example 400 bad request, 401/403 auth):** unchanged
  message; no retry.
- **Network/transport exceptions:** recorded in diagnostics but not retried,
  because the request may already have reached the gateway and a retry could
  duplicate a billed request.
- **Content that already streamed:** never retried by the provider.

### Coordination with Pi's retry layer

Pi's agent-session retries a failed assistant message when its error text
matches its own retryable patterns (defaults: up to 3 retries with exponential
backoff starting at 2 seconds). The plugin's terminal messages for silent
termination, non-recoverable truncation, reasoning-only, empty response and
exhausted/capped transient failures are worded so `isRetryableAssistantError`
returns false; the test suite asserts this for those messages. That keeps the
provider's bounded recovery from being multiplied by automatic Pi retries.
Recoverable `length` stops and context overflow are left detectable so Pi's own
bounded compaction-and-retry path can still handle them, and the 402 path keeps
its previous message and semantics. Limit failures (429/409) keep `429` in the
text so Pi's automatic retry still applies.
Recovery-owned retries are counted separately from total HTTP requests: pi-ai's configured provider retries stay honored for non-transient responses and across sequences such as 429, 429, 200 or 429, 503, 200. Only when this wrapper consumes its own recovery retry or deliberately skips/caps one does the final error response carry `x-should-retry: false`, so pi-ai cannot retry that wrapper-owned response again.

## Diagnostics

Every chat stream keeps metadata for each HTTP attempt in a bounded in-memory
ring (last 20 attempts in the current process). Nothing is written to disk by
default.

Fields per attempt:

- attempt number (1 for the first request of a stream; a pre-stream retry gets 2)
- timestamp, model id
- HTTP status (or unavailable)
- request id from `x-request-id`, `request-id`, `openai-request-id` or
  `x-amzn-requestid` when the response exposes one
- response id from the streamed chunk `id` when exposed
- raw `retry-after` / `retry-after-ms` header and parsed milliseconds
- retry delay actually waited, when a retry used one
- stream phase (`pre_stream`, `streaming`, `completed`, `failed`, `aborted`)
- termination (`done`, `retried`, `silent_termination`, `truncated`,
  `reasoning_only`, `empty_response`, `http_error`, `network_error`, `aborted`,
  or an unavailable value)
- `finish_reason` from the SSE chunk and the normalized `stopReason`
- response shape/category (`text`, `tool_call`, `reasoning_and_text`,
  `reasoning_only`, `empty_response`, `truncated`, `context_overflow`,
  `transient_http`, `capacity_limit`, `concurrency_limit`, `rate_limit`,
  `insufficient_credits`, or generic
  `http_error`/`network_error`/`error`)
- recovery action (`retried_pre_stream`, `retry_skipped_cap`,
  `retry_skipped_body`, `overflow_classified_no_retry`)

Unknown metadata is shown as `unavailable` in the text report and stored as
`null` in `--json`; the plugin never guesses a missing value.

### Redaction and privacy

- Only the allow-listed request-id headers and Retry-After headers above are
  read from responses. Private headers such as `Authorization`, `x-api-key`,
  `set-cookie` and `cookie` are never read or stored.
- Stored string fields are stripped of control characters, bounded in length,
  and redact `Bearer …` values and token-like strings (`tk_…`, `uk_…`, `sk-…`).
- Prompts, tool payloads, response text, reasoning text and full error bodies
  are not stored in diagnostics.

### Command

```text
/qdiv0:diagnostics
/qdiv0:diagnostics --json
```

The command needs no API key and makes no network request. It prints the
sanitized recent attempts (newest retained entries) or the same entries as JSON.

## Limitations and unverified points

- Measured gateway error bodies (2026-12-21): a context overflow on the qwen
  routes arrived as HTTP 400 JSON with code `context_length_exceeded`, and an
  oversized prompt on a paid 1M route (deepseek-v4.1-flash at 1.06M and 1.25M
  tokens) returned the HTTP 503 HTML page titled
  `503 · Service unavailable | Valendra`; the older `GPU selection or capacity
  is unavailable.` body did not reproduce. The 503 HTML classification applies
  only when the estimated request is at least 90% of the model's declared
  context window, so a normal-size 503 HTML response keeps the transient retry.
- The oversized-request threshold (90%) and the content estimate (3.5
  characters per token for text, 4,800 chars per image or binary content part)
  are fixed constants in `src/failure-recovery.ts`, mirroring pi-ai's heuristic,
  and are not user-configurable. A provider whose real limit is well below its
  declared context window can still return the 503 page for a request under the
  threshold; that case keeps the transient retry.
- Retry-After support covers `retry-after-ms`, numeric `retry-after` seconds
  and HTTP-date `retry-after`. Retry counts, backoff and the 30-second cap are
  fixed constants (`src/failure-recovery.ts`) and are not user-configurable.
- Diagnostics are process-local and disappear on restart.
- The wording of Pi's retry patterns can change with Pi releases; the
  coordination assertions run against the installed pi-ai version.
