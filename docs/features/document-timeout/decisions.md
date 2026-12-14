# Document timeout — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/documents.test.ts | P1 | 2026-12-14 | execute-phase | P1 authorizes extending test/documents.test.ts; the edit is the authorized test-first RED/GREEN cycle for the configurable document timeout, its precedence and clamping, the actionable timeout message and the tool wiring (Spec: odd/tasks/document-timeout.md, P1, S1 to S5).
justification | test/documents.test.ts | P2 | 2026-12-14 | execute-phase | P2 authorizes extending test/documents.test.ts; the edit is the authorized test-first RED/GREEN cycle for the boundary suite on file count, size, time, response and the reported two-workbook scenario (Spec: odd/tasks/document-timeout.md, P2, S5 and S6).
justification | test/documents.test.ts | P3 | 2026-12-14 | execute-phase | P3 authorizes extending test/documents.test.ts; the edit is the authorized test-first RED/GREEN cycle for the three wrong behaviours: the non-finite stat size message, the size message that contradicts itself at the limit, and the key prefix left when the error detail is cut before scrubbing (Spec: odd/tasks/document-timeout.md, P3, S7).
justification | test/wiring.test.ts | P1 | 2026-12-14 | execute-phase | P1 authorizes extending test/wiring.test.ts; the edit is the authorized test-first RED/GREEN cycle proving the extension registration path honours QDIV0_DOCUMENT_TIMEOUT_MS (Spec: odd/tasks/document-timeout.md, P1, S1).
```
