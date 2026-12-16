# Model filter — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/model-filter.test.ts | P1 | 2026-12-16 | execute-phase | P1 authorizes creating test/model-filter.test.ts; the file is the authorized test-first RED/GREEN cycle for the per-user qdiv0 model filter: config parsing (missing file, malformed JSON, non-array and non-string entries), case-insensitive exact and wildcard matching, hidden-over-visible precedence, filtered snapshot models, filtered refreshModels results that follow a later config change, the filtered legacy fallback registration and the /qdiv0:model-filter subcommands with a persistence round-trip and a usage error that writes nothing (requested by the repository owner, delegated with test-first required).
justification | test/wiring.test.ts | P1 | 2026-12-16 | execute-phase | P1 authorizes extending test/wiring.test.ts; the hard-coded command list gains model-filter so the wiring test proves /qdiv0:model-filter is registered exactly once (requested by the repository owner, delegated with test-first required).
justification | test/model-filter.test.ts | P2 | 2026-12-17 | execute-phase | P2 authorizes extending test/model-filter.test.ts for the interactive /qdiv0:model-filter menu (item 66): menu entries built from model ids plus hiddenModels, toggling one exact id, Show all, the save round-trip through ctx.ui.select, the non-interactive status hint and the unchanged subcommands (requested by the repository owner, test-first required).
```
