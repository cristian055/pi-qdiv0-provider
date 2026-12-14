# Prompt cache continuity — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/sanitizer.test.ts | P1 | 2026-12-13 | execute-phase | T1 authorizes creating test/sanitizer.test.ts; the edit is the authorized test-first RED/GREEN cycle for the deterministic request payload (Spec: odd/tasks/prompt-cache-continuity.md, T1, S1).
justification | test/provider.test.ts | P1 | 2026-12-13 | execute-phase | T1 authorizes extending test/provider.test.ts; the edit is the authorized test-first RED/GREEN cycle for the deterministic request payload (Spec: odd/tasks/prompt-cache-continuity.md, T1, S1).
justification | test/catalog.test.ts | P2 | 2026-12-13 | execute-phase | T2 authorizes extending test/catalog.test.ts; the edit is the authorized test-first RED/GREEN cycle for the 30-minute prompt-cache declaration and the stable model name (Spec: odd/tasks/prompt-cache-continuity.md, T2, S1 and S2).
justification | test/provider.test.ts | P2 | 2026-12-13 | execute-phase | T2 authorizes extending test/provider.test.ts; the edit is the authorized test-first RED/GREEN cycle for the prompt-cache declaration, the stable model name, and the cached-usage regression pin (Spec: odd/tasks/prompt-cache-continuity.md, T2, S1 and S2).
```
