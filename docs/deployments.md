# Deployments, GPUs and serving endpoints

All commands and tools on this page need a personal `uk_` key (`tk_` keys get HTTP 401/403). Create one in the qdiv0 platform under **User settings → API Keys** and add it with `/login qdiv0` or `QDIV0_USER_API_KEY`.

## Listing deployments and GPUs

`/qdiv0:deployments` (agent tool `qdiv0_deployments`) calls `GET /v1/instances` and lists what you have running: one line per deployment with its name, serving name, state, GPU id and count, and hourly price, plus the failure reason when the API reports one. It takes no arguments and calls the API on every call.

`/qdiv0:gpus` (agent tool `qdiv0_gpus`) calls `GET /v1/instance-config/gpus` and lists the GPU catalog cheapest first, one line per offer with its display name, GPU count, VRAM, hourly price, provider codename, capacity tier, and market type, ending with `· id=<public_gpu_id>` when the offer has one. That id is what `/qdiv0:create --gpu` takes. Offers without a numeric price are listed last. Optional arguments, in any order:

- `--tier <value>`: keep only offers whose `capacity_tier` equals `<value>`.
- `--min-vram <number>`: keep only offers whose total VRAM (`vram_gb * gpu_count`) is at least `<number>`.
- `--limit <integer>`: show at most that many lines (default `15`, clamped to `1`–`50`).
- `--refresh`: ignore the cached catalog and download it again.

An unparsable `--min-vram` or `--limit` value shows a warning and makes no API call.

The catalog is kept in memory for 10 minutes per key: the first line ends with `· fresh` after a download and with `· cached <n> min ago` when the copy downloaded `<n>` whole minutes ago is reused, and `--refresh` downloads it again and replaces that copy. The filters apply to the cached catalog, nothing is written to disk, and `/qdiv0:deployments` always calls the API. The catalog response is several MB, so a download may take ~20–30 s while a cached answer is immediate.

Both commands resolve the key in this order: `QDIV0_USER_API_KEY`, then the personal key stored by `/login qdiv0`, then the account key (stored, then `QDIV0_API_KEY`). Listing deployments and GPUs requires a personal `uk_` key; account `tk_` keys are rejected with HTTP 401. The key is only sent in the `Authorization: Bearer` header, and notifications and errors report just the HTTP status and, when the API returns one, its JSON `message`; never the key.

## Agent tools for deployments and GPUs

The same listings are available to the agent as read-only tools, so it can check your deployments and the GPU catalog without a human running a command. They are registered only on Pi builds that support `pi.registerTool` and they cannot deploy, start, stop or delete anything.

- `qdiv0_deployments`: takes no parameters and returns the same text `/qdiv0:deployments` shows. It calls the API on every call.
- `qdiv0_gpus`: optional parameters `tier` (string), `minVram` (number), `limit` (integer) and `refresh` (boolean), meaning exactly what `--tier`, `--min-vram`, `--limit` and `--refresh` mean for the command, clamped and validated the same way. It shares the command's in-memory catalog cache, so the returned text may say `· cached <n> min ago` when the catalog it shows is up to 10 minutes old; `refresh: true` downloads it again.

Both tools resolve the key exactly like the commands and return the command's text verbatim, including the missing-key warning, the personal-key 401/403 message, an invalid-value warning and fetch errors. Tool results contain the same information as a notification, so they never include the key or its hash.

## Showing one deployment and its usage

- `/qdiv0:deployment <id> [--json]` (tool `qdiv0_deployment`): show one deployment. The tool takes `id` and optional `json: true`.
- `/qdiv0:usage <id> [--range 24h|7d|30d] [--json]` (tool `qdiv0_usage`): usage for one deployment. The range defaults to `24h`; any other value except `24h`, `7d` or `30d` is rejected with a warning. The tool takes `id`, optional `range` and optional `json: true`.

## Creating a deployment

`/qdiv0:create <huggingface-repo-id>` (tool `qdiv0_create`) creates a GPU deployment from a Hugging Face model. It shows Pi's confirmation with the resolved settings and never skips it; the deployment is billed per second while it is active, so stop or delete it when you are done.

One of these two is required:

- `--gpu <public_gpu_id>[:count]`: deploy on that GPU, using the ids `/qdiv0:gpus` shows after `· id=`. Repeat the flag for several offers. This requests manual scheduling.
- `--max-price <eur/h>`: without `--gpu`, this requests smart scheduling: qdiv0 picks a compatible GPU under your price cap.

