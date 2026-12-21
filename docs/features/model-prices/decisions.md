# Model prices in /qdiv0:models and qdiv0_models — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/models-pricing.test.ts | P1 | 2026-12-21 | execute-phase | P1 authorizes creating test/models-pricing.test.ts for the test-first RED/GREEN cycle of the chat model price view, hidden marker, unknown price, public section, offline fallback, JSON rows, tool query filter and pricing description (Spec: odd/tasks/model-prices.md, P1, S1-S10).
justification | test/models.test.ts | P1 | 2026-12-21 | execute-phase | P1 authorizes extending test/models.test.ts so the previous raw catalog assertions pass --catalog and stay unchanged while the default view moves to prices (Spec: odd/tasks/model-prices.md, P1, S1 and S5).
justification | test/tool-exposure.test.ts | P2 | 2026-12-21 | execute-phase | P2 authorizes extending test/tool-exposure.test.ts so tool_search finds qdiv0_models for deepseek price and model cost queries and the deferred description budget stays checked (Spec: odd/tasks/model-prices.md, P2, S8 and S10).
```
