# One-key login — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/login.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes writing test/login.test.ts for the one-key login test-first RED/GREEN cycle covering S1 to S8.
justification | test/provider.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes rewriting the login flow tests in test/provider.test.ts to pin the one-key login behavior while keeping the resolve and credential-store tests unchanged.
```