With neither, nothing is created and the command warns: `Choose a GPU with --gpu <public_gpu_id>[:count] (see /qdiv0:gpus) or cap the price with --max-price <eur/h> to let qdiv0 pick one.` The confirmation summary names the mode (`GPU: <list>` for manual, `GPU: chosen by qdiv0 (max <price> €/h)` for smart).

If the gateway answers HTTP 400 with `invalid GPU selection`, the chosen GPU or price cap is not compatible with this model: the plugin adds `The chosen GPU or price cap is not compatible with this model. Raise max_price (--max-price) so qdiv0 can pick a compatible GPU, or choose a compatible GPU id from /qdiv0:gpus.` For example, `max_price_per_hour_eur` 0.25 failed with `invalid GPU selection` on the observed model while 0.80 worked.

GGUF repos also need `--gguf-file <file>`, the `.gguf` filename from the repo (for example `Qwen3.6-27B-abliterated-v2-Q4_K_M.gguf`); it is sent as the top-level `gguf_model_path`. Without it qdiv0 answers a 400 that mentions `GGUF model_path required`, and the command adds the hint to pass `--gguf-file`. The same flag (tool parameter `gguf_file`) works with `/qdiv0:update` and `/qdiv0:preview`, which add `This is a GGUF repo: add --gguf-file <file>.` to a 400 that requires it.

`--context-size <tokens>` (tool `context_size`) sets the runtime context size as a positive integer and is sent as `runtime_config: { context_size: <tokens> }`; without it no `runtime_config` is sent. When the create response reports `estimated_required_vram_gb`, the created line ends with the suffix `· est_vram=<n> GB`.

The serving name, the model id on the chat gateway, is always sent. It defaults to `--name`, or without `--name` to the last segment of the repo id. The value is trimmed, lowercased, every character outside `[a-z0-9._/-]` becomes `-`, repeated `-` collapse, and leading or trailing `-` are dropped. An explicit `--serving-name` that is empty after that is rejected with `Invalid value for --serving-name: <value>` before any request. The confirmation summary shows `Model: <repo>`, `Serving name: <normalised>`, `GGUF file: <file>` when set, the GPU choice, `Context size: <tokens>` when set, and the region, serverless and idle-timeout values that were requested.

If `--serverless` or `--idle-timeout` was requested and the create response does not show the requested `serverless_enabled` / `idle_timeout_seconds`, the plugin re-applies just those fields with the same `PATCH /v1/instances/<id>` request `/qdiv0:update` sends, without a second confirmation: you already confirmed them as part of the create. Success appends `Serverless applied (idle timeout <n> s).`; a failure appends `Warning: qdiv0 did not apply serverless; run /qdiv0:update <id> --serverless true --idle-timeout <n>.` and the created deployment id stays visible. Nothing is re-sent when neither was requested or the response already matches.

When the repo id names a video-generation model (for example `Wan-AI/Wan2.2-T2V-A14B`, an `i2v`/`t2v` variant, or a repo containing `video`, `ltx`, `cogvideo`, `hunyuan`, `animatediff`, `mochi`, `seedance` or `sora`), the create defaults the idle timeout to 3600 s unless you pass `--idle-timeout` (tool `idle_timeout_seconds`), which still wins. The default is shown in the confirmation summary as `Idle timeout: 3600 s` and sent as `idle_timeout_seconds`.

After a successful create, the plugin starts the deployment when the create response reports a state other than `starting` or `running` (for example `non_bootstrap` with `started_at: null`). It sends `POST /v1/instances/<id>/start` with the active account as `X-Account-Id`, without a second confirmation, and appends `Started deployment <id>.` to the created line (or a warning after the follow-up step above). If the automatic start fails, the result keeps the created deployment and prints the exact next command: `Run /qdiv0:start <id>.`

If a create request times out, is aborted after it was sent, or answers 5xx, 408 or 429, the outcome is unknown: the result warns `The create request outcome is unknown: qdiv0 may not have received it, so a deployment may or may not exist; if it does, it may be billing. Run /qdiv0:deployments to confirm before retrying.` It never claims that a deployment exists.

Other options: `--name <n>`, `--serving-name <n>`, `--serverless`, `--idle-timeout <seconds>`, `--region <r>`, `--min-tflops <n>` and `--min-gpu-class <c>`.

The tool takes `huggingface_repo_id` (required), `name`, `serving_name`, `gpu`, `gguf_file`, `context_size`, `max_price_per_hour_eur`, `serverless`, `idle_timeout_seconds`, `region`, `min_tflops` and `min_gpu_class`, meaning the same as the matching flags, plus `confirmed: true` after the user agreed.

