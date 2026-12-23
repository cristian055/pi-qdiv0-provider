# Models, tiers and the model filter

## Tiers and filtering

- **Included:** `unlimited:` and `subscription:` chat models (models with the `completion` capability).
- **Excluded:** `public:` models and non-chat models (for example embeddings, audio transcription and decision models).

`unlimited:` models accept `reasoning_effort` values `none`, `low`, `medium`, `high` and `xhigh`; `minimal` and `max` remain rejected. The plugin maps Pi thinking levels to accepted values: `off` to `none`, `minimal` to `low`, `low` to `low`, `medium` to `high`, `high` to `high`, `xhigh` to `xhigh`.

## Output token cap

Every qdiv0 chat request sends its output cap as `max_tokens`. The gateway honors `max_tokens` and ignores `max_completion_tokens` (measured on every tested model, stream and non-stream; when both are sent, `max_tokens` wins), so mapped models set pi-ai's `compat.maxTokensField` to `"max_tokens"` and the request sanitizer also rewrites any stray `max_completion_tokens` to `max_tokens`. A request never carries both fields.

Declared output caps (`maxTokens`):

- Qwen 4 family models (`unlimited:qwen/qwen4-35b` and every `unlimited:qwen/qwen4-35b-*` variant): 65536.
- `subscription:openai/*` models: 8192, the effective gateway default measured on `gpt-6.3-astra` before QDivZero's 2026-12-21 fix, so declaring it explicitly never raises a user's effective cap compared with the old default. After the fix, cut streams bill 0 and cap hits end with `finish_reason: length` and normal billing.
- Every other model keeps 16384.

User overrides are respected: a `models.json` `providers.qdiv0.modelOverrides["<model id>"].maxTokens` entry replaces the declared cap for that model, and a per-request `maxTokens` from Pi replaces it for that request.

## Model labels and ranking (Pi 1.10.0+)

Every mapped model carries the Pi 1.10.0 `label` and `rank` metadata:

- `unlimited:` models are labeled `unlimited` with `rank: 0`; `subscription:` models are labeled `subscription` with `rank: 1`.
- `/model`, `/scoped-models`, and `--list-models` show the tier label next to the model ID, and model search matches it.
- A lower `rank` sorts first among similar matches, so `--list-models` lists `unlimited:` (0-credit) models ahead of `subscription:` models, and a fuzzy `--model` pattern that matches several of them picks the `unlimited:` one first.

## Model filter details

