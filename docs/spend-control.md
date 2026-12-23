# Spend measurement and soft budget

The plugin keeps a local, in-memory spend view for the current Pi session and an optional AI-credit soft budget. It needs no key and makes no network request for the view or the budget command.

For historical usage across Pi sessions (today, week, month, all, per model and with previous-period comparison), see [local-stats.md](local-stats.md). Local stats shares the token pricing math (`priceTokenCounts`) with this spend view and does not duplicate budget logic.

## Spend view

`/qdiv0:spend [--json]` (agent tool `qdiv0_spend` with optional `json: true`) shows the current turn/task and the session total:

```text
/qdiv0:spend
```

The text report separates:

- `chat`: qdiv0 chat model requests, with input tokens, cached input tokens, output tokens and reasoning tokens when the gateway reports them.
- `auxiliary`: model calls made by `qdiv0_read_document` and `qdiv0_web_search`.
- `media`: `qdiv0_image`, `qdiv0_image_edit`, `qdiv0_video`, `qdiv0_speech` and `qdiv0_transcribe` requests.
- `deployments`: deployment create and scale actions.

Each category shows paid amounts only when the official price is known:

- Chat and auxiliary calls compute input, cached-input and output costs from the gateway-reported usage and official token prices: live `/v1/billing/subscriptions/credits` prices when fetched, otherwise the bundled snapshot prices. A model the live list prices at 0 input and 0 output is included in the plan: every token of it, cached input included, costs 0.
- `unlimited:` models are known free and cost `0` AI credits.
- A paid model with no published price, a cached-input token count without a cached-input price, or a media call without reported price/usage is marked `unpriced` and its amount is shown as unknown. No amount is invented.
- Media and deployment rows are recorded as `unpriced` because their per-request cost is not reported by the gateway; the deployment row keeps the known hourly price from the deployment or GPU confirmation when one exists (`hourly_price=…`) as visible price information, not measured spend.
- AI credits and EUR are kept separate and never summed together.

Each request is counted once. A duplicate retry with the same request or response id is ignored, and a failed or cancelled chat request that reports usage is counted once. Duplicate auxiliary response reports are ignored too.

The report also shows the active soft budget and its remaining AI credits when one is set. The view is held in memory only for the session lifetime; it is cleared on `session_start` and writes no file. No API key, prompt or response body is stored in it.

`--json` returns the structured budget, per-turn and session totals.

Both spend tools (`qdiv0_spend`, `qdiv0_budget`) register as deferred tools like the other infrequent qdiv0 tools, so they are discovered with Pi's `tool_search` unless the host falls back to direct tools; the commands are always available. See [tool-exposure.md](tool-exposure.md).

## Soft budget

Set an AI-credit soft budget for the session:

```text
/qdiv0:budget 5
/qdiv0:budget off
```

Or set the initial budget with `QDIV0_SOFT_BUDGET` (non-negative number of AI credits; `off`, blank or invalid values mean no budget). The human-typed `/qdiv0:budget` command applies the change to the session immediately. The agent tool `qdiv0_budget` is read-only with no arguments; any change through `limit` or `off: true` requires `confirmed: true` after the user agreed in chat and still shows Pi's confirmation dialog, so the model cannot silently weaken, enlarge or disable the budget. Passing both `limit` and `off: true` is rejected with a clear error and changes nothing. The budget is session state, not a file.

Before a genuinely billable action that would exceed the soft budget, the plugin shows the known spend and the estimate and asks for confirmation:

- **Paid chat:** the provider's payload hook estimates the request from the serialized messages and `max_tokens` at the official model token prices. If the estimate would exceed the remaining budget (or the model price is unknown), Pi shows the confirmation before the request is sent. Declining throws an error before `fetch`, so no paid request is sent and the spend counters stay unchanged. Without an interactive Pi session the request is refused.
- **Paid auxiliary calls** (`qdiv0_read_document`, `qdiv0_web_search` model lane): the final cost is measured from gateway usage; when a paid model is selected and the request cannot be proven to fit the budget, the plugin asks first and sends no request when declined.
- **Billable media** (`subscription:` and unprefixed media): the gateway does not publish a reliable per-request media price before the call, so with a soft budget set the plugin asks with an explicit unknown-cost note and sends nothing when declined. `unlimited:` media is free and never asks.
- **Deployments:** `public:` media and deployment actions bill the euro balance, not AI credits, so the AI-credit soft budget does not gate them. They already require their own confirmation and show the known hourly price or price cap where the gateway reports one; they appear in the spend view as deployments.

Free `unlimited:` chat, document, web-search and media usage is never blocked by a zero or exhausted budget. After any prior unpriced AI-credit action (for example a confirmed `subscription:` image with unknown cost), later billable actions ask for confirmation again because that unknown exposure may already exceed the budget.

## Known limitations

- The soft budget counts AI credits only. Euro-balance actions (public media, GPU deployments) show their known price information but do not share the AI-credit budget.
- One-shot media and deployment actions do not return measured per-request cost, so the spend view marks them unknown rather than estimating a fabricated amount. Their known hourly price cap or deployment price is shown as price information.
- Live credit prices come from the catalog refresh. Before a live refresh succeeds (for example offline startup), the bundled snapshot prices are used.
- Spend state is in memory for the current session. It does not survive a Pi restart and is not shared across separate Pi processes or subagent sessions.
