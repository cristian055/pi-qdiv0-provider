# Project documentation

## User documentation

- [documents.md](documents.md) — `qdiv0_read_document`.
- [tool-exposure.md](tool-exposure.md) — which qdiv0 tools are visible by default, how the others are discovered with Pi's `tool_search`, the fallback on older or restricted Pi builds, and the measured tool surface.
- [web-search.md](web-search.md) — `qdiv0_web_search`.
- [video.md](video.md) — `qdiv0_video` and `/qdiv0:video`: video jobs, parameters, limits and serving endpoints.
- [media.md](media.md) — serving endpoint classification, media billing lanes, and `qdiv0_image`, `qdiv0_image_edit`, `qdiv0_speech` and `qdiv0_transcribe` with their commands.
- [deployments.md](deployments.md) — deployments, GPUs and serving endpoints.
- [credits-and-account.md](credits-and-account.md) — signing in with `/login qdiv0`, credits, balance, banked and automatic resets, pricing, account and API keys.
- [spend-control.md](spend-control.md) — `/qdiv0:spend`, `qdiv0_spend`, soft budget `/qdiv0:budget`, `qdiv0_budget`, measured vs unknown costs and limitations.
- [local-stats.md](local-stats.md) — `/qdiv0:stats` and `qdiv0_stats`: local usage periods, model/agent/project/session filters, natural-language queries, estimates, rate reliability and privacy.
- [failure-recovery.md](failure-recovery.md) — chat failure recovery, Pi retry/compaction coordination, sanitized `/qdiv0:diagnostics` fields, redaction and limitations.
- [models.md](models.md) — tiers, labels, the model filter and the offline snapshot.
- [prompt-cache.md](prompt-cache.md) — prompt cache and warming.
- [migration.md](migration.md) — migrating from `qdivzero-cli`.

## Path-protection records

Some paths in this repository, such as test files, are protected by the path-protection guard of the `@gtrabanco/pi-agentic-workflow` extension. An agent may write or edit a protected path only when a decision record authorizes it. These records are the `decisions.md` files under this directory.

### Where the guard looks

The guard reads records **only** from these two locations, inside the worktree the agent is working in:

- `docs/features/*/decisions.md`
- `docs/fix/*/decisions.md`

Records anywhere else are ignored. The files are tracked by Git, so they travel with the branch into every linked worktree.

`odd/` stays the local ODD narrative (task documents, logs). It is gitignored, so it never reaches a linked worktree, and the guard never reads it. Do not put records there.

### File format

Each `decisions.md` contains a records block. The block is, in this order:

1. A standalone line whose trimmed text is exactly `path-protection-records@1`. No heading marks, bullets or other decoration on that line.
2. Directly after it, the header line `kind | paths | phase | date | authority | justification`. Nothing may sit between the marker and the header.
3. One row per authorization, with exactly six `|`-separated cells.

| Cell | Rule |
| --- | --- |
| `kind` | Always `justification`. |
| `paths` | Comma-separated globs, relative to the repository root (for example `test/documents.test.ts` or `test/*.test.ts`). |
| `phase` | `P` followed by a number, such as `P1`. |
| `date` | `YYYY-MM-DD`. |
| `authority` | Always `execute-phase`. |
| `justification` | A non-empty reason. It must not contain a pipe character, because pipes separate the cells. |

The block ends at a line starting with three backticks, or at the end of the file. You may wrap the block in a fenced code block so it renders cleanly; the opening fence goes before the marker line. A row with the wrong number of cells ends the block, so keep prose outside it. Example:

````markdown
# My unit — path-protection records

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/example.test.ts | P1 | 2026-12-14 | execute-phase | P1 authorizes extending test/example.test.ts for the test-first cycle (Spec: odd/tasks/my-unit.md, P1, S1).
```
````

### Starting a new unit

Before an agent touches a protected path for a new feature or fix:

1. Create `docs/features/<unit>/decisions.md` (or `docs/fix/<unit>/decisions.md` for a fix), where `<unit>` is the unit's short name.
2. Add the records block above with one row per protected path and phase the work needs.
3. Commit the file on the unit's branch, so every worktree of that branch carries it.

Existing examples: [prompt-cache-continuity](features/prompt-cache-continuity/decisions.md) and [document-timeout](features/document-timeout/decisions.md).
