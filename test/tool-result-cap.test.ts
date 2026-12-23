import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import {
	DEFAULT_TOOL_RESULT_MAX_BYTES,
	MIN_TOOL_RESULT_MAX_BYTES,
	QDIV0_TOOL_RESULT_CAP_ENV,
	TOOL_RESULT_TRUNCATION_MARKER,
	capToolResultContent,
	capToolResultEvent,
	createToolResultCapHandler,
	registerToolResultCap,
	resolveToolResultMaxBytes,
	truncationPosition,
	type ToolResultContentBlock,
} from "../src/tool-result-cap.ts";
import { SYNTHETIC_HEAD_TOKENS, runSyntheticSessionBenchmark } from "../scripts/cache-bounded-reads-bench.ts";

// The extension resolves Pi's agent dir when it loads; point it at an empty temp dir so this
// test never reads the machine's real settings or credentials.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-tool-cap-agent-dir-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

function textBlock(text: string): ToolResultContentBlock {
	return { type: "text", text };
}

function textBytes(blocks: readonly ToolResultContentBlock[]): number {
	let bytes = 0;
	for (const block of blocks) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			bytes += Buffer.byteLength(block.text, "utf8");
		}
	}
	return bytes;
}

function joinedText(blocks: readonly ToolResultContentBlock[]): string {
	return blocks
		.filter((block): block is { type: "text"; text: string } => Boolean(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

describe("tool result cap environment switch", () => {
	it("defaults to 16 KiB when the variable is unset, blank or invalid", () => {
		assert.equal(DEFAULT_TOOL_RESULT_MAX_BYTES, 16 * 1024);
		assert.equal(resolveToolResultMaxBytes(undefined), DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes(""), DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes("   "), DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes("abc"), DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes("-5"), DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes("16384.5"), DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes(String(MIN_TOOL_RESULT_MAX_BYTES - 1)), DEFAULT_TOOL_RESULT_MAX_BYTES);
	});

	it("disables the cap with 0, off or false", () => {
		for (const raw of ["0", "off", "OFF", "false", "disabled", " 0 "]) {
			assert.equal(resolveToolResultMaxBytes(raw), undefined, raw);
		}
	});

	it("honors a whole-number byte cap at or above the minimum", () => {
		assert.equal(resolveToolResultMaxBytes("8192"), 8192);
		assert.equal(resolveToolResultMaxBytes(String(MIN_TOOL_RESULT_MAX_BYTES)), MIN_TOOL_RESULT_MAX_BYTES);
		assert.equal(resolveToolResultMaxBytes(" 32768 "), 32768);
	});
});

describe("cache-safe new tool result cap", () => {
	it("leaves a result at or under the cap byte-identical (no patch)", () => {
		const content = [textBlock("x".repeat(DEFAULT_TOOL_RESULT_MAX_BYTES))];
		assert.equal(capToolResultContent(content, DEFAULT_TOOL_RESULT_MAX_BYTES, "head"), undefined);
		assert.equal(capToolResultEvent({ toolName: "read", content }, DEFAULT_TOOL_RESULT_MAX_BYTES), undefined);
	});

	it("keeps the head of a read result, fits the cap and explains the truncation", () => {
		const original = Array.from({ length: 800 }, (_, i) => `line-${i}: ${"a".repeat(48)}`).join("\n");
		const content = [textBlock(original)];
		const originalBytes = Buffer.byteLength(original, "utf8");
		assert.ok(originalBytes > DEFAULT_TOOL_RESULT_MAX_BYTES);

		const capped = capToolResultContent(content, DEFAULT_TOOL_RESULT_MAX_BYTES, "head");
		assert.ok(capped);
		assert.equal(capped.originalBytes, originalBytes);
		assert.equal(capped.truncated, true);
		assert.ok(textBytes(capped.content) <= DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.ok(capped.keptBytes < originalBytes);
		assert.ok(capped.keptBytes > DEFAULT_TOOL_RESULT_MAX_BYTES * 0.9);
		const text = joinedText(capped.content);
		assert.ok(text.startsWith("line-0: aaaa"));
		assert.ok(text.includes(TOOL_RESULT_TRUNCATION_MARKER));
		assert.ok(text.includes(`Tool result truncated: ${originalBytes} bytes`));
		assert.ok(text.includes(`${DEFAULT_TOOL_RESULT_MAX_BYTES}-byte`));
		assert.ok(text.includes("16 KiB"));
		assert.ok(text.includes("offset/limit"));
		// content past the kept prefix is gone
		assert.ok(!text.includes("line-799:"));

		// deterministic: the same event and cap yield byte-identical content
		const again = capToolResultContent(content, DEFAULT_TOOL_RESULT_MAX_BYTES, "head");
		assert.deepEqual(again?.content, capped.content);

		// idempotent: a second pass sees a result inside the cap and changes nothing
		assert.equal(capToolResultContent(capped.content, DEFAULT_TOOL_RESULT_MAX_BYTES, "head"), undefined);
	});

	it("keeps the tail of a bash result, with the note first", () => {
		const original = Array.from({ length: 800 }, (_, i) => `out-${i}: ${"b".repeat(48)}`).join("\n");
		const content = [textBlock(original)];
		const capped = capToolResultContent(content, DEFAULT_TOOL_RESULT_MAX_BYTES, "tail");
		assert.ok(capped);
		assert.ok(textBytes(capped.content) <= DEFAULT_TOOL_RESULT_MAX_BYTES);
		const text = joinedText(capped.content);
		assert.ok(text.startsWith(TOOL_RESULT_TRUNCATION_MARKER));
		assert.ok(text.includes("kept the last"));
		assert.ok(text.endsWith("b".repeat(48)));
		assert.ok(text.includes("out-799:"));
		assert.ok(!text.includes("out-0:"));
	});

	it("selects the truncation side by tool name", () => {
		assert.equal(truncationPosition("read"), "head");
		assert.equal(truncationPosition("grep"), "head");
		assert.equal(truncationPosition("qdiv0_read_document"), "head");
		assert.equal(truncationPosition("bash"), "tail");
		assert.equal(truncationPosition("bash_background"), "tail");
		assert.equal(truncationPosition("powershell"), "tail");
		assert.equal(truncationPosition("codemode"), "tail");
	});

	it("never splits a UTF-8 character at the cut", () => {
		const original = "é".repeat(10_000); // 20,000 bytes, 2 bytes per character
		const cap = 8192;
		for (const position of ["head", "tail"] as const) {
			const capped = capToolResultContent([textBlock(original)], cap, position);
			assert.ok(capped, position);
			assert.ok(textBytes(capped.content) <= cap, position);
			const text = joinedText(capped.content);
			assert.ok(!text.includes("\uFFFD"), position);
			// every non-note character is a whole "é"
			const kept = capped.keptBytes;
			assert.equal(kept % 2, 0, position);
			assert.ok(kept > 0, position);
		}
	});

	it("budgets across multiple text blocks and preserves image blocks", () => {
		const first = "A".repeat(12_000);
		const second = "B".repeat(12_000);
		const image = { type: "image", data: "base64data", mimeType: "image/png" };
		const content: ToolResultContentBlock[] = [textBlock(first), image, textBlock(second)];
		const cap = 8192;
		const capped = capToolResultContent(content, cap, "head");
		assert.ok(capped);
		assert.ok(textBytes(capped.content) <= cap);
		assert.ok(capped.content.some((block) => block && (block as { type?: unknown }).type === "image"));
		const text = joinedText(capped.content);
		assert.ok(text.startsWith("AAAA"));
		assert.ok(text.includes(TOOL_RESULT_TRUNCATION_MARKER));
		// the first block alone already exceeds the budget, so the second text block is dropped
		assert.ok(!text.includes("BBBB"));
	});

	it("preserves structuredContent when the tool result has it, and never sets isError or details", () => {
		const content = [textBlock("z".repeat(20_000))];
		const structuredContent = { ok: true, rows: [1, 2, 3] };
		const patch = capToolResultEvent({ toolName: "read", content, structuredContent, isError: false }, 4096);
		assert.ok(patch);
		assert.deepEqual(patch.structuredContent, structuredContent);
		assert.ok(!("isError" in patch));
		assert.ok(!("details" in patch));
		// no structuredContent on the event: the patch does not invent one
		const plain = capToolResultEvent({ toolName: "read", content }, 4096);
		assert.ok(plain);
		assert.ok(!("structuredContent" in plain));
	});

	it("leaves the final codemode result uncapped because Pi budgets and saves it", () => {
		const content = [textBlock("s".repeat(40_000))];
		assert.equal(capToolResultEvent({ toolName: "codemode", content }, 4096), undefined);
		const handler = createToolResultCapHandler(() => undefined);
		const qdiv0Ctx = { model: { provider: "qdiv0", id: "subscription:openai/gpt-6.3-astra" } };
		assert.equal(handler({ toolName: "codemode", content }, qdiv0Ctx), undefined);
	});

	it("keeps the cap for every other tool, including calls nested in a script", () => {
		const content = [textBlock("n".repeat(40_000))];
		const nestedResult = capToolResultEvent(
			{ toolName: "qdiv0_read_document", content, parentToolCallId: "call_1" },
			4096,
		);
		assert.ok(nestedResult, "a nested qdiv0 tool keeps the cap");
		assert.ok(textBytes(nestedResult.content) <= 4096);
		const nestedCodemode = capToolResultEvent(
			{ toolName: "codemode", content, parentToolCallId: "call_1" },
			4096,
		);
		assert.ok(nestedCodemode, "a nested codemode call keeps the cap");
		const topLevel = capToolResultEvent({ toolName: "bash", content }, 4096);
		assert.ok(topLevel, "other top-level tools keep the cap");
	});

	it("ignores non-text-only results and non-array content safely", () => {
		const imageOnly = [{ type: "image", data: "x".repeat(50_000), mimeType: "image/png" }];
		assert.equal(capToolResultContent(imageOnly, 4096, "head"), undefined);
		assert.equal(capToolResultEvent({ toolName: "read", content: "a string" }, 4096), undefined);
		assert.equal(capToolResultEvent({ toolName: "read", content: null }, 4096), undefined);
	});
});

describe("qdiv0 tool result handler", () => {
	const bigEvent = { toolName: "read", content: [textBlock("r".repeat(40_000))] };
	const qdiv0Ctx = { model: { provider: "qdiv0", id: "subscription:openai/gpt-6.3-astra" } };

	it("only caps results while a qdiv0 model is active", () => {
		const handler = createToolResultCapHandler(() => undefined);
		assert.ok(handler(bigEvent, qdiv0Ctx));
		assert.equal(handler(bigEvent, { model: { provider: "anthropic", id: "claude-x" } }), undefined);
		assert.equal(handler(bigEvent, {}), undefined);
		assert.equal(handler(bigEvent, undefined), undefined);
	});

	it("reads the cap from the environment and honors the disable switch", () => {
		let envValue: string | undefined = "4096";
		const handler = createToolResultCapHandler(() => envValue);
		const patch = handler(bigEvent, qdiv0Ctx);
		assert.ok(patch);
		assert.ok(textBytes(patch.content as ToolResultContentBlock[]) <= 4096);

		envValue = "0";
		assert.equal(handler(bigEvent, qdiv0Ctx), undefined);

		envValue = undefined;
		const defaultPatch = handler(bigEvent, qdiv0Ctx);
		assert.ok(defaultPatch);
		assert.ok(textBytes(defaultPatch.content as ToolResultContentBlock[]) <= DEFAULT_TOOL_RESULT_MAX_BYTES);
	});

	it("uses QDIV0_TOOL_RESULT_MAX_BYTES from process.env by default", () => {
		const previous = process.env[QDIV0_TOOL_RESULT_CAP_ENV];
		try {
			process.env[QDIV0_TOOL_RESULT_CAP_ENV] = "4096";
			const handler = createToolResultCapHandler();
			const patch = handler(bigEvent, qdiv0Ctx);
			assert.ok(patch);
			assert.ok(textBytes(patch.content as ToolResultContentBlock[]) <= 4096);
			process.env[QDIV0_TOOL_RESULT_CAP_ENV] = "off";
			assert.equal(handler(bigEvent, qdiv0Ctx), undefined);
		} finally {
			if (previous === undefined) delete process.env[QDIV0_TOOL_RESULT_CAP_ENV];
			else process.env[QDIV0_TOOL_RESULT_CAP_ENV] = previous;
		}
	});
});

describe("tool result cap wiring", () => {
	it("registers a tool_result handler only on hosts that expose on()", () => {
		const events: string[] = [];
		registerToolResultCap({ on: (event) => { events.push(String(event)); } });
		assert.deepEqual(events, ["tool_result"]);
		assert.doesNotThrow(() => registerToolResultCap({}));
	});

	it("loads through the extension and registers the tool_result hook", async () => {
		const events: string[] = [];
		let registeredProvider = false;
		const pi: any = {
			registerProvider() {
				registeredProvider = true;
			},
			registerCommand() {},
			registerTool() {},
			on(event: string) {
				events.push(event);
			},
		};
		await qdiv0Extension(pi, { createProvider: async () => ({}) as Qdiv0Provider });
		assert.equal(registeredProvider, true);
		assert.ok(events.includes("tool_result"));
	});
});

describe("deterministic synthetic session before vs after", () => {
	it("cuts uncached tokens, cached reads and Astra credits with the default cap", () => {
		const run = runSyntheticSessionBenchmark();
		assert.equal(run.before.capBytes, null);
		assert.equal(run.after.capBytes, DEFAULT_TOOL_RESULT_MAX_BYTES);
		assert.equal(run.before.turns.length, run.after.turns.length);
		assert.equal(run.before.turns[0]?.uncachedTokens, run.after.turns[0]?.uncachedTokens);

		assert.ok(run.after.totalUncached < run.before.totalUncached);
		assert.ok(run.after.totalCached < run.before.totalCached);
		assert.ok(run.after.totalCredits < run.before.totalCredits);
		assert.ok(run.after.creditsPer100Requests < run.before.creditsPer100Requests);
		// the first oversized result is truncated, so later turns carry a smaller prompt
		const firstCapped = run.after.turns.find((turn, i) => turn.promptTokens < (run.before.turns[i]?.promptTokens ?? Infinity));
		assert.ok(firstCapped, "expected at least one turn with a smaller prompt after the cap");
		// the cap applies only to new results; the session head is identical in both runs
		assert.equal(run.headTokens, SYNTHETIC_HEAD_TOKENS);
		assert.ok(run.after.noteCount >= 1);
	});

	it("is reproducible across runs", () => {
		const a = runSyntheticSessionBenchmark();
		const b = runSyntheticSessionBenchmark();
		assert.deepEqual(a, b);
	});

	it("shows the threshold sensitivity in the synthetic session", () => {
		const run = runSyntheticSessionBenchmark();
		assert.ok(run.byCap.length >= 2);
		for (const entry of run.byCap) {
			assert.ok(entry.totalUncached <= run.before.totalUncached, String(entry.capBytes));
		}
	});
});
