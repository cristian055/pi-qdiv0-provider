# Astra usage stats — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/stats.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/stats.test.ts for T2 local usage aggregation/estimate test-first cycles (Spec: odd/tasks/astra-usage-stats.md, T2, S1 S2 S3 S5 S6).
justification | test/stats-reader.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes the focused R3-001 fork tie-break NaN regression test in test/stats-reader.test.ts for T2 (Spec: odd/tasks/astra-usage-stats.md, T2).
justification | test/stats-cli.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes creating test/stats-cli.test.ts for T3 local stats command, natural-language tool query parsing, JSON, privacy and unknown/partial reporting RED/GREEN cycles (Spec: odd/tasks/astra-usage-stats.md, T3, S1 S2 S3 S4 S5 S6).
justification | test/stats.test.ts | P2 | 2026-12-20 | execute-phase | P2 authorizes extending test/stats.test.ts for T3 model substring filtering plus the R4-001 zero-record reliability, locale-independent tie order and non-finite timestamp regressions (Spec: odd/tasks/astra-usage-stats.md, T3, S1 S2 S3 S5).
justification | test/wiring.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/wiring.test.ts so the command and tool lists include stats and qdiv0_stats registered exactly once (Spec: odd/tasks/astra-usage-stats.md, T3, S1 S6).
justification | test/tool-exposure.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/tool-exposure.test.ts for the deferred qdiv0_stats tool exposure (Spec: odd/tasks/astra-usage-stats.md, T3, S1 S6).
```
