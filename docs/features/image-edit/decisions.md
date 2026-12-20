# image-edit — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/image-edit.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes creating test/image-edit.test.ts for the test-first RED and GREEN cycle of image editing, image aliases and image price visibility.
justification | test/image.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/image.test.ts for the shared image alias resolution, price report lines and the byte-identical generation golden tests.
justification | test/wiring.test.ts | P1 | 2026-12-20 | execute-phase | P1 authorizes extending test/wiring.test.ts so the command and tool lists include image-edit and qdiv0_image_edit.
justification | test/tool-exposure.test.ts | P2 | 2026-12-20 | execute-phase | P2 authorizes extending test/tool-exposure.test.ts so the tool registry and exposure counts include qdiv0_image_edit after rebasing onto main.
```
