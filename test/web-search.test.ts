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
	MAX_WEB_SEARCH_SNIPPET_CHARS,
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

/** Builds raw-lane output in the `N. [provider] title` shape the service returns. */
function buildRawOutput(
	entries: Array<{ provider: string; title: string; url: string; snippet?: string }>,
	preamble = "Search results (cursor 0):",
): string {
	return [
		preamble,
		...entries.map((entry, index) =>
			[
				`${index + 1}. [${entry.provider}] ${entry.title}`,
				`   URL: ${entry.url}`,
				...(entry.snippet === undefined ? [] : [entry.snippet]),
			].join("\n"),
		),
	].join("\n\n");
}

/** Strips the one-line Route header that precedes every successful result body. */
function bodyOf(text: string): string {
	assert.match(text, /^Route: (raw|model)[^\n]*\n/, "successful results must start with a Route header");
	return text.slice(text.indexOf("\n") + 1);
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
	): Promise<{
		content: Array<{ type: "text"; text: string }>;
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}>;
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
	options: { mockDate?: boolean } = {},
): Promise<T> {
	mock.timers.enable({ apis: options.mockDate ? ["setTimeout", "Date"] : ["setTimeout"] });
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
		assert.ok(tool.promptSnippet!.length <= 220, "the prompt snippet must stay a one-line entry");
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
			content: [{ type: "text", text: `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nResult summary (https://example.com)` }],
			details: undefined,
			structuredContent: {
				route: "model",
				providers: [DEFAULT_WEB_SEARCH_MODEL],
				answer: "Result summary (https://example.com)",
				truncated: false,
				notes: [],
			},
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
			`Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nPi 1.10.0 adds model labels and ranks.\nSource: https://example.com/pi`,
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
		assert.equal(
			result.text,
			`Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nFirst finding from docs.\nSource: https://docs.example.com`,
		);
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
		assert.equal(result.text, "Route: model (subscription:openai/gpt-6.2-sol)\nCustom model answer.");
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
		assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nEnv key worked.`);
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
			assert.match(result.text, /too many requests/);
			assert.doesNotMatch(result.text, /simultaneous requests/);
			assert.doesNotMatch(result.text, /Unlimited Lite: 2/);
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
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nRecovered after 429.`);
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

	it("aborts and reports timeout cleanly without starting a second request once the budget is spent", async () => {
		const { fetchImpl, calls } = makeFetch((call) => hangingResponse(call));

		const result = await qdiv0WebSearchResult(
			{ query: "slow search" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl, { timeoutMs: 25 }),
		);

		assert.equal(result.level, "error");
		assert.equal(result.text, "Could not complete qdiv0 web search: request timed out.");
		assert.equal(calls.length, 1, "a timeout spends the whole budget, so no retry may start");
		assert.equal(calls[0]!.signal?.aborted, true);
	});
});


