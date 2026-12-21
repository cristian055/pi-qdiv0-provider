import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KEEP_STREAM_OPTIONS, sanitizeQdiv0Payload } from "../src/sanitizer.ts";

function assistantWithToolCalls(calls: unknown[]): Record<string, unknown> {
	return { role: "assistant", content: null, tool_calls: calls };
}

function functionCall(overrides: Record<string, unknown>): Record<string, unknown> {
	return {
		id: "",
		type: "function",
		function: { name: "lookup", arguments: "{}" },
		...overrides,
	};
}

describe("sanitizeQdiv0Payload", () => {
	it("deletes the top-level store field when present", () => {
		const payload = { store: true, messages: [{ role: "user", content: "hi" }] };
		const out = sanitizeQdiv0Payload(payload) as Record<string, unknown>;
		assert.equal(Object.hasOwn(out, "store"), false);
	});

	it("strips reasoning_details from assistant messages", () => {
		const payload = {
			messages: [
				{ role: "assistant", content: "answer", reasoning_details: [{ text: "why" }] },
				{ role: "user", content: "hi" },
			],
		};
		const out = sanitizeQdiv0Payload(payload) as {
			messages: Array<Record<string, unknown>>;
		};
		assert.equal(Object.hasOwn(out.messages[0]!, "reasoning_details"), false);
		assert.equal(out.messages[0]!.content, "answer");
		assert.equal(out.messages[1]!.content, "hi");
	});

	it("folds a content part of unknown type into plain text", () => {
		const payload = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "hello" },
						{ type: "totally-unknown", data: { deep: 1 } },
					],
				},
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "reasoned about it" }],
				},
			],
		};
		const out = sanitizeQdiv0Payload(payload) as {
			messages: Array<Record<string, unknown>>;
		};
		const userParts = out.messages[0]!.content as Array<Record<string, unknown>>;
		assert.deepEqual(userParts[0], { type: "text", text: "hello" });
		assert.equal(userParts[1]!.type, "text");
		assert.equal(typeof userParts[1]!.text, "string");
		const assistantContent = out.messages[1]!.content;
		assert.equal(assistantContent, "reasoned about it");
	});

	it("moves a toolCall content block into tool_calls instead of folding it into text", () => {
		const payload = {
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "calling" },
						{ type: "toolCall", id: "call-real-1", name: "lookup", arguments: { q: "x" } },
					],
				},
			],
		};
		const out = sanitizeQdiv0Payload(payload) as {
			messages: Array<Record<string, unknown>>;
		};
		const message = out.messages[0]!;
		assert.equal(message.content, "calling");
		const calls = message.tool_calls as Array<Record<string, unknown>>;
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.id, "call-real-1");
		assert.equal(calls[0]!.type, "function");
		assert.deepEqual(calls[0]!.function, { name: "lookup", arguments: "{\"q\":\"x\"}" });
	});

	it("removes a top-level tools field when it is an empty array and keeps a non-empty one", () => {
		const base = { messages: [{ role: "user", content: "hi" }] };
		const empty = sanitizeQdiv0Payload({ ...base, tools: [] }) as Record<string, unknown>;
		assert.equal(Object.hasOwn(empty, "tools"), false);

		const tools = [{ type: "function", function: { name: "lookup" } }];
		const kept = sanitizeQdiv0Payload({ ...base, tools }) as Record<string, unknown>;
		assert.deepEqual(kept.tools, tools);
	});

	it("repairs a missing tool-call id with the documented position-derived shape", () => {
		const payload = {
			messages: [
				{ role: "user", content: "hi" },
				assistantWithToolCalls([functionCall({ id: "" })]),
				{ role: "tool", tool_call_id: "", content: "result" },
			],
		};
		const out = sanitizeQdiv0Payload(payload) as {
			messages: Array<Record<string, unknown>>;
		};
		const call = (out.messages[1]!.tool_calls as Array<Record<string, unknown>>)[0]!;
		assert.equal(call.id, "call_lookup_1_0");
		// The result message is bound to the repaired call id it answers.
		assert.equal(out.messages[2]!.tool_call_id, "call_lookup_1_0");
	});

	it("resolves a minted-id collision with the smallest free numeric suffix", () => {
		const payload = {
			messages: [
				assistantWithToolCalls([
					functionCall({ id: "call_lookup_0_1", function: { name: "lookup", arguments: "{}" } }),
					functionCall({ id: "" }),
				]),
				{ role: "tool", tool_call_id: "call_lookup_0_1", content: "first" },
				{ role: "tool", tool_call_id: "", content: "second" },
			],
		};
		const out = sanitizeQdiv0Payload(payload) as {
			messages: Array<Record<string, unknown>>;
		};
		const calls = out.messages[0]!.tool_calls as Array<Record<string, unknown>>;
		// The real id is never rewritten; the mint yields to it.
		assert.equal(calls[0]!.id, "call_lookup_0_1");
		assert.equal(calls[1]!.id, "call_lookup_0_1_2");
		assert.equal(out.messages[2]!.tool_call_id, "call_lookup_0_1_2");
	});

	it("keeps stream_options untouched and exposes the flag that can flip that", () => {
		assert.equal(KEEP_STREAM_OPTIONS, true);
		const payload = {
			stream: true,
			stream_options: { include_usage: true },
			messages: [{ role: "user", content: "hi" }],
		};
		const out = sanitizeQdiv0Payload(payload) as Record<string, unknown>;
		assert.deepEqual(out.stream_options, { include_usage: true });
	});

	it("deletes top-level keys whose value is undefined", () => {
		const payload = { messages: [{ role: "user", content: "hi" }] } as Record<string, unknown>;
		payload.ghost = undefined;
		const out = sanitizeQdiv0Payload(payload) as Record<string, unknown>;
		assert.equal(Object.hasOwn(out, "ghost"), false);
	});

	it("returns a payload without a messages array unchanged", () => {
	 const payload = { store: true, not: "a payload" };
		assert.equal(sanitizeQdiv0Payload(payload), payload);
	});

	it("sanitises the same conversation to byte-identical JSON on every replay", () => {
		const payload = {
			store: true,
			messages: [
				{ role: "user", content: "hi" },
				assistantWithToolCalls([
					functionCall({ id: "" }),
					functionCall({ id: "", function: { name: "other", arguments: "{}" } }),
				]),
				{ role: "tool", tool_call_id: "", content: "a" },
				{ role: "tool", tool_call_id: "", content: "b" },
				{ role: "assistant", content: "done", reasoning_details: [{ text: "why" }] },
			],
		};
		const first = sanitizeQdiv0Payload(payload);
		const second = sanitizeQdiv0Payload(payload);
		assert.equal(JSON.stringify(first), JSON.stringify(second));
	});

	it("mints the same tool-call id again in a fresh call (no module-level counter)", () => {
		const payload = {
			messages: [
				assistantWithToolCalls([functionCall({ id: "" })]),
				{ role: "tool", tool_call_id: "", content: "result" },
			],
		};
		const first = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
		const second = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
		const firstCall = (first.messages[0]!.tool_calls as Array<Record<string, unknown>>)[0]!;
		const secondCall = (second.messages[0]!.tool_calls as Array<Record<string, unknown>>)[0]!;
		assert.equal(firstCall.id, "call_lookup_0_0");
		assert.equal(secondCall.id, firstCall.id);
	});

	describe("shared head across working directories", () => {
		const cwdBlock = (dir: string) => `<cwd>\n${dir}\n</cwd>`;
		const systemWithCwd = (dir: string) =>
			`You are a coding assistant.\n\n<rules>\n- Be concise\n</rules>\n\n${cwdBlock(dir)}\n\n<codemode>\nnamespaces\n</codemode>`;

		it("moves the cwd section from the leading system prompt to the first user message", () => {
			const payload = {
				messages: [
					{ role: "system", content: systemWithCwd("/work/one") },
					{ role: "user", content: "inspect the repository" },
				],
			};
			const out = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
			const system = out.messages[0]!.content as string;
			assert.equal(
				system,
				"You are a coding assistant.\n\n<rules>\n- Be concise\n</rules>\n\n<codemode>\nnamespaces\n</codemode>",
			);
			// The working directory is preserved verbatim in the first user message.
			assert.equal(out.messages[1]!.content, `inspect the repository\n\n${cwdBlock("/work/one")}`);
		});

		it("keeps the leading system prompt byte-identical across directories", () => {
			const tools = [{ type: "function", function: { name: "read", description: "read", parameters: {} } }];
			const first = sanitizeQdiv0Payload({
				model: "m",
				tools,
				messages: [
					{ role: "system", content: systemWithCwd("/work/one") },
					{ role: "user", content: "task one" },
				],
			});
			const second = sanitizeQdiv0Payload({
				model: "m",
				tools,
				messages: [
					{ role: "system", content: systemWithCwd("/work/two") },
					{ role: "user", content: "task two" },
				],
			});
			const a = first as { tools: unknown; messages: Array<Record<string, unknown>> };
			const b = second as { tools: unknown; messages: Array<Record<string, unknown>> };
			assert.equal(JSON.stringify(a.tools), JSON.stringify(b.tools));
			assert.equal(JSON.stringify(a.messages[0]), JSON.stringify(b.messages[0]));
			// Each session still carries its own directory in its own first user message.
			assert.equal(a.messages[1]!.content, `task one\n\n${cwdBlock("/work/one")}`);
			assert.equal(b.messages[1]!.content, `task two\n\n${cwdBlock("/work/two")}`);
		});

		it("removes a trailing cwd section without leaving a dangling separator", () => {
			const payload = {
				messages: [
					{ role: "system", content: `You are a coding assistant.\n\n${cwdBlock("/work/one")}` },
					{ role: "user", content: "task" },
				],
			};
			const out = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
			assert.equal(out.messages[0]!.content, "You are a coding assistant.");
		});

		it("handles a developer instruction message and an array user content", () => {
			const payload = {
				messages: [
					{ role: "developer", content: systemWithCwd("/work/one") },
					{ role: "user", content: [{ type: "text", text: "task" }] },
				],
			};
			const out = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
			assert.equal((out.messages[0]!.content as string).includes("<cwd>"), false);
			assert.deepEqual(out.messages[1]!.content, [
				{ type: "text", text: "task" },
				{ type: "text", text: cwdBlock("/work/one") },
			]);
		});

		it("leaves a system prompt without a cwd section unchanged", () => {
			const payload = {
				messages: [
					{ role: "system", content: "plain system prompt" },
					{ role: "user", content: "task" },
				],
			};
			const out = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
			assert.equal(out.messages[0]!.content, "plain system prompt");
			assert.equal(out.messages[1]!.content, "task");
		});

		it("does not touch a cwd section that is not on a section boundary", () => {
			const payload = {
				messages: [
					{ role: "system", content: "mention <cwd>\n/not/a/section\n</cwd> inside prose" },
					{ role: "user", content: "task" },
				],
			};
			const out = sanitizeQdiv0Payload(payload) as { messages: Array<Record<string, unknown>> };
			assert.equal(out.messages[0]!.content, "mention <cwd>\n/not/a/section\n</cwd> inside prose");
		});
	});

	describe("output cap field", () => {
		const messages = [{ role: "user", content: "hi" }];

		it("renames max_completion_tokens to max_tokens because the gateway ignores the former", () => {
			const out = sanitizeQdiv0Payload({ model: "m", messages, max_completion_tokens: 256 }) as Record<string, unknown>;
			assert.equal(out.max_tokens, 256);
			assert.equal(Object.hasOwn(out, "max_completion_tokens"), false);
		});

		it("keeps max_tokens and drops max_completion_tokens when both are present", () => {
			const out = sanitizeQdiv0Payload({
				model: "m",
				messages,
				max_tokens: 32,
				max_completion_tokens: 64,
			}) as Record<string, unknown>;
			assert.equal(out.max_tokens, 32);
			assert.equal(Object.hasOwn(out, "max_completion_tokens"), false);
		});

		it("leaves a payload with only max_tokens unchanged", () => {
			const out = sanitizeQdiv0Payload({ model: "m", messages, max_tokens: 100 }) as Record<string, unknown>;
			assert.equal(out.max_tokens, 100);
			assert.equal(Object.hasOwn(out, "max_completion_tokens"), false);
		});
	});

	describe("canonical tool order", () => {
		function tool(name: string, description = `${name} tool`): Record<string, unknown> {
			return { type: "function", function: { name, description, parameters: { type: "object" } } };
		}
		const messages = [{ role: "user", content: "hi" }];

		it("sends the same body whatever order the tools were registered in", () => {
			const first = sanitizeQdiv0Payload({ model: "m", messages, tools: [tool("read"), tool("bash"), tool("edit")] });
			const second = sanitizeQdiv0Payload({ model: "m", messages, tools: [tool("edit"), tool("read"), tool("bash")] });
			assert.equal(JSON.stringify(first), JSON.stringify(second));
		});

		it("orders tools by function name and keeps each definition unchanged", () => {
			const out = sanitizeQdiv0Payload({ messages, tools: [tool("read"), tool("bash"), tool("edit")] }) as {
				tools: Array<Record<string, unknown>>;
			};
			assert.deepEqual(out.tools, [tool("bash"), tool("edit"), tool("read")]);
		});

		it("keeps the registered order between tools that share a name or have none", () => {
			const unnamed = { type: "custom", custom: { name: 7 } };
			const out = sanitizeQdiv0Payload({
				messages,
				tools: [tool("b", "first b"), unnamed, tool("a"), tool("b", "second b")],
			}) as { tools: Array<Record<string, unknown>> };
			assert.deepEqual(out.tools, [unnamed, tool("a"), tool("b", "first b"), tool("b", "second b")]);
		});

		it("orders by code unit, not by locale, so every machine sends the same order", () => {
			const out = sanitizeQdiv0Payload({ messages, tools: [tool("b"), tool("B"), tool("_a"), tool("a")] }) as {
				tools: Array<Record<string, unknown>>;
			};
			const names = out.tools.map((t) => (t.function as { name: string }).name);
			assert.deepEqual(names, ["B", "_a", "a", "b"]);
		});

		it("does not reorder the caller's tools array", () => {
			const tools = [tool("read"), tool("bash")];
			sanitizeQdiv0Payload({ messages, tools });
			assert.deepEqual(
				tools.map((t) => (t.function as { name: string }).name),
				["read", "bash"],
			);
		});
	});
});
