# Local usage statistics

`/qdiv0:stats` and the read-only `qdiv0_stats` tool aggregate local qdiv0 model usage across Pi sessions. They read only local Pi session metadata, need no API key, make no network request and never expose paths, transcripts, prompts, responses, entry ids or response ids.

```text
/qdiv0:stats
/qdiv0:stats week
/qdiv0:stats month
/qdiv0:stats all
/qdiv0:stats today model astra
/qdiv0:stats week model astra compare
/qdiv0:stats today --project p_… --session s_… --agent explorer
/qdiv0:stats --json
```

With no arguments, `/qdiv0:stats` reports local **today** across every Pi session. The tool `qdiv0_stats` takes an optional natural-language `query` and optional `json: true`, for example:

```text
qdiv0_stats              → local today
qdiv0_stats query: "how many tokens have I used today for model astra"
qdiv0_stats query: "last seven days model astra compare"
qdiv0_stats query: "this month"
qdiv0_stats query: "historical all time"
qdiv0_stats query: "today project p_… agent explorer", json: true
```

Natural-language parsing is deterministic and local: no model and no network are used.

## Periods and comparison

- **today** (default): today's local calendar day, `[00:00, next 00:00)`.
- **week**: the last seven local days ending today (`today − 6 days` through tomorrow). Words: `week`, `last week`, `past week`, `last seven days`, `last 7 days`, `semana`, `ultima semana`.
- **month**: the current local calendar month (`[1st 00:00, next month 1st 00:00)`). Words: `month`, `this month`, `mes`.
- **all** / **historical**: all recorded local history. Words: `all`, `historical`, `history`, `all time`, `ever`, `todo`, `historico`.

For today, week and month the report also shows the adjacent previous period (`previous period` and `comparison` lines): token, request, successful/failed and estimated-credit deltas with percent changes. The word `compare` (or `vs` / `comparison`) selects the same comparison; it is shown whenever a previous period exists. `all` has no previous comparison.

Local day boundaries are computed from local time. Records are selected by each record's timestamp, so an old session file that was active today is included in today's totals.

## Filters

- **Model substring**: case-insensitive match against the model id, for example `model astra` or `model:astra-6.3`. Natural phrases such as `for astra`, `of astra` or a bare `astra` are also recognized.
- **Project / session**: opaque ids only (`p_…` / `s_…`) derived by hashing the session's cwd and session id. They are never paths or filenames.
- **Agent**: attributable subagent name (`agent explorer`, `subagent explorer`). The reader records an agent name only from a safe subagent usage note.

Path-like or malformed filters (for example a leading `/`, `..` or control characters) are rejected with a warning before reading sessions; the rejected value is not echoed. They are never treated as paths.

## Report fields

The text report shows:

- requests (total, successful, failed) and token totals: input, output, cacheRead, cacheWrite, reasoning, totalTokens;
- cache hit rate (`cacheRead / (input + cacheRead + cacheWrite)`);
- estimated AI credits, cache savings baseline, estimated credits, savings credits and savings percentage;
- rate reliability (`reliable`, `partial` or `unknown`) and the rate source (`live`, `saved`, `bundled`, `missing` or `mixed`);
- a per-model breakdown with the same requests, tokens, hit rate and estimate fields;
- previous-period totals and comparison deltas when a previous period exists;
- local scan counts (`files`, `read`, `unreadable`, `directoriesUnreadable`, `malformedLines`, `invalidRecords`, `duplicateRecords`, `symlinksSkipped`);
- diagnostics (failed requests, unknown-cost records, low or missing cache reuse, prompt-cache writes).

`--json` (or tool `json: true`) returns the structured aggregate with `period`, `range`, `overall`, `models`, `previous`, `comparison`, `billing`, the applied `filters` and local `scan` counts. Only aggregate fields and validated opaque filters appear; record ids, paths and content never do.

## Estimates and rate reliability

Rates are the **currently available** qdiv0 rates, in order: live catalog prices, saved prices from Pi's `models-store.json`, then the bundled offline snapshot. `unlimited:` models are known free (`0` AI credits). A model priced at 0 input and 0 output is included in the plan; a saved `0`/`0` counts as that only when the model has a bundled rate (otherwise it stays unknown). For an included model, a record whose own `usage.cost` is above 0 was charged when it ran (for example before a plan upgrade) and keeps that cost. Pricing math is shared with the spend view (`priceTokenCounts` in `src/spend.ts`); no budget logic is duplicated.

Estimates are local historical estimates at those current rates. They are **not billed charges, an account balance or a reconstruction of past invoices**; use `/qdiv0:credits` and `/qdiv0:balance` for account billing.

Missing or incomplete rates never read as a known zero:

- a model with no published rate is `unknown (source: missing)` with its unpriced record count, and shows `Estimated AI credits: unknown` / `Cache savings: unknown`;
- a mix of priced and unpriced records is `partial` (source `mixed` or the single source) and shows the known subset with the unpriced count;
- zero records in a period keep price reliability `unknown` rather than claiming `reliable`;
- cached-input or cache-write tokens without the matching published rate make those records unpriced.

## Privacy and local data

The reader scans Pi's local sessions directory (`PI_CODING_AGENT_SESSION_DIR`, otherwise Pi's agent dir `/sessions`), reads only qdiv0 `assistant` message usage and qdiv0 `usage` metadata records, ignores other providers and user/assistant content, skips symlinks, rejects malformed lines and counts duplicates. Fork-copied records and repeated response ids are collapsed deterministically. Only aggregates are returned; no transcript, path, session cwd, raw session id, entry id or response id is exposed, and no telemetry is sent.

## Tool exposure and limits

`qdiv0_stats` is a deferred qdiv0 tool like `qdiv0_spend`: the agent discovers it through Pi's `tool_search` unless the host falls back to direct tools. The `/qdiv0:stats` command is always available. See [tool-exposure.md](tool-exposure.md).

- Local Pi usage only; other tools and non-qdiv0 providers are not counted.
- Rates are current, not historical; old sessions are estimated with today's available rates.
- `/qdiv0:spend` remains the live session view and `/qdiv0:budget` remains the soft-budget control; stats is read-only and never changes budget state.
