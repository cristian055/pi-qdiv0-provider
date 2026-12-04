# qdiv0 provider plugin for Pi

MVP Pi package that registers the `qdiv0` OpenAI-compatible provider with a live catalog, tier filtering and credit pricing.
Reference implementation (much larger, read for patterns only): https://github.com/gtrabanco/pi-nan-provider.
Installed locally from this repo; no extras beyond the specs below.

## Specs

- **S1 — Package, MVP only.** User: "correcto, vamos con tu recomendacion no agreguemos extras." Distribution: "Local en este repo" (`pi install <path to this repo>`). A Pi package: `package.json` with `keywords: ["pi-package"]`, `pi.extensions` pointing at the entry file, host packages (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`) only in `peerDependencies` with `"*"` and never in `dependencies` (docs/packages.md). No slash commands, MCP servers, debug collectors, or usage commands.
- **S2 — Provider registration.** Register provider id `qdiv0`, display name `qdiv0`, base URL `https://api.qdiv0.com/v1`, API `openai-completions`, reusing Pi AI's built-in OpenAI Chat Completions streaming (no custom stream). Prefer the native `Provider` form (as pi-nan-provider does) so stored credentials and model refresh work.
- **S3 — Authentication.** Resolve the API key from the stored credential first (`/login qdiv0`, `~/.pi/agent/auth.json` entry `qdiv0`), then the environment variable `QDIV0_API_KEY`. Never log, print, or persist the key.
- **S4 — Tiers.** User decision: "unlimited: + subscription: (Recomendado)". Register only model ids prefixed `unlimited:` or `subscription:`. Hide `public:` (live probe 2026-12-04: HTTP 409 "GPU selection or capacity is unavailable"). Exclude non-chat ids: any model whose `capabilities` lacks `completion` (e.g. `embedding`, `audio_transcription`, `decision` such as `clef-flash`).
- **S5 — Live catalog + offline fallback.** Live list from `GET /v1/models` (objects carry only `id, object, created, owned_by, context_length, capabilities`; some omit `context_length`). Pi must still start offline using a bundled snapshot of the current usable chat models. Live refresh honors the abort signal.
- **S6 — Model metadata.** `contextWindow` = `context_length`; when missing use a documented default. `input` includes `image` when `capabilities` contains `vision`; `unlimited:qwen/qwen4-35b` is overridden to accept images (verified live: a 1x1 red PNG returned "Red"). The catalog publishes no max output: use a documented default `maxTokens` (16384). Keep `reasoning` consistent with the current static `~/.pi/agent/models.json` entries (all qdiv0 entries there use `reasoning: true`). Display names: prefer the `name` from the credits endpoint (S7), else derive from the id.
- **S7 — Cost in AI credits.** User decision: "Sí, créditos como costo (Recomendado)". Read `GET /v1/billing/subscriptions/credits` (works with the API key; returns `{allowance:5000, unit:"ai_credits", models:[{model, name, region?, input_per_million, output_per_million, cached_input_per_million?}]}`). Map `input_per_million`→`cost.input`, `output_per_million`→`cost.output`, `cached_input_per_million`→`cost.cacheRead` (0 when absent), `cacheWrite` 0. `unlimited:` models cost 0. If the endpoint fails, fall back to bundled prices, then 0. README must state that Pi shows these numbers with `$` but they are AI credits. The remaining balance is NOT available to the API key (`/v1/billing/balance` → 401 "invalid access token"); do not implement it.
- **S8 — Tests.** No network in tests (mock `fetch`). Cover: tier filter (public hidden, unlimited + subscription kept), non-chat exclusion, missing `context_length` default, vision mapping + qwen4-35b override, credit cost mapping incl. unlimited = 0 and missing cached price, credits endpoint failure fallback, `/v1/models` failure → offline snapshot, auth resolution order (stored, then `QDIV0_API_KEY`) without exposing the key. Runner: `node --test` (bun is not installed); typecheck with TypeScript if available via devDependency.
- **S9 — Docs.** English `README.md`: what it registers, install (`pi install <path>`), auth (`/login qdiv0` or `QDIV0_API_KEY`), tiers, credits-as-`$` note, offline fallback, and that a static `qdiv0` entry in `~/.pi/agent/models.json` overrides/composes above the provider (models.json overrides compose above a registered native provider) and should be removed after installing.

## Tasks

| ID | Specs | Route | Status | Commit |
|---|---|---|---|---|
| T1 | S1, S4, S5, S6, S7, S8 (catalog parts) | writer | done (`npm test` 6/6) | 4d554a8 (707 lines; 280 are snapshot data) |
| T2 | S2, S3, S8 (auth/registration parts), S9 | writer | done (`npm test` 13/13; real Pi smoke PONG on 3 unlimited + subscription) | see git log |
| T3 | install locally + remove static models.json entry + live smoke check | parent, with user confirmation | pending | — |

## Log

- **L1** (user, verbatim): "vamos a revisar el como funciona y se crea un pi Plugin, similar al que ya usamos https://github.com/gtrabanco/pi-nan-provider quiero crear uno para qdiv0 que ya usamos"
- **L2** (user): scope "correcto, vamos con tu recomendacion no agreguemos extras."; tiers "tengo la version unlimited de 15 euros. revisa primero porque hay otro tier"; distribution "Local en este repo (Recomendado)".
- **L3** (evidence 2026-12-04): `/v1/models` 200, 41 ids: public: 22, subscription: 16, unlimited: 3. Probes: unlimited 200, subscription 200, public 409. `/v1/usage|account|me|plans` 404. Plan screenshot: Unlimited Basic, unlimited models no token quota, 5,000 AI credits/month shared, subscription models consume credits.
- **L4** (user): "¿hay forma de traer los tokens disponibles?" → evidence: `/v1/billing/subscriptions/credits` 200 (per-model credit prices), `/v1/billing/balance` 401 with API key, `/v1/public/model-prices` 502. Raw snapshots in `$TMPDIR/qdiv0-tiers/`.
- **L5** (user): tiers "unlimited: + subscription: (Recomendado)"; costs "Sí, créditos como costo (Recomendado)".
- **L6** (evidence 2026-12-04): real Pi smoke found (a) auth contract mismatch (`resolve` must take `{ctx, credential, signal}` and return `{auth:{apiKey}}`) and (b) unlimited models reject `reasoning_effort` medium/minimal with a misleading 400 "GPU selection or capacity is unavailable"; fixed with `thinkingLevelMap` on unlimited models only.
- **L7** (evidence 2026-12-04): native review of 8b12f3a approved with 5 advisory findings (R3-001..005); independent verifier found no key leak but `/login qdiv0` missing a `login` hook. Fixed with tests (16/16) and re-smoked (15 models; PONG on unlimited + subscription).
- **L8** (user, verbatim): "vamos a editar el readme y agregar Built with Gentle-AI ... Paste this into your README and the badge links back here: Built with Gentle-AI <a href="https://github.com/Gentleman-Programming/gentle-ai"> <img width="220" src="https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png" alt="Built with Gentle-AI" /> </a> ... Keep the image URL exactly as shown ... ademas en la primera linea decir que inspiracion y todo es gracias a https://github.com/gtrabanco/pi-nan-provider el merece el credito de lo realizado"
