import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import qdiv0Extension from "../src/index.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import type { Qdiv0KeyContext } from "../src/http.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import { QDIV0_API_KEY_ENV } from "../src/provider.ts";
import {
	DEFAULT_WEB_SEARCH_MODEL,
	qdiv0WebSearchResult,
	registerWebSearchTools,
} from "../src/web-search.ts";

const responsesUrl = `${QDIV0_BASE_URL}/responses`;

const fakeAccountKey = "tk_dummy_web_search_account_key_do_not_leak_111";
const fakePersonalKey = "uk_dummy_web_search_personal_key_do_not_leak_222";
const fakeEnvKey = "tk_dummy_web_search_env_key_do_not_leak_333";

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function assertNoSecrets(output: string, secrets: readonly string[]): void {
	for (const secret of secrets) {
		assert.ok(!output.includes(secret), "output must never contain an API key or its hash");
	}
}

function jsonResponse(
	body: unknown,
	status = 200,
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...extraHeaders },
	});
}

function makeCtx(storedKey?: string): Qdiv0KeyContext {
	return {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? storedKey : undefined,
		},
	};
}

interface CapturedCall {
	url: string;
	method: string;
	headers: Headers;
	body: unknown;
	signal: AbortSignal | null | undefined;
}

function makeFetch(
	respond: (call: CapturedCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: CapturedCall[] } {
	const calls: CapturedCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const rawBody = typeof init?.body === "string" ? init.body : undefined;
		const call: CapturedCall = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: rawBody ? (JSON.parse(rawBody) as unknown) : undefined,
			signal: init?.signal,
		};
		calls.push(call);
		return await respond(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

interface RegisteredTool {
	name: string;
	label: string;
	description: string;
	executionMode?: "parallel" | "sequential";
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string }>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }>;
}

function fakeProvider(): Qdiv0Provider {
	return {
		id: QDIV0_PROVIDER_ID,
		name: QDIV0_PROVIDER_ID,
		baseUrl: QDIV0_BASE_URL,
		auth: {
			apiKey: {
				name: "qdiv0 API key",
				resolve: async () => undefined,
			},
		},
		getModels: () => [],
		refreshModels: async () => {},
		stream: () => ({}),
		streamSimple: () => ({}),
	};
}

const originalApiKey = process.env[QDIV0_API_KEY_ENV];

beforeEach(() => {
	delete process.env[QDIV0_API_KEY_ENV];
});

afterEach(() => {
	if (originalApiKey === undefined) {
		delete process.env[QDIV0_API_KEY_ENV];
	} else {
		process.env[QDIV0_API_KEY_ENV] = originalApiKey;
	}
});