The filter lives in `qdiv0.json` inside Pi's agent directory: `~/.pi/agent/qdiv0.json`, or `$PI_CODING_AGENT_DIR/qdiv0.json` when that variable is set, next to Pi's `auth.json`. The same file can also hold the `autoReset` setting of [automatic resets](credits-and-account.md#automatic-resets); saving the filter keeps it and any other key unchanged.

```json
{
  "visibleModels": ["unlimited:*", "*kimi*"],
  "hiddenModels": ["*deepseek*flash*"]
}
```

- **Matching:** each entry is an exact model id or a pattern with `*` wildcards (`kimi*`, `*glm*`, `*deepseek*flash*`), compared without case. Entries that are not strings or are empty are ignored, and so are unknown keys.
- **Precedence:** `hiddenModels` always wins. When `visibleModels` is not empty, only models that match one of its entries, and no hidden entry, are listed. Both lists empty lists everything.
- **No filter:** a missing file, an unreadable file or invalid JSON applies no filter, so every model is listed as before.
- **When it applies:** the file is read again each time the model list is built, so a change applies the next time the model picker opens or after `/reload`.
- **Writing:** the command never overwrites a file that is not valid JSON; fix or delete it first. `/qdiv0:models` lists every chat model, including the ones the filter hides, with a `hidden in /model` marker (see [Chat model prices](#chat-model-prices-in-qdiv0models-and-qdiv0_models)); `/qdiv0:models --catalog` still shows the raw API catalog, unfiltered.

### The `/qdiv0:model-filter` menu

In an interactive Pi session, `/qdiv0:model-filter` with no arguments opens a menu of qdiv0 models with their state (`[visible]`, `[hidden]`, or `[hidden by <pattern>]`). Pick a model to hide or show it (saved at once), `Show all models` to clear both lists, or `Done` to close. A model hidden by a wildcard pattern or left out by `visibleModels` is labelled with that filter and is not changed by a pick. Without a UI, or in non-interactive runs, it shows the file path, both lists, the effective state and the subcommands; an invalid JSON file is reported as a warning and the menu does not open.

After `/qdiv0:model-filter` the status text lists the subcommands: `hide <pattern>...`, `show <pattern>...`, `only <pattern>...`, `all`, `clear`.

## HTTP 429, provider capacity and the plan's simultaneous-request limit

The plan limits simultaneous requests per account: Lite allows 2 requests in progress, Basic and Pro allow 5. Pi can have several qdiv0 requests in flight at once (the main chat, a subagent, a background task, a document read or a web-search model call). The plugin never assumes the account's plan, and it reads the cause from the provider's own reason:

- **Provider capacity** (for example `429: {"message":"GPU selection or capacity is unavailable."}` or `video generation capacity exhausted`): the plugin says QDivZero has no capacity for this model right now, that this is not the plan's simultaneous-request limit, and to retry later or use another model. The provider's reason is kept.
- **Concurrency or simultaneous requests** (for example `Too many concurrent requests; limit is 2` or `409: concurrency limit exceeded`): the plugin explains the per-account figures (Lite 2, Basic and Pro 5) without assuming the plan, that another request from Pi (a subagent or a background task) may be using a slot, and to wait for it or retry.
- **Any other 429**: neutral text with the provider's reason and no guess about the cause.

Chat errors keep `429` in the text, so Pi's automatic retry still applies as before. Diagnostics record `capacity_limit`, `concurrency_limit` or `rate_limit` for the cause. The exact gateway response shape for the plan limit is still unverified. Cache warming also stops while another qdiv0 request from this process is in flight, so a warm replay never takes a slot a real request needs; the in-flight count is held until the request really ends, so an aborted or abandoned stream keeps its slot until the underlying request closes.

## Fusion

`unlimited:fusion` is displayed as `Fusion (paid specialists cost AI Credits)`, has a 262144-token context, and is included as an `unlimited:` model. The plugin enables image input for it: the bundled snapshot records the `vision` capability that live `/v1/models` reports, and an explicit override keeps image input on if a catalog omits it again.

Pi shows it with cost `0`, but that only covers Fusion itself: specialists that are paid model consultations consume AI Credits at their own rates, and Pi cannot know in advance whether a request will trigger one. Ask Fusion to use included models only to avoid that and stay inside the subscription. While it consults a specialist the stream stays open but pauses, so a pause longer than Pi's HTTP idle timeout aborts the response: the default is `300000` ms (5 minutes) and `httpIdleTimeoutMs` in Pi's `settings.json` (`~/.pi/agent/settings.json`, project settings override it) raises or disables it, for example `{ "httpIdleTimeoutMs": 900000 }` for 15 minutes, or `"disabled"` (or `0`) to turn it off; `retry.provider.timeoutMs` defaults to the same value. See "Network and retries" in Pi's `docs/settings.md`.

## Qwen 3.8 27B is an alias of Qwen 4 35B-A3B

qdiv0 still lists `unlimited:qwen/qwen-3.8-27b` in `/v1/models` and routes every request for it to Qwen 4 35B-A3B. The plugin keeps the id registered so a saved default model or an old session keeps working, and labels it `Qwen 3.8 27B (alias of Qwen4 35B-A3B)` in the model list. Model filter patterns still match the unchanged id.

## Chat model prices in `/qdiv0:models` and `qdiv0_models`

With no arguments, `/qdiv0:models` (and the `qdiv0_models` tool) lists the chat models usable in Pi with their price, cheapest first, instead of the raw `/v1/models` catalog. Every row has the display name (or the full id when the API or saved catalog reports no name, never an invented one), the full id, and the input, cached input and output prices per 1M tokens. The header states the unit.

- **Lanes are never mixed.** `unlimited:` models are free/included (`free (included)`, lane `unlimited`). `subscription:` models bill AI credits per 1M tokens (lane `subscription`, unit `AI credits per 1M tokens`). `public:` models (euro balance, pay per use) never appear in the default view: they stay behind `--public` (tool `public: true`), in their own section with their own unit (`EUR per 1M tokens`), with prices only when the API reports them.
- **Included in the plan.** A model the live credits list prices at 0 input and 0 output is included: its cached input is 0 too, the row reads `included in the plan` instead of the rates (also as `unit` in JSON), and Pi model cost, `/qdiv0:spend`, web search and document reading count 0 for it. A `subscription:X` the live list does not mention while `unlimited:X` is listed at 0 is included as well; when the credits read fails, the bundled rates apply as before. Nothing is hardcoded, so prices follow the provider when a plan or a promotion changes.
- **Missing prices are unknown.** A missing price field shows as `unknown` in text and `null` in JSON, never as `0`. In the saved catalog, Pi writes `0` for a subscription rate that was not published, so the offline fallback also treats `0` as unknown for `subscription:` rows.
- **All rows by default.** The chat list is shown in full (`--limit N` keeps working, clamped to 1–50). The previous raw `/v1/models` catalog view is unchanged behind `--catalog` (or tool `catalog: true`), including its default 15 rows and `--json` shape.
- **Hidden models stay listed.** Models hidden by `/qdiv0:model-filter` (`hiddenModels`, or left out by a non-empty `visibleModels`) are still listed and end with `hidden in /model`; JSON rows carry `hiddenInModelPicker: true`. This helps discover cheap models the filter hides from `/model`.
- **Query.** Optional words filter rows by name or id, case-insensitive and all words required, for example `/qdiv0:models deepseek 1214` or `qdiv0_models` with `query: "deepseek 1214"`.
- **JSON.** `--json` (tool `json: true`) returns `{ unit, source, fetchedAt, total, models }`; each row has `id`, `name`, `lane`, `unit`, `input`, `cachedInput`, `output` and `hiddenInModelPicker`. With `--public`, a nested `public` section carries the same shape with the EUR unit and its own freshness.
- **Price source.** The default view calls `GET /v1/models` and `GET /v1/billing/subscriptions/credits` with the chat key that Pi uses: the stored account `tk_` key or `QDIV0_API_KEY` (the personal `uk_` key is only a fallback when no chat key is configured, and the `--public` serving lookup prefers it as `/qdiv0:serving` does). When the models or credits request fails, the view falls back to the last catalog Pi persisted in `models-store.json` (`qdiv0.checkedAt`) and states when it was fetched (`source: saved catalog fetched <ISO time>`, JSON `source: "saved"` and `fetchedAt`). With no readable saved catalog it reports the fetch error. The `--catalog` view keeps using the personal `uk_` key and `X-Account-Id`.
- **Not GPU deployment prices.** `/qdiv0:pricing` (and `qdiv0_pricing`) shows GPU and model deployment prices in €/hour from the public catalog; it is not a chat price. Its help says so and points to `/qdiv0:models` and `qdiv0_models`.

## Costs (AI Credits)

Pi's UI displays model costs with a `$` prefix, but for `qdiv0` these numbers represent **AI credits** per million tokens (from `GET /v1/billing/subscriptions/credits`), not US dollars.

- `unlimited:` models have cost `0`.
- `subscription:` models map `input_per_million`, `output_per_million` and `cached_input_per_million` (defaulting to `0` when absent). `/qdiv0:models` shows a missing field as unknown instead of `0`.

## Bundled offline snapshot

A bundled snapshot of usable chat models and credit prices is available synchronously at startup so Pi works offline. When network access is available, `refreshModels` fetches the live `/v1/models` and `/v1/billing/subscriptions/credits` endpoints and falls back to the bundled snapshot if either request fails.

A successful live refresh publishes the live catalog so Pi saves it, and the next startup restores that saved catalog before any network request. A live model that is missing from the bundled snapshot is therefore listed at session start, and `getModels` keeps applying the `qdiv0.json` model filter to the restored or live list. The saved copy is always the unfiltered catalog, so changing or clearing the filter never removes models from it.

The snapshot mirrors the captured live catalog:

- `unlimited:qwen/qwen-3.8-27b` (`Qwen 3.8 27B (alias of Qwen4 35B-A3B)`)
- `unlimited:qwen/qwen3.6-35b`
- `unlimited:qwen/qwen4-35b`
- the Qwen 4 LoRA harness variants: `unlimited:qwen/qwen4-35b-pi` (`Qwen4 35B-A3B Pi`), `unlimited:qwen/qwen4-35b-hermes` (`Qwen4 35B-A3B Hermes`), `unlimited:qwen/qwen4-35b-opencode` (`Qwen4 35B-A3B OpenCode`) and `unlimited:qwen/qwen4-35b-cyber` (no credits entry yet; zero cost as an `unlimited:` model)
- `unlimited:fusion` (`Fusion (paid specialists cost AI Credits)`)
- the `subscription:` chat models: `z.ai/glm-5.3-flash`, `z.ai/glm-5.3`, `z.ai/glm-5.4`, `deepseek/deepseek-v4.1-flash`, `deepseek/deepseek-v4-flash-0731`, `deepseek/deepseek-v4.1-flash-1017`, `deepseek/deepseek-v4.1-flash-1214`, `moonshotai/kimi-k3`, `moonshotai/kimi-k3.1-pro`, `openai/gpt-6.1-sol`, `openai/gpt-6.1-terra`, `openai/gpt-6-astra`, `openai/gpt-6-luna`, `openai/gpt-6.2-sol`, `openai/gpt-6.2-astra`, `openai/gpt-6.3-astra`, `thinkingmachines/inkling-2-small`, `amazon/ergo-1.0` and `qwen/qwen4-35-max-context`

All eight `unlimited:` entries report the `vision` capability, matching live `/v1/models`. `qwen-3.8-27b`, `qwen4-35b` and its four named variants, and `fusion` carry `context_length: 262144`, while `qwen3.6-35b` has `context_length: 256000`. `deepseek-v4.1-flash`, `deepseek-v4.1-flash-1017`, `deepseek-v4.1-flash-1214`, `glm-5.4`, `gpt-6.3-astra` (1,050,000) and `qwen4-35-max-context` carry the current live context lengths and rates, and `deepseek-v4.1-flash` keeps the live `vision` capability offline. Rates and context windows were checked against the live catalog through the plugin, including the corrected `gpt-6.2-sol` and `gpt-6.2-astra` rows.

A catalog saved by an older version is normalized when restored: every row gets `compat.maxTokensField: "max_tokens"` and the current declared `maxTokens` for its id (`8192` for `subscription:openai/*`), so offline sessions match a fresh snapshot or live refresh.
