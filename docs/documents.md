# Reading documents around the gateway (`qdiv0_read_document`)

`qdiv0_read_document` reads and analyzes local documents (PDF, DOCX, PPTX, XLSX, CSV and other supported document formats) through QDivZero's server-side extraction (`POST /v1/responses` with `store: false`). It is registered on Pi builds that support `pi.registerTool`.

## Parameters

- `paths` (required): 1 to 10 local file paths. Relative paths resolve against the current working directory; leading `@` prefixes are normalized. Total decoded size across all files in one call is capped client-side at 50 MiB. Missing, empty, unreadable or directory paths are rejected before any request is sent.
- `prompt` (optional): your exact question about the document(s), for example which cells, rows or figures you need. It is sent unchanged and the answer quotes values from the document. When omitted (or blank), the tool sends an exact-reading instruction instead and returns a structural map: the sheets or pages, column headers and row counts where visible, with the first rows of each sheet or page quoted verbatim (no rounding or paraphrasing). It does not summarize unless `prompt` asks for a summary, for example `Summarize the document's main content.`
- `model` (optional): qdiv0 model id; defaults to `unlimited:qwen/qwen4-35b` (0 AI credits).
- `timeoutMs` (optional): request timeout in milliseconds (integer, `1000` to `1800000`; out-of-range numbers clamp to the bounds and invalid values fall back to the next source).

## Timeouts

Precedence: explicit `timeoutMs` > `QDIV0_DOCUMENT_TIMEOUT_MS` > the automatic timeout.

The automatic timeout is used only when neither `timeoutMs` nor `QDIV0_DOCUMENT_TIMEOUT_MS` is set, and is computed from the request as:

```text
clamp(120000 + 30000 * max(0, files - 1) + floor(300000 * bytes / 1048576), 120000, 1800000)
```

milliseconds. A single small file keeps the 120 s base, every additional file adds 30 s and each MiB of decoded input adds 300 s, capped at 30 minutes (`1800000` ms); the limit never shrinks as files or bytes grow. For example, two files totalling 786432 bytes (0.75 MiB) get 120 s + 30 s + 225 s = 375 s.

Measured on real multi-sheet workbooks (issue #18), a ~20-sheet XLSX can take 2–4 minutes on its own (one took 143 s alone, and the two 0.75 MiB workbooks succeeded under 300 s together). Several small files are fine in one call; for heavy multi-sheet workbooks prefer one file per call and raise the limit with `timeoutMs` or `QDIV0_DOCUMENT_TIMEOUT_MS`.

When a request times out, the error reports the limit that was in effect (automatic or explicit) with its value, the file count and the exact input size, and tells the model to retry `qdiv0_read_document` by sending one file at a time (especially heavy multi-sheet workbooks), narrowing the request, or raising the limit with `timeoutMs` or `QDIV0_DOCUMENT_TIMEOUT_MS`, instead of switching to another tool.

## Ask a real question

Pass the question you need answered. On the backlog B4 spike (2026-12-17) the old no-prompt default, which asked for a summary, returned 0 of 5 planted cell values, while precise questions returned 5 of 5 on every PDF, CSV and workbook that fit the model. The answer still comes from a second model, so it is only as exact as the question.

When a document does not fit the model's context window (the gateway answers `context_length_exceeded`, for example a 24,000-cell workbook on the free 262,144-token `unlimited:qwen/qwen4-35b`), the error says so and tells the agent to split the file or ask a narrower question, and names a paid 1M-context model (`subscription:z.ai/glm-5.3-flash`, passed as `model`) that can read it at an AI-credit cost.

## Use this tool rather than local scripts

For local PDF, DOCX, PPTX, XLSX (including multi-sheet workbooks) and CSV, `qdiv0_read_document` is the first choice: agents should not shell out to python, pdftotext, openpyxl or libreoffice, or write a parsing script, while the tool is available. The tool says so in its own description, prompt snippet and prompt guidelines, so a model reading this page or the tool list gets the same instruction.

When a call fails, the error names `qdiv0_read_document` as what to retry: call it again with one file per call, a higher `timeoutMs` or a narrower prompt, and say why before falling back to another tool. The tool itself never retries a request.

## Authentication and limits

Authentication uses the same key resolution order as chat and `/qdiv0:credits` (stored Pi credential for `qdiv0` first, then `QDIV0_API_KEY`) and works with both account (`tk_`) and personal (`uk_`) keys. The 50 MiB cap is measured on decoded file bytes, so the base64-encoded request body is roughly a third larger, and the whole request must finish inside the timeout (automatic by default and configurable via `QDIV0_DOCUMENT_TIMEOUT_MS` or the optional `timeoutMs` parameter within `1000`–`1800000` ms).

When Pi exposes `pi.appendUsage` and the response includes token usage, the tool reports it defensively without failing older Pi builds. The plugin also records the call in the local spend view (`/qdiv0:spend` / `qdiv0_spend`) as an auxiliary call using the official model price, or marks it unpriced when no price is published. When a paid `model` is selected and an AI-credit soft budget is set (`QDIV0_SOFT_BUDGET` or `/qdiv0:budget`), the plugin asks for confirmation before sending the request; declining sends nothing. Free `unlimited:` models are never blocked. See [spend-control.md](spend-control.md).