describe("qdiv0_web_search tool registration", () => {
	it("registers qdiv0_web_search through qdiv0Extension with Pi 1.10.0 metadata and JSON Schema", async () => {
		const tools = new Map<string, RegisteredTool>();
		await qdiv0Extension(
			{
				registerProvider: () => {},
				registerCommand: () => {},
				registerTool: (tool) => {
					tools.set(tool.name, tool as RegisteredTool);
				},
			},
			{ createProvider: async () => fakeProvider() },
		);

		const tool = tools.get("qdiv0_web_search");
		assert.ok(tool, "qdiv0_web_search should be registered by the extension");
		assert.equal(tool.name, "qdiv0_web_search");
		assert.equal(tool.label, "qdiv0 web search");
		assert.equal(tool.executionMode, "sequential");
		assert.match(tool.description, /unlimited:qwen\/qwen4-35b/);
		assert.match(tool.description, /0\s+AI\s+credits|0\s+credits/i);
		assert.match(tool.description, /sequential/i);

		assert.equal(typeof tool.promptSnippet, "string");
		assert.ok((tool.promptSnippet ?? "").trim().length > 0, "promptSnippet must be non-empty");
		assert.ok(
			Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0,
			"promptGuidelines must be a non-empty array",
		);
		for (const guideline of tool.promptGuidelines ?? []) {
			assert.ok(
				guideline.includes("qdiv0_web_search"),
				`each promptGuideline must explicitly name qdiv0_web_search: ${guideline}`,
			);
		}

		assert.equal(tool.parameters.type, "object");
		assert.equal(tool.parameters.additionalProperties, false);
		assert.deepEqual(tool.parameters.required, ["query"]);
		assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["model", "query"]);
		assert.equal(tool.parameters.properties.query?.type, "string");
		assert.equal(tool.parameters.properties.model?.type, "string");
		assert.ok((tool.parameters.properties.query?.description ?? "").length > 0);
		assert.ok((tool.parameters.properties.model?.description ?? "").length > 0);
	});

	it("wires registerWebSearchTools execute to forward params, signal, and ctx", async () => {
		const tools: RegisteredTool[] = [];
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "Result summary (https://example.com)" }),
		);
		registerWebSearchTools(
			{ registerTool: (tool) => void tools.push(tool as RegisteredTool) },
			{ fetchImpl },
		);

		assert.equal(tools.length, 1);
		const tool = tools[0]!;
		const controller = new AbortController();
		const res = await tool.execute(
			"call-1",
			{ query: "Node.js 24 release notes" },
			controller.signal,
			undefined,
			makeCtx(fakeAccountKey),
		);

		assert.equal(calls.length, 1);
		assert.deepEqual(res, {
			content: [{ type: "text", text: "Result summary (https://example.com)" }],
			details: undefined,
		});
	});
});

describe("qdiv0WebSearchResult happy path & parsing", () => {
	it("posts the exact /v1/responses payload with default 0-credit model and returns output_text", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({
				id: "resp_123",
				output_text: "Pi 1.10.0 adds model labels and ranks.\nSource: https://example.com/pi",
				output: [
					{ type: "reasoning", content: [{ type: "reasoning_text", text: "internal thinking" }] },
				],
			}),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "latest Pi coding agent release" },
			makeCtx(fakeAccountKey),
			{ fetchImpl },
		);

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			"Pi 1.10.0 adds model labels and ranks.\nSource: https://example.com/pi",
		);
		assert.ok(!result.text.includes("internal thinking"));

		assert.equal(calls.length, 1);
		const call = calls[0]!;
		assert.equal(call.method, "POST");
		assert.equal(call.url, responsesUrl);
		assert.equal(call.headers.get("authorization"), `Bearer ${fakeAccountKey}`);
		assert.equal(call.headers.get("content-type"), "application/json");
		assert.equal(call.headers.get("accept"), "application/json");

		const body = call.body as Record<string, unknown>;
		assert.equal(body.model, DEFAULT_WEB_SEARCH_MODEL);
		assert.equal(body.model, "unlimited:qwen/qwen4-35b");
		assert.equal(body.store, false);
		assert.deepEqual(body.tools, [{ type: "web_search" }]);
		assert.equal(typeof body.input, "string");
		assert.ok((body.input as string).includes("latest Pi coding agent release"));
	});

	it("falls back to concatenating output_text parts from message items and ignores reasoning items", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				id: "resp_456",
				output_text: "",
				output: [
					{
						type: "reasoning",
						summary: [{ type: "summary_text", text: "secret chain of thought" }],
						content: [{ type: "output_text", text: "must not be exposed" }],
					},
					{
						type: "web_search_call",
						id: "ws_1",
						status: "completed",
					},
					{
						type: "message",
						role: "assistant",
						content: [
							{ type: "output_text", text: "First finding from docs." },
							{ type: "refusal", text: "ignored non-output_text part" },
							{ type: "output_text", text: "Source: https://docs.example.com" },
						],
					},
				],
			}),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "fallback message extraction" },
			makeCtx(fakeAccountKey),
			{ fetchImpl },
		);

		assert.equal(result.level, "info");
		assert.equal(result.text, "First finding from docs.\nSource: https://docs.example.com");
		assert.ok(!result.text.includes("secret chain of thought"));
		assert.ok(!result.text.includes("must not be exposed"));
		assert.ok(!result.text.includes("ignored non-output_text part"));
	});

	it("supports custom model override", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "Custom model answer." }),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "quantum error correction", model: "subscription:openai/gpt-6.2-sol" },
			makeCtx(fakeAccountKey),
			{ fetchImpl },
		);

		assert.equal(result.level, "info");
		assert.equal(result.text, "Custom model answer.");
		assert.equal((calls[0]!.body as Record<string, unknown>).model, "subscription:openai/gpt-6.2-sol");
	});
});

