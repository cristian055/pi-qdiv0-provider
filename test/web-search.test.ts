import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import qdiv0Extension from "../src/index.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import type { Qdiv0UsageRecord } from "../src/documents.ts";
import type { Qdiv0KeyContext } from "../src/http.ts";
import type { Qdiv0Provider, StoredCredentialReader } from "../src/provider.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	DEFAULT_WEB_SEARCH_MODEL,
	DEFAULT_WEB_SEARCH_TIMEOUT_MS,
	MAX_WEB_SEARCH_TEXT_CHARS,
	MAX_WEB_SEARCH_TIMEOUT_MS,
	MIN_WEB_SEARCH_TIMEOUT_MS,
	QDIV0_WEB_SEARCH_TIMEOUT_ENV,
	qdiv0WebSearchResult,
	registerWebSearchTools,
	type Qdiv0WebSearchOptions,
} from "../src/web-search.ts";

const responsesUrl = `${QDIV0_BASE_URL}/responses`;
const rawSearchUrl = `${QDIV0_BASE_URL}/tools/web_search/try`;

const fakeAccountKey = "tk_dummy_web_search_account_key_do_not_leak_111";
const fakePersonalKey = "uk_dummy_web_search_personal_key_do_not_leak_222";
const fakeEnvKey = "tk_dummy_web_search_env_key_do_not_leak_333";
const noStoredCredential: StoredCredentialReader = () => undefined;

function searchOptions(
	fetchImpl: typeof fetch,
	extra: Partial<Qdiv0WebSearchOptions> = {},
): Qdiv0WebSearchOptions {
	return { fetchImpl, readStoredCredential: noStoredCredential, ...extra };
}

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

function makeCtx(storedKey?: string, providerKey?: string): Qdiv0KeyContext {
	return {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? storedKey : undefined,
			getProviderAuth: async (id: string) =>
				id === QDIV0_PROVIDER_ID && providerKey
					? ({ auth: {}, env: { [QDIV0_USER_API_KEY_ENV]: providerKey } } as never)
					: undefined,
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
		properties: Record<
			string,
			{ type: string; description: string; minimum?: number; maximum?: number }
		>;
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

const managedEnvNames = [
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	QDIV0_WEB_SEARCH_TIMEOUT_ENV,
] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	for (const name of managedEnvNames) {
		savedEnv[name] = process.env[name];
		delete process.env[name];
	}
});

