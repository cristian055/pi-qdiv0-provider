# Banked resets — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/billing.test.ts, test/wiring.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending the existing billing and wiring tests for the test-first RED/GREEN cycle of the banked resets feature: the balance flow now also reads /billing/subscriptions, and the new qdiv0_use_reset write tool must be listed with the other confirmed tools.
```
