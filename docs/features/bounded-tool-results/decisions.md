# Bounded tool results — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/tool-result-cap.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes creating test/tool-result-cap.test.ts for the test-first RED/GREEN cycle of the cache-safe new tool-result cap, its environment switch, extension wiring, and the deterministic synthetic before/after measurement (Spec: /tmp/cache-exp/spec-bounded-reads.md, tasks 2 and 3).
justification | test/cache-warming.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes adding tool_result to the extension event-registration order pinned in test/cache-warming.test.ts, because the new cap hook registers at startup (Spec: /tmp/cache-exp/spec-bounded-reads.md, task 2).
```