describe("qdiv0_web_search raw-results lane (S2)", () => {
	it("uses the personal-key raw lane with the exact config body and returns output without inference", async () => {
		const rawOutput = "Search results (cursor 0):\n1. [example] Node.js 24 release notes\n   URL: https://example.com\n   Snippet";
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
		assert.equal(result.text, `Route: raw (example)\n${rawOutput}`);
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
			const output = `Search results: https://example.com/?q=${encodeURIComponent(String(params.query))}`;
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output }));
			const result = await qdiv0WebSearchResult(
				params,
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, `Route: raw\n${output}`);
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
			assert.equal(result.text, "Route: raw\nEnv personal result");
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
			assert.equal(result.text, "Route: raw\nProvider personal result");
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
			assert.equal(result.text, "Route: raw\nStored personal result");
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
		assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nInference account answer.`);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, responsesUrl);
		assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakeAccountKey}`);
	});

	it("falls back to /v1/responses for every raw-lane failure and says why in the Route header", async () => {
		class NetworkFailure extends Error {}
		const rawFailures: Array<{
			name: string;
			reason: string;
			respond: (call: CapturedCall) => Response | Promise<Response>;
		}> = [
			{ name: "401", reason: "HTTP 401", respond: () => jsonResponse({ error: "unauthorized" }, 401) },
			{ name: "403", reason: "HTTP 403", respond: () => jsonResponse({ error: "forbidden" }, 403) },
			{ name: "500", reason: "HTTP 500", respond: () => jsonResponse({ error: "raw backend failure" }, 500) },
			{
				name: "429",
				reason: "HTTP 429",
				respond: () => jsonResponse({ error: "raw rate limit" }, 429, { "retry-after": "120" }),
			},
			{
				name: "network error",
				reason: "network error",
				respond: () => {
					throw new NetworkFailure("raw socket failed");
				},
			},
			{ name: "invalid JSON", reason: "invalid response", respond: () => new Response("not-json", { status: 200 }) },
			{ name: "empty output", reason: "empty output", respond: () => jsonResponse({ output: "" }) },
			{ name: "whitespace output", reason: "empty output", respond: () => jsonResponse({ output: "  \n\t " }) },
			{ name: "missing output", reason: "empty output", respond: () => jsonResponse({ next_state_handle: "x" }) },
			{ name: "non-string output", reason: "empty output", respond: () => jsonResponse({ output: 42 }) },
			{ name: "no results output", reason: "no results", respond: () => jsonResponse({ output: "No search results found" }) },
			{ name: "empty body", reason: "empty output", respond: () => new Response("", { status: 200 }) },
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
			assert.equal(
				result.text,
				`Route: model (${DEFAULT_WEB_SEARCH_MODEL}) — raw lane: ${failure.reason}\nInference fallback answer.`,
				failure.name,
			);
			assert.equal(calls.length, 2, `${failure.name}: expected raw then inference`);
			assert.equal(calls[0]!.url, rawSearchUrl, failure.name);
			assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
			assert.equal(calls[1]!.url, responsesUrl, failure.name);
			assert.equal(calls[1]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
		}
	});

	it("does not start the model lane when the raw lane consumed the whole time budget", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === rawSearchUrl) return hangingResponse(call);
			return jsonResponse({ output_text: "Inference must not run." });
		});
		const result = await qdiv0WebSearchResult(
			{ query: "raw timeout" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl, { timeoutMs: 25 }),
		);
		assert.equal(result.level, "error");
		assert.equal(result.text, "Could not complete qdiv0 web search: request timed out.");
		assert.equal(calls.length, 1, "the model lane must not start after the deadline");
		assert.equal(calls[0]!.url, rawSearchUrl);
		assert.equal(calls[0]!.signal?.aborted, true);
	});

	it("caps raw-lane output that is not result-shaped with a visible truncation notice", async () => {
		const longOutput = `length ${ "x".repeat(MAX_WEB_SEARCH_TEXT_CHARS + 321) }`;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output: longOutput }));
		const result = await qdiv0WebSearchResult(
			{ query: "length" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "info");
		assert.equal(calls.length, 1, "output that mentions the query is not suspect");
		assert.ok(
			result.text.length <= MAX_WEB_SEARCH_TEXT_CHARS,
			`whole result has ${result.text.length} chars`,
		);
		const body = bodyOf(result.text);
		const notice = /showing (\d+) of (\d+) characters/i.exec(body);
		assert.ok(notice, body.slice(-140));
		const shown = Number(notice[1]);
		assert.equal(Number(notice[2]), longOutput.length);
		assert.ok(body.startsWith(longOutput.slice(0, shown)));
		assert.match(body, /truncat/i);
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
			const { fetchImpl, calls } = makeFetch((call) => hangingResponse(call));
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
			assert.equal(calls.length, 1, "no request may start once the budget is spent");
			const result = await promise;
			assert.equal(result.level, "error");
			assert.equal(result.text, "Could not complete qdiv0 web search: request timed out.");
			assert.equal(calls.length, 1, "no request may start once the budget is spent");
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

	it("retries one transient network failure, HTTP 5xx, or bare 429 and succeeds, but never a timeout", async () => {
		{
			const { fetchImpl, calls } = makeFetch((call) => hangingResponse(call));
			const result = await qdiv0WebSearchResult(
				{ query: "retry timeout" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl, { timeoutMs: 25 }),
			);
			assert.equal(result.level, "error");
			assert.equal(result.text, "Could not complete qdiv0 web search: request timed out.");
			assert.equal(calls.length, 1, "a timeout spends the shared budget, so it is not retried");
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
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nRecovered after network.`);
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
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nRecovered after 5xx.`);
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
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nRecovered after 429.`);
			assert.equal(calls.length, 2);
		}
	});

	it("retries a 5xx whose body mentions a rate limit, and applies the concurrency message only after retries are exhausted", async () => {
		{
			let attempt = 0;
			const { fetchImpl, calls } = makeFetch(() => {
				attempt++;
				if (attempt === 1) return jsonResponse({ error: "rate limit exceeded" }, 503);
				return jsonResponse({ output_text: "Recovered after 5xx." });
			});
			const result = await qdiv0WebSearchResult(
				{ query: "retry 5xx rate limit" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nRecovered after 5xx.`);
			assert.equal(calls.length, 2, "a 503 mentioning a rate limit is still retried");
		}
		{
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ error: "too many requests" }, 503));
			const result = await qdiv0WebSearchResult(
				{ query: "exhausted 5xx rate limit" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.equal(calls.length, 2, "one retry and then stop");
			assert.match(result.text, /too many requests/);
			assert.match(result.text, /HTTP 503/);
			assert.doesNotMatch(result.text, /simultaneous requests/);
		}
		{
			const { fetchImpl, calls } = makeFetch(() =>
				jsonResponse({ error: "rate limit exceeded" }, 429, { "retry-after": "120" }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "429 rate limit immediate" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "error");
			assert.equal(calls.length, 1, "a 429 with a long Retry-After is not retried");
			assert.match(result.text, /rate limit exceeded/);
			assert.match(result.text, /HTTP 429/);
			assert.doesNotMatch(result.text, /simultaneous requests/);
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
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nAfter retry wait.`);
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
		assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nWarning: No search results found`);

		const tool = registerForTest(searchOptions(fetchImpl));
		const toolResult = await tool.execute(
			"call-no-results",
			{ query: "nothing matching via tool" },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.equal(
			toolResult.content[0]!.text,
			`Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nWarning: No search results found`,
		);
		assert.notEqual(toolResult.isError, true, "a valid empty answer is not a tool error");
	});

	it("marks invalid arguments as a tool error and leaves a suspect raw answer as a warning", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ output_text: "unused" }));
		const tool = registerForTest(searchOptions(fetchImpl));
		const invalid = await tool.execute("call-invalid", {}, undefined, undefined, makeCtx(fakeAccountKey));
		assert.equal(invalid.isError, true);
		assert.match(invalid.content[0]!.text, /Invalid value for query/);

		const noResults = await tool.execute(
			"call-empty-query",
			{ query: "   " },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.equal(noResults.isError, true);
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
		assert.equal(res.content[0]!.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nUsage answer.`);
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
			content: [{ type: "text", text: `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nStill works.` }],
			details: undefined,
			structuredContent: {
				route: "model",
				providers: [DEFAULT_WEB_SEARCH_MODEL],
				answer: "Still works.",
				truncated: false,
				notes: [],
			},
		});
	});

	it("caps inference text inside the 12000-character result cap including the Route header, with a visible shown-vs-total truncation notice", async () => {
		const longText = "y".repeat(12_500);
		const { fetchImpl } = makeFetch(() => jsonResponse({ output_text: longText }));
		const result = await qdiv0WebSearchResult(
			{ query: "long inference output" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "info");
		assert.ok(result.text.startsWith(`Route: model (${DEFAULT_WEB_SEARCH_MODEL})\n`));
		assert.ok(
			result.text.length <= MAX_WEB_SEARCH_TEXT_CHARS,
			`whole result has ${result.text.length} chars`,
		);
		const body = bodyOf(result.text);
		const notice = /showing (\d+) of 12500 characters/i.exec(body);
		assert.ok(notice, body.slice(-140));
		const shown = Number(notice[1]);
		assert.ok(body.startsWith("y".repeat(shown)));
		assert.match(body, /truncat/i);
		assert.ok(body.length < longText.length);
		assert.ok(!body.includes("y".repeat(shown + 1)));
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
			const output = `Raw bounded result for ${String(params.query)}`;
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output }));
			const result = await qdiv0WebSearchResult(
				params,
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.level, "info");
			assert.equal(result.text, `Route: raw\n${output}`);
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.url, rawSearchUrl);
			assert.deepEqual(calls[0]!.body, { config });
		}
	});
});


describe("qdiv0_web_search weak-provider guard (hardening S1)", () => {
	const weakCuba = buildRawOutput([
		{
			provider: "searxng",
			title: "Cuba travel guide",
			url: "https://searx.example/cuba",
			snippet: "Cuba travel guide with maps.",
		},
	]);
	const cleanCuba = buildRawOutput([
		{
			provider: "tavily",
			title: "Cuba travel guide",
			url: "https://tavily.example/cuba",
			snippet: "Cuba travel guide, visas and hotels.",
		},
	]);
	const pizza = buildRawOutput([
		{
			provider: "tavily",
			title: "Best pizza in Rome",
			url: "https://rome.example",
			snippet: "Pasta and pizza places in Trastevere.",
		},
	]);

	it("retries the raw lane once with identical params when every result comes from the weak provider", async () => {
		let rawAttempt = 0;
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url !== rawSearchUrl) throw new Error(`unexpected URL ${call.url}`);
			rawAttempt++;
			return jsonResponse({ output: rawAttempt === 1 ? weakCuba : cleanCuba });
		});

		const result = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide", language: " es ", topn: 5 },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			`Route: raw (tavily) — retried: first attempt weak provider (searxng)\n${cleanCuba}`,
		);
		assert.equal(calls.length, 2, "exactly one retry and no model call");
		const expectedBody = { config: { query: "Cuba travel guide", language: "es", topn: 5 } };
		assert.deepEqual(
			calls.map((call) => call.body),
			[expectedBody, expectedBody],
			"the retry must repeat the identical raw config",
		);
		assert.ok(
			calls.every(
				(call) =>
					call.url === rawSearchUrl &&
					call.headers.get("authorization") === `Bearer ${fakePersonalKey}`,
			),
		);
	});

	it("falls back to the model lane when the weak-provider retry is still weak", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === rawSearchUrl) return jsonResponse({ output: weakCuba });
			if (call.url === responsesUrl) {
				return jsonResponse({ output_text: "Model answer about Cuba." });
			}
			throw new Error(`unexpected URL ${call.url}`);
		});

		const result = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			`Route: model (${DEFAULT_WEB_SEARCH_MODEL}) — raw lane: weak provider (searxng)\nModel answer about Cuba.`,
		);
		assert.deepEqual(calls.map((call) => call.url), [rawSearchUrl, rawSearchUrl, responsesUrl]);
		assert.equal(calls[2]!.headers.get("authorization"), `Bearer ${fakePersonalKey}`);
		assert.ok(typeof (calls[2]!.body as { input?: unknown }).input === "string");
	});

	it("derives structured truncated from the shaping step, not from the text sentinel", async () => {
		const sentinelRaw = "Search results (cursor 0):\n1. [example] Example result [Truncated: page text]\n   URL: https://example.com/sentinel\n   Snippet keeps [Truncated: literal]";
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ next_state_handle: "cursor-1", output: sentinelRaw, session_id: "s1" }),
		);
		const tool = registerForTest(searchOptions(fetchImpl));
		const rawOut = await tool.execute(
			"call-sentinel-raw",
			{ query: "Example result sentinel" },
			undefined,
			undefined,
			makeCtx(fakePersonalKey),
		);
		assert.match(rawOut.content[0]!.text, /\[Truncated: literal\]/);
		const rawStructured = rawOut.structuredContent as { truncated: boolean; results: Array<{ url?: string }> };
		assert.equal(rawStructured.truncated, false, "a literal marker in page text is not truncation");
		assert.equal(rawStructured.results.length, 1);

		const modelSentinel = makeFetch(() => jsonResponse({ output_text: "Answer mentions [Truncated: literal]." }));
		const modelTool = registerForTest(searchOptions(modelSentinel.fetchImpl));
		const modelOut = await modelTool.execute(
			"call-sentinel-model",
			{ query: "answer sentinel" },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.match(modelOut.content[0]!.text, /\[Truncated: literal\]/);
		assert.equal((modelOut.structuredContent as { truncated: boolean }).truncated, false);

		const longAnswer = "a".repeat(15_000);
		const longFetch = makeFetch(() => jsonResponse({ output_text: longAnswer }));
		const longTool = registerForTest(searchOptions(longFetch.fetchImpl));
		const longOut = await longTool.execute(
			"call-long-model",
			{ query: "a a" },
			undefined,
			undefined,
			makeCtx(fakeAccountKey),
		);
		assert.match(longOut.content[0]!.text, /\[Truncated: showing/);
		assert.equal((longOut.structuredContent as { truncated: boolean }).truncated, true);
	});

	it("returns the suspect raw output with an explicit warning when the model lane fails too", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === rawSearchUrl) return jsonResponse({ output: weakCuba });
			if (call.url === responsesUrl) {
				return jsonResponse({ error: "model backend down" }, 500);
			}
			throw new Error(`unexpected URL ${call.url}`);
		});
		const options = searchOptions(fetchImpl);
		const expected = `Route: raw (searxng) — warning: weak provider (searxng); results may be unrelated — model lane: HTTP 500\n${weakCuba}`;

		const result = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(fakePersonalKey),
			options,
		);
		assert.equal(result.level, "warning");
		assert.equal(result.text, expected);
		assert.deepEqual(
			calls.map((call) => call.url),
			[rawSearchUrl, rawSearchUrl, responsesUrl, responsesUrl],
		);

		const tool = registerForTest(options);
		const toolResult = await tool.execute(
			"call-suspect",
			{ query: "Cuba travel guide" },
			undefined,
			undefined,
			makeCtx(fakePersonalKey),
		);
		assert.equal(toolResult.content[0]!.text, expected);
		assert.notEqual(toolResult.isError, true, "a warning with a usable raw result is not a tool error");
	});

	it("keeps the first suspect text and reports both lanes when the weak-provider retry fails outright", async () => {
		let rawAttempt = 0;
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === rawSearchUrl) {
				rawAttempt++;
				return rawAttempt === 1
					? jsonResponse({ output: weakCuba })
					: jsonResponse({ error: "raw down" }, 500);
			}
			if (call.url === responsesUrl) return jsonResponse({ error: "model down" }, 500);
			throw new Error(`unexpected URL ${call.url}`);
		});

		const result = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "warning");
		assert.equal(
			result.text,
			`Route: raw (searxng) — warning: weak provider (searxng); results may be unrelated — retry: HTTP 500 — model lane: HTTP 500\n${weakCuba}`,
		);
		assert.deepEqual(
			calls.map((call) => call.url),
			[rawSearchUrl, rawSearchUrl, responsesUrl, responsesUrl],
		);
	});

	it("moves to the model lane when the weak-provider retry fails outright and the model answers", async () => {
		let rawAttempt = 0;
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === rawSearchUrl) {
				rawAttempt++;
				return rawAttempt === 1
					? jsonResponse({ output: weakCuba })
					: new Response("", { status: 200 });
			}
			if (call.url === responsesUrl) {
				return jsonResponse({ output_text: "Model answer about Cuba." });
			}
			throw new Error(`unexpected URL ${call.url}`);
		});

		const result = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			`Route: model (${DEFAULT_WEB_SEARCH_MODEL}) — raw lane: weak provider (searxng); retry: empty output\nModel answer about Cuba.`,
		);
		assert.deepEqual(calls.map((call) => call.url), [rawSearchUrl, rawSearchUrl, responsesUrl]);
	});

	it("treats output sharing no meaningful query term as suspect, matching through accents and ignoring stopwords", async () => {
		// Unrelated strong-provider output is retried once and the related retry is returned.
		{
			const related = buildRawOutput([
				{
					provider: "tavily",
					title: "Educación superior en Chile",
					url: "https://chile.example",
					snippet: "Las universidades en Chile ofrecen educación superior.",
				},
			]);
			let rawAttempt = 0;
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.url !== rawSearchUrl) throw new Error(`unexpected URL ${call.url}`);
				rawAttempt++;
				return jsonResponse({ output: rawAttempt === 1 ? pizza : related });
			});

			const result = await qdiv0WebSearchResult(
				{ query: "Educación superior en Chile" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			assert.equal(result.level, "info");
			assert.equal(
				result.text,
				`Route: raw (tavily) — retried: first attempt no query terms in results\n${related}`,
			);
			assert.equal(calls.length, 2, "unrelated output is retried once and never returned silently");
		}

		// Overlap that is only visible after stripping accents (ñ → n, á → a) is accepted without retry.
		{
			const accented = buildRawOutput([
				{ provider: "tavily", title: "Curso de diseño gráfico", url: "https://diseno.example" },
			]);
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output: accented }));

			const result = await qdiv0WebSearchResult(
				{ query: "Diseño" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			assert.equal(result.level, "info");
			assert.equal(result.text, `Route: raw (tavily)\n${accented}`);
			assert.equal(calls.length, 1, "accent-stripped overlap must not trigger a retry");
		}

		// Matching is case-insensitive.
		{
			const upper = buildRawOutput([
				{ provider: "tavily", title: "CUBA TRAVEL GUIDE", url: "https://tavily.example/cuba" },
			]);
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output: upper }));

			const result = await qdiv0WebSearchResult(
				{ query: "cuba travel guide" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			assert.equal(result.text, `Route: raw (tavily)\n${upper}`);
			assert.equal(calls.length, 1);
		}

		// A query made only of stopwords and short tokens cannot be judged and is returned as is.
		{
			const stopwordOnly = buildRawOutput([
				{ provider: "tavily", title: "Generic result", url: "https://stop.example" },
			]);
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output: stopwordOnly }));

			const result = await qdiv0WebSearchResult(
				{ query: "de la en y a" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			assert.equal(result.level, "info");
			assert.equal(result.text, `Route: raw (tavily)\n${stopwordOnly}`);
			assert.equal(calls.length, 1, "a query without meaningful terms cannot be judged");
		}

		// Mixed providers are not all weak; output that matches the query is accepted.
		{
			const mixed = buildRawOutput([
				{ provider: "tavily", title: "Cuba travel guide", url: "https://tavily.example/cuba" },
				{ provider: "searxng", title: "Cuba travel guide (mirror)", url: "https://searx.example/cuba" },
			]);
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output: mixed }));

			const result = await qdiv0WebSearchResult(
				{ query: "Cuba travel guide" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			assert.equal(result.level, "info");
			assert.equal(result.text, `Route: raw (tavily, searxng)\n${mixed}`);
			assert.equal(calls.length, 1, "a strong provider among the results clears the weak-provider guard");
		}

		// Unrelated strong-provider output with a failing model lane is returned with the query warning.
		{
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.url === rawSearchUrl) return jsonResponse({ output: pizza });
				throw new Error("model socket failed");
			});

			const result = await qdiv0WebSearchResult(
				{ query: "Educación superior en Chile" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			assert.equal(result.level, "warning");
			assert.equal(
				result.text,
				`Route: raw (tavily) — warning: no query terms in results; results may be unrelated — model lane: network error\n${pizza}`,
			);
			assert.equal(calls.length, 4, "raw, raw retry, model, model retry");
		}
	});

	it("matches query terms only as whole words, never as substrings of unrelated words", async () => {
		const aromatic = buildRawOutput([
			{ provider: "tavily", title: "Aromatic cooking guide", url: "https://cooking.example/aromatic" },
		]);
		const roma = buildRawOutput([
			{ provider: "tavily", title: "Roma travel guide", url: "https://roma.example/roma" },
		]);
		let rawAttempt = 0;
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url !== rawSearchUrl) throw new Error(`unexpected URL ${call.url}`);
			rawAttempt++;
			return jsonResponse({ output: rawAttempt === 1 ? aromatic : roma });
		});

		const result = await qdiv0WebSearchResult(
			{ query: "Roma" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			`Route: raw (tavily) — retried: first attempt no query terms in results\n${roma}`,
		);
		assert.equal(calls.length, 2, "'aromatic' must not satisfy the query word 'roma'");
	});

	it("still matches a query term through accents when the whole word matches after normalization", async () => {
		const cafe = buildRawOutput([
			{ provider: "tavily", title: "Best cafe in town", url: "https://cafe.example/best-cafe" },
		]);
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output: cafe }));

		const result = await qdiv0WebSearchResult(
			{ query: "café" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "info");
		assert.equal(result.text, `Route: raw (tavily)\n${cafe}`);
		assert.equal(calls.length, 1, "an accented query word matches the same word without accents");
	});
});


describe("qdiv0_web_search single total time budget (hardening S2)", () => {
	const timeoutText = "Could not complete qdiv0 web search: request timed out.";
	const weakCuba = buildRawOutput([
		{
			provider: "searxng",
			title: "Cuba travel guide",
			url: "https://searx.example/cuba",
			snippet: "Cuba travel guide with maps.",
		},
	]);

	it("never starts the model lane after the raw lane consumed the whole budget", async () => {
		await withMockTimers(
			async ({ tick }) => {
				const { fetchImpl, calls } = makeFetch((call) => hangingResponse(call));
				const promise = qdiv0WebSearchResult(
					{ query: "budget raw hang" },
					makeCtx(fakePersonalKey),
					searchOptions(fetchImpl, { timeoutMs: 1_000 }),
				);
				await waitForCallCount(calls, 1);

				tick(999);
				await flushMicrotasks();
				assert.equal(calls[0]!.signal?.aborted, false, "raw request aborted before the budget ends");

				tick(1);
				await flushMicrotasks();
				assert.equal(calls[0]!.signal?.aborted, true, "raw request must abort when the budget ends");
				assert.equal(calls.length, 1, "the model lane must not start after the deadline");

				const result = await promise;
				assert.equal(result.level, "error");
				assert.equal(result.text, timeoutText);
				assert.equal(calls.length, 1, "the model lane must not start after the deadline");
			},
			{ mockDate: true },
		);
	});

	it("gives the model lane only the budget left by a fast raw failure", async () => {
		await withMockTimers(
			async ({ tick, activeDelays }) => {
				const { fetchImpl, calls } = makeFetch((call) => {
					if (call.url === rawSearchUrl) {
						return new Promise<Response>((resolve) =>
							setTimeout(() => resolve(jsonResponse({ error: "raw down" }, 500)), 400),
						);
					}
					if (call.url === responsesUrl) return hangingResponse(call);
					throw new Error(`unexpected URL ${call.url}`);
				});
				const promise = qdiv0WebSearchResult(
					{ query: "budget remaining" },
					makeCtx(fakePersonalKey),
					searchOptions(fetchImpl, { timeoutMs: 1_000 }),
				);
				await waitForCallCount(calls, 1);
				assert.deepEqual(activeDelays(), [1_000, 400], "the raw abort timer is the full budget");

				tick(400);
				await waitForCallCount(calls, 2);
				assert.equal(calls[1]!.url, responsesUrl);
				assert.deepEqual(activeDelays(), [600], "the model abort timer is the remaining budget");

				tick(599);
				await flushMicrotasks();
				assert.equal(calls[1]!.signal?.aborted, false, "model request aborted before the budget ends");

				tick(1);
				await flushMicrotasks();
				assert.equal(calls[1]!.signal?.aborted, true, "model request must abort when the budget ends");

				const result = await promise;
				assert.equal(result.level, "error");
				assert.equal(result.text, timeoutText);
				assert.equal(calls.length, 2);
			},
			{ mockDate: true },
		);
	});

	it("gives the weak-provider retry only the remaining budget and never starts the model lane after it", async () => {
		await withMockTimers(
			async ({ tick, activeDelays }) => {
				const { fetchImpl, calls } = makeFetch((call) => {
					if (calls.length === 1) {
						return new Promise<Response>((resolve) =>
							setTimeout(() => resolve(jsonResponse({ output: weakCuba })), 999),
						);
					}
					return hangingResponse(call);
				});
				const promise = qdiv0WebSearchResult(
					{ query: "Cuba travel guide" },
					makeCtx(fakePersonalKey),
					searchOptions(fetchImpl, { timeoutMs: 1_000 }),
				);
				await waitForCallCount(calls, 1);
				tick(999);
				await waitForCallCount(calls, 2);
				assert.equal(calls[1]!.url, rawSearchUrl, "the weak-provider retry runs on the raw lane");
				assert.deepEqual(activeDelays(), [1], "the retry must abort after the remaining 1 ms");

				tick(1);
				await flushMicrotasks();
				assert.equal(calls[1]!.signal?.aborted, true);
				assert.equal(calls.length, 2, "the model lane must not start after the deadline");

				const result = await promise;
				assert.equal(result.level, "warning");
				assert.equal(
					result.text,
					`Route: raw (searxng) — warning: weak provider (searxng); results may be unrelated — retry: timeout — model lane: timeout\n${weakCuba}`,
				);
				assert.equal(calls.length, 2, "the model lane must not start after the deadline");
			},
			{ mockDate: true },
		);
	});
});


describe("qdiv0_web_search route diagnostics (hardening S3)", () => {
	it("starts every successful result with a Route line naming the lane and provider or model", async () => {
		const tavily = buildRawOutput([
			{ provider: "tavily", title: "Cuba travel guide", url: "https://tavily.example/cuba" },
		]);
		{
			const { fetchImpl } = makeFetch(() => jsonResponse({ output: tavily }));
			const result = await qdiv0WebSearchResult(
				{ query: "Cuba travel guide" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.text, `Route: raw (tavily)\n${tavily}`);
		}
		{
			const { fetchImpl } = makeFetch(() =>
				jsonResponse({ output_text: "Model answer about Cuba." }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "Cuba travel guide" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nModel answer about Cuba.`);
		}
		{
			const { fetchImpl } = makeFetch(() =>
				jsonResponse({ output_text: "Custom model answer." }),
			);
			const result = await qdiv0WebSearchResult(
				{ query: "Cuba travel guide", model: "subscription:openai/gpt-6.2-sol" },
				makeCtx(fakeAccountKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.text, "Route: model (subscription:openai/gpt-6.2-sol)\nCustom model answer.");
		}
		{
			const untagged = "Search results: https://example.com/cuba";
			const { fetchImpl } = makeFetch(() => jsonResponse({ output: untagged }));
			const result = await qdiv0WebSearchResult(
				{ query: "Cuba travel guide" },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);
			assert.equal(result.text, `Route: raw\n${untagged}`);
		}
	});

	it("keeps the Route line on the model's honest no-results warning", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ output_text: "No search results found" }),
		);

		const result = await qdiv0WebSearchResult(
			{ query: "nothing matching" },
			makeCtx(fakeAccountKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.level, "warning");
		assert.equal(result.text, `Route: model (${DEFAULT_WEB_SEARCH_MODEL})\nWarning: No search results found`);
	});

	it("adds no Route line to validation warnings or error results", async () => {
		const { fetchImpl, calls } = makeFetch((call) => hangingResponse(call));

		const invalid = await qdiv0WebSearchResult(
			{ query: "   " },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);
		assert.equal(invalid.level, "warning");
		assert.ok(!invalid.text.includes("Route:"));

		const missingKey = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(undefined),
			searchOptions(fetchImpl),
		);
		assert.equal(missingKey.level, "warning");
		assert.ok(!missingKey.text.includes("Route:"));

		const timedOut = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl, { timeoutMs: 1_000 }),
		);
		assert.equal(timedOut.level, "error");
		assert.equal(timedOut.text, "Could not complete qdiv0 web search: request timed out.");
		assert.ok(calls.every((call) => call.signal?.aborted === true));
	});
});


