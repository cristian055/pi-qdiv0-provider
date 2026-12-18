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
| `model` | first positional | required | Serving endpoint name, for example `h3-release-video` or `public:h3-lite`. Required unless `jobId` is given. |
| `prompt` | remaining positionals (quote it) | required | Text prompt, up to 7000 characters. Required unless `jobId` is given. |
| `task` | `--task` | `t2va` | `t2va`, `fl2va` or `ref2va`. Any other value (for example `i2v`) is rejected with a clear message before any request. |
| `duration` | `--duration` | `5` | Integer seconds from 4 to 15. Out-of-range and non-integer values are rejected before any request. |
| `aspect_ratio` | `--aspect-ratio` | `16:9` | `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4` or `9:16`. Unknown values are rejected before any request. |
| `short_edge` | `--short-edge` | unset | `480` or `768` pixels. Only valid with `aspect_ratio: adaptive`; rejected before any request otherwise. |
| `references` | `--reference <path>` (repeatable) | unset | Local image paths attached in order as `input_reference` multipart fields. Each file must exist, be a readable file and be at most 30 MB (31,457,280 bytes); all are validated before any request. |
| `outputPath` | `--output` | temp folder | Where to save the MP4. Relative paths resolve against the current working directory. |
| `wait` | `--no-wait` (or `--wait`) | `true` | Wait for the job, then download. `false` returns right after submission. |
| `timeoutMs` | `--timeout-ms` | `600000` | Bounded wait for the job to finish, clamped to 5000–1800000 ms. |
| `jobId` | `--job <id>` | unset | Existing job id. Use it with `action` instead of `model` and `prompt`. |
| `action` | `--action` or positional after `--job` | `status` | For an existing job: `status`, `cancel` or `download`. |

Validation failures return a warning and make no request.

## Tasks

- **`t2va` (text to video, default):** the prompt describes the whole clip.
- **`fl2va` (first/last frame):** the prompt guides the motion between the first and last frame images passed as `references`.
- **`ref2va` (references):** the prompt describes a clip that uses one or more reference images passed as `references`.

The blog mentions `i2v` only for H3 Lite; the video-jobs API observed on 2026-12-18 accepts only `t2va`, `fl2va` and `ref2va`, and rejects `i2v` with HTTP 400 `task must be t2va, fl2va, or ref2va`.

## API fields and limits

The tool calls the same endpoints the QDivZero gateway exposes:

- `POST /video-jobs` with `Authorization: Bearer <personal uk_ key>`, `X-Account-Id: <account id>` and `Idempotency-Key: <UUID>`, multipart/form-data fields `model`, `task`, `prompt`, `duration`, `aspect_ratio`, optional `short_edge`, and one or more `input_reference` image files. Success returns HTTP 202 with `{ id, model, prompt, status: "queued", ... }`.
- `GET /video-jobs/<id>` returns the job. Status values observed: `queued`, `running`, `succeeded`, `failed`, `cancelled`. A failed job carries `error` (for example `Video generation failed at the runtime`).
- `POST /video-jobs/<id>/cancel` returns HTTP 200 with the job (`cancel_requested: true`).
- `GET /video-jobs/<id>/content` returns `{ url, download_url }`. The tool downloads the MP4 from `download_url` when present, otherwise from `url`, and sends the `Authorization` header only when that URL has the same origin as the QDivZero API.

`short_edge` is only valid with `aspect_ratio: adaptive`. The gateway rejects the pair `short_edge` without `adaptive` with HTTP 400 `short_edge requires adaptive aspect_ratio`, and the tool also rejects it locally before any request.

## Pitfalls, errors and timings

- **Transparent PNG references:** a transparent PNG logo used as a `ref2va` reference was accepted with HTTP 202 and then failed after about 4 seconds with `Video generation failed at the runtime`. The same logo flattened onto an opaque JPEG frame worked. The tool inspects each PNG reference and, when it has an alpha channel (alpha color type or `tRNS` chunk), prepends a warning to the result; the reference is still submitted, so flatten transparent logos onto an opaque background (JPEG or opaque PNG) before using them as references.
- **Timings:** a 4 s clip took about 8 minutes on the observed deployment; a 15 s clip takes longer. A 15 s job can outlive a 900 s deployment idle timeout, so start long jobs with enough idle time or keep the deployment active.
- **Submission errors:** the tool shows the gateway `message` together with a hint naming the rejected field (for example `short_edge` or `task`). HTTP 401/403 reports that a personal `uk_` key is required.
- **Failed jobs:** the returned `error` text is reported, and the tool never claims success or downloads anything for a failed job. An error that mentions balance or billing adds a short hint naming the `subscription:` variant of the same model, which is billed against AI credits.
- **Wait timeouts:** a wait that reaches `timeoutMs` reports that the job is still running, gives its `jobId` and says how to check it later. It does not cancel the job and does not resubmit it.
- **Cancel:** reports the returned job status and `cancel_requested` when present.
- **Download:** writes the MP4 bytes to `outputPath` (or the temp folder) and reports the byte size and the saved path.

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

## Related documentation

- [deployments.md](deployments.md) — deployments, GPUs, serving endpoints and per-second billing.
- [credits-and-account.md](credits-and-account.md) — personal `uk_` keys, accounts and `X-Account-Id`.
- [README.md](../README.md) — installation, commands and configuration.
