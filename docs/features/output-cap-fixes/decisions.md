# Output cap and context overflow fixes — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

## Decisions

- D1 — Default `maxTokens` for `subscription:openai/*` is 8192, the measured effective gateway default on `gpt-6.3-astra` (derived from the abort-billing formula). Every other model keeps its declared cap because no lower effective default is evidenced (`unlimited:fusion` streamed past 53k output tokens with no 8192 default).
- D2 — Fix 2 (showing hidden abort charges in `/qdiv0:stats`) stays out of scope until QDivZero fixes its billing.
- D3 — The 503 HTML capacity page is classified as context overflow only when the request is estimated like pi-ai does (3.5 characters per token for text and 4,800 chars per image or other binary content part, ignoring base64 payload sizes) and reaches 90% of the model's declared context window; the body must be HTML mentioning Valendra and Service unavailable. Evidence: rejected deepseek-v4.1-flash probes at 1.06M and 1.25M tokens (6.36 MB and 7.5 MB bodies) versus an accepted 300,026-token request on the same 1,048,576-token window.
- D4 — Cache warming is skipped (`stop`) for `subscription:openai/*` models instead of replaying with `max_tokens: 1`. The gateway bills a hidden charge when a stream hits `max_tokens`: `input × (input rate + output rate) + (max_tokens + 267) × output rate`, so a 1-token warm replay on Astra would hit the cap and bill silently; with the explicit `max_tokens` fix that risk became real. Skipping warming cannot affect normal requests and keeps Pi's cache from real turns.
- D5 — Stored catalogs from 0.33.0 are normalized on restore: every row gets `compat.maxTokensField: "max_tokens"` and the declared `maxTokens` for its id (8192 for `subscription:openai/*`), so offline upgrades behave like a live refresh.
- D6 — Snapshot rows were re-checked against the live catalog through the plugin: `gpt-6.2-sol` (920 / 46 / 4,600) and `gpt-6.2-astra` (3,680 / 184 / 18,400) rates corrected and `deepseek-v4.1-flash` gained the live `vision` capability.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/provider.test.ts, test/catalog.test.ts, test/sanitizer.test.ts, test/system-notes.test.ts, test/failure-recovery.test.ts, test/cache-warming.test.ts | P1 | 2026-12-21 | execute-phase | P1 authorizes extending the existing tests for the test-first RED/GREEN cycle of the output cap, snapshot refresh, 503 HTML context overflow and verification-follow-up fixes (0.34.0).
```
