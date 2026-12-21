# Output cap and context overflow fixes — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

## Decisions

- D1 — Default `maxTokens` for `subscription:openai/*` is 8192, the measured effective gateway default on `gpt-6.3-astra` (derived from the abort-billing formula). Every other model keeps its declared cap because no lower effective default is evidenced (`unlimited:fusion` streamed past 53k output tokens with no 8192 default).
- D2 — Fix 2 (showing hidden abort charges in `/qdiv0:stats`) stays out of scope until QDivZero fixes its billing.
- D3 — The 503 HTML capacity page is classified as context overflow only when the serialized request body is estimated at 4 characters per token and reaches 90% of the model's declared context window; the body must be HTML mentioning Valendra and Service unavailable. Evidence: rejected deepseek-v4.1-flash probes at 1.06M and 1.25M tokens (6.36 MB and 7.5 MB bodies) versus an accepted 300,026-token request on the same 1,048,576-token window.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/provider.test.ts, test/catalog.test.ts, test/sanitizer.test.ts, test/system-notes.test.ts, test/failure-recovery.test.ts | P1 | 2026-12-21 | execute-phase | P1 authorizes extending the existing tests for the test-first RED/GREEN cycle of the output cap, snapshot refresh and 503 HTML context overflow fixes (0.34.0).
```