afterEach(() => {
	for (const name of managedEnvNames) {
		const value = savedEnv[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function withMockTimers<T>(
	fn: (helpers: {
		tick: (ms: number) => void;
		activeTimerCount: () => number;
		activeDelays: () => number[];
	}) => Promise<T>,
): Promise<T> {
	mock.timers.enable({ apis: ["setTimeout"] });
	const active = new Map<ReturnType<typeof setTimeout>, number>();
	const mockedSetTimeout = globalThis.setTimeout;
	const mockedClearTimeout = globalThis.clearTimeout;
	globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const id = mockedSetTimeout(
			(...cbArgs: unknown[]) => {
				active.delete(id);
				callback(...cbArgs);
			},
			delay,
			...args,
		);
		active.set(id, delay ?? 0);
		return id;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
		if (id !== undefined) active.delete(id);
		return mockedClearTimeout(id);
	}) as typeof clearTimeout;

	try {
		return await fn({
			tick: (ms: number) => mock.timers.tick(ms),
			activeTimerCount: () => active.size,
			activeDelays: () => [...active.values()],
		});
	} finally {
		globalThis.setTimeout = mockedSetTimeout;
		globalThis.clearTimeout = mockedClearTimeout;
		mock.timers.reset();
	}
}

function hangingResponse(call: CapturedCall): Promise<Response> {
	return new Promise<Response>((_resolve, reject) => {
		call.signal?.addEventListener(
			"abort",
			() => reject(new DOMException("Aborted", "AbortError")),
			{ once: true },
		);
	});
}

async function waitForCallCount(calls: CapturedCall[], count: number): Promise<void> {
	for (let i = 0; i < 20 && calls.length < count; i++) await flushMicrotasks();
	assert.ok(calls.length >= count, `expected at least ${count} fetch calls, got ${calls.length}`);
}

function registerForTest(
	options: Qdiv0WebSearchOptions,
	appendUsage?: (record: Qdiv0UsageRecord) => void,
): RegisteredTool {
	const tools: RegisteredTool[] = [];
	registerWebSearchTools(
		{
			registerTool: (tool) => void tools.push(tool as RegisteredTool),
			...(appendUsage ? { appendUsage } : {}),
		},
		options,
	);
	assert.equal(tools.length, 1);
	return tools[0]!;
}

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
		assert.match(tool.description, /default web search/i);
		assert.match(tool.description, /raw results/i);
		assert.match(tool.description, /URLs/i);
		assert.match(tool.description, /personal|uk_/i);
		assert.match(tool.description, /unlimited:qwen\/qwen4-35b/);
		assert.match(tool.description, /0\s+AI\s+credits|0\s+credits/i);
		assert.match(tool.description, /timeout/i);
		assert.match(tool.description, /sequential/i);

		assert.equal(typeof tool.promptSnippet, "string");
		assert.match(tool.promptSnippet ?? "", /default web search/i);
		assert.match(tool.promptSnippet ?? "", /raw results/i);
		assert.match(tool.promptSnippet ?? "", /URLs/i);
		assert.match(tool.promptSnippet ?? "", /personal|uk_/i);
		assert.match(tool.promptSnippet ?? "", /timeout/i);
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
		assert.ok(
			(tool.promptGuidelines ?? []).some((guideline) => /timeout/i.test(guideline)),
			"promptGuidelines must mention the timeout option",
		);

		assert.equal(tool.parameters.type, "object");
		assert.equal(tool.parameters.additionalProperties, false);
		assert.deepEqual(tool.parameters.required, ["query"]);
		assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
			"language",
			"model",
			"query",
			"timeoutMs",
			"topn",
		]);
		assert.equal(tool.parameters.properties.query?.type, "string");
		assert.equal(tool.parameters.properties.model?.type, "string");
		assert.equal(tool.parameters.properties.language?.type, "string");
		assert.equal(tool.parameters.properties.topn?.type, "integer");
		assert.equal(tool.parameters.properties.topn?.minimum, 1);
		assert.equal(tool.parameters.properties.topn?.maximum, 10);
		assert.equal(tool.parameters.properties.timeoutMs?.type, "integer");
		assert.equal(tool.parameters.properties.timeoutMs?.minimum, MIN_WEB_SEARCH_TIMEOUT_MS);
		assert.equal(tool.parameters.properties.timeoutMs?.maximum, MAX_WEB_SEARCH_TIMEOUT_MS);
		for (const name of ["query", "model", "language", "topn", "timeoutMs"]) {
			assert.ok((tool.parameters.properties[name]?.description ?? "").length > 0, `${name} description`);
		}
	});

	it("wires registerWebSearchTools execute to forward params, signal, and ctx", async () => {
		const tools: RegisteredTool[] = [];
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "Result summary (https://example.com)" }),
		);
		registerWebSearchTools(
			{ registerTool: (tool) => void tools.push(tool as RegisteredTool) },
			searchOptions(fetchImpl),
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
			searchOptions(fetchImpl),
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
			searchOptions(fetchImpl),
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
			searchOptions(fetchImpl),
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
				searchOptions(fetchImpl),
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
				searchOptions(fetchImpl),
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
				searchOptions(fetchImpl),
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
			searchOptions(fetchImpl),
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
			searchOptions(fetchImpl),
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
				searchOptions(fetchImpl),
			);

			assert.equal(result.level, "error");
			assert.match(result.text, new RegExp(`HTTP ${status}`));
			assert.match(result.text, /\/login qdiv0/);
			assertNoSecrets(result.text, [fakeAccountKey, sha256(fakeAccountKey)]);
		}
	});

	it("handles HTTP 429 with Retry-After above 30s, a future HTTP-date, and bare 429 retry", async () => {
		{
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ message: "too many requests" }, 429, { "retry-after": "120" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "rate limit numeric" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /429/);
			assert.match(result.text, /120s/);
			assert.equal(calls.length, 1, "Retry-After above 30 s must not retry");
		}

		{
			const retryDate = new Date(Date.now() + 60_000).toUTCString();
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({}, 429, { "retry-after": retryDate }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "rate limit date" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /429/);
			assert.ok(result.text.includes(retryDate));
			assert.equal(calls.length, 1, "Retry-After date above 30 s must not retry");
		}

		{
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() =>
				attempt++ === 0
					? jsonResponse({ error: "slow down" }, 429)
					: jsonResponse({ output_text: "Recovered after 429." }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "rate limit bare" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Recovered after 429.");
			assert.equal(calls.length, 2, "bare 429 should be retried once");
		}
	});

	it("handles HTTP 500 with error detail cleanly without leaking the key", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ error: { message: `backend failure for ${fakeAccountKey}` } }, 500),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "server error" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "error");
		assert.match(result.text, /HTTP 500/);
		assert.match(result.text, /backend failure/);
		assert.equal(calls.length, 2, "5xx should be retried once");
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
				searchOptions(fetchImpl),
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
			searchOptions(fetchImpl),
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
			searchOptions(fetchImpl, { signal: controller.signal }),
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
			searchOptions(fetchImpl, { signal: controller.signal }),
		);

		assert.ok(innerSignal instanceof AbortSignal);
		assert.equal(innerSignal.aborted, true);
		assert.equal(result.level, "error");
		assert.match(result.text, /cancelled/i);
	});

	it("aborts and reports timeout cleanly when timeoutMs expires after one retry", async () => {
		const { fetchImpl, calls } = makeFetch(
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
			searchOptions(fetchImpl, { timeoutMs: 25 }),
		);

		assert.equal(result.level, "error");
		assert.match(result.text, /timed out/i);
		assert.equal(calls.length, 2, "timeout should be retried once");
	});
});


