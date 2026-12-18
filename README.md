> Inspired by and built upon the work of [pi-nan-provider](https://github.com/gtrabanco/pi-nan-provider) by gtrabanco, who deserves the credit for this implementation.

# pi-qdiv0-provider

<a href="https://github.com/Gentleman-Programming/gentle-ai">
  <img width="220" src="https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png" alt="Built with Gentle-AI" />
</a>

Pi package that registers the `qdiv0` OpenAI-compatible provider (`https://api.qdiv0.com/v1`, API `openai-completions`) with live catalog refresh, tier filtering, and AI-credit cost mapping.

## Installation

Install from npm:

```bash
pi install npm:pi-qdiv0-provider
```

Run `pi update --extensions` to pull updates.

Alternatively, install directly from GitHub:

```bash
pi install git:github.com/cristian055/pi-qdiv0-provider
```

Run `pi update --extensions` to pull the latest version.

### From a local clone (development)

```bash
git clone https://github.com/cristian055/pi-qdiv0-provider.git
pi install ./pi-qdiv0-provider
```

## Authentication

Run `/login qdiv0` once per key. Each run first asks which qdiv0 key you want to add — `Account key (tk_…) — models, chat and credits` or `Personal key (uk_…) — deployments and GPUs` — and then asks only for that key. The key you are not adding stays stored, so adding the personal key never forces you to paste the account key again. Each choice shows its status: `✓ saved` when that key is already in Pi's store, `✓ from QDIV0_API_KEY` or `✓ from QDIV0_USER_API_KEY` when only the environment has it, and `not set` otherwise. Both live in Pi's credential store (`~/.pi/agent/auth.json` under `qdiv0`); the plugin writes no file of its own.

Chat, model refresh and `/qdiv0:credits` always use the account key, so the personal `uk_` key alone does not list the `subscription:` models. `/qdiv0:deployments` and `/qdiv0:gpus` work with a stored personal key even when no account key is stored.

Environment variables are an alternative to `/login qdiv0`:

- `QDIV0_API_KEY` — account key, used when `/login qdiv0` has not stored one.
- `QDIV0_USER_API_KEY` — personal `uk_` key for `/qdiv0:deployments`, `/qdiv0:gpus` and the `qdiv0_web_search` raw-results lane; it wins over the personal key stored by `/login qdiv0`.
- `QDIV0_DOCUMENT_TIMEOUT_MS` — optional request timeout in milliseconds for `qdiv0_read_document` (whole digits only, clamped to `1000`–`1800000`; invalid values fall back to the automatic timeout).
- `QDIV0_WEB_SEARCH_TIMEOUT_MS` — optional request timeout in milliseconds for `qdiv0_web_search` (whole digits only, clamped to `1000`–`1800000`; invalid values fall back to the `90 s` default; an explicit `timeoutMs` parameter wins).

Neither key is ever logged, printed, or sent anywhere except as the `Authorization: Bearer` header to the qdiv0 API; the personal key reaches the deployments, GPUs and web-search endpoints.

## Commands

Everything except `/qdiv0:credits`, `/qdiv0:pricing`, `qdiv0_read_document`, `qdiv0_web_search` and chat needs a personal `uk_` key (`tk_` keys get HTTP 401). Every read command accepts `--json`; every read tool (except `qdiv0_read_document` and `qdiv0_web_search`) accepts `json: true`.
Everything except `/qdiv0:credits`, `/qdiv0:pricing`, `qdiv0_web_search` and chat needs a personal `uk_` key (`tk_` keys get HTTP 401). Every read command accepts `--json`; every read tool accepts `json: true`.

| Command | Agent tool | What it does |
| --- | --- | --- |
| `/qdiv0:credits` | - | AI-credit balance. |
| - | `qdiv0_read_document` | Read local documents (PDF, DOCX, PPTX, XLSX, CSV) via `/v1/responses`: pass your question in `prompt`; with no prompt it returns a structural map with the first rows of each sheet or page quoted verbatim. Use it instead of local scripts. |
| `/qdiv0:me` | `qdiv0_me` | Current user. |
| `/qdiv0:accounts` | `qdiv0_accounts` | List accounts. |
| `/qdiv0:account-use <id>` | - | Select the account sent as `X-Account-Id` (in memory only). |
| `/qdiv0:models` | `qdiv0_models` | Fixed model catalog. |
| `/qdiv0:model-filter [hide\|show\|only <pattern>...\|all]` | - | Choose which qdiv0 models Pi lists; with no arguments in Pi it opens a menu. No key needed. See [Choosing which models Pi lists](#choosing-which-models-pi-lists). |
| `/qdiv0:serving` | `qdiv0_serving` | List serving endpoints. |
| `/qdiv0:serving-create` | `qdiv0_serving_create` | Create a serving endpoint (confirmed). |
| `/qdiv0:balance` | `qdiv0_balance` | Billing balance. |
| `/qdiv0:pricing [gpus\|models] [query]` | `qdiv0_pricing` | Public prices, no key needed. |
| `/qdiv0:deployments` | `qdiv0_deployments` | List deployments. |
| `/qdiv0:gpus` | `qdiv0_gpus` | GPU catalog, cheapest first. |
| `/qdiv0:deployment <id>` | `qdiv0_deployment` | Show one deployment. |
| `/qdiv0:usage <id> [--range 24h\|7d\|30d]` | `qdiv0_usage` | Deployment usage. |
| `/qdiv0:create <hf-repo>` | `qdiv0_create` | Create a deployment from a HF repo; needs `--gpu` or `--max-price` (confirmed, billed per second). |
| `/qdiv0:start <id> [--wait]` | `qdiv0_start` | Start (confirmed). |
| `/qdiv0:stop <id> [--wait]` | `qdiv0_stop` | Stop (confirmed). |
| `/qdiv0:delete <id>` | `qdiv0_delete` | Delete (confirmed, irreversible). |
| `/qdiv0:update <id>` | `qdiv0_update` | Change settings; `--gguf-file` for a GGUF repo (confirmed). |
| `/qdiv0:preview <id>` | `qdiv0_preview` | Dry-run an update (`balanced` runtime preset, `--gguf-file` for a GGUF repo). |
| `/qdiv0:scale <id> <replicas>` | `qdiv0_scale` | Scale replicas (confirmed). |
| `/qdiv0:keys` | `qdiv0_keys` | List API keys. |
| `/qdiv0:key-create` | `qdiv0_key_create` | Create an API key (confirmed). |
| `/qdiv0:key-revoke <id>` | `qdiv0_key_revoke` | Revoke an API key (confirmed). |
| `/qdiv0:wait <id> [--for running\|stopped]` | `qdiv0_wait` | Poll until the state is reached, failed or timed out. |
| - | `qdiv0_web_search` | Default web search: fast raw results with URLs via the personal `uk_` key when available, otherwise the free `unlimited:qwen/qwen4-35b` inference fallback (sequential). |

### Confirmation

Create, start, stop, delete, update, scale, serving-create, key-create and key-revoke cost money or cannot be undone. Each one shows Pi's confirm dialog and does nothing when it is declined, times out, or when Pi has no interactive UI. Write tools also require `confirmed: true`, set only after the user agreed in chat; it never skips the dialog. API-key creation and revocation with a `uk_` Bearer key are not verified live; if they return 401, use the web console.

## Migrating from qdivzero-cli

| CLI | Plugin |
| --- | --- |
| `me` | `/qdiv0:me` |
| `accounts list` / `accounts use` | `/qdiv0:accounts` / `/qdiv0:account-use` |
| `instances list` / `show` | `/qdiv0:deployments` / `/qdiv0:deployment` |
| `instances create` / `start` / `stop` / `delete` | `/qdiv0:create` / `start` / `stop` / `delete` |
| `serving-endpoints list` / `create` | `/qdiv0:serving` / `/qdiv0:serving-create` |
| `models list` | `/qdiv0:models` |
| `api-keys list` / `create` / `revoke` | `/qdiv0:keys` / `key-create` / `key-revoke` |
| `chat` | Pi itself, using the `qdiv0` provider |

Not ported: password or session-cookie login and token refresh (use `/login qdiv0` with a key), the private-beta token header, the CLI's plaintext credential file (keys stay in Pi's credential store), and deletes without confirmation. Also out of scope: schedules, firewalls, vector DBs, volumes, target groups, balancers, billing checkout, passkeys/TOTP and `/v1/huggingface/*` search.

## Checking your AI-credit balance

Run the `/qdiv0:credits` command inside Pi to see your subscription's AI-credit balance:

```
/qdiv0:credits
```

It calls `GET /v1/billing/subscriptions/credits` with your resolved API key (stored credential first, then `QDIV0_API_KEY`) and shows your allowance in the reported unit (`ai_credits` by default), plus the available balance, reserved amount, subscription status, and current billing-period end when the endpoint reports them. Fields the endpoint does not report are omitted, and a missing available balance is shown as an allowance line instead. If no key is configured it tells you to run `/login qdiv0` or set `QDIV0_API_KEY`; if the request fails it reports the HTTP status or network error. The API key itself is never printed.

## Listing deployments and GPUs

`/qdiv0:deployments` calls `GET /v1/instances` and lists what you have running: one line per deployment with its name, serving name, state, GPU id and count, and hourly price, plus the failure reason when the API reports one. It takes no arguments.

`/qdiv0:gpus` calls `GET /v1/instance-config/gpus` and lists the GPU catalog cheapest first, one line per offer with its display name, GPU count, VRAM, hourly price, provider codename, capacity tier, and market type, ending with `· id=<public_gpu_id>` when the offer has one. That id is what `/qdiv0:create --gpu` takes. Offers without a numeric price are listed last. Optional arguments, in any order:

- `--tier <value>` — keep only offers whose `capacity_tier` equals `<value>`.
- `--min-vram <number>` — keep only offers whose total VRAM (`vram_gb * gpu_count`) is at least `<number>`.
- `--limit <integer>` — show at most that many lines (default `15`, clamped to `1`–`50`).
- `--refresh` — ignore the cached catalog and download it again.

An unparsable `--min-vram` or `--limit` value shows a warning and makes no API call.

The catalog is kept in memory for 10 minutes per key: the first line ends with `· fresh` after a download and with `· cached <n> min ago` when the copy downloaded `<n>` whole minutes ago is reused, and `--refresh` downloads it again and replaces that copy. The filters apply to the cached catalog, nothing is written to disk, and `/qdiv0:deployments` always calls the API. The catalog response is several MB, so a download may take ~20–30 s while a cached answer is immediate.

Both commands resolve the key in this order: `QDIV0_USER_API_KEY`, then the personal key stored by `/login qdiv0`, then the account key (stored, then `QDIV0_API_KEY`). Listing deployments and GPUs requires a personal `uk_` key; account `tk_` keys are rejected with HTTP 401. Create one in the qdiv0 platform under **User settings → API Keys** and add it with `/login qdiv0` or `QDIV0_USER_API_KEY`. The key is only sent in the `Authorization: Bearer` header, and notifications and errors report just the HTTP status and, when the API returns one, its JSON `message` — never the key.

### Agent tools

The same listings are available to the agent as two read-only tools, so it can check your deployments and the GPU catalog without a human running a command. They are registered only on Pi builds that support `pi.registerTool` and they cannot deploy, start, stop or delete anything.

- `qdiv0_deployments` — takes no parameters and returns the same text `/qdiv0:deployments` shows. It calls the API on every call.
- `qdiv0_gpus` — optional parameters `tier` (string), `minVram` (number), `limit` (integer) and `refresh` (boolean), meaning exactly what `--tier`, `--min-vram`, `--limit` and `--refresh` mean for the command, clamped and validated the same way. It shares the command's in-memory catalog cache, so the returned text may say `· cached <n> min ago` when the catalog it shows is up to 10 minutes old; `refresh: true` downloads it again.

Both tools resolve the key exactly like the commands and return the command's text verbatim, including the missing-key warning, the personal-key 401/403 message, an invalid-value warning and fetch errors. Tool results contain the same information as a notification, so they never include the key or its hash.

## Reading documents (`qdiv0_read_document`)

On Pi builds that support `pi.registerTool`, the plugin registers `qdiv0_read_document` to read and analyze local documents (PDF, DOCX, PPTX, XLSX, CSV, and other supported document formats) through QDivZero's server-side extraction (`POST /v1/responses` with `store: false`):

- `paths` (required) — 1 to 10 local file paths (relative paths resolve against the current working directory; leading `@` prefixes are normalized). Total decoded size across all files in one call is capped client-side at 50 MiB, and missing, empty, unreadable, or directory paths are rejected before any request is sent.
- `prompt` (optional) — your exact question about the document(s), for example which cells, rows or figures you need. It is sent unchanged and the answer quotes values from the document. When omitted (or blank), the tool sends an exact-reading instruction instead and returns a structural map: the sheets or pages, column headers and row counts where visible, with the first rows of each sheet or page quoted verbatim (no rounding or paraphrasing). It does not summarize unless `prompt` asks for a summary, for example `Summarize the document's main content.`
- `model` (optional) — qdiv0 model id; defaults to `unlimited:qwen/qwen4-35b` (0 AI credits).
- `timeoutMs` (optional) — request timeout in milliseconds (integer, `1000` to `1800000`; out-of-range numbers clamp to the bounds and invalid values fall back to the next source). Precedence: explicit `timeoutMs` > `QDIV0_DOCUMENT_TIMEOUT_MS` > the automatic timeout.
- Automatic timeout — used only when neither `timeoutMs` nor `QDIV0_DOCUMENT_TIMEOUT_MS` is set, and computed from the request as `clamp(120000 + 30000 * max(0, files - 1) + floor(300000 * bytes / 1048576), 120000, 1800000)` milliseconds. A single small file keeps the 120 s base, every additional file adds 30 s and each MiB of decoded input adds 300 s, capped at 30 minutes (`1800000` ms); the limit never shrinks as files or bytes grow. For example, two files totalling 786432 bytes (0.75 MiB) get 120 s + 30 s + 225 s = 375 s.

Pass the question you need answered. On the backlog B4 spike (2026-12-17) the old no-prompt default, which asked for a summary, returned 0 of 5 planted cell values, while precise questions returned 5 of 5 on every PDF, CSV and workbook that fit the model. The answer still comes from a second model, so it is only as exact as the question. When a document does not fit the model's context window (the gateway answers `context_length_exceeded`, for example a 24,000-cell workbook on the free 262,144-token `unlimited:qwen/qwen4-35b`), the error says so and tells the agent to split the file or ask a narrower question, and names a paid 1M-context model (`subscription:z.ai/glm-5.3-flash`, passed as `model`) that can read it at an AI-credit cost.

Use this tool rather than local scripts. For local PDF, DOCX, PPTX, XLSX (including multi-sheet workbooks) and CSV, `qdiv0_read_document` is the first choice: agents should not shell out to python, pdftotext, openpyxl or libreoffice, or write a parsing script, while the tool is available. The tool says so in its own description, prompt snippet and prompt guidelines, so a model reading this README or the tool list gets the same instruction. When a call fails, the error names `qdiv0_read_document` as what to retry: call it again with one file per call, a higher `timeoutMs` or a narrower prompt, and say why before falling back to another tool. The tool itself never retries a request.

Measured on real multi-sheet workbooks (issue #18), a ~20-sheet XLSX can take 2–4 minutes on its own (one took 143 s alone, and the two 0.75 MiB workbooks succeeded under 300 s together). Several small files are fine in one call; for heavy multi-sheet workbooks prefer one file per call and raise the limit with `timeoutMs` or `QDIV0_DOCUMENT_TIMEOUT_MS`. When a request times out, the error reports the limit that was in effect (automatic or explicit) with its value, the file count and the exact input size, and tells the model to retry `qdiv0_read_document` by sending one file at a time (especially heavy multi-sheet workbooks), narrowing the request, or raising the limit with `timeoutMs` or `QDIV0_DOCUMENT_TIMEOUT_MS`, instead of switching to another tool.

Authentication uses the same key resolution order as chat and `/qdiv0:credits` (stored Pi credential for `qdiv0` first, then `QDIV0_API_KEY`) and works with both account (`tk_`) and personal (`uk_`) keys. The 50 MiB cap is measured on decoded file bytes, so the base64-encoded request body is roughly a third larger, and the whole request must finish inside the timeout (automatic by default and configurable via `QDIV0_DOCUMENT_TIMEOUT_MS` or the optional `timeoutMs` parameter within `1000`–`1800000` ms). When Pi exposes `pi.appendUsage` and the response includes token usage, the tool reports it defensively without failing older Pi builds.
## Web search (`qdiv0_web_search`)

`qdiv0_web_search` is the default web search tool. When a personal `uk_` key is available it uses the fast raw-results lane: `POST /v1/tools/web_search/try` with a JSON `config` object, returning the numbered result list with URLs and snippets directly (no model inference). When there is no personal key, or the raw call fails for any reason (HTTP 401/403, another non-200 response, timeout, network error, empty output, or `No search results found`), it transparently falls back to the inference path: `POST /v1/responses` with `tools: [{ type: "web_search" }]` and `store: false` (zero-logs compatible), using the free `unlimited:qwen/qwen4-35b` model (0 AI credits) and returning a sourced summary with URLs. A raw-lane failure never fails the call when the fallback succeeds; the route header names the reason instead. It runs with Pi's `executionMode: "sequential"` so concurrent search bursts do not degrade the backend.

- `query` (required, non-empty string) — search query or web research question.
- `model` (optional string) — qdiv0 model id for the inference fallback; defaults to `unlimited:qwen/qwen4-35b` (0 AI credits).
- `language` (optional non-empty string) — language code passed through to the service as `language` (for example `en` or `es`); it is accepted as given and not validated beyond being non-empty.
- `topn` (optional integer, `1`–`10`) — number of results requested from the raw-results lane; the service default applies when omitted.
- `timeoutMs` (optional integer, `1000`–`1800000` ms) — total time budget for the whole call, including every retry. Precedence is explicit `timeoutMs` > `QDIV0_WEB_SEARCH_TIMEOUT_MS` > `90000` ms (90 s) default. The environment variable accepts whole digits only and clamps numeric values to `1000`–`1800000`; invalid values fall back to the default. Invalid parameter values return a warning and make no request.

Every successful result begins with one short header line. On the raw lane the header names the provider(s) parsed from the service's result tags, for example `Route: raw (tavily)` or `Route: raw (tavily, searxng)`; raw output without provider tags yields `Route: raw` with no provider named. On the inference lane the header names the model, for example `Route: model (unlimited:qwen/qwen4-35b)`. When the route changed because the raw lane failed or its output looked suspect, the line says why in a few words, for example `Route: model (unlimited:qwen/qwen4-35b) — raw lane: weak provider (searxng)`. The existing result body follows unchanged. Validation warnings and error results keep their own text and carry no Route line.

The provider behind the raw lane is selected by the service, not by this plugin, so results may come from a weak provider: in a 100-search live check, `searxng` returned results unrelated to the query about half the time, while `tavily` was relevant in almost all of them. The raw lane tags each result with its provider, and the tool never returns a suspect output silently. The output is suspect when every raw result comes from `searxng`, or when the returned text shares no meaningful query term (a query word of 3 characters or more, matched as a whole word after ignoring case and accents). Then the raw lane is retried once with the same parameters, the tool falls back to the inference path if the retry is still suspect, and only if the inference path also fails is the suspect raw output returned with an explicit warning naming the weak provider and saying the results may be unrelated.

`timeoutMs` is one total time budget for the whole call: the raw attempts and the inference retries share a single deadline, and every retry (the weak-provider retry above and the transient-failure retry below) runs inside it. When the deadline passes, the tool returns its timeout error and starts no further request.

On the inference path, a timeout spends the rest of the time budget and is not retried. One retry applies to a network error, an HTTP 5xx response, or a bare HTTP 429. A 429 `Retry-After` of up to 30 seconds is honored before the retry; a longer `Retry-After` (or a second failure) returns the error immediately. When the service answers `No search results found`, the tool returns an explicit warning rather than reporting success. When Pi exposes `pi.appendUsage` and the inference response includes token usage, the tool reports it defensively like `qdiv0_read_document`, with 0 cost for free models.

Returned text is capped at 12,000 characters in total, Route header line included. The cap is applied per result: every returned result keeps its numbered entry, title and `URL:` line, only its snippet is cut, and a visible truncation note says so. With `topn` results, no URL is lost to truncation unless the result count itself cannot fit; the note then says how many results were shown of how many.

The tool returns a single page of results; there is no cursor pagination yet. `site:`, date and domain filters are not supported yet, because they need service-side support. The provider is also chosen service-side, so results may come from a weak provider; the weak-provider guard above handles that case.

Authentication uses the existing key resolution: a personal `uk_` key from `QDIV0_USER_API_KEY`, Pi provider auth, or `/login qdiv0` enables the raw lane, while the account key from `/login qdiv0` or `QDIV0_API_KEY` works through the inference fallback; personal keys also work on the fallback. The API key is never logged or returned in results or error messages.

## Creating a deployment

`/qdiv0:create <huggingface-repo-id>` (tool `qdiv0_create`) creates a GPU deployment from a Hugging Face model. It shows Pi's confirmation with the resolved settings and never skips it; the deployment is billed per second while it is active, so stop or delete it when you are done.

One of these two is required:

- `--gpu <public_gpu_id>[:count]` — deploy on that GPU, using the ids `/qdiv0:gpus` shows after `· id=`. Repeat the flag for several offers. This requests manual scheduling.
- `--max-price <eur/h>` — without `--gpu`, this requests smart scheduling: qdiv0 picks a compatible GPU under your price cap.

With neither, nothing is created and the command warns: `Choose a GPU with --gpu <public_gpu_id>[:count] (see /qdiv0:gpus) or cap the price with --max-price <eur/h> to let qdiv0 pick one.` The confirmation summary names the mode (`GPU: <list>` for manual, `GPU: chosen by qdiv0 (max <price> €/h)` for smart).

GGUF repos also need `--gguf-file <file>`, the `.gguf` filename from the repo (for example `Qwen3.6-27B-abliterated-v2-Q4_K_M.gguf`); it is sent as the top-level `gguf_model_path`. Without it qdiv0 answers a 400 that mentions `GGUF model_path required`, and the command adds the hint to pass `--gguf-file`. The same flag (tool parameter `gguf_file`) works with `/qdiv0:update` and `/qdiv0:preview`, which add `This is a GGUF repo: add --gguf-file <file>.` to a 400 that requires it.

`--context-size <tokens>` (tool `context_size`) sets the runtime context size as a positive integer and is sent as `runtime_config: { context_size: <tokens> }`; without it no `runtime_config` is sent. When the create response reports `estimated_required_vram_gb`, the created line ends with ` · est_vram=<n> GB`.

The serving name, the model id on the chat gateway, is always sent. It defaults to `--name`, or without `--name` to the last segment of the repo id. The value is trimmed, lowercased, every character outside `[a-z0-9._/-]` becomes `-`, repeated `-` collapse, and leading or trailing `-` are dropped. An explicit `--serving-name` that is empty after that is rejected with `Invalid value for --serving-name: <value>` before any request. The confirmation summary shows `Model: <repo>`, `Serving name: <normalised>`, `GGUF file: <file>` when set, the GPU choice, `Context size: <tokens>` when set, and the region, serverless and idle-timeout values that were requested.

If `--serverless` or `--idle-timeout` was requested and the create response does not show the requested `serverless_enabled` / `idle_timeout_seconds`, the plugin re-applies just those fields with the same `PATCH /v1/instances/<id>` request `/qdiv0:update` sends, without a second confirmation: you already confirmed them as part of the create. Success appends `Serverless applied (idle timeout <n> s).`; a failure appends `Warning: qdiv0 did not apply serverless; run /qdiv0:update <id> --serverless true --idle-timeout <n>.` and the created deployment id stays visible. Nothing is re-sent when neither was requested or the response already matches.

Other options: `--name <n>`, `--serving-name <n>`, `--serverless`, `--idle-timeout <seconds>`, `--region <r>`, `--min-tflops <n>` and `--min-gpu-class <c>`. The tool takes `huggingface_repo_id` (required), `name`, `serving_name`, `gpu`, `gguf_file`, `context_size`, `max_price_per_hour_eur`, `serverless`, `idle_timeout_seconds`, `region`, `min_tflops` and `min_gpu_class`, meaning the same as the matching flags, plus `confirmed: true` after the user agreed.

## Tiers & Model Filtering

- **Included:** `unlimited:` and `subscription:` chat models (models with `completion` capability). Note: `qdiv0` `unlimited:` models accept `reasoning_effort` values `none`, `low`, `medium`, `high` and `xhigh`; `minimal` and `max` remain rejected. The plugin maps Pi thinking levels to accepted values (`off` → `none`, `minimal` → `low`, `low` → `low`, `medium` → `high`, `high` → `high`, `xhigh` → `xhigh`), so Pi's `xhigh` thinking level is now exposed. Qwen 4 family models (`unlimited:qwen/qwen4-35b` and every `unlimited:qwen/qwen4-35b-*` variant) have an output cap (`maxTokens`) of 65536; every other model keeps 16384.
- **Excluded:** `public:` models and non-chat models (e.g., embeddings, audio transcription, decision models).

### Choosing which models Pi lists

The plugin lists every included model by default. To list fewer, save a filter in `qdiv0.json` inside Pi's agent directory (`~/.pi/agent/qdiv0.json`, or `$PI_CODING_AGENT_DIR/qdiv0.json` when that variable is set), next to Pi's `auth.json`:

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

`/qdiv0:model-filter` edits the file for you:

| Command | Effect |
| --- | --- |
| `/qdiv0:model-filter` | In an interactive Pi session: open a menu of qdiv0 models with their state (`[visible]`, `[hidden]`, or `[hidden by <pattern>]`). Pick a model to hide or show it (saved at once), `Show all models` to clear both lists, or `Done` to close. Without a UI: show the file path, both lists, the effective state and the subcommands (invalid JSON is reported as a warning). |
| `/qdiv0:model-filter hide <pattern>...` | Add patterns to `hiddenModels`. |
| `/qdiv0:model-filter show <pattern>...` | Remove those exact patterns from `hiddenModels`. |
| `/qdiv0:model-filter only <pattern>...` | Replace `visibleModels` with these patterns. |
| `/qdiv0:model-filter all` (or `clear`) | Clear both lists, so every model is listed. |

The command never overwrites a file that is not valid JSON; fix or delete it first. `/qdiv0:models` still shows the raw catalog from the API, unfiltered.

### Model labels & ranking (Pi 1.10.0+)

Every mapped model carries the Pi 1.10.0 `label` and `rank` metadata:

- `unlimited:` models are labeled `unlimited` with `rank: 0`; `subscription:` models are labeled `subscription` with `rank: 1`.
- `/model`, `/scoped-models`, and `--list-models` show the tier label next to the model ID, and model search matches it.
- A lower `rank` sorts first among similar matches, so `--list-models` lists `unlimited:` (0-credit) models ahead of `subscription:` models, and a fuzzy `--model` pattern that matches several of them picks the `unlimited:` one first.

### Unlimited Lite concurrency limit

Unlimited Lite allows only a limited number of simultaneous requests (Lite: 2). Pi can have several qdiv0 requests in flight at once (the main chat, a subagent, a background task, a document read or a web-search model call). When a request fails because of that limit or an HTTP 429, the plugin says in plain words that the plan allows only a limited number of simultaneous requests (Unlimited Lite: 2), that another request (a subagent or a background task) may be using the slot, and to wait for it or retry. The exact gateway response shape for the limit is unverified; the plugin recognises HTTP 429 and concurrency or rate-limit messages. Every other error keeps its normal message. Cache warming also stops while another qdiv0 request from this process is in flight, so a warm replay never takes a slot a real request needs.

### Fusion

`unlimited:fusion` (shown as `Fusion (paid specialists cost AI Credits)`, 262144-token context, based on Qwen4 35B-A3B) is included in Unlimited Basic and Pro under fair use, and the plugin enables image input for it: the bundled snapshot records the `vision` capability that live `/v1/models` reports, and an explicit override keeps image input on if a catalog omits it again. Pi shows it with cost `0`, but that only covers Fusion itself: specialists that are paid model consultations consume AI Credits at their own rates, and Pi cannot know in advance whether a request will trigger one. Ask Fusion to use included models only to avoid that and stay inside the subscription. While it consults a specialist the stream stays open but pauses, so a pause longer than Pi's HTTP idle timeout aborts the response: the default is `300000` ms (5 minutes) and `httpIdleTimeoutMs` in Pi's `settings.json` (`~/.pi/agent/settings.json`, project settings override it) raises or disables it — for example `{ "httpIdleTimeoutMs": 900000 }` for 15 minutes, or `"disabled"` (or `0`) to turn it off; `retry.provider.timeoutMs` defaults to the same value. See "Network and retries" in Pi's `docs/settings.md`.

### Qwen 3.8 27B is an alias of Qwen 4 35B-A3B

qdiv0 still lists `unlimited:qwen/qwen-3.8-27b` in `/v1/models` and routes every request for it to Qwen 4 35B-A3B. The plugin keeps the id registered so a saved default model or an old session keeps working, and labels it `Qwen 3.8 27B (alias of Qwen4 35B-A3B)` in the model list. Model filter patterns still match the unchanged id.

## Costs (AI Credits)

Pi's UI displays model costs with a `$` prefix, but for `qdiv0` these numbers represent **AI credits** per million tokens (from `GET /v1/billing/subscriptions/credits`), not US dollars.

- `unlimited:` models have cost `0`.
- `subscription:` models map `input_per_million`, `output_per_million`, and `cached_input_per_million` (defaulting to `0` when absent).

### Prompt cache and mid-session system notes

qdiv0 caches prompt prefixes automatically and bills cached input at the `cached_input_per_million` rate. When Pi adds a `system` message mid-session (a prompt amendment or a tool change), the plugin rewrites it before it reaches pi-ai: every system message after the first non-system message becomes its own user message marked `[System note]`, at the same position, while the leading system prompt (safety rules, tools) stays untouched. An in-place or merged system message is treated as part of the head by the measured qdiv0 models, so both shapes rewrite the request prefix that the cache keys on and the note turn loses the whole conversation cache; sending the note as a user message keeps that prefix stable (measured on 2026-12-13: glm-5.3-flash and deepseek-v4.1-flash kept full cache hits on the note turn through the plugin's real request path). The rewrite is deliberately universal: the gateway itself moves mid-conversation system messages to the start for at least some models (the Qwen family, per the gateway owner, 2026-12-13) for chat-template compatibility, so a user message is used because it never depends on where the gateway places a system message. qdiv0 now returns `usage.prompt_tokens_details.cached_tokens`, which pi-ai maps to cache reads without extra plugin code.

### Keeping the prompt cache warm

The gateway reuses a cached prefix only when the request bytes for the unchanged part of the conversation are identical, so the plugin keeps every request stable. Before a request is sent, it removes fields that can differ between two sends of the same conversation (`store`, `reasoning_details`, unknown content parts, an empty `tools` list) and gives empty tool-call ids a fixed id built from their position. The model name comes from the bundled snapshot, so a catalog refresh no longer changes the system prompt in the middle of a session.

The plugin also sends the `tools` list sorted by tool name. Pi sends tools in the order they were registered, and that order follows extension loading and MCP connection timing, so the same tools can arrive in a different order after a restart or `/resume`. Tools sit at the start of the prompt, so a new order would miss the whole cached prefix. Each tool definition is sent unchanged.

Every qdiv0 model, paid `subscription:` and free `unlimited:` alike, declares a prompt cache lifetime of 9 minutes (`promptCache.short` = 540 s). Real sessions measured on 2026-12-15 (matching the qdiv0 dashboard) show the gateway drops a cached prefix after about 10 minutes idle: breaks under 10 minutes almost never missed the cache, 10-15 minutes missed 3 of 6, 15-20 minutes 3 of 4, and over 20 minutes 4 of 4. The 1-hour tier stays undeclared until the gateway's long retention is confirmed.

How the plugin keeps the cache warm:

- Pi replays the last request with a 1-token answer at `min(0.9 × lifetime, lifetime − 10 s)`, so about 8 minutes after the last request, then again every 8 minutes. Pi stops 30 minutes after the last real request while idle (at most 3 replays per break) and 60 minutes into an active run. A new real request restarts the schedule.
- On its own, Pi sends a replay only when it expects to save at least `0.05` in the model's cost units, assuming a 15% chance that you continue while idle. Free `unlimited:` models cost 0, so Pi would never warm them, and cheap paid models rarely pass the threshold. The plugin therefore registers Pi's `cache_warming_decision` hook and answers `warm` for qdiv0 models only. Other providers keep Pi's own decision. When another qdiv0 request from this process is still in flight (a chat turn, a subagent, a document read or a web-search model call), the hook answers `stop`, so a warm replay never takes a request slot a real request needs.
- Cost: a replay costs one cache read of the prompt plus one output token. On free `unlimited:` models that is 0 credits. On paid models it is the cached-input price (usually 10-20% of the input price) of the prompt, up to 3 times per idle break, against a miss that bills the whole prompt at the full input price.
- To turn warming off, set Pi's `cacheWarming` setting to `off` (or `streaming` to warm only during active runs). Pi then never asks the plugin.
- The gateway counts cached tokens in blocks of 256. A short prompt therefore settles below 100% (about 88% for a 2,000-token prompt); a 40,000-token prompt settles at about 99.7%.
- Leave `PI_CACHE_RETENTION` unset (or `short`) for qdiv0 models. With `long`, Pi looks for the 1-hour lifetime, which these models do not declare, so it never warms them, and pi-ai adds `prompt_cache_key` and `prompt_cache_retention: "24h"` to the request, which the qdiv0 gateway is not confirmed to support.

The free `unlimited:` models now cache on the gateway too: `unlimited:fusion` sessions report cache reads (observed 2026-12-15). Earlier, on 2026-12-13, the gateway reported `cached_tokens` 0 for them.

Still open: the exact gateway lifetime (about 10 minutes is a measurement, not a published value), whether a 1-token replay resets that lifetime, and whether a replay reaches the same gateway replica as the real request.

The cached tokens reach Pi as cache reads, so the result appears in Pi's session report as a cache hit rate.

## Offline Fallback

A bundled snapshot of usable chat models and credit prices is available synchronously at startup so Pi works offline. When network access is available, `refreshModels` fetches the live `/v1/models` and `/v1/billing/subscriptions/credits` endpoints and falls back to the bundled snapshot if either request fails.

A successful live refresh publishes the live catalog so Pi saves it, and the next startup restores that saved catalog before any network request. A live model that is missing from the bundled snapshot is therefore listed at session start, and `getModels` keeps applying the `qdiv0.json` model filter to the restored or live list. The saved copy is always the unfiltered catalog, so changing or clearing the filter never removes models from it.

The snapshot mirrors the captured live catalog: `unlimited:qwen/qwen-3.8-27b` (`Qwen 3.8 27B (alias of Qwen4 35B-A3B)`), `unlimited:qwen/qwen3.6-35b`, `unlimited:qwen/qwen4-35b`, the Qwen 4 LoRA harness variants `unlimited:qwen/qwen4-35b-pi` (`Qwen4 35B-A3B Pi`), `unlimited:qwen/qwen4-35b-hermes` (`Qwen4 35B-A3B Hermes`) and `unlimited:qwen/qwen4-35b-opencode` (`Qwen4 35B-A3B OpenCode`), `unlimited:fusion`, plus the `subscription:` chat models including `gpt-6.1-sol`/`terra`/`astra`/`luna`, `gpt-6.2-sol`/`astra`, `kimi-k3`/`k3.1-pro`, GLM 5.3 / 5.3 Flash, DeepSeek V4/V4.1 variants, `ergo-1.0`, and `inkling-2-small`. All seven `unlimited:` entries report the `vision` capability, matching live `/v1/models`; `qwen-3.8-27b`, `qwen4-35b` and its three named variants, and `fusion` carry `context_length: 262144`, while `qwen3.6-35b` has `context_length: 256000`. The `qwen4-35b-cyber` variant has no entry in the credits list yet, so it stays live-only.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks a pull request must pass (tests and typecheck) and the version bump rule for code changes. Released versions and their changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).
