# Web search (`qdiv0_web_search`)

`qdiv0_web_search` is the default web search tool. It is registered on Pi builds that support `pi.registerTool`.

## Two lanes

When a personal `uk_` key is available, the tool uses the fast raw-results lane: `POST /v1/tools/web_search/try` with a JSON `config` object, returning the numbered result list with URLs and snippets directly (no model inference).

When there is no personal key, or the raw call fails for any reason (HTTP 401/403, another non-200 response, timeout, network error, empty output, or `No search results found`), it transparently falls back to the inference path: `POST /v1/responses` with `tools: [{ type: "web_search" }]` and `store: false` (zero-logs compatible), using the free `unlimited:qwen/qwen4-35b` model (0 AI credits) and returning a sourced summary with URLs. A raw-lane failure never fails the call when the fallback succeeds; the route header names the reason instead.

It runs with Pi's `executionMode: "sequential"` so concurrent search bursts do not degrade the backend.

## Parameters

- `query` (required, non-empty string): search query or web research question.
- `model` (optional string): qdiv0 model id for the inference fallback; defaults to `unlimited:qwen/qwen4-35b` (0 AI credits).
- `language` (optional non-empty string): language code passed through to the service as `language` (for example `en` or `es`); accepted as given, not validated beyond being non-empty.
- `topn` (optional integer, `1`–`10`): number of results requested from the raw-results lane; the service default applies when omitted.
- `timeoutMs` (optional integer, `1000`–`1800000` ms): total time budget for the whole call, including every retry.

Precedence: explicit `timeoutMs` > `QDIV0_WEB_SEARCH_TIMEOUT_MS` > `90000` ms (90 s) default. The environment variable accepts whole digits only and clamps numeric values to `1000`–`1800000`; invalid values fall back to the default. Invalid parameter values return a warning and make no request.

`timeoutMs` is one total time budget for the whole call: the raw attempts and the inference retries share a single deadline, and every retry (the weak-provider retry and the transient-failure retry) runs inside it. When the deadline passes, the tool returns its timeout error and starts no further request.

## Route header

Every successful result begins with one short header line.

- On the raw lane the header names the provider(s) parsed from the service's result tags, for example `Route: raw (tavily)` or `Route: raw (tavily, searxng)`; raw output without provider tags yields `Route: raw` with no provider named.
- On the inference lane the header names the model, for example `Route: model (unlimited:qwen/qwen4-35b)`.
- When the route changed because the raw lane failed or its output looked suspect, the line says why in a few words, for example `Route: model (unlimited:qwen/qwen4-35b) — raw lane: weak provider (searxng)`.

The existing result body follows unchanged. Validation warnings and error results keep their own text and carry no Route line.

## Weak-provider guard

The provider behind the raw lane is selected by the service, not by this plugin, so results may come from a weak provider. The raw lane tags each result with its provider, and the tool never returns a suspect output silently.

The output is suspect when every raw result comes from `searxng`, or when the returned text shares no meaningful query term (a query word of 3 characters or more, matched as a whole word after ignoring case and accents). Then the raw lane is retried once with the same parameters, the tool falls back to the inference path if the retry is still suspect, and only if the inference path also fails is the suspect raw output returned with an explicit warning naming the weak provider and saying the results may be unrelated.

## Inference retries and errors

On the inference path, a timeout spends the rest of the time budget and is not retried. One retry applies to a network error, an HTTP 5xx response, or a bare HTTP 429. A 429 `Retry-After` of up to 30 seconds is honored before the retry; a longer `Retry-After` (or a second failure) returns the error immediately.

Limit failures are recognised on HTTP 429 and on concurrency or rate-limit messages (for example `409: concurrency limit exceeded`, or plural `rate limits`). For 5xx responses the baseline retry runs first: a 500 or 503 whose body mentions a rate limit or too many requests is retried once, and the plain-language limit message appears only after the retries are exhausted. A 429 gets that message when no retry is possible (a `Retry-After` longer than 30 seconds, or a second 429). The message depends on the provider's reason: capacity says QDivZero has no capacity for this model right now and that it is not the plan limit; a reason naming concurrency or simultaneous requests explains the per-account plan figures (Lite 2, Basic and Pro 5); any other 429 gets neutral text with the provider's reason. Other errors keep their normal HTTP message.

When the service answers `No search results found`, the tool returns an explicit warning rather than reporting success. When Pi exposes `pi.appendUsage` and the inference response includes token usage, the tool reports it defensively like `qdiv0_read_document`, with 0 cost for free models; the plugin also records the inference call in `/qdiv0:spend` as an auxiliary call using the official model price (unpriced when no price is published). When a paid `model` is selected on the inference lane and an AI-credit soft budget is set (`QDIV0_SOFT_BUDGET` or `/qdiv0:budget`), the plugin asks for confirmation before sending the model request; declining sends nothing. Free `unlimited:` models are never blocked. See [spend-control.md](spend-control.md).

## Output limits

Returned text is capped at 12,000 characters in total, Route header line included. The cap is applied per result: every returned result keeps its numbered entry, title and `URL:` line, only its snippet is cut, and a visible truncation note says so. With `topn` results, no URL is lost to truncation unless the result count itself cannot fit; the note then says how many results were shown of how many.

The tool returns a single page of results; there is no cursor pagination yet. `site:`, date and domain filters are not supported yet, because they need service-side support. The provider is chosen service-side, so results may come from a weak provider; the weak-provider guard above handles that case.

## Authentication

Authentication uses the existing key resolution: a personal `uk_` key from `QDIV0_USER_API_KEY`, Pi provider auth, or `/login qdiv0` enables the raw lane, while the account key from `/login qdiv0` or `QDIV0_API_KEY` works through the inference fallback; personal keys also work on the fallback. The API key is never logged or returned in results or error messages.
