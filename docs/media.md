# Image, speech and transcription through QDivZero (`qdiv0_image`, `qdiv0_image_edit`, `qdiv0_speech`, `qdiv0_transcribe`)

QDivZero serves media models (image generation, video, speech synthesis and audio transcription) that are not chat models, so Pi does not list them in the model picker. The plugin makes them usable through its own commands and agent tools:

| Media | Command | Agent tool | Doc |
| --- | --- | --- | --- |
| Image generation | `/qdiv0:image` | `qdiv0_image` | This page |
| Image editing | `/qdiv0:image-edit` | `qdiv0_image_edit` | This page |
| Video generation | `/qdiv0:video` | `qdiv0_video` | [video.md](video.md) |
| Speech synthesis | `/qdiv0:speech` | `qdiv0_speech` | This page |
| Audio transcription | `/qdiv0:transcribe` | `qdiv0_transcribe` | This page |

`/qdiv0:serving` (tool `qdiv0_serving`) classifies every serving endpoint as `chat`, `embedding`, `image`, `video`, `audio` or `other` from the API type fields (`workload_kind`, `endpoint_type` when it is a model type) and, when those are absent, from the served model name or family. Unknown endpoints stay `other` and are never guessed as `chat`. For media endpoints it also shows the billing lane (`euro_balance`, `ai_credits` or `free`) when the serving name does not already state it, and points at the matching command and tool. `--json` keeps every raw endpoint field and adds `kind`, plus `media_kind`, `billing_lane`, `command` and `tool` for media endpoints. Media endpoints are never registered as selectable chat models in Pi.

## Spend and soft budget

Media calls appear in `/qdiv0:spend` (tool `qdiv0_spend`) under `media` and are marked `unpriced` because the gateway does not report a reliable per-request media price or usage. With an AI-credit soft budget set (`QDIV0_SOFT_BUDGET` or `/qdiv0:budget`), billable `subscription:` and unprefixed media calls ask for confirmation before any request, showing that the per-request price is unknown; declining sends no request and changes no counter. `unlimited:` media is free and never asks. `public:` media bills the euro balance, so the AI-credit budget does not gate it; its price remains unpriced in the spend view rather than guessed. See [spend-control.md](spend-control.md).

All four tools need a personal `uk_` key (same resolution as the other personal-key commands: `QDIV0_USER_API_KEY`, the key stored by `/login qdiv0`, then the account key) and send the active account as `X-Account-Id` (select it with `/qdiv0:account-use`). Validation failures return a warning that says `Nothing was sent.` and make no request. Failed requests return an error and never claim success.

## Model aliases

Media serving names are long (`subscription:valendra/duende-expressive-1.7b-experimental`, `subscription:minimax/h3-lite`, `subscription:openai/whisper-large-v3`). `qdiv0_video`, `qdiv0_image`, `qdiv0_image_edit`, `qdiv0_speech` and `qdiv0_transcribe` accept a short alias instead:

- A name containing `:` (for example `subscription:minimax/h3-lite` or `public:h3-lite`) is used exactly as given, with no catalog lookup.
- A name that matches a serving endpoint exactly is used as-is.
- Otherwise the tool calls `GET /v1/serving-endpoints`, matches by model/family suffix (for example `h3-lite` or `duende-expressive-1.7b-experimental`) and prefers, in order: the `subscription:` endpoint (billed against AI credits), then an unprefixed deployment, then a `public:` endpoint (euro balance), then `unlimited:`.
- An ambiguous alias or an alias with no match fails before any paid request and lists the candidate serving names, followed by `Nothing was sent.`

## `public:` and `subscription:` billing lanes

The serving name and `endpoint_type` say which balance pays:

- `public:` / `public_model` endpoints are billed against your **euro balance**.
- `subscription:` endpoints are billed against your **AI credits**.
- `unlimited:` endpoints are free (0 AI credits).

When a media request fails with a balance or credits error, the tool looks up `/v1/serving-endpoints` (best-effort) and names the complementary endpoint of the same model and media kind when the catalog reports one, for example `public:h3-image` → `subscription:minimax/h3-image`. If the catalog has no match or the lookup fails, the error points to `/qdiv0:balance` and `/qdiv0:credits` instead of inventing a name. It never retries or claims success.

## Image generation (`qdiv0_image` / `/qdiv0:image`)

Contract confirmed against the QDivZero OpenAPI schema (`POST /v1/images/generations`) and a live call on 2026-12-18: the request is JSON, and the response is `{ "data": [ { "b64_json": "...", "content_type": "image/png" } ] }`. The tool decodes each `b64_json` payload, writes the bytes locally and reports each saved path and byte size. The request body and defaults are unchanged by aliases and price reporting: a model name containing `:` is sent exactly as given with the same fields.

```text
/qdiv0:image h3-image "a lighthouse at sunset" --size 1024x1024 --output ./lighthouse.png
```

Tool call:

```json
{ "model": "h3-image", "prompt": "a lighthouse at sunset", "size": "1024x1024" }
```

