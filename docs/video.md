# Generating video through QDivZero (`qdiv0_video`)

`qdiv0_video` (agent tool) and `/qdiv0:video` (command) generate video through QDivZero's video-jobs API and save the MP4 locally. Running the tool with just `model` and `prompt` does the whole happy path: it submits the job on `POST /video-jobs`, waits for it, downloads the MP4 and reports the saved path. It needs a personal `uk_` key (the same resolution as the other personal-key commands: `QDIV0_USER_API_KEY`, the key stored by `/login qdiv0`, then the account key) and sends the active account as `X-Account-Id` (select it with `/qdiv0:account-use`). Every submit action sends its own fresh `Idempotency-Key` UUID; no UUID is reused.

## Quick example

Ask the agent:

> Generate a 6 second 16:9 video of a cat surfing at sunset on qdiv0.

The agent calls `qdiv0_video`:

```json
{ "model": "h3-release-video", "prompt": "a cat surfing at sunset", "duration": 6 }
```

The tool submits the job, waits for it, downloads the MP4 and returns `Video job <id> succeeded: saved <path> (<bytes> bytes).`

The same flow from the command line:

```text
/qdiv0:video h3-release-video "a cat surfing at sunset" --duration 6
```

When `outputPath` (or `--output`) is omitted, the MP4 is saved under the OS temp directory as `<temp dir>/qdiv0-video/<jobId>.mp4`, and the returned text includes that path. With `--no-wait` (tool `wait: false`) the tool returns after submission with the job id and how to check it later.

## Pick the model: a serving endpoint name

`model` is a video serving endpoint name, not a Hugging Face repo id. Examples observed on QDivZero: `h3-release-video` (a MiniMax-H3 deployment named for the release video) and `public:h3-lite`. List the serving endpoints with `/qdiv0:serving` (tool `qdiv0_serving`) and the deployments behind them with `/qdiv0:deployments` (tool `qdiv0_deployments`).

The video tool never creates, starts, resizes or stops deployments. A deployment bills per second while it is active, and a 15 s video job can outlive a 900 s idle timeout: if the deployment's idle timeout stops it first, the job can fail before it finishes. Keep the deployment running or raise its idle timeout yourself before submitting a long clip. A deployment created with `/qdiv0:create` for a video-generation repo defaults to a 3600 s idle timeout; see [deployments.md](deployments.md).

### `public:` and `subscription:` models are billed differently

The model prefix says which balance pays for the job:

- `public:` models (for example `public:h3-lite`) are billed against your **euro balance**.
- `subscription:` models (for example `subscription:minimax/h3-lite`) are billed against your **AI credits**.

Observed on 2026-12-18: an account with 0 € balance and available AI credits failed at once when submitting to `public:h3-lite` with `Insufficient balance or video billing unavailable`, while `subscription:minimax/h3-lite` succeeded with credits (15 s clip in 46–76 s). When your account has AI credits, prefer the `subscription:` variant of the same model. When a job fails with an error that mentions balance or billing, the tool appends a hint naming the `subscription:` variant and never retries or resubmits the job.

## Parameters