describe("qdiv0_web_search output shaping (hardening S4)", () => {
	function cubaResults(count: number, snippetLength: number, urlPadding = 0): string {
		return buildRawOutput(
			Array.from({ length: count }, (_, index) => ({
				provider: "tavily",
				title: `Cuba result ${index + 1}`,
				url: `https://example.com/cuba/${index + 1}${"p".repeat(urlPadding)}`,
				snippet: `Cuba detail ${index + 1}: ${"x".repeat(snippetLength)}`,
			})),
		);
	}

	async function searchCuba(output: string, topn?: number): Promise<string> {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output }));
		const result = await qdiv0WebSearchResult(
			{ query: "Cuba result", ...(topn === undefined ? {} : { topn }) },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);
		assert.equal(result.level, "info");
		assert.equal(calls.length, 1);
		assert.ok(result.text.startsWith("Route: raw (tavily)\n"), result.text.slice(0, 80));
		return bodyOf(result.text);
	}

	it("returns the raw body unchanged when it fits", async () => {
		const output = buildRawOutput([
			{
				provider: "tavily",
				title: "Cuba travel guide",
				url: "https://tavily.example/cuba",
				snippet: "Cuba travel guide, visas and hotels.",
			},
			{
				provider: "searxng",
				title: "Cuba travel guide (mirror)",
				url: "https://searx.example/cuba",
				snippet: "Cuba travel guide mirror.",
			},
		]);
		const { fetchImpl } = makeFetch(() => jsonResponse({ output }));

		const result = await qdiv0WebSearchResult(
			{ query: "Cuba travel guide" },
			makeCtx(fakePersonalKey),
			searchOptions(fetchImpl),
		);

		assert.equal(result.text, `Route: raw (tavily, searxng)\n${output}`);
	});

	it("caps every snippet at 1600 characters and keeps every title and URL", async () => {
		const body = await searchCuba(cubaResults(3, 2_000), 3);

		for (let index = 1; index <= 3; index++) {
			assert.ok(body.includes(`${index}. [tavily] Cuba result ${index}`), `title ${index}`);
			assert.ok(body.includes(`   URL: https://example.com/cuba/${index}`), `URL ${index}`);
		}
		const snippets = body
			.split("\n\n")
			.map((block) => block.split("\n").at(-1) ?? "")
			.filter((line) => line.startsWith("Cuba detail"));
		assert.equal(snippets.length, 3);
		for (const snippet of snippets) {
			assert.ok(snippet.length <= MAX_WEB_SEARCH_SNIPPET_CHARS, `snippet has ${snippet.length} chars`);
			assert.ok(snippet.endsWith(" […]"), "a cut snippet must end with a visible marker");
			assert.ok(snippet.includes("x".repeat(1_000)), "the start of the snippet is kept");
		}
		assert.ok(
			body.trimEnd().endsWith("[Truncated: showing 3 of 3 results; 3 snippets shortened.]"),
			body.slice(-120),
		);
		assert.ok(!body.includes("x".repeat(MAX_WEB_SEARCH_SNIPPET_CHARS)), "no snippet exceeds the cap");
	});

	it("keeps every URL when ten long results exceed the cap and ends with a truncation note", async () => {
		const body = await searchCuba(cubaResults(10, 2_500), 10);

		assert.ok(body.length <= MAX_WEB_SEARCH_TEXT_CHARS, `body has ${body.length} chars`);
		for (let index = 1; index <= 10; index++) {
			assert.ok(body.includes(`${index}. [tavily] Cuba result ${index}`), `title ${index}`);
			assert.ok(body.includes(`   URL: https://example.com/cuba/${index}`), `URL ${index}`);
		}
		assert.match(
			body,
			/\[Truncated: showing 10 of 10 results; \d+ snippets shortened; \d+ snippets removed\.\]$/,
		);
		assert.ok(body.includes("Cuba detail 1:"), "the first result keeps its shortened snippet");
		assert.ok(!body.includes("Cuba detail 10:"), "trailing results lose their snippets first");
	});

	it("counts a shortened-and-removed snippet only once in the truncation note", async () => {
		const body = await searchCuba(cubaResults(10, 2_500), 10);

		const note = /\[Truncated: showing 10 of 10 results; (\d+) snippets shortened; (\d+) snippets removed\.\]$/.exec(body);
		assert.ok(note, body.slice(-140));
		const shortened = Number(note[1]);
		const removed = Number(note[2]);
		const keptSnippets = body.split("\n").filter((line) => line.startsWith("Cuba detail ")).length;

		assert.equal(keptSnippets, shortened, "the note must count the shortened snippets still shown");
		assert.equal(shortened + removed, 10, "each snippet is either shortened or removed, never both");
		assert.ok(removed > 0, "this case must remove at least one snippet");
		assert.ok(
			body.trimEnd().endsWith("[Truncated: showing 10 of 10 results; 7 snippets shortened; 3 snippets removed.]"),
			body.slice(-140),
		);
	});

	it("applies the 12,000-character cap to the whole returned text including the Route header", async () => {
		const cases = [
			{ snippetLength: 2_000, urlPadding: 0 },
			{ snippetLength: 2_500, urlPadding: 0 },
			{ snippetLength: 2_500, urlPadding: 5 },
			{ snippetLength: 2_500, urlPadding: 10 },
			{ snippetLength: 2_500, urlPadding: 17 },
			{ snippetLength: 3_000, urlPadding: 25 },
		];
		for (const { snippetLength, urlPadding } of cases) {
			const output = cubaResults(10, snippetLength, urlPadding);
			const { fetchImpl } = makeFetch(() => jsonResponse({ output }));

			const result = await qdiv0WebSearchResult(
				{ query: "Cuba result", topn: 10 },
				makeCtx(fakePersonalKey),
				searchOptions(fetchImpl),
			);

			const label = `snippet ${snippetLength}, url padding ${urlPadding}`;
			assert.equal(result.level, "info", label);
			assert.ok(result.text.startsWith("Route: raw (tavily)\n"), result.text.slice(0, 80));
			assert.ok(
				result.text.length <= MAX_WEB_SEARCH_TEXT_CHARS,
				`${label}: whole result has ${result.text.length} chars`,
			);
			for (let index = 1; index <= 10; index++) {
				assert.ok(
					result.text.includes(`   URL: https://example.com/cuba/${index}${"p".repeat(urlPadding)}`),
					`${label}: URL ${index}`,
				);
			}
		}
	});

	it("drops trailing results only when the result count itself cannot fit", async () => {
		const body = await searchCuba(cubaResults(10, 0, 2_000), 10);

		assert.ok(body.length <= MAX_WEB_SEARCH_TEXT_CHARS, `body has ${body.length} chars`);
		const shown = Number(/\[Truncated: showing (\d+) of 10 results(?:; [^\]\n]*)?\.\]$/.exec(body)?.[1]);
		assert.ok(Number.isInteger(shown) && shown >= 1 && shown < 10, `could not read the shown count: ${body.slice(-120)}`);
		for (let index = 1; index <= shown; index++) {
			assert.ok(body.includes(`${index}. [tavily] Cuba result ${index}`), `title ${index}`);
			assert.ok(body.includes(`https://example.com/cuba/${index}${"p".repeat(2_000)}`), `URL ${index}`);
		}
		for (let index = shown + 1; index <= 10; index++) {
			assert.ok(!body.includes(`${index}. [tavily] Cuba result ${index}`), `result ${index} must be dropped`);
		}
	});
});


