import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import { createQdiv0Provider, getSnapshotModels } from "../src/provider.ts";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai/compat";

type StreamMessage = {
	stopReason: string;
	errorMessage?: string;
	content: Array<{ type: string; text?: string; thinking?: string }>;
};

type StreamEvent = {
	type?: string;
	message?: StreamMessage;
	error?: StreamMessage;
};

type StreamLike = {
	result(): Promise<StreamMessage>;
	[Symbol.asyncIterator](): AsyncIterator<StreamEvent>;
};

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-failure-recovery-agent-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

function sse(chunks: unknown[], done = true): string {
	const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return done ? `${lines}data: [DONE]\n\n` : lines;
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null, extra: Record<string, unknown> = {}) {
	return {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 1,
		model: "unlimited:qwen/qwen4-35b-pi",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...extra,
	};
}

function sseResponse(chunks: unknown[], options: { done?: boolean; headers?: Record<string, string> } = {}): Response {
	return new Response(sse(chunks, options.done ?? true), {
		status: 200,
		headers: { "content-type": "text/event-stream", ...options.headers },
	});
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

class Harness {
	provider!: Awaited<ReturnType<typeof createQdiv0Provider>>;
	commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();
	sleeps: number[] = [];

	static async create(): Promise<Harness> {
		const harness = new Harness();
		const completions = await import("@earendil-works/pi-ai/api/openai-completions");
		harness.provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: completions.stream as (m: unknown, c: unknown, o?: unknown) => unknown,
				streamSimple: completions.streamSimple as (m: unknown, c: unknown, o?: unknown) => unknown,
			}),
			retrySleep: async (ms: number) => {
				harness.sleeps.push(ms);
			},
		} as any);
		await qdiv0Extension(
			{
				registerProvider() {},
				registerCommand(name: string, options: any) {
					harness.commands.set(name, options);
				},
				registerTool() {},
				on() {},
				sendMessage() {},
			} as any,
			{ createProvider: async () => harness.provider },
		);
		return harness;
	}

	async stream(
		fetchImpl: typeof fetch,
		prompt: unknown = "hello",
		streamOptions: Record<string, unknown> = {},
	): Promise<{ message: StreamMessage; events: StreamEvent[]; requestCount: () => number }> {
		let requests = 0;
		const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requests += 1;
			return fetchImpl(input, init);
		}) as typeof fetch;
		const model = getSnapshotModels()[0]!;
		const stream = this.provider.stream(
			model,
			{ messages: [{ role: "user", content: prompt, timestamp: 1 }] },
			{ apiKey: "tk_test", fetch: countingFetch, ...streamOptions },
		) as StreamLike;
		const events: StreamEvent[] = [];
		for await (const event of stream) events.push(event);
		const message = await stream.result();
		return { message, events, requestCount: () => requests };
	}

	async diagnostics(args = ""): Promise<{ text: string; level?: string }> {
		const command = this.commands.get("qdiv0:diagnostics");
		if (!command) throw new Error("qdiv0:diagnostics command is not registered");
		let text = "";
		let level: string | undefined;
		await command.handler(args, {
			ui: {
				notify(message: string, type?: string) {
					text = message;
					level = type;
				},
			},
			modelRegistry: {},
		});
		return { text, level };
	}
}

