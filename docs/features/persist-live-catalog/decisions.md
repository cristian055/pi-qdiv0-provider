# Persist live catalog — path-protection records

The bundled snapshot lacked a model served live (`subscription:deepseek/deepseek-v4.1-flash-1214`) because `refreshModels` returned early offline and never persisted successful live results, so Pi only saw the snapshot at startup. The provider now restores `context.stored` before the network gate and persists the live catalog with `checkedAt` after a successful fetch. Persistence stores the unfiltered tier/chat-filtered catalog; the user's `qdiv0.json` filter is applied every time `getModels` exposes the list, so changing or clearing that filter never permanently removes models from the stored copy.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/provider.test.ts, test/model-filter.test.ts | P1 | 2026-12-16 | execute-phase | P1 authorizes extending provider and model-filter tests for persisting the live qdiv0 catalog (unit persist-live-catalog).
```
