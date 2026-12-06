> Inspired by and built upon the work of [pi-nan-provider](https://github.com/gtrabanco/pi-nan-provider) by gtrabanco, who deserves the credit for this implementation.

# pi-qdiv0-provider

<a href="https://github.com/Gentleman-Programming/gentle-ai">
  <img width="220" src="https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png" alt="Built with Gentle-AI" />
</a>

Pi package that registers the `qdiv0` OpenAI-compatible provider (`https://api.qdiv0.com/v1`, API `openai-completions`) with live catalog refresh, tier filtering, and AI-credit cost mapping.

## Installation

Install directly from GitHub:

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
- `QDIV0_USER_API_KEY` — personal `uk_` key for `/qdiv0:deployments` and `/qdiv0:gpus`; it wins over the personal key stored by `/login qdiv0`.

Neither key is ever logged, printed, or sent anywhere except as the `Authorization: Bearer` header to the qdiv0 API; the personal key only reaches the deployments and GPUs endpoints.

## Commands

- `/qdiv0:credits` — show your qdiv0 AI-credit balance.
- `/qdiv0:deployments` — list your qdiv0 GPU deployments.
- `/qdiv0:gpus` — list the qdiv0 GPU catalog, cheapest first.

## Checking your AI-credit balance

Run the `/qdiv0:credits` command inside Pi to see your subscription's AI-credit balance:

```
/qdiv0:credits
```

It calls `GET /v1/billing/subscriptions/credits` with your resolved API key (stored credential first, then `QDIV0_API_KEY`) and shows your allowance in the reported unit (`ai_credits` by default), plus the available balance, reserved amount, subscription status, and current billing-period end when the endpoint reports them. Fields the endpoint does not report are omitted, and a missing available balance is shown as an allowance line instead. If no key is configured it tells you to run `/login qdiv0` or set `QDIV0_API_KEY`; if the request fails it reports the HTTP status or network error. The API key itself is never printed.

## Listing deployments and GPUs

`/qdiv0:deployments` calls `GET /v1/instances` and lists what you have running: one line per deployment with its name, serving name, state, GPU id and count, and hourly price, plus the failure reason when the API reports one. It takes no arguments.

`/qdiv0:gpus` calls `GET /v1/instance-config/gpus` and lists the GPU catalog cheapest first, one line per offer with its display name, GPU count, VRAM, hourly price, provider codename, capacity tier, and market type. Offers without a numeric price are listed last. Optional arguments, in any order:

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

## Tiers & Model Filtering

- **Included:** `unlimited:` and `subscription:` chat models (models with `completion` capability). Note: `qdiv0` `unlimited:` models reject `reasoning_effort` `"medium"` / `"minimal"`, so the plugin maps Pi thinking levels to accepted values (`none`, `low`, `high`).
- **Excluded:** `public:` models and non-chat models (e.g., embeddings, audio transcription, decision models).

## Costs (AI Credits)

Pi's UI displays model costs with a `$` prefix, but for `qdiv0` these numbers represent **AI credits** per million tokens (from `GET /v1/billing/subscriptions/credits`), not US dollars.

- `unlimited:` models have cost `0`.
- `subscription:` models map `input_per_million`, `output_per_million`, and `cached_input_per_million` (defaulting to `0` when absent).

## Offline Fallback

A bundled snapshot of usable chat models and credit prices is available synchronously at startup so Pi works offline. When network access is available, `refreshModels` fetches the live `/v1/models` and `/v1/billing/subscriptions/credits` endpoints and falls back to the bundled snapshot if either request fails.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks a pull request must pass (tests and typecheck) and the version bump rule for code changes. Released versions and their changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).
