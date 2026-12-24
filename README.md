# pi-qdiv0-provider

[![Built with Gentle-AI](https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png)](https://github.com/Gentleman-Programming/gentle-ai)

> Inspired by and built upon the work of [pi-nan-provider](https://github.com/gtrabanco/pi-nan-provider) by gtrabanco, who deserves the credit for this implementation.

pi-qdiv0-provider is the Pi package that connects Pi to QDivZero. It brings QDivZero chat models into Pi's model picker, together with exact document reading, grounded web search, media generation (image, video, speech and transcription), spend and credit control, banked and automatic resets, and GPU deployments.

## What you get

### Chat models in Pi

- **QDivZero models inside Pi**, loaded from your account's live catalog: the free `unlimited:` models and the paid `subscription:` models your plan includes. A saved copy keeps them listed offline. See [docs/models.md](docs/models.md).
- **Only the models you want.** Hide or show model ids and patterns per user with `/qdiv0:model-filter` or the `qdiv0.json` file.
- **A prompt cache that stays warm and is shared.** Pi keeps the qdiv0 prompt cache warm during idle breaks, sessions with the same configuration in different working directories share the cached head (the working directory moves to the first user message), and oversized new tool results are capped before they enter the transcript (`QDIV0_TOOL_RESULT_MAX_BYTES`). See [docs/prompt-cache.md](docs/prompt-cache.md).

### Documents and web search

- **Exact document reading without local scripts.** Read PDF, DOCX, PPTX, XLSX and CSV files through QDivZero. You ask your question; the answer quotes the values in the file instead of summarizing it. See [docs/documents.md](docs/documents.md).
- **Web search you can trust.** Raw results with URLs when you have a personal key, a free QDivZero model as fallback, and an explicit warning when results come from a weak provider. See [docs/web-search.md](docs/web-search.md).

### Create media

- **Images, video, speech and transcription** through QDivZero: generate and edit images, create video with image or video references and optional audio mixing, turn text into speech, and transcribe audio files. See [docs/media.md](docs/media.md) and [docs/video.md](docs/video.md).
- Media models are not chat models, so Pi does not list them in the model picker; use the plugin's own commands and agent tools instead.

### Spend, credits and resets

- **Spend under control and measured per task.** `/qdiv0:spend` (tool `qdiv0_spend`) shows the local spend breakdown per turn/task and the session total from actual gateway usage and official prices, marking unknown amounts. An optional AI-credit soft budget (`QDIV0_SOFT_BUDGET` or `/qdiv0:budget`) asks before a billable action that would exceed it while never blocking free `unlimited:` models. See [docs/spend-control.md](docs/spend-control.md).
- **Local usage history.** `/qdiv0:stats` (tool `qdiv0_stats`) aggregates local qdiv0 usage across Pi sessions: default today, week (last seven local days), month, all history, per-model tokens and cache hit rate, estimated AI credits and cache savings with rate reliability, previous-period comparison, model substring and opaque project/session or agent filters. It never exposes paths or transcripts and labels missing rates unknown, not zero. See [docs/local-stats.md](docs/local-stats.md).
- **Credits, resets and accounts.** Keep working when AI credits run out: turn on automatic resets once and Pi uses a banked reset and continues the interrupted task without asking each time, while keeping the reserve you choose. `/qdiv0:balance` shows your balance and banked resets, `/login qdiv0` stores your keys, and `/qdiv0:me` and `/qdiv0:accounts` show your identity and accounts. See [docs/credits-and-account.md](docs/credits-and-account.md).

### Deployments and GPUs

- **Deployments, GPUs, keys and credits from Pi.** Commands and agent tools list GPUs and serving endpoints, create, start, stop, update, scale or delete GPU deployments, poll their state, and read your usage, API keys and AI credits. See [docs/deployments.md](docs/deployments.md) and [docs/credits-and-account.md](docs/credits-and-account.md).

### Reliability and tool surface

- **Chat failure recovery and diagnostics.** Truncated or silently ended streams, context-length overflow, and reasoning-only or empty responses become clear actionable errors instead of hangs or deceptive empty successes. A bounded pre-stream retry honors `Retry-After` for transient gateway statuses without retrying streamed content, and `/qdiv0:diagnostics` shows sanitized metadata for recent attempts. See [docs/failure-recovery.md](docs/failure-recovery.md).
- **Only two tools visible by default.** `qdiv0_read_document` and `qdiv0_web_search` are shown by default; the remaining tools are discovered on demand with Pi's `tool_search`, while every `/qdiv0:*` command still works. See [docs/tool-exposure.md](docs/tool-exposure.md).

## Quick start

Prerequisites: Pi installed and a QDivZero account. Create a personal API key at <https://platform.qdiv0.com/en/settings/user/api-keys>; `/login qdiv0` asks for it and can create the models key for chat.

1. **Install the package**

   ```bash
   pi install npm:pi-qdiv0-provider
   ```

   To update later, run `pi update --extensions`.

   From GitHub: `pi install git:github.com/cristian055/pi-qdiv0-provider`. From a local clone (development):

   ```bash
   git clone https://github.com/cristian055/pi-qdiv0-provider.git
   pi install ./pi-qdiv0-provider
   ```

2. **Authenticate**

   Start `pi` and run `/login qdiv0`. Login opens the personal key page (`https://platform.qdiv0.com/en/settings/user/api-keys`) and shows the link. Create a personal key (`uk_…`), copy it and paste it:

   - The plugin checks the key at once and greets you with your email.
   - If you belong to more than one account, it asks which account the models are billed to.
   - It offers to create a models key (`tk_…`) for chat with the suggested name `Pi · <computer> · <date>`. Press Enter to accept it or type another name. The new key is stored and never printed. Decline to store only the personal key; chat then needs a models key.

   If you paste a models key (`tk_…`) by mistake, the plugin stores it as the models key and tells you that commands and tools still need the personal key. Any other value is rejected and nothing is saved.

   If both keys are already stored, `/login qdiv0` shows the status of each key (`✓ saved`) and lets you replace one key while the other stays stored. Pasting a models key manually remains available as the advanced option.

   Both keys live in Pi's credential store (`~/.pi/agent/auth.json` under `qdiv0`); the plugin writes no file of its own. Instead of `/login qdiv0`, you can set `QDIV0_API_KEY` (models key) or `QDIV0_USER_API_KEY` (personal key). See [Configuration and environment variables](#configuration-and-environment-variables).

3. **Pick a model**

   Run `/model` in Pi. Models from provider `qdiv0` appear with a tier label next to the model id: `unlimited` for free models (cost 0 AI credits) and `subscription` for paid models billed in AI credits.

4. **Send your first prompt**

   Type a normal message; Pi sends it to the selected qdiv0 model.

5. **Ask about a local document**

   ```text
   Read report.xlsx with qdiv0_read_document and tell me the total in cell B14.
   ```

   Pass your exact question: the answer quotes values from the file. With no question, the tool returns a structural map of sheets or pages with the first rows quoted verbatim. It takes 1 to 10 files (50 MiB total). Details: [docs/documents.md](docs/documents.md).

6. **Search the web**

   ```text
   Search the web for the current QDivZero plan prices and give me the sources.
   ```

   The agent calls `qdiv0_web_search`. The answer starts with a `Route:` line naming the lane and provider that answered. Details: [docs/web-search.md](docs/web-search.md).

## Choosing models

The plugin lists every chat model your key can use, from two tiers:

- `unlimited:`: free models (cost 0 AI credits), such as `unlimited:qwen/qwen4-35b`, its Qwen 4 LoRA harness variants, and `unlimited:fusion`.
- `subscription:`: paid models included in your QDivZero plan, billed in AI credits per million tokens.

`public:` models and non-chat models (embeddings, audio transcription, decision models) are not listed. Media models (image, video, speech and transcription) are not chat models, so Pi does not list them in the model picker; the plugin still makes them available through its own commands and agent tools (`/qdiv0:image` and `qdiv0_image`, `/qdiv0:image-edit` and `qdiv0_image_edit`, `/qdiv0:video` and `qdiv0_video`, `/qdiv0:speech` and `qdiv0_speech`, `/qdiv0:transcribe` and `qdiv0_transcribe`). `/qdiv0:serving` (tool `qdiv0_serving`) shows each media endpoint's kind, billing lane and the command and tool that use it, and `/qdiv0:video` documents video generation in [docs/video.md](docs/video.md). `unlimited:` models show their tier first in lists and searches; a fuzzy model match that fits several models picks the `unlimited:` one first.

Unlimited models accept the Pi thinking levels `off`, `minimal`, `low`, `medium`, `high` and `xhigh`; the plugin maps them to the accepted provider values. Every chat request sends its output cap as `max_tokens`. Qwen 4 family models have an output cap of 65536 tokens, `subscription:openai/*` models have 8192 tokens (the measured effective gateway default on `gpt-6.3-astra`), and every other model keeps 16384; a `models.json` `modelOverrides[...].maxTokens` entry or a per-request `maxTokens` overrides it.

### Choosing which models Pi lists

By default the plugin lists every included model. To list fewer, save a filter in `qdiv0.json` inside Pi's agent directory (`~/.pi/agent/qdiv0.json`, or `$PI_CODING_AGENT_DIR/qdiv0.json` when that variable is set):

```json
{
  "visibleModels": ["unlimited:*", "*kimi*"],
  "hiddenModels": ["*deepseek*flash*"]
}
```

Entries are exact model ids or patterns with `*` wildcards, compared without case. `hiddenModels` always wins; when `visibleModels` is not empty, only its matches are listed. A missing, unreadable or invalid file applies no filter. The file is read again each time the model list is built, so a change applies the next time `/model` opens or after `/reload`.

`/qdiv0:model-filter` edits the file for you:

| Command | Effect |
| --- | --- |
| `/qdiv0:model-filter` | In an interactive Pi session: open a menu of qdiv0 models with their state and pick one to hide or show. Without a UI: show the file path, both lists and the subcommands. |
| `/qdiv0:model-filter hide <pattern>...` | Add patterns to `hiddenModels`. |
| `/qdiv0:model-filter show <pattern>...` | Remove those exact patterns from `hiddenModels`. |
| `/qdiv0:model-filter only <pattern>...` | Replace `visibleModels` with these patterns. |
| `/qdiv0:model-filter all` (or `clear`) | Clear both lists, so every model is listed. |

`/qdiv0:models` lists every chat model with its price and marks the ones the filter hides (`hidden in /model`); `/qdiv0:models --catalog` still shows the raw catalog from the API, unfiltered. More details, including prices, `Fusion` and the `Qwen 3.8 27B` alias: [docs/models.md](docs/models.md).

## Agent tools

On Pi builds that support `pi.registerTool`, the plugin registers these read and write tools for the agent. By default only `qdiv0_read_document` and `qdiv0_web_search` are visible to the model; the other 31 tools (including `qdiv0_spend`, `qdiv0_budget` and `qdiv0_stats`) keep their names and behavior but are deferred, and the agent discovers and loads one on demand with Pi's `tool_search` tool, which the plugin turns on at session start. Commands are not affected: every `/qdiv0:*` command works as before. On Pi builds without `tool_search`, every tool falls back to being declared directly. Details and the measured reduction: [docs/tool-exposure.md](docs/tool-exposure.md). With Pi codemode active, the 31 deferred tools form the `qdiv0` namespace and the plugin leaves `tool_search` inactive; when codemode is off or turned off mid-session, discovery falls back to `tool_search` (or direct tools on hosts without it).

Every tool marks a call that did not do what was asked with Pi's `isError: true` while keeping its text, so a codemode script rejects on HTTP or network errors, invalid arguments, timeouts and declined, expired or impossible confirmations. A valid empty answer (for example no accounts found or no search results) and an advisory warning with a usable result are not errors. Eight data tools (`qdiv0_web_search`, `qdiv0_gpus`, `qdiv0_models`, `qdiv0_balance`, `qdiv0_deployments`, `qdiv0_serving`, `qdiv0_spend`, `qdiv0_stats`) also return `structuredContent` matching a minimal `outputSchema`, so scripts filter data without parsing text; the model text is unchanged except `qdiv0_balance`, which now labels its euro balance and shows AI credits separately (and marks unknown resets explicitly).

| Tool | What it does |
| --- | --- |
| `qdiv0_read_document` | Read and analyze local documents (PDF, DOCX, PPTX, XLSX, CSV and other supported formats) through QDivZero. [docs/documents.md](docs/documents.md) |
| `qdiv0_web_search` | Default web search: raw results via the personal key when available, otherwise the free `unlimited:qwen/qwen4-35b` model. [docs/web-search.md](docs/web-search.md) |
| `qdiv0_video` | Generate video through QDivZero's video-jobs API: submits the job, waits, downloads the MP4 and reports the saved path. Accepts optional documented fields (`seed`, `width`, `height`, `num_inference_steps`, `flow_shift`, `audio_flow_shift`), image/video `references` and an `audio_reference` with the documented limits, lists recent jobs with `action: "list"`, optionally combines a voice track with ffmpeg (`audio`, `audioMode`, `videoAudioVolume`) and accepts short model aliases. Needs a personal `uk_` key. [docs/video.md](docs/video.md) |
| `qdiv0_image` | Generate images through QDivZero's image generations API, save the image file(s) and report path and byte size. Accepts short model aliases, reports the resolved serving name, billing lane and catalog price estimate. Needs a personal `uk_` key. [docs/media.md](docs/media.md) |
| `qdiv0_image_edit` | Edit an image from a local reference photo through QDivZero's image edits API (multipart), save the edited image file(s) and report path and byte size. Accepts `mask`, `strength`, `size`, `seed`, `num_inference_steps`, `guidance_scale`, short model aliases and reports the resolved serving name, billing lane and catalog price estimate. Needs a personal `uk_` key. [docs/media.md](docs/media.md) |
| `qdiv0_speech` | Turn text into narration audio through QDivZero's audio speech API, save the file and report path and byte size. Accepts short model aliases, lists voices (`list_voices`) and takes `timeoutMs`. Needs a personal `uk_` key. [docs/media.md](docs/media.md) |
| `qdiv0_transcribe` | Transcribe a local audio file through QDivZero's audio transcriptions API, print the transcript and optionally save it. Accepts short model aliases and `timeoutMs`. Needs a personal `uk_` key. [docs/media.md](docs/media.md) |
| `qdiv0_spend` | Local spend view per turn/task and session total (input/cached/output, auxiliary calls, media, deployments, unknown costs). No key or network needed. [docs/spend-control.md](docs/spend-control.md) |
| `qdiv0_budget` | Show (no arguments) or change the session AI-credit soft budget (`limit` or `off: true`, never both); changes need `confirmed: true` and the Pi confirm dialog, so the model cannot silently weaken or disable it. Free `unlimited:` models are never blocked. [docs/spend-control.md](docs/spend-control.md) |
| `qdiv0_stats` | Read-only local usage statistics across Pi sessions (default today; week/month/all, model substring, compare, opaque project/session and agent filters). Natural-language `query` and optional `json: true`; reports tokens, hit rate, estimated credits/cache savings and rate reliability, marking missing rates unknown or partial. No key, network, paths or transcripts. [docs/local-stats.md](docs/local-stats.md) |
| `qdiv0_deployments`, `qdiv0_gpus` | List your GPU deployments and the GPU catalog. [docs/deployments.md](docs/deployments.md) |
| `qdiv0_deployment`, `qdiv0_usage` | Show one deployment and its usage (24h, 7d or 30d). |
| `qdiv0_create` | Create a deployment from a Hugging Face repo, auto-start it when it is not starting/running, and default video-generation repos to a 3600 s idle timeout (confirmed). |
| `qdiv0_start`, `qdiv0_stop`, `qdiv0_delete` | Start, stop or delete a deployment (confirmed). |
| `qdiv0_update`, `qdiv0_preview` | Change deployment settings (confirmed) or dry-run an update. |
| `qdiv0_scale`, `qdiv0_wait` | Scale replicas (confirmed) or poll until a deployment reaches a state. |
| `qdiv0_serving`, `qdiv0_serving_create` | List serving endpoints classified by kind with media billing lanes and tool pointers, or create one (confirmed). |
| `qdiv0_balance`, `qdiv0_pricing` | Account billing balance and banked resets (personal key), and public GPU deployment prices in €/hour (no key; not chat prices; for chat prices use `qdiv0_models`). |
| `qdiv0_use_reset` | Redeem one banked reset (confirmed, irreversible). Never call unless the user explicitly asks and confirms. |
| `qdiv0_me`, `qdiv0_accounts` | User identity, current account and accounts behind your personal key. When the gateway rejects API keys on `GET /v1/auth/me` or `GET /v1/accounts`, they fall back to `GET /v1/accounts/current` (and its members route). |
| `qdiv0_models` | Chat model prices and costs in AI credits per 1M tokens, cheapest first: display name, full id, billing lane, input, cached input and output price per million tokens, with a `hidden in /model` marker. `query` filters rows by name or id (for example `deepseek 1214`), `public: true` adds euro-balance public models in their own EUR section, `catalog: true` shows the previous raw `/v1/models` catalog (personal key and active `X-Account-Id`). The default view uses the chat `tk_` key and falls back to the saved catalog offline. [docs/models.md](docs/models.md#chat-model-prices-in-qdiv0models-and-qdiv0_models) |
| `qdiv0_keys`, `qdiv0_key_create`, `qdiv0_key_revoke` | List, create and revoke API keys (create and revoke confirmed). |

Write tools (`qdiv0_create`, the lifecycle tools, `qdiv0_update`, `qdiv0_scale`, `qdiv0_serving_create`, `qdiv0_key_create`, `qdiv0_key_revoke`, `qdiv0_use_reset` and `qdiv0_budget` changes) also require `confirmed: true`, set only after you agreed in chat; it never skips Pi's confirm dialog. They do nothing when you decline, when the dialog times out, or when Pi has no interactive UI. Agents must never redeem a banked reset unless the user explicitly asks and confirms; no qdiv0 agent tool can turn on automatic resets, which you enable with `/qdiv0:auto-reset`, the out-of-credits modal or the `autoReset` key of `qdiv0.json`. Details: [docs/deployments.md](docs/deployments.md) and [docs/credits-and-account.md](docs/credits-and-account.md).

Banked resets use `GET /v1/billing/subscriptions` and `POST /v1/billing/subscriptions/credits/banked-resets/redeem`. Those endpoints are not in qdiv0's public API reference and could change without notice; real-key redeem is unverified, and the code reports a clean error if the server rejects it.

## Commands

`--json` is available on `/qdiv0:models`, `/qdiv0:serving`, `/qdiv0:spend`, `/qdiv0:stats`, `/qdiv0:balance`, `/qdiv0:pricing`, `/qdiv0:deployment`, `/qdiv0:usage`, `/qdiv0:me`, `/qdiv0:accounts`, `/qdiv0:keys` and `/qdiv0:diagnostics`. Chat, `/qdiv0:credits`, `/qdiv0:models` (default price view), `/qdiv0:spend`, `/qdiv0:stats`, `/qdiv0:diagnostics`, `qdiv0_read_document`, `/qdiv0:pricing` and `/qdiv0:model-filter` work without a personal `uk_` key (chat, credits, the default chat price view and document reading use the account `tk_` key; pricing, the model filter, spend, stats and diagnostics need no key). Every other command needs a personal `uk_` key, including `/qdiv0:models --catalog`; an account `tk_` key is rejected with HTTP 401/403.

| Command | What it does |
| --- | --- |
| `/qdiv0:credits` | AI-credit balance for your subscription. |
| `/qdiv0:spend [--json]` | Local spend view for the current turn/task and the session total; marks unknown/unpriced amounts. No key needed. |
| `/qdiv0:budget [<ai credits>\|off]` | Show or set the session AI-credit soft budget; asks before a billable action that would exceed it; free models never blocked. |
| `/qdiv0:stats [today\|week\|month\|all] [model <substring>] [compare] [--project p_…] [--session s_…] [--agent <name>] [--json]` | Local usage statistics across Pi sessions (default today; week = last seven local days), per model with tokens, cache hit rate, estimated AI credits and cache savings baseline/ratio, rate reliability, errors and diagnostics. Missing rates read unknown/partial, never known zero; local estimates only, not billed charges or account balance. No key or network needed. [docs/local-stats.md](docs/local-stats.md) |
| `/qdiv0:balance [--json]` | Account billing balance, banked resets and credits consumed this period (personal key). |
| `/qdiv0:balance use-reset` | Redeem one banked reset (confirmed). |
| `/qdiv0:auto-reset` | Use banked resets automatically when AI credits run out. With no arguments it opens a menu that shows whether it is on, the reserve and your banked resets, and turns it on (asking how many resets to keep), changes the reserve or turns it off. Typed forms: `on <resets to keep>`, `off`, `keep <resets to keep>`. Off by default; details in [docs/credits-and-account.md](docs/credits-and-account.md#automatic-resets). |
| `/qdiv0:pricing [gpus\|models] [query] [--json]` | Public GPU deployment prices in €/hour; no key needed. Not chat prices: use `/qdiv0:models` for chat model prices. |
| `/qdiv0:me` | Current user and current account behind your personal key; falls back to the key-compatible account routes when `/v1/auth/me` rejects API keys. |
| `/qdiv0:accounts` | List your accounts; the active one is marked `*`. With an API key it shows the current account and notes the full list needs the web. |
| `/qdiv0:account-use <id>` | Select the account sent as `X-Account-Id` (in memory only). With an API key only the current account can be selected. |
| `/qdiv0:models [query] [--limit N] [--json] [--public] [--catalog]` | Chat model prices in AI credits per 1M tokens, cheapest first: display name, full id, input, cached input and output, hidden-in-`/model` marker. `--limit` 1–50 (default all), query filters rows, `--public` adds euro-balance public models in their own EUR section, `--catalog` keeps the previous raw `/v1/models` catalog (`--limit` default 15). Falls back to the saved catalog offline and states when it was fetched. [docs/models.md](docs/models.md#chat-model-prices-in-qdiv0models-and-qdiv0_models) |
| `/qdiv0:model-filter [hide\|show\|only <pattern>...\|all\|clear]` | Choose which qdiv0 models Pi lists. No key needed. |
| `/qdiv0:diagnostics [--json]` | Show sanitized metadata for recent chat attempts (attempt, status, request id, retry-after, stream termination, finish/stop reason, response category). In memory only; no prompts, tool payloads, credentials or private headers. No key and no network needed. [docs/failure-recovery.md](docs/failure-recovery.md) |
| `/qdiv0:serving [--json]` | List serving endpoints with kind; media endpoints also show billing lane and their command/tool. |
| `/qdiv0:serving-create <name> --instance <id> [--display-name <text>] [--type <type>]` | Create a serving endpoint (confirmed). |
| `/qdiv0:deployments` | List deployments. |
| `/qdiv0:gpus [--tier <value>] [--min-vram <n>] [--limit <n>] [--refresh]` | GPU catalog, cheapest first. |
| `/qdiv0:deployment <id> [--json]` | Show one deployment. |
| `/qdiv0:usage <id> [--range 24h\|7d\|30d] [--json]` | Deployment usage. |
| `/qdiv0:create <hf-repo> [--gpu <id>[:count]]... [--max-price <eur/h>] [--gguf-file <file>] [--context-size <tokens>] [--name <n>] [--serving-name <n>] [--serverless] [--idle-timeout <seconds>] [--region <r>] [--min-tflops <n>] [--min-gpu-class <c>]` | Create a deployment from a Hugging Face repo and start it when it is not starting/running; needs `--gpu` or `--max-price` (confirmed, billed per second). Video-generation repos default to a 3600 s idle timeout. |
| `/qdiv0:start <id> [--wait]` | Start a deployment (confirmed). |
| `/qdiv0:stop <id> [--wait]` | Stop a deployment (confirmed). |
| `/qdiv0:delete <id>` | Delete a deployment (confirmed, irreversible). |
| `/qdiv0:update <id> [--serverless true\|false] [--idle-timeout <seconds>] [--max-price <eur/h>] [--region <r>] [--spot true\|false] [--gguf-file <file>] [--name <n>] [--serving-name <n>] [--gpu <id>[:count]]...` | Change deployment settings (confirmed). |
| `/qdiv0:preview <id> [--max-price <eur/h>] [--region <r>] [--spot true\|false] [--gguf-file <file>]` | Dry-run an update: recommended GPU and price, no cost. |
| `/qdiv0:scale <id> <replicas>` | Scale replicas (0–20, confirmed). |
| `/qdiv0:keys [--json]` | List API keys (prefix and state). |
| `/qdiv0:key-create` | Create an API key (confirmed; shown once). |
| `/qdiv0:key-revoke <id>` | Revoke an API key (confirmed, irreversible). |
| `/qdiv0:wait <id> [--for running\|stopped] [--timeout-seconds N]` | Poll until the state is reached, failed or timed out (default 600 s, 10–3600). |
| `/qdiv0:video <model> <prompt> [--task t2va\|fl2va\|ref2va] [--duration 4-15] [--aspect-ratio adaptive\|21:9\|16:9\|4:3\|1:1\|3:4\|9:16] [--short-edge 480\|768] [--seed <n>] [--width <px> --height <px>] [--num-inference-steps 1-200] [--flow-shift <n>] [--audio-flow-shift <n>] [--reference <path>]... [--audio-reference <path>] [--audio <path>] [--audio-mode mix\|replace] [--video-audio-volume 0-1] [--output <path>] [--no-wait] [--timeout-ms <ms>]` | Generate video through QDivZero, wait for it, download the MP4 and report its size and path (personal key; the serving deployment bills per second while active). [docs/video.md](docs/video.md) |
| `/qdiv0:video --list` | List the account's recent video jobs (up to 100) with id, status, model, created time and a hint to check one with `--job <id>`. [docs/video.md](docs/video.md) |
| `/qdiv0:video --job <id> [--action status\|cancel\|download] [--output <path>]` | Check, cancel or download an existing video job. |
| `/qdiv0:image <model> <prompt> [--n <count>] [--size <WxH>] [--quality <text>] [--style <text>] [--seed <int>] [--width <int>] [--height <int>] [--steps <int>] [--guidance-scale <number>] [--output <path>]` | Generate image(s) through QDivZero, save them and report each path and byte size, resolved model, billing lane and catalog price estimate (personal key). [docs/media.md](docs/media.md) |
| `/qdiv0:image-edit <model> <image> <prompt> [--mask <path>] [--strength <number>] [--size <WxH>] [--seed <int>] [--steps <int>] [--guidance-scale <number>] [--output <path>]` | Edit a local image through QDivZero, save the edited image(s) and report each path and byte size, resolved model, billing lane and catalog price estimate (personal key). [docs/media.md](docs/media.md) |
| `/qdiv0:speech <model> <text> [--voice <voice>] [--language <lang>] [--instructions <text>] [--format <format>] [--speed <number>] [--seed <int>] [--output <path>] [--timeout-ms <ms>]` or `/qdiv0:speech --voices <model>` | Turn text into narration audio through QDivZero, save it and report path and byte size (personal key). [docs/media.md](docs/media.md) |
| `/qdiv0:transcribe <model> <file> [--language <lang>] [--format json\|verbose_json\|diarized_json] [--timestamps word\|segment]... [--output <path>] [--timeout-ms <ms>]` | Transcribe a local audio file through QDivZero, print the transcript and optionally save it (personal key). [docs/media.md](docs/media.md) |

## Plans and costs

QDivZero plans are sold by QDivZero, not by this plugin. At the time of writing (December 2026), from QDivZero's own pages:

- **Unlimited Lite** is EUR 7.95 per month and includes Qwen 4 35B-A3B (`unlimited:qwen/qwen4-35b`), with up to 2 requests in flight at once.
- **Unlimited Basic** (EUR 14.95 per month) and **Unlimited Pro** (EUR 39.95 per month) include more unlimited models plus a monthly AI-credit allowance.
- **`unlimited:fusion`** is included in Basic and Pro; its paid specialists consume AI credits at their own rates.
- Requests to the old id `unlimited:qwen/qwen-3.8-27b` are served by Qwen 4 35B-A3B.

Prices and plan contents change: check <https://qdiv0.com/en/pricing/> and <https://qdiv0.com/en/blog>/.

In Pi, costs are shown with a `$` prefix, but for `qdiv0` these numbers are **AI credits per million tokens**, not US dollars. `unlimited:` models have cost `0`. Run `/qdiv0:credits` to see your allowance. For prompt-cache billing, the warming cost and the bounded tool-result cap, see [docs/prompt-cache.md](docs/prompt-cache.md).

Run `/qdiv0:spend` (or tool `qdiv0_spend`) for the local spend view: input, cached input, output and reasoning tokens, auxiliary document/web-search calls, media and deployments, separated by AI credits and EUR, with unknown prices marked and never guessed. Set an AI-credit soft budget with `/qdiv0:budget <credits>` (or `QDIV0_SOFT_BUDGET`); before a billable action that would exceed it, Pi asks with the known cost or estimate, and declining sends nothing. Free `unlimited:` calls are never blocked. Details and known limitations (media per-request pricing, euro-balance actions): [docs/spend-control.md](docs/spend-control.md).

For historical local usage across Pi sessions, run `/qdiv0:stats` (or tool `qdiv0_stats`): today by default, week (last seven local days), month or all history, optionally filtered by model substring, opaque project/session id or attributable agent. It reports tokens, cache hit rate, estimated AI credits and cache savings at currently available live/saved/bundled rates with rate reliability, and marks missing or partial pricing unknown/partial instead of zero. Local estimates are not billed charges or account balance. Details: [docs/local-stats.md](docs/local-stats.md).

## Configuration and environment variables

| Variable | What it does |
| --- | --- |
| `QDIV0_API_KEY` | Account key (`tk_…`), used when `/login qdiv0` has not stored one. Chat, model refresh, `qdiv0_read_document`, `/qdiv0:credits` and the web-search fallback use it. |
| `QDIV0_USER_API_KEY` | Personal key (`uk_…`) for `/qdiv0:deployments`, `/qdiv0:gpus`, `/qdiv0:video` / `qdiv0_video`, `/qdiv0:image` / `qdiv0_image`, `/qdiv0:image-edit` / `qdiv0_image_edit`, `/qdiv0:speech` / `qdiv0_speech`, `/qdiv0:transcribe` / `qdiv0_transcribe` and the `qdiv0_web_search` raw-results lane; it wins over the personal key stored by `/login qdiv0`. |
| `QDIV0_DOCUMENT_TIMEOUT_MS` | Optional timeout in milliseconds for `qdiv0_read_document`. Whole digits only, clamped to `1000`–`1800000`; invalid values fall back to the automatic timeout. |
| `QDIV0_WEB_SEARCH_TIMEOUT_MS` | Optional total time budget in milliseconds for `qdiv0_web_search`. Whole digits only, clamped to `1000`–`1800000`; invalid values fall back to the `90 s` default; an explicit `timeoutMs` wins. |
| `QDIV0_SOFT_BUDGET` | Optional initial AI-credit soft budget for the session (non-negative number; `off`, blank or invalid means no budget). `/qdiv0:budget` changes it for the live session in memory. |
| `QDIV0_TOOL_RESULT_MAX_BYTES` | Optional cap in UTF-8 bytes for the text of each new tool result while a qdiv0 model is active (default `16384`, minimum `512`; `0`, `off`, `false` or `disabled` turns it off; invalid values fall back to the default). Truncation happens before the result is sent, with a note saying how to read the omitted part; it never rewrites earlier turns. The final `codemode` result is not capped (Pi budgets and saves it); nested calls inside a script keep the cap. See [docs/prompt-cache.md](docs/prompt-cache.md). |
| `PI_CODING_AGENT_DIR` | Pi's agent directory; the model filter and the `autoReset` setting live there in `qdiv0.json`, next to the reset signal and lock files shared by Pi sessions (default `~/.pi/agent`). |

Neither key is ever logged, printed, or sent anywhere except as the `Authorization: Bearer` header to the qdiv0 API.

Pi settings that affect qdiv0 models:

- `cacheWarming`: set it to `off` to disable cache warming, or `streaming` to warm only during active runs.
- Leave `PI_CACHE_RETENTION` unset (or `short`). With `long`, Pi looks for a 1-hour cache lifetime that qdiv0 models do not declare, so it never warms them.
- `httpIdleTimeoutMs` (in `settings.json`, default `300000` ms): raise it if a long `Fusion` consultation pauses past Pi's HTTP idle timeout, for example `900000` for 15 minutes.

Or add `qdiv0.json` with `visibleModels` and `hiddenModels`; see [Choosing which models Pi lists](#choosing-which-models-pi-lists).

## Troubleshooting and FAQ

| Symptom | What it means and what to do |
| --- | --- |
| `qdiv0 capacity limit (HTTP 429)…`: QDivZero has no capacity for this model right now; this is not your plan's simultaneous-request limit | Provider capacity, not your plan limit. The provider's reason is kept. Retry later or use another model. |
| `qdiv0 concurrency limit (HTTP 429)…` or a non-429 message such as `409: concurrency limit exceeded`: the provider named concurrency or simultaneous requests | The plan limit on simultaneous requests counts per account: Lite 2, Basic and Pro 5. Another request from Pi (a subagent or a background task) may hold a slot. Wait for it or retry. |
| `qdiv0 rate limit (HTTP 429)…` with any other provider reason | The cause is not stated. The provider's reason is kept; retry later. |
| `402: {"message":"insufficient AI Credits"}` | Your plan's AI credits for this period ran out. With an interactive Pi session and at least one active banked reset, the plugin shows one short modal: `Out of AI credits — use a banked reset?`, then `6 resets available · next expires Dec 20, 7:00 PM GMT-5` and, when credits were spent, `Restores up to 7,234 spent credits.` Choose `Use 1 reset` to redeem with the usual safeguards; a confirmed reset restores spent credits and resumes the interrupted task. One reset restores the whole account: every other Pi session on it that ran out (modal open, `Not now`, or no UI) resumes on its own without spending another reset ([details](docs/credits-and-account.md#several-pi-sessions-on-one-account)). Choose `Always reset automatically` to turn on automatic resets: Pi asks how many resets to keep in reserve, then resets and continues by itself from then on (see `/qdiv0:auto-reset`). Without an interactive UI (or when the modal cannot be shown) and with at least one active reset, the error text keeps the gateway message and adds one line: `You have 6 banked resets (next expires Dec 20, 7:00 PM GMT-5). Run /qdiv0:balance use-reset to restore spent credits.` With zero active resets, no modal appears, the session still waits for AI credits and resumes on its own, and the error adds `AI credits renew on <period end>.` when the payload has it; with no resets and no renewal date, or after a failed lookup, the message stays unchanged. A missing `banked_resets` field means zero resets; only an HTTP or network error or a malformed field means unknown. When no credits were spent this period, no modal appears and the error adds one line: `A reset would not help: no credits were spent this period.` |
| `qdiv0 … (needs/require) a personal uk_ key … (HTTP 401)` or `(HTTP 403)` | The command or tool needs your personal `uk_` key. Run `/login qdiv0` and paste it from <https://platform.qdiv0.com/en/settings/user/api-keys>, or set `QDIV0_USER_API_KEY`. `qdiv0_models` with `catalog: true` (or `/qdiv0:models --catalog`) and `qdiv0_accounts` also send the active account as `X-Account-Id`; if the 401 persists after the key is stored, select one with `/qdiv0:account-use <id>`. The default `/qdiv0:models` price view uses the chat account `tk_` key instead. |
| `/qdiv0:accounts` says the full list needs the web | The gateway rejects API keys on `GET /v1/accounts`; the plugin shows the current account from `GET /v1/accounts/current`. Manage or switch accounts in the web console at <https://platform.qdiv0.com>. |
| `/login qdiv0` rejects the key with HTTP 401 or 403 | The key is incomplete or revoked. Copy the whole personal key from <https://platform.qdiv0.com/en/settings/user/api-keys> and run `/login qdiv0` again; nothing is stored. |
| `/login qdiv0` says the created models key is missing its secret | QDivZero created the key but did not return it. Revoke it by the name shown in the message under <https://platform.qdiv0.com/en/account/api-keys> and run `/login qdiv0` again. |
| `Missing qdiv0 API key. Run /login qdiv0 or set QDIV0_API_KEY.` | No account key is stored and `QDIV0_API_KEY` is unset. |
| A model is missing from `/model` | Check the model filter: `/qdiv0:model-filter` shows it. `hiddenModels` wins, and a non-empty `visibleModels` lists only its matches. `/qdiv0:models` lists hidden models with a `hidden in /model` marker; `/qdiv0:models --catalog` shows the raw API catalog, unfiltered. After editing, reopen `/model` or run `/reload`. |
| `qdiv0 stream closed before a finish_reason arrived` or `qdiv0 response stopped at the model output token limit` | The reply was incomplete. The provider never retries data that already streamed, to avoid a duplicate billed request; run `/qdiv0:diagnostics` to see the attempt, then send the message again or ask for a smaller step. Recoverable length stops are left to Pi's one-shot compact-and-retry. |
| `qdiv0 context length exceeded` | The conversation is too long for the selected model. Run `/compact` or reduce the context before sending again; Pi's overflow compaction still recognizes the message. |
| `qdiv0 returned only reasoning and no final answer` or `qdiv0 produced an empty response` | The model finished without usable answer text or tool call. Retry with a lower thinking level or another model, and inspect `/qdiv0:diagnostics` for the recorded response shape. |
| A transient gateway failure lasts through the retry, or the server asks to wait more than 30 seconds | The provider retried at most once before the stream started, honoring `Retry-After` up to 30 seconds. Wait and try again manually; `/qdiv0:diagnostics` shows each attempt, status, retry-after and termination. |
| `qdiv0 document request does not fit the model's context window …` | The document is larger than the model context. Split the file and call the tool once per part, or ask a narrower question, or retry with `model: "subscription:z.ai/glm-5.3-flash"` (1M context, costs AI credits). |
| A `qdiv0_read_document` timeout error | Send one file per call (especially heavy multi-sheet workbooks), narrow the request, or raise the limit with `timeoutMs` or `QDIV0_DOCUMENT_TIMEOUT_MS`. |
| Web search results say "raw lane: weak provider (searxng)" or "results may be unrelated" | The service chose a weak provider for the raw lane. The tool retried once and fell back to the model lane; the warning means nothing better was available. |
| `qdiv0_web_search` returns `No search results found` | The service answered with no results; the tool returns an explicit warning, not a success. |
| Creating a GGUF deployment fails with a 400 mentioning `GGUF model_path required` | Pass `--gguf-file <file>` (tool parameter `gguf_file`) with the `.gguf` filename from the repo. |
| `/qdiv0:create` creates nothing and warns about `--gpu` or `--max-price` | Pass `--gpu <public_gpu_id>[:count]` (ids come from `/qdiv0:gpus`) or `--max-price <eur/h>`. |
| `qdiv0_create` fails with HTTP 400 `invalid GPU selection` | The chosen GPU or price cap is not compatible with this model. Raise `max_price_per_hour_eur` (or `--max-price`) so qdiv0 picks a compatible GPU, or choose a compatible GPU id from `/qdiv0:gpus`. |
| `qdiv0_create` reports `The create request outcome is unknown` | The request may or may not have created a deployment. Run `/qdiv0:deployments` to confirm before retrying. |
| `Could not start deployment …: insufficient balance (HTTP 402)` | Add balance in QDivZero; check `/qdiv0:balance` with a personal key. |
| `/qdiv0:spend` shows an amount as `unpriced` or unknown | The official price for that model is not published, the gateway did not report usage, or the path is a media/deployment action whose per-request cost is not reported. The plugin never invents a price; see [docs/spend-control.md](docs/spend-control.md). |
| `/qdiv0:stats` shows `estimated AI credits: unknown` or `rate reliability: partial` | No published current rate exists for a model (or cached input/cache-write tokens lack their rate), or records mix priced and unpriced models; zero records also keep reliability unknown. Unknown is never shown as a known zero; local estimates use currently available rates and are not billed charges or account balance. See [docs/local-stats.md](docs/local-stats.md). |
| A billable action says `qdiv0 soft budget` and asks, or is refused | The AI-credit soft budget (`QDIV0_SOFT_BUDGET` or `/qdiv0:budget`) would be exceeded or the cost is unknown. Confirm to continue; declining sends no paid request. Free `unlimited:` models never ask. Set `/qdiv0:budget off` to clear it. |
| A write tool refuses: "needs an interactive Pi session to confirm" or "requires explicit confirmation (confirmed=true)" | Write tools act only in an interactive Pi session after the confirm dialog, and need `confirmed: true` from the agent. |
| API-key create or revoke returns 401/403 | It needs a personal `uk_` key; an account key is rejected. |
| `qdiv0_video` reports a job is still running after a timeout | The wait limit (`timeoutMs`, default 600000 ms) passed. The job was not cancelled or resubmitted; check it later with `/qdiv0:video --job <id> status` or `qdiv0_video` with `jobId` and `action: "status"`. A 15 s job can outlive a 900 s deployment idle timeout; video deployments created by `/qdiv0:create` default to 3600 s. |
| An image, image edit, speech or transcription call fails for balance or credits | The error names the complementary serving endpoint of the same model when `/qdiv0:serving` reports one (for example `public:h3-image` → `subscription:minimax/h3-image`), or points to `/qdiv0:balance` and `/qdiv0:credits`. Nothing was generated, edited or saved. |
| A video job fails with `Insufficient balance or video billing unavailable` | `public:` video models bill against your euro balance; `subscription:` models bill against AI credits. Use the `subscription:` variant of the same model (for example `subscription:minimax/h3-lite`) when your account has credits. |
| `qdiv0_video` with `audio` fails with an ffmpeg error | ffmpeg must be installed and on `PATH`; the tool never installs it. Validation of the audio path, format, mode and volume runs before any request, and a missing or failing ffmpeg leaves no partial combined file. See [docs/video.md](docs/video.md). |
| `qdiv0_video` fails with `Video generation failed at the runtime` | Check the job error with `/qdiv0:video --job <id> status`. A transparent PNG reference is a known cause: the tool warns when a PNG has an alpha channel, so replace it with the same logo flattened onto an opaque JPEG frame, and keep the serving deployment active while the job runs. |
| A saved session uses `qwen-3.8-27b` | qdiv0 routes it to Qwen 4 35B-A3B; the id stays registered and labelled `Qwen 3.8 27B (alias of Qwen4 35B-A3B)`. |

More detail: [docs/credits-and-account.md](docs/credits-and-account.md), [docs/documents.md](docs/documents.md), [docs/web-search.md](docs/web-search.md), [docs/video.md](docs/video.md), [docs/media.md](docs/media.md), [docs/deployments.md](docs/deployments.md), [docs/models.md](docs/models.md), [docs/prompt-cache.md](docs/prompt-cache.md).

## Offline fallback

A bundled snapshot of usable chat models and credit prices is available synchronously at startup, so Pi works offline. When network access is available, `refreshModels` fetches the live `/v1/models` and `/v1/billing/subscriptions/credits` endpoints and falls back to the snapshot if either request fails.

A successful live refresh publishes the live catalog so Pi saves it, and the next startup restores that saved catalog before any network request. A live model that is missing from the snapshot is therefore listed at session start, and the `qdiv0.json` filter is still applied to the restored or live list. The saved copy is always the unfiltered catalog. Snapshot model ids and limits: [docs/models.md](docs/models.md#bundled-offline-snapshot).

## Documentation

- [docs/documents.md](docs/documents.md) — `qdiv0_read_document`: parameters, timeout formula, workbooks, context limit.
- [docs/web-search.md](docs/web-search.md) — `qdiv0_web_search`: lanes, quality guard, timeouts, retries, output limits.
- [docs/video.md](docs/video.md) — `qdiv0_video` and `/qdiv0:video`: video jobs, parameters, API limits, tasks, timings and serving endpoints.
- [docs/media.md](docs/media.md) — serving endpoint classification and billing lanes, `qdiv0_image`, `qdiv0_image_edit`, `qdiv0_speech` and `qdiv0_transcribe` with their commands and confirmed API fields.
- [docs/deployments.md](docs/deployments.md) — deployments, GPUs, serving endpoints and confirmation.
- [docs/credits-and-account.md](docs/credits-and-account.md) — credits, balance, pricing, accounts and API keys.
- [docs/spend-control.md](docs/spend-control.md) — spend view, soft budget, confirmations, unknown prices and limitations.
- [docs/local-stats.md](docs/local-stats.md) — `/qdiv0:stats` and `qdiv0_stats`: local usage periods, model/agent/project/session filters, natural-language queries, estimates, rate reliability and privacy.
- [docs/models.md](docs/models.md) — tiers, labels, Fusion, Qwen 3.8 27B alias, filter details and the offline snapshot.
- [docs/prompt-cache.md](docs/prompt-cache.md) — prompt cache, mid-session notes, warming internals and measurements.
- [docs/failure-recovery.md](docs/failure-recovery.md) — chat failure recovery, Pi retry coordination, sanitized `/qdiv0:diagnostics` fields and limitations.
- [docs/migration.md](docs/migration.md) — migrating from `qdivzero-cli`.
- [docs/README.md](docs/README.md) — path-protection records for contributors.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks a pull request must pass (tests and typecheck) and the changelog rule for code changes; the Release workflow assigns the package version. Released versions and their changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).
