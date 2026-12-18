# plugin-comfort — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/models.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/models.test.ts for the S3 models catalog endpoint and X-Account-Id regression tests (Spec: odd/tasks/plugin-comfort.md, T2, S3).
justification | test/accounts.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/accounts.test.ts for the S3 accounts X-Account-Id regression tests (Spec: odd/tasks/plugin-comfort.md, T2, S3).
justification | test/video.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/video.test.ts for the S2 billing hint and S5 transparent PNG warning tests (Spec: odd/tasks/plugin-comfort.md, T2-S2 and T3-S5).
justification | test/instance-create.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/instance-create.test.ts for the S4 GPU error hint, ambiguous message, auto-start and video idle timeout tests (Spec: odd/tasks/plugin-comfort.md, T3, S4).
```