describe("qdiv0_web_search raw-results lane (S2)", () => {
	it("uses the personal-key raw lane with the exact config body and returns output without inference", async () => {
		const rawOutput = "Search results (cursor 0):\n1. [example] Example title\n   URL: https://example.com\n   Snippet";
		const { fetchImpl, calls } = makeFetch((call) => {
			assert.equal(call.url, rawSearchUrl);
			return jsonResponse({
				next_state_handle: "cursor-1",
				output: rawOutput,
				session_id: "session-1",
			});
		});

		const result = await qdiv0WebSearchResult(
			{ query: "Node.js 24 release notes" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "info");
		assert.equal(result.text, rawOutput);
		assert.equal(calls.length, 1, "raw success must not call /v1/responses");
		const call = calls[0]!;
		assert.equal(call.method, "POST");
		assert.equal(call.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
		assert.equal(call.headers.get("content-type"), "application/json");
		assert.equal(call.headers.get("accept"), "application/json");
		assert.ok(call.signal instanceof AbortSignal);
		assert.deepEqual(call.body, {
			config: { query: "Node.js 24 release notes" },
		});
	});

	it("passes trimmed language and integer topn to the raw lane only when provided", async () => {
		const cases: Array<{ params: Record<string, unknown>; config: Record<string, unknown> }> = [
			{
				params: { query: "noticias", language: " es ", topn: 1 },
				config: { query: "noticias", language: "es", topn: 1 },
			},
			{
				params: { query: "news", language: "en", topn: 10 },
				config: { query: "news", language: "en", topn: 10 },
			},
			{
				params: { query: "only query", language: "  fr  " },
				config: { query: "only query", language: "fr" },
			},
		];
		for (const { params, config } of cases) {
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ output: "Search results: https://example.com" }),
			);
			const result = await qdiv0WebSearchResult(
				params,
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Search results: https://example.com");
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.url, rawSearchUrl);
			assert.deepEqual(calls[0]!.body, { config });
		}
	});

	it("resolves the personal uk_ key through env, provider auth, and the stored-credential reader", async () => {
		{
			process.env[QDIV0_USER_API_KEY_ENV] = fakePersonalKey;
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ output: "Env personal result" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "env personal" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.text, "Env personal result");
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.url, rawSearchUrl);
			assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
			delete process.env[QDIV0_USER_API_KEY_ENV];
		}

		{
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ output: "Provider personal result" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "provider personal" },
				makeCtx(fakeAccountKey, fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.text, "Provider personal result");
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.url, rawSearchUrl);
			assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
		}

		{
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ output: "Stored personal result" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "stored personal" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl, {
					readStoredCredential: () =>
						({
							type: "api_key",
							key: fakeAccountKey,
							env: { [QDIV0_USER_API_KEY_ENV]: fakePersonalKey },
						}) as never,
				}),
			);
			assert.equal(result.text, "Stored personal result");
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.url, rawSearchUrl);
			assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
		}
	});

	it("skips the raw lane when only an account tk_ key is available", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "Inference account answer." }),
		);
		const result = await qdiv0WebSearchResult(
			{ query: "account only" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "info");
		assert.equal(result.text, "Inference account answer.");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, responsesUrl);
		assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakeAccountKey}`);
	});

	it("falls back transparently to /v1/responses for every raw-lane failure without surfacing it", async () => {
		class NetworkFailure extends Error {}
		const rawFailures: Array<{ name: string; respond: (call: CapturedCall) => Response | Promise<Response> }> = [
			{ name: "401", respond: () => jsonResponse({ error: "unauthorized" }, 401) },
			{ name: "403", respond: () => jsonResponse({ error: "forbidden" }, 403) },
			{ name: "500", respond: () => jsonResponse({ error: "raw backend failure" }, 500) },
			{ name: "429", respond: () => jsonResponse({ error: "raw rate limit" }, 429, { "retry-after": "120" }) },
			{
				name: "network error",
				respond: () => {
					throw new NetworkFailure("raw socket failed");
				},
			},
			{ name: "invalid JSON", respond: () => new Response("not-json", { status: 200 }) },
			{ name: "empty output", respond: () => jsonResponse({ output: "" }) },
			{ name: "whitespace output", respond: () => jsonResponse({ output: "  \n\t " }) },
			{ name: "missing output", respond: () => jsonResponse({ next_state_handle: "x" }) },
			{ name: "non-string output", respond: () => jsonResponse({ output: 42 }) },
			{ name: "no results output", respond: () => jsonResponse({ output: "No search results found" }) },
			{ name: "empty body", respond: () => new Response("", { status: 200 }) },
		];

		for (const failure of rawFailures) {
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.url === rawSearchUrl) return failure.respond(call);
				if (call.url === responsesUrl) {
					return jsonResponse({ output_text: "Inference fallback answer." });
				}
				throw new Error(`unexpected URL ${call.url}`);
			});
			const result = await qdiv0WebSearchResult(
				{ query: `fallback ${failure.name}` },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info", `${failure.name} should fall back successfully`);
			assert.equal(result.text, "Inference fallback answer.", failure.name);
			assert.equal(calls.length, 2, `${failure.name}: expected raw then inference`);
			assert.equal(calls[0]!.url, rawSearchUrl, failure.name);
			assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
			assert.equal(calls[1]!.url, responsesUrl, failure.name);
			assert.equal(calls[1]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
		}
	});

	it("falls back transparently when the raw lane times out", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === rawSearchUrl) return hangingResponse(call);
			if (call.url === responsesUrl) {
				return jsonResponse({ output_text: "Inference after raw timeout." });
			}
			throw new Error(`unexpected URL ${call.url}`);
		});
		const result = await qdiv0WebSearchResult(
			{ query: "raw timeout" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl, { timeoutMs: 25 }),
		);
		assert.equal(result.level, "info");
		assert.equal(result.text, "Inference after raw timeout.");
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, rawSearchUrl);
		assert.equal(calls[0]!.signal?.aborted, true);
		assert.equal(calls[1]!.url, responsesUrl);
	});

	it("caps raw-lane output with a visible truncation notice", async () => {
		const longOutput = "x".repeat(MAX_WEB_SEARCH_TEXT_CHARS + 321);
		const { fetchImpl } = makeFetch(() => jsonResponse({ output: longOutput }));
		const result = await qdiv0WebSearchResult(
			{ query: "long raw output" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "info");
		assert.ok(result.text.startsWith("x".repeat(MAX_WEB_SEARCH_TEXT_CHARS)));
		assert.match(result.text, /truncat/i);
		assert.match(result.text, new RegExp(String(MAX_WEB_SEARCH_TEXT_CHARS)));
		assert.match(result.text, new RegExp(String(longOutput.length)));
	});
});


async function assertEffectiveInferenceTimeout(
	expectedMs: number,
	params: Record<string, unknown>,
	envValue?: string,
): Promise<void> {
	if (envValue !== undefined) process.env[QDIV0_WEB_SEARCH_TIMEOUT_ENV] = envValue;
	try {
		await withMockTimers(async ({ tick }) => {
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				return attempt === 1 ? hangingResponse(calls[0]!) : jsonResponse({ output_text: "ok after timeout" });
			});
			const promise = qdiv0WebSearchResult(
				params,
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			await waitForCallCount(calls, 1);
			await flushMicrotasks();

			tick(expectedMs - 1);
			await flushMicrotasks();
			assert.equal(
				calls[0]!.signal?.aborted,
				false,
				`request aborted before ${expectedMs} ms`,
			);

			tick(1);
			await flushMicrotasks();
			assert.equal(
				calls[0]!.signal?.aborted,
				true,
				`request must abort at ${expectedMs} ms`,
			);
			const result = await promise;
			assert.equal(result.level, "info");
			assert.equal(result.text, "ok after timeout");
			assert.equal(calls.length, 2);
		});
	} finally {
		delete process.env[QDIV0_WEB_SEARCH_TIMEOUT_ENV];
	}
}

describe("qdiv0_web_search inference reliability (S3)", () => {
	it("honors timeout precedence param > env > default and clamps numeric env values", async () => {
		await assertEffectiveInferenceTimeout(
			5_000,
			{ query: "param timeout", timeoutMs: 5_000 },
			"2000",
		);
		await assertEffectiveInferenceTimeout(2_000, { query: "env timeout" }, "2000");
		await assertEffectiveInferenceTimeout(DEFAULT_WEB_SEARCH_TIMEOUT_MS, { query: "default timeout" });
		await assertEffectiveInferenceTimeout(
			DEFAULT_WEB_SEARCH_TIMEOUT_MS,
			{ query: "invalid env timeout" },
			"not-a-number",
		);
		await assertEffectiveInferenceTimeout(
			MIN_WEB_SEARCH_TIMEOUT_MS,
			{ query: "low env timeout" },
			"10",
		);
		await assertEffectiveInferenceTimeout(
			MAX_WEB_SEARCH_TIMEOUT_MS,
			{ query: "high env timeout" },
			"9999999",
		);
	});

	it("retries one transient timeout, network failure, HTTP 5xx, or bare 429 and succeeds", async () => {
		{
			const { fetchImpl, calls } = makeFetch((call) => {
				if (calls.length === 1) return hangingResponse(call);
				return jsonResponse({ output_text: "Recovered after timeout." });
			});
			const result = await qdiv0WebSearchResult(
				{ query: "retry timeout" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl, { timeoutMs: 25 }),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Recovered after timeout.");
			assert.equal(calls.length, 2);
		}

		{
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				if (attempt === 1) throw new Error("temporary network failure");
				return jsonResponse({ output_text: "Recovered after network." });
			});
			const result = await qdiv0WebSearchResult(
				{ query: "retry network" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Recovered after network.");
			assert.equal(calls.length, 2);
		}

		{
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				if (attempt === 1) return jsonResponse({ error: "temporary backend" }, 503);
				return jsonResponse({ output_text: "Recovered after 5xx." });
			});
			const result = await qdiv0WebSearchResult(
				{ query: "retry 5xx" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Recovered after 5xx.");
			assert.equal(calls.length, 2);
		}

		{
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				if (attempt === 1) return jsonResponse({ error: "slow down" }, 429, { "retry-after": "0" });
				return jsonResponse({ output_text: "Recovered after 429." });
			});
			const result = await qdiv0WebSearchResult(
				{ query: "retry 429" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Recovered after 429.");
			assert.equal(calls.length, 2);
		}
	});

	it("honors Retry-After of 30 seconds or less by waiting before the retry", async () => {
		await withMockTimers(async ({ tick, activeDelays }) => {
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				if (attempt === 1) {
					return jsonResponse({ error: "slow down" }, 429, { "retry-after": "30" });
				}
				return jsonResponse({ output_text: "After retry wait." });
			});
			let settled = false;
			const promise = qdiv0WebSearchResult(
				{ query: "retry after wait" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			).finally(() => {
				settled = true;
			});

			for (let i = 0; i < 20 && !activeDelays().includes(30_000); i++) {
				await flushMicrotasks();
			}
			assert.ok(activeDelays().includes(30_000), "must schedule a 30 s Retry-After wait");
			assert.equal(calls.length, 1);
			assert.equal(settled, false);

			tick(29_999);
			await flushMicrotasks();
			assert.equal(calls.length, 1, "must not retry before Retry-After elapses");
			assert.equal(settled, false);

			tick(1);
			await flushMicrotasks();
			const result = await promise;
			assert.equal(result.level, "info");
			assert.equal(result.text, "After retry wait.");
			assert.equal(calls.length, 2);
		});
	});

	it("retries at most once and does not retry non-transient failures", async () => {
		{
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				return jsonResponse({ error: `backend failure ${attempt}` }, 500);
			});
			const result = await qdiv0WebSearchResult(
				{ query: "two 500s" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /HTTP 500/);
			assert.match(result.text, /backend failure 2/);
			assert.equal(calls.length, 2);
		}

		{
			const { fetchImpl, calls } = makeFetch(() => {
				throw new Error("persistent network failure");
			});
			const result = await qdiv0WebSearchResult(
				{ query: "two network failures" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /persistent network failure/);
			assert.equal(calls.length, 2);
		}

		{
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ error: "unauthorized" }, 401),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "401 no retry" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.equal(calls.length, 1);
		}

		{
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ error: "slow down" }, 429, { "retry-after": "31" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "429 over 30s" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /31s/);
			assert.equal(calls.length, 1);
		}
	});

	it("cancels promptly when the outer signal aborts during a Retry-After wait", async () => {
		await withMockTimers(async ({ activeDelays, activeTimerCount }) => {
			const controller = new AbortController();
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ error: "slow down" }, 429, { "retry-after": "30" }),
			);
			const promise = qdiv0WebSearchResult(
				{ query: "abort retry wait" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl, { signal: controller.signal }),
			);
			for (let i = 0; i < 20 && !activeDelays().includes(30_000); i++) {
				await flushMicrotasks();
			}
			assert.ok(activeDelays().includes(30_000));
			controller.abort();
			const result = await promise;
			assert.equal(result.level, "error");
			assert.match(result.text, /cancelled/i);
			assert.equal(calls.length, 1);
			assert.equal(activeTimerCount(), 0);
		});
	});

	it("returns an explicit warning, not success, when the model answers No search results found", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ output_text: "No search results found" }),
		);
		const result = await qdiv0WebSearchResult(
			{ query: "nothing matching" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /^warning:/i);
		assert.match(result.text, /no search results found/i);

		const tool = registerForTest(searchOptions(fetchImpl));
		const toolResult = await tool.execute(
			"call-no-results",
			{ query: "nothing matching via tool" },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.match(toolResult.content[0]!.text, /no search results found/i);
		assert.match(toolResult.content[0]!.text, /^warning:/i);
	});

	it("reports usage through pi.appendUsage matching the document tool and works with free and paid models", async () => {
		const usageRecords: Qdiv0UsageRecord[] = [];
		const payload = {
			model: DEFAULT_WEB_SEARCH_MODEL,
			output_text: "Usage answer.",
			usage: {
				input_tokens: 1200,
				output_tokens: 300,
				total_tokens: 1500,
				input_tokens_details: { cached_tokens: 100 },
				output_tokens_details: { reasoning_tokens: 50 },
			},
		};
		const { fetchImpl } = makeFetch(() => jsonResponse(payload));
		const tool = registerForTest(searchOptions(fetchImpl), (record) => usageRecords.push(record));
		const res = await tool.execute(
			"call-usage",
			{ query: "usage test" },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.equal(res.content[0]!.text, "Usage answer.");
		assert.equal(usageRecords.length, 1);
		const record = usageRecords[0]!;
		assert.equal(record.kind, "tool");
		assert.equal(record.provider, "qdiv0");
		assert.equal(record.model, DEFAULT_WEB_SEARCH_MODEL);
		assert.equal(record.note, "qdiv0_web_search");
		assert.equal(record.usage.input, 1200);
		assert.equal(record.usage.output, 300);
		assert.equal(record.usage.cacheRead, 100);
		assert.equal(record.usage.cacheWrite, 0);
		assert.equal(record.usage.reasoning, 50);
		assert.equal(record.usage.totalTokens, 1500);
		assert.equal(record.usage.cost.total, 0);
		assert.equal(record.usage.cost.input, 0);
		assert.equal(record.usage.cost.output, 0);

		const paidModel = "subscription:z.ai/glm-5.3-flash";
		const paidRecords: Qdiv0UsageRecord[] = [];
		const paidFetch = makeFetch(() =>
			jsonResponse({
				model: paidModel,
				output_text: "Paid usage.",
				usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 },
			}),
		);
		const paidTool = registerForTest(
			searchOptions(paidFetch.fetchImpl),
			(r) => paidRecords.push(r),
		);
		await paidTool.execute(
			"call-paid-usage",
			{ query: "paid usage", model: paidModel },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.equal(paidRecords.length, 1);
		assert.equal(paidRecords[0]!.model, paidModel);
		assert.ok(paidRecords[0]!.usage.cost.total > 0, "paid model usage must carry its credit cost");
	});

	it("does not fail tool execution when pi.appendUsage throws", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				output_text: "Still works.",
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			}),
		);
		const tool = registerForTest(searchOptions(fetchImpl), () => {
			throw new Error("appendUsage unsupported");
		});
		const res = await tool.execute(
			"call-usage-throws",
			{ query: "usage failure" },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.deepEqual(res, {
			content: [{ type: "text", text: "Still works." }],
			details: undefined,
		});
	});

	it("caps inference text at 12000 characters with a visible shown-vs-total truncation notice", async () => {
		const longText = "y".repeat(12_500);
		const { fetchImpl } = makeFetch(() => jsonResponse({ output_text: longText }));
		const result = await qdiv0WebSearchResult(
			{ query: "long inference output" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "info");
		assert.ok(result.text.startsWith("y".repeat(MAX_WEB_SEARCH_TEXT_CHARS)));
		assert.match(result.text, /truncat/i);
		assert.match(result.text, new RegExp(`showing ${MAX_WEB_SEARCH_TEXT_CHARS} of 12500`, "i"));
		assert.ok(result.text.length < longText.length);
		assert.ok(!result.text.includes("y".repeat(MAX_WEB_SEARCH_TEXT_CHARS + 1)));
	});
});


describe("qdiv0_web_search search option validation (S4)", () => {
	it("returns a warning and makes no network request for bad language, topn, or timeoutMs values", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "should not run" }));
		const badCases: Array<{ params: Record<string, unknown>; param: RegExp }> = [
			{ params: { query: "bad language", language: "" }, param: /language/i },
			{ params: { query: "bad language", language: "   " }, param: /language/i },
			{ params: { query: "bad language", language: 42 }, param: /language/i },
			{ params: { query: "bad language", language: null }, param: /language/i },
			{ params: { query: "bad language", language: true }, param: /language/i },
			{ params: { query: "bad topn", topn: 0 }, param: /topn/i },
			{ params: { query: "bad topn", topn: 11 }, param: /topn/i },
			{ params: { query: "bad topn", topn: 1.5 }, param: /topn/i },
			{ params: { query: "bad topn", topn: "5" }, param: /topn/i },
			{ params: { query: "bad topn", topn: null }, param: /topn/i },
			{ params: { query: "bad topn", topn: Number.NaN }, param: /topn/i },
			{ params: { query: "bad topn", topn: Number.POSITIVE_INFINITY }, param: /topn/i },
			{ params: { query: "bad timeout", timeoutMs: 999 }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: 1_800_001 }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: 1_000.5 }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: "1000" }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: 0 }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: -5 }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: Number.NaN }, param: /timeoutMs/i },
			{ params: { query: "bad timeout", timeoutMs: null }, param: /timeoutMs/i },
		];

		for (const bad of badCases) {
			const result = await qdiv0WebSearchResult(
				bad.params,
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "warning", JSON.stringify(bad.params));
			assert.match(result.text, bad.param);
		}
		assert.equal(calls.length, 0, "invalid options must never trigger a network call");

		const tool = registerForTest(searchOptions(fetchImpl));
		for (const bad of [
			{ query: "bad language via tool", language: "" },
			{ query: "bad topn via tool", topn: 11 },
			{ query: "bad timeout via tool", timeoutMs: 999 },
		]) {
			const res = await tool.execute(
				"call-invalid",
				bad,
				undefined,
				undefined,
				makeCtx(fakePersonalKey),
			);
			assert.match(res.content[0]!.text, /Invalid value for (language|topn|timeoutMs)/i);
		}
		assert.equal(calls.length, 0, "invalid options through the tool must never trigger a network call");
	});

	it("accepts boundary language, topn, and timeoutMs values and forwards them to the raw lane", async () => {
		const cases: Array<{ params: Record<string, unknown>; config: Record<string, unknown> }> = [
			{
				params: { query: "min values", language: "en", topn: 1, timeoutMs: 1_000 },
				config: { query: "min values", language: "en", topn: 1 },
			},
			{
				params: { query: "max values", language: "es", topn: 10, timeoutMs: 1_800_000 },
				config: { query: "max values", language: "es", topn: 10 },
			},
		];
		for (const { params, config } of cases) {
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ output: "Raw bounded result" }),
			);
			const result = await qdiv0WebSearchResult(
				params,
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, "Raw bounded result");
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.url, rawSearchUrl);
			assert.deepEqual(calls[0]!.body, { config });
		}
	});
});
