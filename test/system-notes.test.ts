import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	SYSTEM_NOTE_PREFIX,
	rewriteMidSessionSystemMessages,
	rewritesMidSessionSystemMessages,
} from "../src/system-notes.ts";
import { createQdiv0Provider } from "../src/provider.ts";

type Msg = Record<string, unknown> & { role: string };

const head: Msg = { role: "system", content: "Base prompt.", sections: { rules: "<rules>Be safe.</rules>" }, toolsAdded: [{ name: "read", description: "Read", parameters: {} }], timestamp: 1 };
const user = (text: string, timestamp = 2): Msg => ({ role: "user", content: text, timestamp });
const assistantText = (text: string): Msg => ({ role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "qdiv0", model: "m", timestamp: 3 });
const assistantCall: Msg = {
	role: "assistant",
	content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }],
	api: "openai-completions",
	provider: "qdiv0",
	model: "m",
	timestamp: 4,
};
const toolResult = (id: string): Msg => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 5 });

describe("mid-session system notes", () => {
	it("passes a context without mid-session system messages through unchanged (same object, same bytes)", () => {
		const context = { messages: [head, user("hi"), assistantText("hello"), user("next")] };
		const before = JSON.stringify(context);
		const result = rewriteMidSessionSystemMessages(context);
		assert.equal(result, context);
		assert.equal(JSON.stringify(result), before);
	});

	it("keeps the leading system message untouched and turns a later one into a marked user message in place", () => {
		const note: Msg = { role: "system", content: "End every answer with DONE.", timestamp: 9 };
		const context = { messages: [head, user("hi"), assistantText("hello"), note, user("next")] };
		const result = rewriteMidSessionSystemMessages(context);
		assert.notEqual(result, context);
		assert.equal(result.messages[0], head);
		assert.deepEqual(
			result.messages.map((m) => m.role),
			["system", "user", "assistant", "user", "user"],
		);
		assert.deepEqual(result.messages[3], {
			role: "user",
			content: `${SYSTEM_NOTE_PREFIX}\nEnd every answer with DONE.`,
			timestamp: 9,
		});
		assert.equal(result.messages[4], context.messages[4]);
		// The input is not mutated.
		assert.equal(context.messages[3], note);
	});

	it("renders section updates into the note and keeps tool changes as a content-free system message", () => {
		const tool = { name: "write", description: "Write", parameters: {} };
		const update: Msg = {
			role: "system",
			content: [{ type: "text", text: "Tools changed." }],
			sections: { rules: "<rules>New.</rules>", old: null },
			toolsAdded: [tool],
			toolsRemoved: [{ name: "read" }],
			timestamp: 9,
		};
		const result = rewriteMidSessionSystemMessages({ messages: [head, user("hi"), update, user("next")] });
		assert.deepEqual(result.messages[2], { role: "system", content: "", toolsAdded: [tool], toolsRemoved: [{ name: "read" }], timestamp: 9 });
		assert.deepEqual(result.messages[3], {
			role: "user",
			content: `${SYSTEM_NOTE_PREFIX}\nTools changed.\n\nUpdated system prompt section "rules":\n\n<rules>New.</rules>\n\nRemoved system prompt section "old".`,
			timestamp: 9,
		});
		assert.equal(result.messages[4]?.role, "user");
	});

	it("drops a later system message that carries nothing", () => {
		const empty: Msg = { role: "system", content: "", timestamp: 9 };
		const result = rewriteMidSessionSystemMessages({ messages: [head, user("hi"), empty, user("next")] });
		assert.deepEqual(result.messages.map((m) => m.role), ["system", "user", "user"]);
	});

	it("never splits an assistant tool call from its tool results", () => {
		const note: Msg = { role: "system", content: "Note.", timestamp: 9 };
		const context = { messages: [head, user("hi"), assistantCall, note, toolResult("call_1"), assistantText("done")] };
		const result = rewriteMidSessionSystemMessages(context);
		assert.deepEqual(
			result.messages.map((m) => m.role),
			["system", "user", "assistant", "toolResult", "user", "assistant"],
		);
		assert.equal(result.messages[4]?.content, `${SYSTEM_NOTE_PREFIX}\nNote.`);
	});

	it("keeps a note after tool results and at the end of the transcript", () => {
		const note: Msg = { role: "system", content: "Note.", timestamp: 9 };
		const result = rewriteMidSessionSystemMessages({ messages: [head, user("hi"), assistantCall, toolResult("call_1"), note] });
		assert.deepEqual(result.messages.map((m) => m.role), ["system", "user", "assistant", "toolResult", "user"]);
	});

	it("leaves every leading system message as a system message", () => {
		const second: Msg = { role: "system", content: "Second leading.", timestamp: 1 };
		const context = { messages: [head, second, user("hi")] };
		assert.equal(rewriteMidSessionSystemMessages(context), context);
	});

	it("applies to every qdiv0 model", () => {
		for (const id of ["subscription:deepseek/deepseek-v4.1-flash", "subscription:z.ai/glm-5.3-flash", "subscription:openai/gpt-6-luna", "unlimited:qwen/qwen4-35b"]) {
			assert.equal(rewritesMidSessionSystemMessages(id), true, id);
		}
	});

	it("rewrites the context in the provider's stream and streamSimple before pi-ai sees it", async () => {
		const seen: unknown[] = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: (_model, context) => seen.push(context),
				streamSimple: (_model, context) => seen.push(context),
			}),
		});
		const note: Msg = { role: "system", content: "Note.", timestamp: 9 };
		const context = { messages: [head, user("hi"), note, user("next")] };
		const model = { id: "subscription:deepseek/deepseek-v4.1-flash" };
		provider.stream(model, context);
		provider.streamSimple(model, context);
		for (const sent of seen as { messages: Msg[] }[]) {
			assert.deepEqual(sent.messages.map((m) => m.role), ["system", "user", "user", "user"]);
			assert.equal(sent.messages[2]?.content, `${SYSTEM_NOTE_PREFIX}\nNote.`);
		}
		const plain = { messages: [head, user("hi")] };
		provider.stream(model, plain);
		assert.equal(seen.at(-1), plain);
	});

	it("no longer declares supportsMidConvoSystemMessages on emitted models and asks pi-ai for max_tokens", async () => {
		const provider = await createQdiv0Provider({ resolveApi: async () => ({ stream: () => undefined, streamSimple: () => undefined }) });
		for (const model of provider.getModels()) {
			const compat = (model as { compat?: Record<string, unknown> }).compat;
			assert.deepEqual(compat, { maxTokensField: "max_tokens" }, model.id);
			assert.equal(Object.hasOwn(compat ?? {}, "supportsMidConvoSystemMessages"), false, model.id);
		}
	});
});