describe("qdiv0WebSearchResult validation & auth", () => {
	it("rejects missing, empty, whitespace-only, or non-string query before making any network call", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));

		for (const badParams of [
			{},
			{ query: "" },
			{ query: "   \t\n  " },
			{ query: 42 },
		]) {
			const result = await qdiv0WebSearchResult(
				badParams as Record<string, unknown>,
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "warning");
			assert.match(result.text, /query/i);
		}
		assert.equal(calls.length, 0, "invalid query must never trigger a network call");
	});

	it("rejects empty or non-string model override before making any network call", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));

		for (const badModel of ["", "   ", 123]) {
			const result = await qdiv0WebSearchResult(
				{ query: "valid query", model: badModel },
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "warning");
			assert.match(result.text, /model/i);
		}
		assert.equal(calls.length, 0, "invalid model must never trigger a network call");
	});

	it("prefers stored credential over QDIV0_API_KEY and works with both tk_ and uk_ keys", async () => {
		process.env[QDIV0_API_KEY_ENV] = fakeEnvKey;

		for (const storedKey of [fakeAccountKey, fakePersonalKey]) {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "Found it." }));
			const result = await qdiv0WebSearchResult(
				{ query: "qdiv0 test" },
				makeCtx(storedKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "info");
			assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${storedKey}`);
		}
	});

	it("falls back to QDIV0_API_KEY when no stored credential is present", async () => {
		process.env[QDIV0_API_KEY_ENV] = fakeEnvKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "Env key worked." }));

		const result = await qdiv0WebSearchResult(
			{ query: "env key test" },
			makeCtx(undefined),
			{ fetchImpl },
		);

		assert.equal(result.level, "info");
		assert.equal(result.text, "Env key worked.");
		assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakeEnvKey}`);
	});

	it("returns a missing-key warning and makes no network call when no key is configured", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));

		const result = await qdiv0WebSearchResult(
			{ query: "missing key test" },
			makeCtx(undefined),
			{ fetchImpl },
		);

		assert.equal(result.level, "warning");
		assert.match(result.text, /\/login qdiv0/);
		assert.match(result.text, /QDIV0_API_KEY/);
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0WebSearchResult errors, abort & secret safety", () => {
	it("handles HTTP 401 and 403 cleanly without leaking the key", async () => {
		for (const status of [401, 403]) {
			const { fetchImpl } = makeFetch(() =>
				jsonResponse({ error: { message: `bad token ${fakeAccountKey}` } }, status),
			);

			const result = await qdiv0WebSearchResult(
				{ query: "auth error" },
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);

			assert.equal(result.level, "error");
			assert.match(result.text, new RegExp(`HTTP ${status}`));
			assert.match(result.text, /\/login qdiv0/);
			assertNoSecrets(result.text, [fakeAccountKey, sha256(fakeAccountKey)]);
		}
	});

	it("handles HTTP 429 with numeric Retry-After, HTTP-date Retry-After, and without Retry-After", async () => {
		{
			const { fetchImpl } = makeFetch(() =>
				jsonResponse({ message: "too many requests" }, 429, { "retry-after": "30" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "rate limit numeric" },
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /429/);
			assert.match(result.text, /30s/);
		}

		{
			const retryDate = "Wed, 21 Oct 2026 07:28:00 GMT";
			const { fetchImpl } = makeFetch(() =>
				jsonResponse({}, 429, { "retry-after": retryDate }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "rate limit date" },
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /429/);
			assert.ok(result.text.includes(retryDate));
		}

		{
			const { fetchImpl } = makeFetch(() => jsonResponse({ error: "slow down" }, 429));
			const result = await qdiv0WebSearchResult(
				{ query: "rate limit bare" },
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /429/);
			assert.match(result.text, /slow down/);
		}
	});

	it("handles HTTP 500 with error detail cleanly without leaking the key", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ error: { message: `backend failure for ${fakeAccountKey}` } }, 500),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "server error" },
			makeCtx(fakeAccountKey),
			{ fetchImpl },
		);

		assert.equal(result.level, "error");
		assert.match(result.text, /HTTP 500/);
		assert.match(result.text, /backend failure/);
		assertNoSecrets(result.text, [fakeAccountKey, sha256(fakeAccountKey)]);
	});

	it("returns a clear error when the response has no output text, only reasoning, empty body, or invalid JSON", async () => {
		const cases: Response[] = [
			jsonResponse({ id: "resp_empty" }),
			jsonResponse({
				output: [{ type: "reasoning", content: [{ type: "reasoning_text", text: "private thought" }] }],
			}),
			new Response("", { status: 200 }),
			new Response("not-json", { status: 200 }),
		];

		for (const response of cases) {
			const { fetchImpl } = makeFetch(() => response);
			const result = await qdiv0WebSearchResult(
				{ query: "empty response" },
				makeCtx(fakeAccountKey),
				{ fetchImpl },
			);
			assert.equal(result.level, "error");
			assert.ok(!result.text.includes("private thought"));
			assert.match(result.text, /no output text|empty response|invalid JSON/i);
		}
	});

	it("handles network failures without throwing or leaking the key", async () => {
		const { fetchImpl } = makeFetch(() => {
			throw new Error(`connect ECONNREFUSED using ${fakeAccountKey}`);
		});

		const result = await qdiv0WebSearchResult(
			{ query: "network failure" },
			makeCtx(fakeAccountKey),
			{ fetchImpl },
		);

		assert.equal(result.level, "error");
		assert.match(result.text, /ECONNREFUSED/);
		assertNoSecrets(result.text, [fakeAccountKey, sha256(fakeAccountKey)]);
	});

	it("does not call fetch when AbortSignal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "should not run" }));

		const result = await qdiv0WebSearchResult(
			{ query: "pre-aborted" },
			makeCtx(fakeAccountKey),
			{ fetchImpl, signal: controller.signal },
		);

		assert.equal(calls.length, 0);
		assert.equal(result.level, "error");
		assert.match(result.text, /cancelled/i);
	});

	it("forwards AbortSignal to fetch and reports cancellation cleanly when aborted mid-flight", async () => {
		const controller = new AbortController();
		let innerSignal: AbortSignal | null | undefined;
		const { fetchImpl } = makeFetch(
			(call) =>
				new Promise<Response>((_resolve, reject) => {
					innerSignal = call.signal;
					call.signal?.addEventListener(
						"abort",
						() => reject(new DOMException("Aborted", "AbortError")),
						{ once: true },
					);
					controller.abort();
				}),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "mid-flight abort" },
			makeCtx(fakeAccountKey),
			{ fetchImpl, signal: controller.signal },
		);

		assert.ok(innerSignal instanceof AbortSignal);
		assert.equal(innerSignal.aborted, true);
		assert.equal(result.level, "error");
		assert.match(result.text, /cancelled/i);
	});

	it("aborts and reports timeout cleanly when timeoutMs expires", async () => {
		const { fetchImpl } = makeFetch(
			(call) =>
				new Promise<Response>((_resolve, reject) => {
					call.signal?.addEventListener(
						"abort",
						() => reject(new DOMException("Timeout", "AbortError")),
						{ once: true },
					);
				}),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "slow search" },
			makeCtx(fakeAccountKey),
			{ fetchImpl, timeoutMs: 25 },
		);

		assert.equal(result.level, "error");
		assert.match(result.text, /timed out/i);
	});
});