describe("qdiv0 failure recovery and diagnostics", () => {
	let harness: Harness;

	before(async () => {
		harness = await Harness.create();
	});

	it("rewrites a silently terminated stream into an actionable non-retried terminal error", async () => {
		const fetchImpl = (async () =>
			sseResponse([chunk({ role: "assistant", content: "partial answer" })], { done: false })) as typeof fetch;
		const { message, events, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1, "provider must not retry after stream content started");
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /closed before a finish_reason/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);
		assert.doesNotMatch(message.errorMessage ?? "", /Stream ended without finish_reason/i);
		const last = events.at(-1);
		assert.equal(last?.type, "error");

		const diagnostics = await harness.diagnostics();
		assert.match(diagnostics.text, /termination silent_termination/i);
		assert.match(diagnostics.text, /status 200/i);
	});

	it("surfaces a non-recoverable length truncation as an actionable error", async () => {
		const model = getSnapshotModels()[0]!;
		const fetchImpl = (async () =>
			sseResponse([
				chunk({ role: "assistant", content: "partial " }),
				chunk({}, "length"),
				{
					id: "chatcmpl-test",
					object: "chat.completion.chunk",
					created: 1,
					model: "unlimited:qwen/qwen4-35b-pi",
					choices: [],
					usage: {
						prompt_tokens: 10,
						completion_tokens: model.maxTokens,
						total_tokens: 10 + model.maxTokens,
					},
				},
			])) as typeof fetch;
		const { message, events, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /token limit|truncat/i);
		assert.match(message.errorMessage ?? "", /\/compact|smaller/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);
		assert.equal(events.at(-1)?.type, "error");

		const diagnostics = await harness.diagnostics();
		assert.match(diagnostics.text, /finish reason length/i);
		assert.match(diagnostics.text, /terminal truncated|truncated/i);
	});

	it("leaves a recoverable length stop as length so Pi can run its bounded compact and retry", async () => {
		const fetchImpl = (async () =>
			sseResponse([
				chunk({ role: "assistant", content: "first part" }),
				chunk({}, "length"),
				{
					id: "chatcmpl-test",
					object: "chat.completion.chunk",
					created: 1,
					model: "unlimited:qwen/qwen4-35b-pi",
					choices: [],
					usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
				},
			])) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1);
		assert.equal(message.stopReason, "length");
	});

	it("turns a reasoning-only response into a clear terminal error instead of an empty success", async () => {
		const fetchImpl = (async () =>
			sseResponse([
				chunk({ role: "assistant", reasoning_content: "thinking but no answer" }),
				chunk({}, "stop"),
			])) as typeof fetch;
		const { message, events, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /reasoning/i);
		assert.match(message.errorMessage ?? "", /no .*answer/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);
		assert.equal(events.at(-1)?.type, "error");

		const diagnostics = await harness.diagnostics();
		assert.match(diagnostics.text, /reasoning_only/i);
		assert.match(diagnostics.text, /stop reason stop/i);
	});

	it("turns an empty successful response into a clear terminal error", async () => {
		const fetchImpl = (async () =>
			sseResponse([chunk({ role: "assistant" }), chunk({}, "stop")])) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /empty response/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);
	});

	it("adds compact guidance to a context-length overflow without retrying", async () => {
		const fetchImpl = (async () =>
			jsonResponse(400, {
				error: {
					message:
						"This model's maximum context length is 131072 tokens. However, your request has 200000 tokens.",
					type: "invalid_request_error",
				},
			})) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1, "a context overflow must not be retried");
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /context length/i);
		assert.match(message.errorMessage ?? "", /\/compact|reduce/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);

		const diagnostics = await harness.diagnostics();
		assert.match(diagnostics.text, /context_overflow/i);
		assert.match(diagnostics.text, /status 400/i);
	});

	it("classifies a 503 HTML capacity page on a request near the model context window as context overflow without retrying", async () => {
		harness.sleeps.length = 0;
		const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>503 · Service unavailable | Valendra</title>
</head>
<body><main><h1>503 · Service unavailable</h1></main></body>
</html>`;
		const fetchImpl = (async () =>
			new Response(html, {
				status: 503,
				headers: { "content-type": "text/html; charset=utf-8" },
			})) as typeof fetch;
		const largePrompt = "x".repeat(1_000_000);
		const { message, requestCount } = await harness.stream(fetchImpl, largePrompt);

		assert.equal(requestCount(), 1, "an oversized 503 HTML capacity page must not be retried");
		assert.deepEqual(harness.sleeps, []);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /context length exceeded/i);
		assert.match(message.errorMessage ?? "", /\/compact|reduce/i);
		assert.equal(
			isContextOverflow({
				role: "assistant",
				stopReason: "error",
				errorMessage: message.errorMessage,
			} as any),
			true,
			"Pi must detect the rewritten overflow to run its bounded compaction",
		);
		assert.equal(
			isRetryableAssistantError({
				role: "assistant",
				stopReason: "error",
				errorMessage: message.errorMessage,
			} as any),
			false,
		);

		const diagnostics = await harness.diagnostics("--json");
		const entries = JSON.parse(diagnostics.text) as Array<Record<string, unknown>>;
		const last = entries.at(-1);
		assert.ok(last, "the attempt must be recorded");
		assert.equal(last.status, 503);
		assert.equal(last.termination, "context_overflow");
		assert.equal(last.category, "context_overflow");
	});

	it("does not classify an image-heavy 503 HTML request as context overflow from base64 size", async () => {
		harness.sleeps.length = 0;
		const fetchImpl = (async () =>
			new Response("<!doctype html><html><head><title>503 · Service unavailable | Valendra</title></head></html>", {
				status: 503,
				headers: { "content-type": "text/html" },
			})) as typeof fetch;
		const content = [
			{ type: "text", text: "Describe this image." },
			{ type: "image", data: "A".repeat(1_000_000), mimeType: "image/png" },
		];
		const { message, requestCount } = await harness.stream(fetchImpl, content);

		assert.equal(requestCount(), 2, "a 1 MB base64 image is not a large token request and keeps the bounded retry");
		assert.deepEqual(harness.sleeps, [500]);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /after 2 attempts/i);
		assert.doesNotMatch(message.errorMessage ?? "", /context length exceeded/i);
	});

	it("keeps the bounded transient retry for a 503 HTML page on a normal-size request", async () => {
		harness.sleeps.length = 0;
		const fetchImpl = (async () =>
			new Response("<!doctype html><html><head><title>503 · Service unavailable | Valendra</title></head></html>", {
				status: 503,
				headers: { "content-type": "text/html" },
			})) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl, "hello");

		assert.equal(requestCount(), 2, "a small request keeps the one bounded transient retry");
		assert.deepEqual(harness.sleeps, [500]);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /after 2 attempts/i);
		assert.match(message.errorMessage ?? "", /temporarily busy/i);
		assert.equal(
			isContextOverflow({
				role: "assistant",
				stopReason: "error",
				errorMessage: message.errorMessage,
			} as any),
			false,
		);
	});

	it("keeps the transient retry for a large request whose 503 body is not the HTML capacity page", async () => {
		harness.sleeps.length = 0;
		const fetchImpl = (async () =>
			jsonResponse(503, { error: { message: "upstream busy" } })) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl, "x".repeat(1_000_000));

		assert.equal(requestCount(), 2, "a JSON 503 stays transient even on a large request");
		assert.deepEqual(harness.sleeps, [500]);
		assert.match(message.errorMessage ?? "", /after 2 attempts/i);
	});

	it("honors Retry-After on a transient pre-stream status with one bounded retry", async () => {
		harness.sleeps.length = 0;
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls === 1) {
				return jsonResponse(
					503,
					{ error: { message: "upstream busy" } },
					{ "retry-after-ms": "25", "x-request-id": "req_retry_001" },
				);
			}
			return sseResponse([chunk({ role: "assistant", content: "recovered" }), chunk({}, "stop")], {
				headers: { "x-request-id": "req_success_002" },
			});
		}) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 2, "one bounded retry only");
		assert.deepEqual(harness.sleeps, [25], "must wait for the server-requested Retry-After");
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.equal(message.content.find((block) => block.type === "text")?.text, "recovered");

		const { text } = await harness.diagnostics("--json");
		const entries = JSON.parse(text) as Array<Record<string, unknown>>;
		const first = entries.find((entry) => entry.requestId === "req_retry_001");
		const second = entries.find((entry) => entry.requestId === "req_success_002");
		assert.ok(first, "failed attempt must be recorded");
		assert.equal(first.attempt, 1);
		assert.equal(first.status, 503);
		assert.equal(first.retryAfter, "25");
		assert.equal(first.retryAfterMs, 25);
		assert.equal(first.retryDelayMs, 25);
		assert.equal(first.recovery, "retried_pre_stream");
		assert.ok(second, "successful retry must be recorded");
		assert.equal(second.attempt, 2);
		assert.equal(second.status, 200);
	});

	it("does not wait or retry when Retry-After exceeds the bounded cap", async () => {
		harness.sleeps.length = 0;
		const fetchImpl = (async () =>
			jsonResponse(503, { error: { message: "upstream busy" } }, { "retry-after": "120" })) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 1);
		assert.deepEqual(harness.sleeps, []);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /120 seconds|wait/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);
		const { text } = await harness.diagnostics();
		assert.match(text, /retry-after 120/i);
	});


	it("bounds transient retries to one retry with exponential backoff and keeps terminal errors non-retryable by Pi", async () => {
		harness.sleeps.length = 0;
		const fetchImpl = (async () =>
			jsonResponse(503, { error: { message: "upstream busy" } }, { "x-request-id": "req_busy" })) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl);

		assert.equal(requestCount(), 2, "one retry plus the original attempt, then stop");
		assert.deepEqual(harness.sleeps, [500], "default bounded backoff when Retry-After is absent");
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /after 2 attempts/i);
		assert.match(message.errorMessage ?? "", /qdiv0:diagnostics/);
		assert.equal(
			isRetryableAssistantError({
				role: "assistant",
				stopReason: "error",
				errorMessage: message.errorMessage,
			} as any),
			false,
			"the terminal transient error must not trigger another automatic Pi retry",
		);

		const { text } = await harness.diagnostics();
		assert.match(text, /attempt 1/);
		assert.match(text, /attempt 2/);
		assert.match(text, /status 503/);
		assert.match(text, /retry-after unavailable/i);
	});

	it("keeps terminal failure messages out of Pi's retry patterns and keeps overflow detectable for compaction", async () => {
		const terminalCases: Array<{ fetchImpl: typeof fetch }> = [
			{
				fetchImpl: (async () =>
					sseResponse([chunk({ role: "assistant", content: "partial" })], { done: false })) as typeof fetch,
			},
			{
				fetchImpl: (async () =>
					sseResponse([
						chunk({ role: "assistant", reasoning_content: "only thinking" }),
						chunk({}, "stop"),
					])) as typeof fetch,
			},
			{
				fetchImpl: (async () => sseResponse([chunk({ role: "assistant" }), chunk({}, "stop")])) as typeof fetch,
			},
		];
		for (const testCase of terminalCases) {
			const { message } = await harness.stream(testCase.fetchImpl);
			assert.equal(message.stopReason, "error");
			assert.equal(
				isRetryableAssistantError({
					role: "assistant",
					stopReason: "error",
					errorMessage: message.errorMessage,
				} as any),
				false,
				message.errorMessage,
			);
		}
		const fetchImpl = (async () =>
			jsonResponse(400, { error: { message: "prompt is too long: 200000 tokens > 131072 maximum" } })) as typeof fetch;
		const { message } = await harness.stream(fetchImpl);
		assert.equal(message.stopReason, "error");
		assert.equal(
			isContextOverflow({ role: "assistant", stopReason: "error", errorMessage: message.errorMessage } as any),
			true,
			"Pi must still detect overflow to run its bounded compaction",
		);
		assert.equal(
			isRetryableAssistantError({
				role: "assistant",
				stopReason: "error",
				errorMessage: message.errorMessage,
			} as any),
			false,
		);
	});


	it("preserves abort before the first token without failed model diagnostics", async () => {
		const controller = new AbortController();
		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => { startedResolve = resolve; });
		const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				startedResolve?.();
				const signal = init?.signal;
				const abort = () => reject(signal?.reason ?? new DOMException("This operation was aborted", "AbortError"));
				if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
			})) as typeof fetch;
		const stream = harness.provider.stream(getSnapshotModels()[0]!, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { apiKey: "tk_test", fetch: fetchImpl, signal: controller.signal }) as StreamLike;
		const eventsPromise = (async () => { const list: StreamEvent[] = []; for await (const event of stream) list.push(event); return list; })();
		await started; controller.abort();
		const events = await eventsPromise; const message = await stream.result();
		assert.equal(message.stopReason, "aborted");
		assert.doesNotMatch(message.errorMessage ?? "", /empty response|reasoning/i);
		assert.equal(events.at(-1)?.type, "error");
		const last = (JSON.parse((await harness.diagnostics("--json")).text) as Array<Record<string, unknown>>).at(-1)!;
		assert.equal(last.termination, "aborted"); assert.equal(last.category, "aborted");
		assert.equal(last.stopReason, "aborted"); assert.notEqual(last.streamPhase, "failed");
	});

	it("preserves an aborted result without errorMessage and records aborted diagnostics", async () => {
		const aborted = {
			role: "assistant", content: [], api: "openai-completions", provider: "qdiv0", model: "unlimited:abort-no-message",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "aborted", timestamp: 1,
		};
		const abortedStream = {
			[Symbol.asyncIterator]() {
				let sent = false;
				return {
					async next() {
						if (sent) return { done: true as const, value: undefined };
						sent = true; return { done: false as const, value: { type: "error", reason: "aborted", error: aborted } };
					},
					async return() { return { done: true as const, value: undefined }; },
				};
			},
			async result() { return aborted; },
		};
		const provider = await createQdiv0Provider({ resolveApi: async () => ({ stream: () => abortedStream as never, streamSimple: () => abortedStream as never }) });
		const stream = provider.stream({ ...getSnapshotModels()[0]!, id: "unlimited:abort-no-message" }, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { apiKey: "tk_test" }) as StreamLike;
		const events: StreamEvent[] = []; for await (const event of stream) events.push(event);
		const message = await stream.result();
		assert.equal(message.stopReason, "aborted"); assert.equal(message.errorMessage, undefined); assert.equal(events.at(-1)?.type, "error");
		const entries = JSON.parse((await harness.diagnostics("--json")).text) as Array<Record<string, unknown>>;
		const entry = entries.find((candidate) => candidate.model === "unlimited:abort-no-message");
		assert.ok(entry); assert.equal(entry.termination, "aborted"); assert.equal(entry.category, "aborted");
		assert.equal(entry.stopReason, "aborted"); assert.notEqual(entry.streamPhase, "failed");
	});

	it("bounds HTTP attempts to two when maxRetries is nonzero after the recovery retry", async () => {
		harness.sleeps.length = 0;
		const fetchImpl = (async () => jsonResponse(503, { error: { message: "upstream busy" } }, { "retry-after-ms": "1", "x-request-id": "req_budget_bound" })) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl, "hello", { maxRetries: 3 });
		assert.equal(requestCount(), 2); assert.deepEqual(harness.sleeps, [1]);
		assert.equal(message.stopReason, "error"); assert.match(message.errorMessage ?? "", /after 2 attempts/i);
		const entries = JSON.parse((await harness.diagnostics("--json")).text) as Array<Record<string, unknown>>;
		assert.equal(entries.filter((entry) => entry.requestId === "req_budget_bound").length, 2);
	});

	it("keeps Pi provider retries for a first non-transient response that recovery does not own", async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls === 1) return jsonResponse(429, { error: { message: "Too many concurrent requests; limit is 2" } }, { "retry-after-ms": "1" });
			return sseResponse([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")]);
		}) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl, "hello", { maxRetries: 2 });
		assert.equal(requestCount(), 2); assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.equal(message.content.find((block) => block.type === "text")?.text, "ok");
	});


	it("honors configured provider retries across a 429, 429, 200 sequence", async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls <= 2) return jsonResponse(429, { error: { message: "Too many concurrent requests; limit is 2" } }, { "retry-after-ms": "1" });
			return sseResponse([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")]);
		}) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl, "hello", { maxRetries: 2 });
		assert.equal(requestCount(), 3);
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.equal(message.content.find((block) => block.type === "text")?.text, "ok");
	});

	it("honors configured provider retries across a 429, 503, 200 sequence", async () => {
		harness.sleeps.length = 0;
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls === 1) return jsonResponse(429, { error: { message: "Too many concurrent requests; limit is 2" } }, { "retry-after-ms": "1" });
			if (calls === 2) return jsonResponse(503, { error: { message: "upstream busy" } }, { "retry-after-ms": "1" });
			return sseResponse([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")]);
		}) as typeof fetch;
		const { message, requestCount } = await harness.stream(fetchImpl, "hello", { maxRetries: 2 });
		assert.equal(requestCount(), 3);
		assert.deepEqual(harness.sleeps, [1]);
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.equal(message.content.find((block) => block.type === "text")?.text, "ok");
	});

	it("shows sanitized recent diagnostics with unavailable metadata never guessed", async () => {
		const promptSecret = "PROMPT_SECRET_VALUE_XYZ";
		const apiKeySecret = "tk_api_secret_xyz_123";
		const headerSecret = "SECRET_HEADER_VALUE_XYZ";
		const fetchImpl = (async () =>
			sseResponse([chunk({ role: "assistant", content: "safe answer" }), chunk({}, "stop")], {
				headers: {
					"x-request-id": "req_sanitized_777",
					authorization: `Bearer ${headerSecret}`,
					"x-api-key": headerSecret,
					"set-cookie": `session=${headerSecret}`,
				},
			})) as typeof fetch;

		let requests = 0;
		const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requests += 1;
			return fetchImpl(input, init);
		}) as typeof fetch;
		const model = getSnapshotModels()[0]!;
		const stream = harness.provider.stream(
			model,
			{ messages: [{ role: "user", content: promptSecret, timestamp: 1 }] },
			{ apiKey: apiKeySecret, fetch: countingFetch },
		) as StreamLike;
		for await (const _event of stream) {
			// consume
		}
		await stream.result();
		assert.equal(requests, 1);

		// One more attempt without a request id so the report must say unavailable.
		const noIdFetch = (async () =>
			sseResponse([chunk({ role: "assistant", content: "second answer" }), chunk({}, "stop")])) as typeof fetch;
		await harness.stream(noIdFetch, "second prompt secret prompt");

		const report = await harness.diagnostics();
		assert.equal(report.level, "info");
		assert.match(report.text, /req_sanitized_777/);
		assert.match(report.text, /status 200/);
		assert.match(report.text, /retry-after unavailable/i);
		assert.match(report.text, /request-id unavailable/i);
		assert.match(report.text, /termination done/i);
		assert.match(report.text, /finish reason stop/i);
		assert.match(report.text, /stop reason stop/i);
		assert.match(report.text, /category text/i);
		for (const secret of [promptSecret, apiKeySecret, headerSecret, "session="]) {
			assert.ok(!report.text.includes(secret), `text must redact ${secret}`);
		}
		for (const privateHeader of ["authorization", "set-cookie", "x-api-key"]) {
			assert.ok(!report.text.toLowerCase().includes(privateHeader), `text must not show ${privateHeader}`);
		}

		const jsonReport = await harness.diagnostics("--json");
		const entries = JSON.parse(jsonReport.text) as Array<Record<string, unknown>>;
		const withId = entries.find((entry) => entry.requestId === "req_sanitized_777");
		const withoutId = entries.find((entry) => entry.responseId === "chatcmpl-test" && entry.requestId === null);
		assert.ok(withId);
		assert.ok(withoutId, "unknown request id must be stored as null, not guessed");
		assert.equal(withId.finishReason, "stop");
		assert.equal(withId.stopReason, "stop");
		assert.equal(withId.category, "text");
		assert.equal(withoutId.requestId, null);
		assert.equal(withoutId.retryAfter, null);
		for (const secret of [promptSecret, apiKeySecret, headerSecret, "second prompt secret prompt"]) {
			assert.ok(!jsonReport.text.includes(secret), `json must redact ${secret}`);
		}
	});
});
