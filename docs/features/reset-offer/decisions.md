# Reset offer on 402 — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/cache-warming.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending the extension-entry hook list assertion in test/cache-warming.test.ts for the 0.18.0 reset-offer hooks (after_provider_response, agent_end, turn_start, agent_settled).
justification | test/insufficient-credits.test.ts, test/resets.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending the 402 reset-hint and use-reset confirmation tests in test/insufficient-credits.test.ts and test/resets.test.ts for the 0.18.1 shorter-message, single-lookup and credit-formatting RED/GREEN cycle.
```
