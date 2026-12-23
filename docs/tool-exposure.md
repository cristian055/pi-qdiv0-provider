# Tool exposure: a smaller default tool surface

The plugin registers 33 agent tools (see [README](../README.md#agent-tools)). Sending all of them to the model on every request made the default prompt large. Since 0.24.0 the plugin keeps a small, stable default surface and makes the other tools discoverable on demand, using Pi's own tool-exposure mechanism. The two spend-control tools added in 0.25.0 (`qdiv0_spend`, `qdiv0_budget`) and the local stats tool added in 0.31.0 (`qdiv0_stats`) follow the same rule and are deferred too. In 0.32.0 the two direct tools also got shorter descriptions, parameter descriptions, snippets and guidelines to keep the cached request head small (see [Measured tool surface](#measured-tool-surface)).

## What is visible by default

Only two tools are declared to the model from the first request:

| Tool | Why it is daily work |
| --- | --- |
| `qdiv0_read_document` | Read local PDF, DOCX, PPTX, XLSX and CSV files. |
| `qdiv0_web_search` | Search the web. |

The other 31 tools stay registered with the same names, parameters, results and confirmations as before, but with Pi's `exposure: "deferred"`:

- Administrative and account tools: `qdiv0_me`, `qdiv0_accounts`, `qdiv0_models`, `qdiv0_balance`, `qdiv0_pricing`, `qdiv0_use_reset`, `qdiv0_keys`, `qdiv0_key_create`, `qdiv0_key_revoke`.
- Spend control and local stats: `qdiv0_spend`, `qdiv0_budget`, `qdiv0_stats`.
- Deployments and serving: `qdiv0_deployments`, `qdiv0_gpus`, `qdiv0_deployment`, `qdiv0_usage`, `qdiv0_create`, `qdiv0_start`, `qdiv0_stop`, `qdiv0_delete`, `qdiv0_update`, `qdiv0_preview`, `qdiv0_scale`, `qdiv0_wait`, `qdiv0_serving`, `qdiv0_serving_create`.
- Media: `qdiv0_video`, `qdiv0_image`, `qdiv0_image_edit`, `qdiv0_speech`, `qdiv0_transcribe`.

A deferred tool is not declared to the model until it is loaded, so its schema and prompt guidelines cost nothing while it is unused. The `qdiv0_models` description names prices, costs, AI credits, per million tokens and chat models, and its `query` parameter gives `"deepseek 1214"` as an example, so `tool_search` with `deepseek price` or `model cost` loads it. The `qdiv0_pricing` description states that it shows GPU deployment prices in €/hour, not chat prices, and points to `qdiv0_models`.

## How the other tools are discovered

Pi ships a built-in `tool_search` tool. It searches the tools that are not declared yet and declares the matches for the next model call. The plugin turns `tool_search` on at session start, the same way Pi's MCP extension does for deferred MCP tools.

The flow is:

1. A session starts. The plugin checks `pi.getAllTools()` for Pi's `tool_search` and adds it to the active tools with `pi.setActiveTools()` when it is not active yet.
2. A task needs, for example, video generation. The agent calls `tool_search` with a query such as `video`.
3. Pi declares `qdiv0_video` for the next request and records the change in the session, so it stays declared on that branch.
4. The agent calls `qdiv0_video` directly, with the same arguments and confirmations as before.

`tool_search` is a Pi built-in; the plugin registers no search tool of its own. The contract is documented in Pi's extension documentation (`docs/extensions.md`, sections "Tool Exposure" and "Dynamic Tool Loading") and in `docs/cli.md` ("Tool search").

## With codemode active

Pi's `codemode` tool lets the model write JavaScript scripts that call the session's other tools. Since 0.35.0 the 31 deferred qdiv0 tools carry the Pi namespace `{ name: "qdiv0", description, instructions }`, while the two daily direct tools carry no namespace. When `codemode` is in the active tool set:

- The plugin does **not** activate `tool_search`, so no tool activation changes the cached request head.
- The `codemode` prompt section names the `qdiv0` namespace on one line. Scripts call the tools as `tools.qdiv0_models(...)` or `tools.qdiv0_<name>(...)`; `api("qdiv0")` lists all 31 tool names; `api("qdiv0_models")` returns one tool's signature and description. Declarations are only listed within Pi's `codemode.inlineBudget`.
- No `setActiveTools` call is made while the state is already right.

The check runs at `session_start` and again, idempotently, at `before_agent_start`, because codemode can be turned on or off mid-session. When `codemode` is off, discovery works exactly as described above (`tool_search`, or the direct fallback). When codemode is turned off mid-session, the next `before_agent_start` activates `tool_search` (or falls back to direct tools) so no deferred tool is stranded. Older Pi hosts that cannot defer tools keep registering all 33 tools directly, with no namespace.

## Commands are unchanged

Every `/qdiv0:*` command works exactly as before. Tool exposure only changes which tools the model sees by default; it does not change commands, tool names, parameters, results or confirmation rules.

## Fallback and compatibility

- **Pi without the discovery surface.** The plugin can defer a tool only when the host provides `on`, `getAllTools`, `getActiveTools` and `setActiveTools`. A host without them registers every tool directly, which is the old behavior.
- **Pi without `tool_search`.** If `pi.getAllTools()` has no `tool_search` with Pi's `reachesTools` declaration, or if activating it fails or is ignored, the plugin re-registers the deferred tools with `exposure: "direct"` at session start. Every tool is then declared directly, so no capability is lost.
- **Pi builds that ignore `exposure`.** On builds that do not know the `exposure` field, Pi registers every tool active, so all 33 tools stay visible directly, as before.
- **`tool_search` excluded.** When `tool_search` is excluded (for example with `-xt tool_search`), it is not registered, so the direct fallback applies.
- **`--tools` and `defaultTools`.** Naming a deferred tool in `defaultTools` activates it directly, like any other extension tool. A plain `--tools` allowlist declares only direct and model-only tools; deferred tools are reached through `tool_search`, which the plugin activates at session start, or through `codemode` when it is active. This follows Pi's documented contract for tools that are not direct.

## Structured output for codemode scripts

Since 0.35.0 eight data tools declare a Pi `outputSchema` and return matching `structuredContent`, so codemode scripts filter the data directly instead of parsing text: `qdiv0_web_search`, `qdiv0_gpus`, `qdiv0_models`, `qdiv0_balance`, `qdiv0_deployments`, `qdiv0_serving`, `qdiv0_spend` and `qdiv0_stats`. Structured content mirrors the tool's `json: true` output field names, with one name per value (no raw/renamed duplicates such as `media_kind`/`mediaKind` or `hiddenInModelPicker`/`hidden`), so codemode's structured-only resolution never drops a field a script could read before and there is no compatibility alias to keep:

- `qdiv0_web_search`: `route`, `providers`, `results` (`title`, `url`, `snippet`, `provider`), `answer`, `truncated` from the shaping step, and `notes` (route diagnostic notes such as weak-provider warnings). Raw output preamble/formatting (for example the cursor line) stays out.
- `qdiv0_gpus`: offer fields shown in text (`id`, `name`, `gpuCount`, `vramGb`, `hourlyEur`, `tier`, `provider`, `marketType`), `total` and `truncated`; catalog freshness text is display-only and stays out.
- `qdiv0_deployments`: every field shown in text (`name`, `servingName`, `state`, `gpuId`, `gpuCount`, `pricePerHourEur`, `failureReason`); it has no `json` mode.
- `qdiv0_models`: price mode mirrors the JSON rows (`source`, `unit`, `fetchedAt`, `total`, `truncated`, `query`, `models[].id/name/lane/unit/input/cachedInput/output/hiddenInModelPicker`, and the `public` section with `fetchedAt`); catalog mode keeps every raw `/v1/models` field of each shown model, exactly as `json: true` returns it (`repo_id`, `pipeline_tag`, `downloads`, `has_gguf`, `id` when reported, and so on), with no renamed duplicates such as `hasGguf`, `name` or `kind`.
- `qdiv0_balance`: euro `balance` and `accountId`, `credits` (`available`, `remaining`, `unit`, named and described as in the credits code, plus `allowance`, `reserved`, `consumed` and `periodEnd`, `null` when unknown), `resets`, `resetsTotal` and `resetsUnknown`. A missing `banked_resets` field means zero (`[]`, `0`, `false`); `null` plus `resetsUnknown: true` means the subscriptions lookup failed or the field was malformed: unknown, not zero; the schema description says so.
- `qdiv0_serving`: `total` and the enriched `--json` endpoint objects (all raw endpoint fields plus `kind`, `media_kind`, `billing_lane`, `command`, `tool`), with no camel-case duplicates.
- `qdiv0_spend`: the whole spend summary (`budget`, `session`, `turns`) as in `--json`.
- `qdiv0_stats`: the whole `--json` payload (`period`, `range`, `previousRange`, `overall`, `models`, `previous`, `comparison`, `billing`, `filters`, `scan`).

Lists that are sliced report `total` and `truncated`: `qdiv0_gpus` and `qdiv0_models` (catalog, price and public sections); `qdiv0_deployments`, `qdiv0_serving`, `qdiv0_stats` and `qdiv0_spend` return whole lists. When web search text is capped (12,000 characters), `truncated` comes from the shaping step and `results` lists only the entries the text still shows. The `qdiv0_balance` text view is an approved exception to exact text stability: it labels the euro balance, shows AI credits separately when the payload has them, and prints `Banked resets: unknown (the subscriptions lookup failed; this does not mean zero)` when resets cannot be read. `qdiv0_web_search`'s schema stays minimal (six optional properties plus the required `route`); its codemode prompt growth is now 118 bytes.

Pi extends the description of a declared tool that has an output schema while codemode is active. With `codemode.mode` `on`, `qdiv0_web_search` gains 118 bytes (about 30 tokens) for the line `Codemode: tools.qdiv0_web_search(args) resolves to { route, providers?, results?, answer?, truncated?, notes? }.`; its `api()` declaration adds the 194-byte type. The other seven tools are deferred, so their schemas add nothing to the default prompt.

## Measured tool surface

The measurement is deterministic and lives in `test/tool-exposure.test.ts`. For each tool it serializes `{ name, description, parameters }` as JSON, sums the UTF-8 bytes, adds the JSON bytes of `promptSnippet` and `promptGuidelines`, and estimates tokens as bytes divided by 4.

| State | Active qdiv0 tools | Schema bytes | Prompt bytes | Total bytes | Estimated tokens |
| --- | --- | --- | --- | --- | --- |
| Before (0.31.0): all 33 tools direct | 33 | 39,593 | 11,300 | 50,893 | 12,723 |
| After (0.31.0): daily tools only | 2 | 4,951 | 3,151 | 8,102 | 2,026 |
| After (0.32.0): daily tools only, trimmed direct guidance | 2 | 3,736 | 2,574 | 6,310 | 1,578 |

Pi's `tool_search`, which the plugin activates at session start, adds 615 schema bytes and 63 prompt bytes (678 bytes, 170 estimated tokens). With it, the model-visible surface is 6,988 bytes (1,747 estimated tokens) against 50,893 bytes before. The 0.26.0 measurement before `qdiv0_image_edit` and `qdiv0_stats` existed was 31 active tools at 32,521 schema bytes and 8,731 prompt bytes; the daily-only after surface was unchanged.

`test/tool-exposure.test.ts` pins the direct qdiv0 surface (schemas plus prompt metadata) at 6,500 bytes or less.

Reduction achieved:

- Active tool count: 33 to 2 qdiv0 tools (16.5x); 33 to 3 including `tool_search` (11.0x).
- Schema bytes of qdiv0 tools: 10.60x smaller.
- Schema plus prompt metadata of qdiv0 tools: 8.07x smaller; 7.28x with `tool_search` included.
- Estimated tokens: 9,898 to 934 for qdiv0 schemas (10.60x); 12,723 to 1,747 with prompt metadata and `tool_search` (7.28x).

To see the numbers on your machine, run `node --test --test-reporter=tap test/tool-exposure.test.ts` and read the `before:`, `after:` and `reduction:` diagnostic lines.
