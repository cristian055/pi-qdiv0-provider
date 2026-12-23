# pi-qdiv0-provider 0.35.0 codemode integration — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/http.test.ts, test/provider.test.ts, test/documents.test.ts, test/web-search.test.ts, test/video.test.ts, test/tool-result-cap.test.ts, test/tools.test.ts, test/tool-exposure.test.ts, test/wiring.test.ts, test/models-pricing.test.ts, test/spend.test.ts, test/stats.test.ts, test/catalog.test.ts, test/failure-recovery.test.ts, test/output-schemas.test.ts | P1 | 2026-12-23 | execute-phase | P1 authorizes extending existing tests for the test-first RED/GREEN cycle of specs S1 to S6 of pi-qdiv0-provider 0.35.0.
justification | test/cross-session-reset.test.ts, test/insufficient-credits.test.ts | P1 | 2026-12-23 | execute-phase | P1 authorizes isolating the agent directory in these tests so they never read the real qdiv0.json.
```
