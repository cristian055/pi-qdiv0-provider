# video-voice-mix — path-protection records

Read by the path-protection guard; see [docs/README.md](../../README.md).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/video.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/video.test.ts; the edit is the authorized test-first RED/GREEN cycle for audio mixing, model aliases and validation through the public tool surface (Spec: odd/tasks/video-voice-mix.md, T2 and T3, S2 and S3).
justification | test/speech.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/speech.test.ts; the edit is the authorized test-first RED/GREEN cycle for model aliases, voice listing and configurable timeouts through the public tool surface (Spec: odd/tasks/video-voice-mix.md, T3, S3 and S4).
justification | test/transcribe.test.ts | P1 | 2026-12-18 | execute-phase | P1 authorizes extending test/transcribe.test.ts; the edit is the authorized test-first RED/GREEN cycle for model aliases and configurable timeouts through the public tool surface (Spec: odd/tasks/video-voice-mix.md, T3, S3 and S4).
```