| Tool field | Command flag | Default | Limits and meaning |
| --- | --- | --- | --- |
| `model` | first positional | required | Serving endpoint name, for example `h3-release-video`, `public:h3-lite` or a short alias like `h3-lite` (see [media.md](media.md#model-aliases)). Required unless `jobId` is given. |
| `prompt` | remaining positionals (quote it) | required | Text prompt, up to 7000 characters. Required unless `jobId` is given. |
| `task` | `--task` | `t2va` | `t2va`, `fl2va` or `ref2va`. Any other value (for example `i2v`) is rejected with a clear message before any request. |
| `duration` | `--duration` | `5` | Integer seconds from 4 to 15. Out-of-range and non-integer values are rejected before any request. |
| `aspect_ratio` | `--aspect-ratio` | `16:9` | `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4` or `9:16`. Unknown values are rejected before any request. |
| `short_edge` | `--short-edge` | unset | `480` or `768` pixels. Only valid with `aspect_ratio: adaptive`; rejected before any request otherwise. |
| `seed` | `--seed` | unset | Optional random seed, an integer >= 0, sent as `seed`. Omitted when unset. |
| `width` | `--width` | unset | Output width in pixels, an integer from 256 to 5760, sent as `width`. Must be provided together with `height`; rejected before any request otherwise. |
| `height` | `--height` | unset | Output height in pixels, an integer from 256 to 5760, sent as `height`. Must be provided together with `width`; rejected before any request otherwise. |
| `num_inference_steps` | `--num-inference-steps` | unset | Inference steps, an integer from 1 to 200, sent as `num_inference_steps`. Omitted when unset. |
| `flow_shift` | `--flow-shift` | unset | Non-negative number sent as `flow_shift`. Omitted when unset. |
| `audio_flow_shift` | `--audio-flow-shift` | unset | Non-negative number sent as `audio_flow_shift`. Omitted when unset. |
| `references` | `--reference <path>` (repeatable) | unset | Local image paths (each up to 30 MB / 31,457,280 bytes) and local video paths (each up to 50 MB / 52,428,800 bytes) attached in order as `input_reference` fields. Each file must exist, be a readable file and respect the per-task limits below; all are validated before any request. |
| `audio_reference` | `--audio-reference <path>` | unset | Local audio reference file (`wav`, `mp3`, `m4a`, `ogg` or `flac`, up to 15 MB / 15,728,640 bytes) attached as `audio_reference`. Only valid with task `ref2va` and requires at least one image or video reference. Validated before any request. |
| `outputPath` | `--output` | temp folder | Where to save the MP4. Relative paths resolve against the current working directory. |
| `wait` | `--no-wait` (or `--wait`) | `true` | Wait for the job, then download. `false` returns right after submission. |
| `timeoutMs` | `--timeout-ms` | `600000` | Bounded wait for the job to finish, clamped to 5000–1800000 ms. |
| `jobId` | `--job <id>` | unset | Existing job id. Use it with `action` instead of `model` and `prompt`. |
| `action` | `--action` or positional after `--job` | `status` | For an existing job: `status`, `cancel` or `download` (requires `jobId`). Use `list` without `jobId` (or `--list`) to list the account's recent video jobs. |
| `audio` | `--audio <path>` | unset | Local audio file to combine with the saved video: `wav`, `mp3`, `m4a`, `ogg` or `flac`. The file must exist, be a readable file and have a supported extension; all checks run before any request or ffmpeg call. |
| `audioMode` | `--audio-mode` | `mix` | `mix` keeps both tracks (voice at 1.0 and the video's own audio at `videoAudioVolume`); `replace` drops the native video audio. |
| `videoAudioVolume` | `--video-audio-volume` | `0.35` | Number from 0 to 1 for the video's own audio in `mix` mode. Only valid with `audioMode: mix`. |

Validation failures return a warning and make no request.

## Audio: mixing a voice track

`qdiv0_video` can combine a voice track with the saved MP4 using **ffmpeg**, which must be installed and on `PATH` (`ffmpeg -version`). The tool never installs ffmpeg. When `audio` is supplied and the video is saved:

- `audioMode: "mix"` (default) mixes the voice at full volume (1.0) with the video's own audio at `videoAudioVolume` (default `0.35`). On 2026-12-18, replacing the H3 soundtrack with the voice lost the video's sound nuances (the protagonist's gasp and sigh), so `mix` is the default.
- `audioMode: "replace"` drops the video's native audio and uses only the voice track.
- Both modes copy the video stream, encode audio as AAC 192 kbps, stereo, 48 kHz, and use `-shortest` so the shortest track wins. Observed durations were a 15.075 s video and a 15.04 s voice track, so the combined clip is about 15.04 s.
- The final combined file is saved beside the video as `<name>-with-audio.mp4` when `outputPath` is omitted, or at `outputPath` when given for the combined result. The result reports the saved path, byte size and duration.
- The raw downloaded video is temporary when combining; the tool renames ffmpeg's partial output into place only on success. If ffmpeg is missing or fails, the tool returns an error naming the missing dependency or the ffmpeg failure, never claims success, and leaves no partial combined file.

### Video with a voice-over recipe

1. **Generate the voice** with `qdiv0_speech` (for example `duende-expressive-1.7b-experimental` or its `subscription:` endpoint) and save it to a local file such as `./voice.mp3`.
2. **Optional: check timings** by transcribing the voice with `qdiv0_transcribe` (for example `whisper-large-v3`) and reading the duration, or use the video's `duration` for the clip length.
3. **Generate the video** with `qdiv0_video` and the same or longer `duration` so the voice fits.
4. **Mix** by passing the voice file as `audio`, for example:

```json
{ "model": "h3-release-video", "prompt": "the product announcement", "duration": 15, "audio": "./voice.mp3" }
```

```text
/qdiv0:video h3-release-video "the product announcement" --duration 15 --audio ./voice.mp3 --audio-mode mix --video-audio-volume 0.35 --output ./announcement.mp4
```

Use `--audio-mode replace` when the native video audio should be dropped instead of mixed. Pronunciation of model and package names can trip the speech model; see the tip in [media.md](media.md#speech-synthesis-qdiv0_speech--qdiv0speech).

## Tasks

- **`t2va` (text to video, default):** the prompt describes the whole clip.
- **`fl2va` (first/last frame):** the prompt guides the motion between the first and last frame images passed as `references`.
- **`ref2va` (references):** the prompt describes a clip that uses one or more reference images passed as `references`.

The blog mentions `i2v` only for H3 Lite; the video-jobs API observed on 2026-12-18 accepts only `t2va`, `fl2va` and `ref2va`, and rejects `i2v` with HTTP 400 `task must be t2va, fl2va, or ref2va`.

## API fields and limits

The tool calls the same endpoints the QDivZero gateway exposes:

- `POST /video-jobs` with `Authorization: Bearer <personal uk_ key>`, `X-Account-Id: <account id>` and `Idempotency-Key: <UUID>`, multipart/form-data fields `model`, `task`, `prompt`, `duration`, `aspect_ratio`, optional `short_edge`, optional `seed`, `width`, `height`, `num_inference_steps`, `flow_shift` and `audio_flow_shift` (each omitted when unset), one or more `input_reference` image or video files, and optional `audio_reference` audio file. Success returns HTTP 202 with `{ id, model, prompt, status: "queued", ... }`.
- `GET /video-jobs` returns up to 100 unexpired account-owned jobs, newest first, as `{ data: [...] }`. Each job carries `id`, `status`, `model`, `created_at` and the other documented job fields.
- `GET /video-jobs/<id>` returns the job. Status values observed: `queued`, `running`, `succeeded`, `failed`, `cancelled`. A failed job carries `error` (for example `Video generation failed at the runtime`).
- `POST /video-jobs/<id>/cancel` returns HTTP 200 with the job (`cancel_requested: true`).
- `GET /video-jobs/<id>/content` returns `{ url, download_url }`. The tool downloads the MP4 from `download_url` when present, otherwise from `url`, and sends the `Authorization` header only when that URL has the same origin as the QDivZero API.

`short_edge` is only valid with `aspect_ratio: adaptive`. The gateway rejects the pair `short_edge` without `adaptive` with HTTP 400 `short_edge requires adaptive aspect_ratio`, and the tool also rejects it locally before any request.

A call that sets none of the new fields sends the same multipart fields, in the same order, as before these fields existed.

### Reference limits

The documented limits are enforced locally before any request, and a violation returns a warning saying `Nothing was sent.`:

- Images: `png`, `jpg`, `jpeg`, `webp` or `gif`; each file up to 30 MB (31,457,280 bytes).
- Videos: `mp4`, `mov`, `webm`, `m4v` or `mkv`; each file up to 50 MB (52,428,800 bytes). Video references are only supported with task `ref2va`.
- Audio reference: `wav`, `mp3`, `m4a`, `ogg` or `flac`; up to 15 MB (15,728,640 bytes). Only valid with task `ref2va`, and it requires at least one image or video reference.
- `fl2va`: up to 2 image references.
- `ref2va`: up to 9 images, up to 3 videos and up to 12 references in total, plus at most one audio reference.
- Aggregate references plus audio reference: at most 64 MB (67,108,864 bytes).

The documented range for the new numeric fields is also enforced locally: `seed` integer >= 0; `width` and `height` integers from 256 to 5760 and provided together; `num_inference_steps` integer from 1 to 200; `flow_shift` and `audio_flow_shift` numbers >= 0.

## Pitfalls, errors and timings

- **Transparent PNG references:** a transparent PNG logo used as a `ref2va` reference was accepted with HTTP 202 and then failed after about 4 seconds with `Video generation failed at the runtime`. The same logo flattened onto an opaque JPEG frame worked. The tool inspects each PNG reference and, when it has an alpha channel (alpha color type or `tRNS` chunk), prepends a warning to the result; the reference is still submitted, so flatten transparent logos onto an opaque background (JPEG or opaque PNG) before using them as references.
- **Timings:** a 4 s clip took about 8 minutes on the observed deployment; a 15 s clip takes longer. A 15 s job can outlive a 900 s deployment idle timeout, so start long jobs with enough idle time or keep the deployment active.
- **Submission errors:** the tool shows the gateway `message` together with a hint naming the rejected field (for example `short_edge` or `task`). HTTP 401/403 reports that a personal `uk_` key is required.
- **Failed jobs:** the returned `error` text is reported, and the tool never claims success or downloads anything for a failed job. An error that mentions balance or billing adds a short hint naming the `subscription:` variant of the same model, which is billed against AI credits.
- **Wait timeouts:** a wait that reaches `timeoutMs` reports that the job is still running, gives its `jobId` and says how to check it later. It does not cancel the job and does not resubmit it.
- **Cancel:** reports the returned job status and `cancel_requested` when present.
- **Download:** writes the MP4 bytes to `outputPath` (or the temp folder) and reports the byte size and the saved path.
- **Audio combine errors:** a missing ffmpeg is reported as a missing dependency to install; an ffmpeg failure reports its output and leaves no partial combined file. Validation of the audio path, format, mode and volume always runs before any request or ffmpeg call.

## Existing jobs

Use `jobId` with `action` to inspect or manage a job without submitting a new one:

```json
{ "jobId": "vj_abc123", "action": "status" }
```

```text
/qdiv0:video --job vj_abc123 status
/qdiv0:video --job vj_abc123 cancel
/qdiv0:video --job vj_abc123 download --output ./clip.mp4
```

After a timed-out wait, check the job later with `action: "status"` (or `download` once it has succeeded) using the returned `jobId`. Do not submit the same clip again blindly: each submit creates a new job and a new `Idempotency-Key`.

## Listing recent jobs

List the account's recent video jobs (up to 100, newest first) with `action: "list"` and no `jobId`, or with `/qdiv0:video --list`:

```json
{ "action": "list" }
```

```text
/qdiv0:video --list
```

The result prints each job's `id`, `status`, `model` when returned and created time, followed by a hint to use `status` or `download` with a `jobId`. An empty list reports that no video jobs were returned, and gateway errors (including the personal-key error on 401/403) are reported as errors without claiming success.

Example output:

```text
Video jobs (2):
id=vj_abc123 · status=succeeded · model=h3-release-video · created=2026-12-18T10:00:00Z
id=vj_def456 · status=running · created=2026-12-18T10:05:00Z
Check one with /qdiv0:video --job <id> --action status or download, or qdiv0_video with jobId "<id>" and action "status" or "download".
```

## Related documentation

- [deployments.md](deployments.md) — deployments, GPUs, serving endpoints and per-second billing.
- [credits-and-account.md](credits-and-account.md) — personal `uk_` keys, accounts and `X-Account-Id`.
- [media.md](media.md) — model aliases, `qdiv0_speech`, `qdiv0_transcribe`, voice listing and speech timeouts.
- [README.md](../README.md) — installation, commands and configuration.