## Changing settings

`/qdiv0:update <id>` (tool `qdiv0_update`) changes deployment settings and asks for confirmation:

| Flag | Value | Notes |
| --- | --- | --- |
| `--serverless` | `true` or `false` | Enable or disable serverless (start on demand, stop when idle). |
| `--idle-timeout` | whole seconds | Seconds of inactivity before an idle stop. |
| `--max-price` | positive EUR/hour | Price cap for smart scheduling. |
| `--region` | string | Preferred region (smart scheduling). |
| `--spot` | `true` or `false` | Allow spot capacity. |
| `--gguf-file` | string | GGUF filename from the repo. |
| `--name` | string | New deployment name. |
| `--serving-name` | string | New serving name. |
| `--gpu` | `<gpu-id>[:count]` | Repeatable; changes GPU preferences. |

`/qdiv0:preview <id>` (tool `qdiv0_preview`) dry-runs an update at no cost and returns the recommended GPU, price and warnings. It accepts only `--max-price`, `--region`, `--spot` and `--gguf-file` (tool parameters `max_price`, `region`, `spot`, `gguf_file`).

## Lifecycle and waits

`/qdiv0:start <id> [--wait]`, `/qdiv0:stop <id> [--wait]` and `/qdiv0:delete <id>` (tools `qdiv0_start`, `qdiv0_stop`, `qdiv0_delete`) start, stop or delete a deployment. Delete cannot be undone; a start bills per second while the instance is active. Start and stop accept `--wait` (tool parameter `wait: true`) to poll until the instance reaches the target state.

`/qdiv0:wait <id> [--for running|stopped] [--timeout-seconds N]` (tool `qdiv0_wait` with `id`, `for`, `timeoutSeconds`) polls until the state is reached, the deployment fails, or the timeout passes. The target defaults to `running`; the timeout defaults to 600 seconds and is clamped to 10–3600. Polling stops immediately on a fatal 4xx error other than 408/429.

`/qdiv0:scale <id> <replicas>` (tool `qdiv0_scale`) sets the desired replica count, an integer from 0 to 20.

## Serving endpoints

- `/qdiv0:serving [--json]` (tool `qdiv0_serving`, `json: true`): list serving endpoints: name, state, enabled flag, public prices per million tokens and kind. Each endpoint is classified as `chat`, `embedding`, `image`, `video`, `audio` or `other` from the API type fields when present, otherwise from the served model name or family; unknown endpoints stay `other` and are never guessed as `chat`. Media endpoints also show their billing lane (`euro_balance` for `public:`/`public_model`, `ai_credits` for `subscription:`, `free` for `unlimited:`) when the serving name does not already state it, and point to the command and tool that use them: image → `/qdiv0:image` (`qdiv0_image`), video → `/qdiv0:video` (`qdiv0_video`), speech → `/qdiv0:speech` (`qdiv0_speech`), transcription → `/qdiv0:transcribe` (`qdiv0_transcribe`). `--json` keeps every raw endpoint field and adds `kind`, plus `media_kind`, `billing_lane`, `command` and `tool` for media endpoints. Media endpoints are not registered as selectable chat models in Pi.
- `/qdiv0:serving-create <name> --instance <id> [--display-name <text>] [--type <type>]` (tool `qdiv0_serving_create` with `name`, `instance_id`, optional `display_name`, `target_type` and `confirmed: true`): publish a model name routed to one of your deployments. The deployment is billed per second while active; requires confirmation.

## Spend view and soft budget

Deployment create and scale actions appear in `/qdiv0:spend` (tool `qdiv0_spend`) under `deployments` with any known hourly price or price cap from the confirmation (`hourly_price=…`). They are marked `unpriced` in the spend totals because the gateway does not report measured per-request deployment cost. The AI-credit soft budget (`QDIV0_SOFT_BUDGET`, `/qdiv0:budget`) does not gate deployments because deployments bill the euro balance; their existing confirmation and price cap/price lines remain the cost control. See [spend-control.md](spend-control.md).

## Confirmation rules

Create, start, stop, delete, update, scale, serving-create, key-create and key-revoke cost money or cannot be undone. Each one shows Pi's confirm dialog and does nothing when it is declined, times out, or when Pi has no interactive UI. Write tools also require `confirmed: true`, set only after the user agreed in chat; it never skips the dialog.

Insufficient balance is reported as `Could not <action> deployment <id>: insufficient balance (HTTP 402).`