| Tool field | Command flag | Default | Meaning |
| --- | --- | --- | --- |
| `model` | first positional | required | Image serving endpoint name or short alias, for example `h3-image` or `subscription:minimax/h3-image`. |
| `prompt` | remaining positionals (quote it) | required | Text prompt. |
| `n` | `--n` | `1` | Number of images, an integer of 1 or more. |
| `size` | `--size` | unset | Size such as `1024x1024`. |
| `quality` | `--quality` | unset | Quality setting accepted by the model. |
| `style` | `--style` | unset | Style setting accepted by the model. |
| `seed` | `--seed` | unset | Integer seed. |
| `width` | `--width` | unset | Width in pixels, a positive integer. |
| `height` | `--height` | unset | Height in pixels, a positive integer. |
| `num_inference_steps` | `--steps` | unset | Inference steps, a positive integer. |
| `guidance_scale` | `--guidance-scale` | unset | Guidance scale, a positive number. |
| `outputPath` | `--output` | temp folder | A single image is written to that file; several images become numbered files sharing the base name (`name-1.png`, `name-2.jpg`). Relative paths resolve against the working directory. |

`response_format` is fixed to `b64_json` because that is the confirmed response shape. When `outputPath` is omitted, images go under `<temp dir>/qdiv0-image/<model>-<n>.<ext>`.

## Image editing (`qdiv0_image_edit` / `/qdiv0:image-edit`)

Contract confirmed against the QDivZero OpenAPI schema (`POST /v1/images/edits`, `multipart/form-data`) on 2026-12-20: required parts are `model`, `prompt` and `image`; optional parts are `mask`, `strength` (0–1), `size` (`WIDTHxHEIGHT`), `seed`, `num_inference_steps` (1–200) and `guidance_scale` (0–20). The response carries `b64_json` image data like image generation (`{ "data": [ { "b64_json": "...", "content_type": "image/png" } ] }`). The tool decodes each `b64_json` payload, writes the bytes locally and reports each saved path and byte size; no file is written on error.

`image` and `mask` are local file paths. Each must exist, be a readable regular file, be `png`, `jpg`, `jpeg` or `webp`, and be at most 50 MiB (client-side cap). All checks, including the documented strength, step and guidance ranges, run before any request: a failure returns a warning naming the problem and `Nothing was sent.`

```text
/qdiv0:image-edit public:h3-image ./photo.png "turn the sky into a sunset" --mask ./mask.png --strength 0.6 --size 1024x1024 --output ./edited.png
```

Tool call:

```json
{ "model": "h3-image", "prompt": "turn the sky into a sunset", "image": "./photo.png", "strength": 0.6, "size": "1024x1024" }
```

| Tool field | Command flag | Default | Meaning |
| --- | --- | --- | --- |
| `model` | first positional | required | Image serving endpoint name or short alias, for example `h3-image` or `public:h3-image`. Names containing `:` are used as-is. |
| `image` | second positional | required | Local source image path: readable regular `png`, `jpg`, `jpeg` or `webp` file up to 50 MiB. Relative paths resolve against the working directory. |
| `prompt` | remaining positionals (quote it) | required | Text prompt describing the edit. |
| `mask` | `--mask` | unset | Optional local mask image path with the same checks as `image`, sent as the `mask` part. |
| `strength` | `--strength` | unset | Denoising strength, a number from 0 to 1; lower values preserve the original image. |
| `size` | `--size` | unset | Output size such as `1024x1024`. |
| `seed` | `--seed` | unset | Integer seed. |
| `num_inference_steps` | `--steps` | unset | Inference steps, an integer from 1 to 200. |
| `guidance_scale` | `--guidance-scale` | unset | Guidance scale, a number from 0 to 20. |
| `outputPath` | `--output` | temp folder | A single image is written to that file; several images become numbered files sharing the base name (`name-1.png`, `name-2.jpg`). Relative paths resolve against the working directory. When omitted, images go under `<temp dir>/qdiv0-image-edit/<model>-<n>.<ext>`. |

## Image model and price visibility

Both image tools show in their result text the resolved serving name and its billing lane, then a price estimate taken from `GET /v1/serving-endpoints`. That read is the only extra request (never a paid image request); names containing `:` are still used exactly as given for the image request. Only when the serving catalog returns `public_image_price_tiers_eur` for that endpoint does the tool show a price: it matches the requested output area (`width × height`, for example from `size`) to the first catalog tier whose `max_pixels` covers it (an area equal to a tier boundary uses that tier), uses `generation_per_image` for `qdiv0_image` or `editing_per_image` for `qdiv0_image_edit`, and shows the per-image price and the total for the number of saved images. The line is labelled as an estimate from the serving catalog. When tiers are absent, when no output size was requested, or when the area exceeds every tier, the result says no price is reported and never invents a number; a missing or failed catalog read never blocks a normal call. `/qdiv0:serving` and `/qdiv0:serving --json` keep their existing output.

## Speech synthesis (`qdiv0_speech` / `/qdiv0:speech`)

