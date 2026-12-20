# Astra cache integration — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/sanitizer.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/sanitizer.test.ts with the shared-head `<cwd>` relocation tests integrated from the shared-head experiment for the 0.32.0 cache PR.
justification | test/documents.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/documents.test.ts with the compact description-contract and snippet length assertions integrated from the trim-head experiment for the 0.32.0 cache PR.
justification | test/web-search.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/web-search.test.ts with the compact description-contract and snippet length assertions integrated from the trim-head experiment for the 0.32.0 cache PR.
justification | test/tool-exposure.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/tool-exposure.test.ts with the direct qdiv0 surface byte budget integrated from the trim-head experiment for the 0.32.0 cache PR.
```