describe("qdiv0_web_search description truthfulness (hardening S6)", () => {
	it("mentions the weak-provider guard and the single total time budget in the description, snippet and guidelines", () => {
		const noNetwork = (() => Promise.reject(new Error("no network in this test"))) as typeof fetch;
		const tool = registerForTest(searchOptions(noNetwork));

		assert.match(tool.description, /weak provider/i);
		assert.match(tool.description, /retr/i);
		assert.match(tool.description, /may be unrelated/i);
		assert.match(tool.description, /total time budget/i);
		assert.match(tool.description, /whole search/i);
		assert.match(tool.description, /every successful result starts with a Route line/i);
		assert.doesNotMatch(tool.description, /every result starts with a Route line/i);
		assert.ok(
			/warnings? and errors? do not/i.test(tool.description),
			"the description must say warnings and errors carry no Route line",
		);

		assert.match(tool.promptSnippet ?? "", /weak provider/i);
		assert.match(tool.promptSnippet ?? "", /total time budget/i);

		const guidelines = tool.promptGuidelines ?? [];
		assert.ok(guidelines.some((guideline) => /weak provider/i.test(guideline)));
		assert.ok(guidelines.some((guideline) => /may be unrelated/i.test(guideline)));
		assert.ok(guidelines.some((guideline) => /total time budget/i.test(guideline)));
		assert.ok(
			guidelines.some((guideline) => /every successful result starts with a Route line/i.test(guideline)),
		);
		assert.ok(
			guidelines.every((guideline) => !/Route line[^.]*every result/i.test(guideline)),
			"no guideline may claim every result, errors included, carries a Route line",
		);
		assert.ok(
			guidelines.some((guideline) => /warnings? and errors? (?:do not|keep)/i.test(guideline)),
		);

		assert.match(tool.parameters.properties.timeoutMs?.description ?? "", /whole search/i);
	});
});