Contract confirmed against the QDivZero OpenAPI schema (`POST /v1/audio/speech`, schema `AudioSpeechRequest`) and a live call on 2026-12-18: the request is JSON with `input` for the text, `voice`, `language`, `instructions`, `response_format`, `speed`, `seed` and related fields, and the response is raw audio bytes (for `mp3`, `Content-Type: audio/mpeg`). Available voices can be listed with `GET /v1/audio/voices?model=<serving name>`.

```text
/qdiv0:speech subscription:valendra/duende-expressive-1.7b-experimental "Welcome to the demo." --voice serena --language en --output ./welcome.mp3
```

Tool call:

```json
{ "model": "subscription:valendra/duende-expressive-1.7b-experimental", "text": "Welcome to the demo.", "voice": "serena" }
```

| Tool field | Command flag | Default | Meaning |
| --- | --- | --- | --- |
| `model` | first positional | required | Speech serving endpoint name or short alias, for example `duende-expressive-1.7b-experimental` or `subscription:valendra/duende-expressive-1.7b-experimental`. |
| `text` | remaining positionals (quote it) | required | Text to synthesize; sent as the API `input` field. |
| `voice` | `--voice` | unset | Voice name for the model. |
| `language` | `--language` | unset | Language code such as `en` or `es`. |
| `instructions` | `--instructions` | unset | Narration style instructions. |
| `response_format` | `--format` | `mp3` | Audio format sent to the API. |
| `speed` | `--speed` | unset | Positive number. |
| `seed` | `--seed` | unset | Integer seed. |
| `outputPath` | `--output` | temp folder | Saved audio file. Relative paths resolve against the working directory. When omitted, the file is saved under `<temp dir>/qdiv0-speech/<model>.<ext>`. |
| `list_voices` | `--voices <model>` | `false` | Lists the model's voices without generating audio: calls `GET /v1/audio/voices?model=<resolved name>` and reports each voice and its languages. `text` is not required. |
| `timeoutMs` | `--timeout-ms` | `120000` | Request timeout in milliseconds, an integer clamped to 5000–1800000. The timeout error names the elapsed time. |

The saved extension follows the response `Content-Type` when the API reports one (`audio/mpeg` → `.mp3`), otherwise the requested format.

List the voices of a speech model without generating audio:

```text
/qdiv0:speech --voices duende-expressive-1.7b-experimental
```

Tool call:

```json
{ "model": "duende-expressive-1.7b-experimental", "list_voices": true }
```

The tool resolves the alias, calls `GET /v1/audio/voices?model=<resolved name>` and reports each voice with its languages (for example `- serena · languages: en, es`).

### Pronunciation tip

Speech models can mispronounce plugin and package names: `pi-qdiv0-provider` was heard as "PD Video Provider". Write the narration with a natural phrase or phonetic spelling instead (for example "pi q-div-zero provider" or "the qdiv0 provider"), and keep the literal command in the end card or on-screen text. This keeps the spoken line clear without changing the command the viewer must run.

## Transcription (`qdiv0_transcribe` / `/qdiv0:transcribe`)

Contract confirmed against the QDivZero OpenAPI schema (`POST /v1/audio/transcriptions`) and a live call on 2026-12-18: the request is `multipart/form-data` with `model`, `file`, optional `language`, `response_format` (`json`, `verbose_json`, `diarized_json`) and `timestamp_granularities[]`, and the response is JSON with a `text` string (verbose responses also carry `segments`, `language` and `usage`). The tool prints the transcript and, with `outputPath`, saves the transcript text (UTF-8) and reports the saved path and byte size.

```text
/qdiv0:transcribe subscription:openai/whisper-large-v3 ./recording.mp3 --language en --output ./recording.txt
```

Tool call:

```json
{ "model": "subscription:openai/whisper-large-v3", "file": "./recording.mp3" }
```

| Tool field | Command flag | Default | Meaning |
| --- | --- | --- | --- |
| `model` | first positional | required | Transcription serving endpoint name or short alias, for example `whisper-large-v3` or `subscription:openai/whisper-large-v3`. |
| `file` | second positional | required | Local audio file path. It must exist, be a file and be readable; all checks run before any request. |
| `language` | `--language` | unset | Source language code. |
| `response_format` | `--format` | API default (`json`) | `json`, `verbose_json` or `diarized_json`. |
| `timestamp_granularities` | `--timestamps word\|segment` (repeatable) | unset | Word or segment timestamps; requires `response_format: verbose_json`. |
| `outputPath` | `--output` | unset | Optional file where the transcript text is saved. |
| `timeoutMs` | `--timeout-ms` | `120000` | Request timeout in milliseconds, an integer clamped to 5000–1800000. The timeout error names the elapsed time. |

## Related documentation

- [video.md](video.md) — `qdiv0_video` and `/qdiv0:video`, including audio mixing and the video with a voice-over recipe.
- [deployments.md](deployments.md) — serving endpoints and deployments.
- [credits-and-account.md](credits-and-account.md) — personal `uk_` keys, accounts and `X-Account-Id`.
- [README.md](../README.md) — installation, commands and configuration.
