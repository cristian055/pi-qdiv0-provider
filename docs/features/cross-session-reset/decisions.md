# Cross-session reset awareness — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/cache-warming.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending the extension-entry hook list assertion in test/cache-warming.test.ts with the session_shutdown hook that ends a waiting reset offer.
justification | test/cross-session-reset.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes creating test/cross-session-reset.test.ts for the cross-session reset RED/GREEN cycle: pre-modal re-read, stale modal closed on the redeem signal, Not now and no-UI sessions resuming, abort and new-turn cancel, the machine-wide redeem lock, and the loop guard.
justification | test/insufficient-credits.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes updating the reset-lookup count assertions in test/insufficient-credits.test.ts: the settled run now does one fresh balance read before the modal, on top of the shared error-path lookup.
```
