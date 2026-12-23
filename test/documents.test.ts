import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import qdiv0Extension from "../src/index.ts";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	DEFAULT_DOCUMENT_MODEL,
	DEFAULT_DOCUMENT_PROMPT,
	MAX_DOCUMENT_FILES,
	MAX_DOCUMENT_TOTAL_BYTES,
	qdiv0ReadDocumentResult,
	registerDocumentTools,
	type DocumentFsOps,
	type DocumentToolContext,
	type DocumentToolDefinition,
	type Qdiv0UsageRecord,
} from "../src/documents.ts";
import * as documents from "../src/documents.ts";
import { QDIV0_API_KEY_ENV, type Qdiv0Provider } from "../src/provider.ts";

const responsesUrl = `${QDIV0_BASE_URL}/responses`;
const fakeAccountKey = "tk_dummy_account_key_do_not_leak_docs_111";
const fakePersonalKey = "uk_dummy_personal_key_do_not_leak_docs_222";
const fakeEnvKey = "tk_dummy_env_key_do_not_leak_docs_333";

const tempDir = mkdtempSync(join(tmpdir(), "qdiv0-docs-test-"));
const samplePdfPath = join(tempDir, "invoice.pdf");
const sampleCsvPath = join(tempDir, "ledger.csv");
const emptyFilePath = join(tempDir, "empty.pdf");
const subDirPath = join(tempDir, "folder");

const samplePdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const sampleCsvBytes = Buffer.from("date,amount\n2026-01-01,100.00\n");

writeFileSync(samplePdfPath, samplePdfBytes);
writeFileSync(sampleCsvPath, sampleCsvBytes);
writeFileSync(emptyFilePath, Buffer.alloc(0));
mkdirSync(subDirPath);

after(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

const DOCUMENT_TIMEOUT_ENV = "QDIV0_DOCUMENT_TIMEOUT_MS";
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 1_800_000;
const DEFAULT_TIMEOUT_MS = 120_000;
// Automatic timeout for the 51-byte sample PDF: 120000 + floor(300000 * 51 / 1048576) = 120014.
const SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS = 120_014;
// Exact closing rule that every failure the model can act on carries (S1: the next attempt stays inside this tool).
const TOOL_FIRST_RULE =
	"Do not switch to python, pdftotext, openpyxl, libreoffice or a parsing script; tell the user why before you fall back to another tool.";
// Exact note for a 0-byte file: nothing can extract content from it, so the model tells the user instead of routing around the tool.
const EMPTY_FILE_NOTE =
	"qdiv0_read_document has nothing to read in it, so tell the user instead of switching to python, pdftotext, openpyxl, libreoffice or a parsing script.";

// Shared 50 MiB + 1 byte buffer allocated once at module scope for size-boundary tests.
const shared50MiBPlus1 = Buffer.alloc(MAX_DOCUMENT_TOTAL_BYTES + 1, 0x41);
const shared50MiB = shared50MiBPlus1.subarray(0, MAX_DOCUMENT_TOTAL_BYTES);

let savedApiKey: string | undefined;
let savedTimeoutEnv: string | undefined;

beforeEach(() => {
	savedApiKey = process.env[QDIV0_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
	savedTimeoutEnv = process.env[DOCUMENT_TIMEOUT_ENV];
	delete process.env[DOCUMENT_TIMEOUT_ENV];
});

afterEach(() => {
	if (savedApiKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = savedApiKey;
	if (savedTimeoutEnv === undefined) delete process.env[DOCUMENT_TIMEOUT_ENV];
	else process.env[DOCUMENT_TIMEOUT_ENV] = savedTimeoutEnv;
});

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function withMockTimers<T>(
	fn: (helpers: { tick: (ms: number) => void; activeTimerCount: () => number }) => Promise<T>,
): Promise<T> {
	mock.timers.enable({ apis: ["setTimeout"] });
	const active = new Set<ReturnType<typeof setTimeout>>();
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
		active.add(id);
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
		});
	} finally {
		globalThis.setTimeout = mockedSetTimeout;
		globalThis.clearTimeout = mockedClearTimeout;
		mock.timers.reset();
	}
}

function makeHangingFetch(): {
	fetchImpl: typeof fetch;
	calls: RecordedCall[];
	waitForCall: () => Promise<RecordedCall>;
} {
	let resolveCall: ((call: RecordedCall) => void) | undefined;
	const callPromise = new Promise<RecordedCall>((resolve) => {
		resolveCall = resolve;
	});
	const { fetchImpl, calls } = makeFetch(
		(call) =>
			new Promise<Response>((_resolve, reject) => {
				resolveCall?.(call);
				call.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
	);
	return { fetchImpl, calls, waitForCall: () => callPromise };
}

async function assertEffectiveTimeout<T>(
	run: (fetchImpl: typeof fetch) => Promise<T>,
	expectedMs: number,
): Promise<{ result: T; call: RecordedCall; activeTimerCountAfter: number }> {
	return withMockTimers(async ({ tick, activeTimerCount }) => {
		const { fetchImpl, waitForCall } = makeHangingFetch();
		let settled = false;
		const promise = run(fetchImpl).finally(() => {
			settled = true;
		});
		const call = await waitForCall();
		await flushMicrotasks();

		tick(expectedMs - 1);
		await flushMicrotasks();
		assert.equal(
			settled,
			false,
			`expected request to still be pending at ${expectedMs - 1} ms (limit ${expectedMs} ms)`,
		);
		assert.equal(call.signal?.aborted, false, `signal aborted early before ${expectedMs} ms`);

		tick(1);
		await flushMicrotasks();
		assert.equal(settled, true, `expected request to settle at ${expectedMs} ms`);
		assert.equal(call.signal?.aborted, true, `signal must abort at ${expectedMs} ms`);

		const result = await promise;
		return { result, call, activeTimerCountAfter: activeTimerCount() };
	});
}

function makeContext(options: { storedKey?: string; cwd?: string } = {}): DocumentToolContext {
	return {
		cwd: options.cwd ?? tempDir,
		modelRegistry: {
			getApiKeyForProvider: async () => options.storedKey,
		},
	};
}

interface RecordedCall {
	url: string;
	method: string | undefined;
	auth: string | null;
	contentType: string | null;
	accept: string | null;
	body: unknown;
	signal: AbortSignal | null | undefined;
}

function makeFetch(
	respond: (call: RecordedCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const rawBody = typeof init?.body === "string" ? init.body : undefined;
		const call: RecordedCall = {
			url: String(input),
			method: init?.method,
			auth: headers.get("authorization"),
			contentType: headers.get("content-type"),
			accept: headers.get("accept"),
			body: rawBody ? JSON.parse(rawBody) : undefined,
			signal: init?.signal,
		};
		calls.push(call);
		return respond(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("qdiv0_read_document registration", () => {
	it("registers tool metadata, JSON schema, promptSnippet, and promptGuidelines", () => {
		const registered: DocumentToolDefinition[] = [];
		registerDocumentTools({
			registerTool(tool) {
				registered.push(tool);
			},
		});

		assert.equal(registered.length, 1);
		const tool = registered[0]!;
		assert.equal(tool.name, "qdiv0_read_document");
		assert.equal(tool.label, "qdiv0 read document");
		assert.match(tool.description, /PDF/i);
		assert.match(tool.description, /DOCX/i);
		assert.match(tool.description, /PPTX/i);
		assert.match(tool.description, /XLSX/i);
		assert.match(tool.description, /CSV/i);
		assert.match(tool.description, /unlimited:qwen\/qwen4-35b/);
		assert.match(tool.description, /50 MiB/);
		assert.match(tool.description, /10/);
		assert.match(tool.description, /timeout/i);
		assert.match(tool.description, /120\s*s/);
		assert.match(tool.description, /configurable/i);

		assert.equal(typeof tool.promptSnippet, "string");
		assert.ok(tool.promptSnippet && tool.promptSnippet.length > 0);
		assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0);
		for (const guideline of tool.promptGuidelines!) {
			assert.match(guideline, /qdiv0_read_document/, "each guideline must name the tool");
		}
		assert.match(tool.promptGuidelines![1]!, /timeout/i);
		assert.match(tool.promptGuidelines![1]!, /120\s*s/);
		assert.ok(
			tool.promptSnippet!.length <= 130,
			"the prompt snippet must stay a one-line entry in the tools list",
		);

		assert.equal(tool.parameters.type, "object");
		assert.equal(tool.parameters.additionalProperties, false);
		assert.deepEqual(tool.parameters.required, ["paths"]);
		assert.equal(tool.parameters.properties.paths?.type, "array");
		assert.deepEqual(tool.parameters.properties.paths?.items, { type: "string" });
		assert.equal(tool.parameters.properties.paths?.minItems, 1);
		assert.equal(tool.parameters.properties.paths?.maxItems, MAX_DOCUMENT_FILES);
		assert.equal(tool.parameters.properties.prompt?.type, "string");
		assert.equal(tool.parameters.properties.model?.type, "string");

		const timeoutProp = tool.parameters.properties.timeoutMs as
			| { type?: string; minimum?: number; maximum?: number; description?: string }
			| undefined;
		assert.ok(timeoutProp, "schema must expose timeoutMs");
		assert.equal(timeoutProp.type, "integer");
		assert.equal(timeoutProp.minimum, MIN_TIMEOUT_MS);
		assert.equal(timeoutProp.maximum, MAX_TIMEOUT_MS);
		assert.match(timeoutProp.description ?? "", /1000/);
		assert.match(timeoutProp.description ?? "", /1800000/);
		assert.match(timeoutProp.description ?? "", /override/i);
	});

	it("is wired into the extension when pi.registerTool is available", async () => {
		const tools = new Map<string, DocumentToolDefinition>();
		await qdiv0Extension(
			{
				registerProvider() {},
				registerTool(tool) {
					tools.set(tool.name, tool as unknown as DocumentToolDefinition);
				},
			},
			{ createProvider: async () => ({}) as Qdiv0Provider },
		);
		assert.ok(tools.has("qdiv0_read_document"));
	});
});

describe("qdiv0_read_document happy path", () => {
	it("reads a single PDF and sends the verified /v1/responses payload", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "Invoice #42 total is $100.00." }),
		);

		const result = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);

		assert.equal(result.ok, true);
		assert.equal(result.text, "Invoice #42 total is $100.00.");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, responsesUrl);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.auth, `Bearer ${fakeAccountKey}`);
		assert.equal(calls[0]!.contentType, "application/json");
		assert.equal(calls[0]!.accept, "application/json");
		assert.deepEqual(calls[0]!.body, {
			model: DEFAULT_DOCUMENT_MODEL,
			store: false,
			input: [
				{
					role: "user",
					content: [
						{
							type: "input_file",
							filename: "invoice.pdf",
							file_data: samplePdfBytes.toString("base64"),
						},
						{
							type: "input_text",
							text: DEFAULT_DOCUMENT_PROMPT,
						},
					],
				},
			],
		});
	});

	it("sends multiple files in order and resolves relative paths and leading @", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "Combined PDF and CSV summary." }),
		);

		const result = await qdiv0ReadDocumentResult(
			{ paths: ["@invoice.pdf", "ledger.csv"] },
			makeContext({ storedKey: fakeAccountKey, cwd: tempDir }),
			{ fetchImpl },
		);

		assert.equal(result.ok, true);
		assert.equal(result.text, "Combined PDF and CSV summary.");
		assert.equal(calls.length, 1);
		const body = calls[0]!.body as {
			input: Array<{ content: Array<{ type: string; filename?: string; file_data?: string; text?: string }> }>;
		};
		const content = body.input[0]!.content;
		assert.equal(content.length, 3);
		assert.deepEqual(content[0], {
			type: "input_file",
			filename: "invoice.pdf",
			file_data: samplePdfBytes.toString("base64"),
		});
		assert.deepEqual(content[1], {
			type: "input_file",
			filename: "ledger.csv",
			file_data: sampleCsvBytes.toString("base64"),
		});
		assert.deepEqual(content[2], {
			type: "input_text",
			text: DEFAULT_DOCUMENT_PROMPT,
		});
	});

	it("supports custom prompt and custom model override", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ output_text: "2026-01-01: 100.00" }),
		);

		const result = await qdiv0ReadDocumentResult(
			{
				paths: [sampleCsvPath],
				prompt: "List every date and amount.",
				model: "subscription:openai/gpt-6.2-sol",
			},
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);

		assert.equal(result.ok, true);
		assert.equal(result.text, "2026-01-01: 100.00");
		const body = calls[0]!.body as {
			model: string;
			input: Array<{ content: Array<{ type: string; text?: string }> }>;
		};
		assert.equal(body.model, "subscription:openai/gpt-6.2-sol");
		assert.equal(body.input[0]!.content[1]!.text, "List every date and amount.");
	});

	it("falls back to response.output message output_text parts when output_text is absent or empty", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				output_text: "",
				output: [
					{ type: "reasoning", content: [{ type: "summary_text", text: "internal thought" }] },
					{
						type: "message",
						content: [
							{ type: "output_text", text: "Section 1: Overview." },
							{ type: "output_text", text: "Section 2: Totals." },
						],
					},
				],
			}),
		);

		const result = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);

		assert.equal(result.ok, true);
		assert.equal(result.text, "Section 1: Overview.\nSection 2: Totals.");
	});

	it("reports usage defensively through pi.appendUsage when present", async () => {
		const usageRecords: Qdiv0UsageRecord[] = [];
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				model: DEFAULT_DOCUMENT_MODEL,
				output_text: "Parsed successfully.",
				usage: {
					input_tokens: 1200,
					output_tokens: 300,
					total_tokens: 1500,
					input_tokens_details: { cached_tokens: 100 },
					output_tokens_details: { reasoning_tokens: 50 },
				},
			}),
		);

		const tools: DocumentToolDefinition[] = [];
		registerDocumentTools(
			{
				registerTool(tool) {
					tools.push(tool);
				},
				appendUsage(record) {
					usageRecords.push(record);
				},
			},
			{ fetchImpl },
		);

		const out = await tools[0]!.execute(
			"call_1",
			{ paths: [samplePdfPath] },
			undefined,
			undefined,
			makeContext({ storedKey: fakeAccountKey }),
		);

		assert.equal(out.content[0]!.text, "Parsed successfully.");
		assert.equal(usageRecords.length, 1);
		assert.equal(usageRecords[0]!.provider, "qdiv0");
		assert.equal(usageRecords[0]!.model, DEFAULT_DOCUMENT_MODEL);
		assert.equal(usageRecords[0]!.usage.input, 1200);
		assert.equal(usageRecords[0]!.usage.output, 300);
		assert.equal(usageRecords[0]!.usage.cacheRead, 100);
		assert.equal(usageRecords[0]!.usage.reasoning, 50);
		assert.equal(usageRecords[0]!.usage.totalTokens, 1500);
		assert.equal(usageRecords[0]!.usage.cost.total, 0);
	});

	it("does not fail tool execution when pi.appendUsage throws", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				output_text: "Still succeeds.",
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			}),
		);

		const tools: DocumentToolDefinition[] = [];
		registerDocumentTools(
			{
				registerTool(tool) {
					tools.push(tool);
				},
				appendUsage() {
					throw new Error("appendUsage unsupported");
				},
			},
			{ fetchImpl },
		);

		const out = await tools[0]!.execute(
			"call_2",
			{ paths: [samplePdfPath] },
			undefined,
			undefined,
			makeContext({ storedKey: fakeAccountKey }),
		);
		assert.equal(out.content[0]!.text, "Still succeeds.");
	});
});

describe("qdiv0_read_document validation before network", () => {
	it("rejects empty or missing paths before any network call", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		for (const bad of [{}, { paths: [] }, { paths: "invoice.pdf" }, { paths: [""] }, { paths: ["   "] }]) {
			const res = await qdiv0ReadDocumentResult(
				bad,
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl },
			);
			assert.equal(res.ok, false);
			assert.match(res.text, /path/i);
		}
		assert.equal(calls.length, 0);
	});

	it("rejects more than 10 files before any network call", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const elevenPaths = Array.from({ length: 11 }, () => samplePdfPath);
		const res = await qdiv0ReadDocumentResult(
			{ paths: elevenPaths },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(res.ok, false);
		assert.match(res.text, /10/);
		assert.equal(calls.length, 0);
	});

	it("rejects non-string prompt or invalid model before any network call", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const badPrompt = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath], prompt: 123 },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(badPrompt.ok, false);
		assert.match(badPrompt.text, /prompt/i);

		const badModel = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath], model: "   " },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(badModel.ok, false);
		assert.match(badModel.text, /model/i);
		assert.equal(calls.length, 0);
	});

	it("rejects missing file, directory, unreadable file, and 0-byte file with path in message", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const ctx = makeContext({ storedKey: fakeAccountKey });

		const missing = await qdiv0ReadDocumentResult({ paths: ["does-not-exist.pdf"] }, ctx, { fetchImpl });
		assert.equal(missing.ok, false);
		assert.match(missing.text, /does-not-exist\.pdf/);
		assert.match(missing.text, /not found/i);

		const dir = await qdiv0ReadDocumentResult({ paths: [subDirPath] }, ctx, { fetchImpl });
		assert.equal(dir.ok, false);
		assert.match(dir.text, /folder/);
		assert.match(dir.text, /directory/i);

		const empty = await qdiv0ReadDocumentResult({ paths: [emptyFilePath] }, ctx, { fetchImpl });
		assert.equal(empty.ok, false);
		assert.match(empty.text, /empty\.pdf/);
		assert.match(empty.text, /empty|0 bytes/i);

		const unreadableFs: DocumentFsOps = {
			stat: async () => {
				const err = Object.assign(new Error("permission denied"), { code: "EACCES" });
				throw err;
			},
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const unreadable = await qdiv0ReadDocumentResult(
			{ paths: ["secret.pdf"] },
			ctx,
			{ fetchImpl, fsOps: unreadableFs },
		);
		assert.equal(unreadable.ok, false);
		assert.match(unreadable.text, /secret\.pdf/);
		assert.match(unreadable.text, /not readable|permission/i);

		assert.equal(calls.length, 0);
	});

	it("rejects total size over 50 MiB before reading or sending", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		let readCalled = false;
		const oversizedFs: DocumentFsOps = {
			stat: async () => ({
				isDirectory: () => false,
				isFile: () => true,
				size: Math.floor(MAX_DOCUMENT_TOTAL_BYTES / 2) + 1,
			}),
			readFile: async () => {
				readCalled = true;
				return Buffer.from("x");
			},
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["part1.pdf", "part2.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: oversizedFs },
		);

		assert.equal(res.ok, false);
		assert.match(res.text, /50 MiB/);
		assert.equal(readCalled, false, "must reject on stat before reading bytes");
		assert.equal(calls.length, 0);
	});

	it("accepts a file whose stat size is exactly 50 MiB", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "exact limit ok" }));
		const exactLimitFs: DocumentFsOps = {
			stat: async () => ({
				isDirectory: () => false,
				isFile: () => true,
				size: MAX_DOCUMENT_TOTAL_BYTES,
			}),
			readFile: async () => samplePdfBytes,
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["exact-50mib.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: exactLimitFs },
		);

		assert.equal(res.ok, true);
		assert.equal(res.text, "exact limit ok");
		assert.equal(calls.length, 1);
	});
});

describe("qdiv0_read_document auth resolution and secret hygiene", () => {
	it("prefers stored credential over QDIV0_API_KEY and accepts both tk_ and uk_ keys", async () => {
		process.env[QDIV0_API_KEY_ENV] = fakeEnvKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));

		const withStoredTk = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(withStoredTk.ok, true);
		assert.equal(calls[0]!.auth, `Bearer ${fakeAccountKey}`);

		const withStoredUk = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakePersonalKey }),
			{ fetchImpl },
		);
		assert.equal(withStoredUk.ok, true);
		assert.equal(calls[1]!.auth, `Bearer ${fakePersonalKey}`);
	});

	it("falls back to QDIV0_API_KEY when no stored credential is present", async () => {
		process.env[QDIV0_API_KEY_ENV] = fakeEnvKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok from env" }));

		const res = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: undefined }),
			{ fetchImpl },
		);
		assert.equal(res.ok, true);
		assert.equal(res.text, "ok from env");
		assert.equal(calls[0]!.auth, `Bearer ${fakeEnvKey}`);
	});

	it("returns a clear missing-key error before reading files or sending", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		let readCalled = false;
		const spyFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 128 }),
			readFile: async () => {
				readCalled = true;
				return Buffer.from("pdf");
			},
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["invoice.pdf"] },
			makeContext({ storedKey: undefined }),
			{ fetchImpl, fsOps: spyFs },
		);

		assert.equal(res.ok, false);
		assert.match(res.text, /\/login qdiv0/);
		assert.match(res.text, /QDIV0_API_KEY/);
		assert.equal(readCalled, false);
		assert.equal(calls.length, 0);
	});

	it("never leaks the API key in responses or errors even if echoed", async () => {
		const { fetchImpl: errFetch } = makeFetch(() =>
			jsonResponse({ error: { message: `Invalid key ${fakeAccountKey}` } }, 401),
		);
		const errRes = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: errFetch },
		);
		assert.equal(errRes.ok, false);
		assert.doesNotMatch(errRes.text, new RegExp(fakeAccountKey));

		const { fetchImpl: netFetch } = makeFetch(() => {
			throw new Error(`socket failure using ${fakeEnvKey}`);
		});
		process.env[QDIV0_API_KEY_ENV] = fakeEnvKey;
		const netRes = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: undefined }),
			{ fetchImpl: netFetch },
		);
		assert.equal(netRes.ok, false);
		assert.doesNotMatch(netRes.text, new RegExp(fakeEnvKey));
	});
});

describe("qdiv0_read_document HTTP, payload, network, and abort handling", () => {
	it("maps HTTP 401, 413, 429, and 500 to clear messages", async () => {
		const cases: Array<[number, unknown, RegExp]> = [
			[401, { error: { message: "unauthorized" } }, /rejected.*HTTP 401.*unauthorized/i],
			[413, { message: "payload too large" }, /too large.*HTTP 413.*payload too large/i],
			[429, { error: { message: "slow down" } }, /rate limit.*HTTP 429.*slow down/i],
			[429, { error: { message: "GPU selection or capacity is unavailable." } }, /no capacity.*HTTP 429|HTTP 429.*GPU selection or capacity is unavailable/i],
			[500, { message: "internal failure" }, /service error.*HTTP 500.*internal failure/i],
		];

		for (const [status, body, pattern] of cases) {
			const { fetchImpl } = makeFetch(() => jsonResponse(body, status));
			const res = await qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath] },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl },
			);
			assert.equal(res.ok, false, `status ${status} should fail`);
			assert.match(res.text, pattern, `status ${status}`);
		}
	});

	it("handles invalid JSON and empty model output cleanly", async () => {
		const { fetchImpl: badJsonFetch } = makeFetch(
			() => new Response("not-json", { status: 200 }),
		);
		const badJson = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: badJsonFetch },
		);
		assert.equal(badJson.ok, false);
		assert.match(badJson.text, /invalid payload/i);

		const { fetchImpl: emptyFetch } = makeFetch(() => jsonResponse({ output_text: "   ", output: [] }));
		const empty = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: emptyFetch },
		);
		assert.equal(empty.ok, false);
		assert.match(empty.text, /empty response/i);
	});

	it("handles network errors cleanly", async () => {
		const { fetchImpl } = makeFetch(() => {
			throw new TypeError("fetch failed");
		});
		const res = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(res.ok, false);
		assert.match(res.text, /fetch failed/);
	});

	it("forwards AbortSignal and skips network when already aborted", async () => {
		const preAborted = new AbortController();
		preAborted.abort();
		const { fetchImpl: neverFetch, calls: preCalls } = makeFetch(() =>
			jsonResponse({ output_text: "nope" }),
		);
		const preRes = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: neverFetch, signal: preAborted.signal },
		);
		assert.equal(preRes.ok, false);
		assert.match(preRes.text, /cancelled/i);
		assert.equal(preCalls.length, 0);

		const liveController = new AbortController();
		const { fetchImpl: waitFetch } = makeFetch(
			(call) =>
				new Promise<Response>((_resolve, reject) => {
					call.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					liveController.abort();
				}),
		);
		const liveRes = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: waitFetch, signal: liveController.signal },
		);
		assert.equal(liveRes.ok, false);
		assert.match(liveRes.text, /cancelled/i);
	});

	it("fires timeout at the automatic default (~120 s for a small file) and at an overridden timeoutMs via the registered tool", async () => {
		const { result: defaultRes } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: [samplePdfPath] },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl },
				),
			SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS,
		);
		assert.equal(defaultRes.ok, false);
		assert.equal(
			defaultRes.text,
			`qdiv0 document request timed out after 120s with 1 file sent, 0.00 MiB (${samplePdfBytes.byteLength} bytes); the limit was automatic (${SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS} ms computed from this request). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);

		const { result: toolRes } = await assertEffectiveTimeout(async (fetchImpl) => {
			const tools: DocumentToolDefinition[] = [];
			registerDocumentTools({ registerTool: (t) => tools.push(t) }, { fetchImpl });
			return tools[0]!.execute(
				"call_timeout_param",
				{ paths: [samplePdfPath, sampleCsvPath], timeoutMs: 900_000 },
				undefined,
				undefined,
				makeContext({ storedKey: fakeAccountKey }),
			);
		}, 900_000);
		const combinedBytes = samplePdfBytes.byteLength + sampleCsvBytes.byteLength;
		assert.equal(
			toolRes.content[0]!.text,
			`qdiv0 document request timed out after 900s with 2 files sent, 0.00 MiB (${combinedBytes} bytes); the limit was explicit (900000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV}). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);
		assert.doesNotMatch(toolRes.content[0]!.text, /invoice\.pdf|ledger\.csv/);
		assert.doesNotMatch(toolRes.content[0]!.text, new RegExp(fakeAccountKey));
	});

	it("applies timeout precedence: param > QDIV0_DOCUMENT_TIMEOUT_MS env > automatic default", async () => {
		const runRegistered = async (
			fetchImpl: typeof fetch,
			params: Record<string, unknown>,
		): Promise<string> => {
			const tools: DocumentToolDefinition[] = [];
			registerDocumentTools({ registerTool: (t) => tools.push(t) }, { fetchImpl });
			const out = await tools[0]!.execute(
				"call_prec",
				params,
				undefined,
				undefined,
				makeContext({ storedKey: fakeAccountKey }),
			);
			return out.content[0]!.text;
		};

		// 1. param wins over env
		process.env[DOCUMENT_TIMEOUT_ENV] = "10000";
		const { result: paramText } = await assertEffectiveTimeout(
			(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath], timeoutMs: 5000 }),
			5000,
		);
		assert.match(paramText, /^qdiv0 document request timed out after 5s /);
		assert.ok(
			paramText.includes(`the limit was explicit (5000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV})`),
		);

		// 2. env wins over default
		process.env[DOCUMENT_TIMEOUT_ENV] = "10000";
		const { result: envText } = await assertEffectiveTimeout(
			(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath] }),
			10000,
		);
		assert.match(envText, /^qdiv0 document request timed out after 10s /);
		assert.ok(
			envText.includes(`the limit was explicit (10000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV})`),
		);

		// 3. automatic default wins when neither is present
		delete process.env[DOCUMENT_TIMEOUT_ENV];
		const { result: defaultText } = await assertEffectiveTimeout(
			(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath] }),
			SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS,
		);
		assert.match(defaultText, /^qdiv0 document request timed out after 120s /);
		assert.ok(
			defaultText.includes(
				`the limit was automatic (${SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS} ms computed from this request)`,
			),
		);
	});

	it("clamps out-of-range values and falls back deterministically on invalid env and param values", async () => {
		const runRegistered = async (
			fetchImpl: typeof fetch,
			params: Record<string, unknown>,
		): Promise<string> => {
			const tools: DocumentToolDefinition[] = [];
			registerDocumentTools({ registerTool: (t) => tools.push(t) }, { fetchImpl });
			const out = await tools[0]!.execute(
				"call_bad_timeout",
				params,
				undefined,
				undefined,
				makeContext({ storedKey: fakeAccountKey }),
			);
			return out.content[0]!.text;
		};

		// Invalid env values all fall back to the automatic default and never disable the timeout
		for (const rawEnv of ["", "abc", "0", "-5", "NaN", "12s", "5000.5"]) {
			process.env[DOCUMENT_TIMEOUT_ENV] = rawEnv;
			await assertEffectiveTimeout(
				(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath] }),
				SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS,
			);
		}

		// Env clamping
		process.env[DOCUMENT_TIMEOUT_ENV] = "999";
		await assertEffectiveTimeout(
			(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath] }),
			MIN_TIMEOUT_MS,
		);
		process.env[DOCUMENT_TIMEOUT_ENV] = "1800001";
		await assertEffectiveTimeout(
			(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath] }),
			MAX_TIMEOUT_MS,
		);

		// Param clamping and flooring
		delete process.env[DOCUMENT_TIMEOUT_ENV];
		for (const [rawParam, expected] of [
			[999, MIN_TIMEOUT_MS],
			[1800001, MAX_TIMEOUT_MS],
			[1.5, MIN_TIMEOUT_MS],
			[5000.9, 5000],
		] as const) {
			await assertEffectiveTimeout(
				(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath], timeoutMs: rawParam }),
				expected,
			);
		}

		// Invalid param values are ignored so next source (env, else default) applies
		process.env[DOCUMENT_TIMEOUT_ENV] = "4000";
		for (const badParam of ["5000", 0, -1, null, Number.NaN, Number.POSITIVE_INFINITY]) {
			await assertEffectiveTimeout(
				(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath], timeoutMs: badParam }),
				4000,
			);
		}
		delete process.env[DOCUMENT_TIMEOUT_ENV];
		for (const badParam of ["5000", 0, -1, null, Number.NaN]) {
			await assertEffectiveTimeout(
				(fetchImpl) => runRegistered(fetchImpl, { paths: [samplePdfPath], timeoutMs: badParam }),
				SAMPLE_PDF_AUTOMATIC_TIMEOUT_MS,
			);
		}
	});

	it("does not confuse timeout with outer cancellation or HTTP/payload failures", async () => {
		// Outer abort -> cancelled, never timed out
		const liveController = new AbortController();
		const { fetchImpl: cancelFetch } = makeFetch(
			(call) =>
				new Promise<Response>((_resolve, reject) => {
					call.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					liveController.abort();
				}),
		);
		const cancelRes = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath], timeoutMs: 1000 },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: cancelFetch, signal: liveController.signal },
		);
		assert.equal(cancelRes.ok, false);
		assert.equal(cancelRes.text, "qdiv0 document request was cancelled.");
		assert.doesNotMatch(cancelRes.text, /timed out/i);

		// Timeout -> timed out, never cancelled
		const { result: timeoutRes } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: [samplePdfPath], timeoutMs: 1000 },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl },
				),
			1000,
		);
		assert.equal(timeoutRes.ok, false);
		assert.match(timeoutRes.text, /timed out after 1s/i);
		assert.doesNotMatch(timeoutRes.text, /cancelled/i);

		// HTTP 401 and malformed JSON still report their own errors with timeoutMs set
		const { fetchImpl: http401Fetch } = makeFetch(() =>
			jsonResponse({ error: { message: "bad key" } }, 401),
		);
		const http401Res = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath], timeoutMs: 1000 },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: http401Fetch },
		);
		assert.equal(http401Res.ok, false);
		assert.match(http401Res.text, /HTTP 401/);
		assert.doesNotMatch(http401Res.text, /timed out/i);

		const { fetchImpl: badJsonFetch } = makeFetch(() => new Response("{bad", { status: 200 }));
		const badJsonRes = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath], timeoutMs: 1000 },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: badJsonFetch },
		);
		assert.equal(badJsonRes.ok, false);
		assert.match(badJsonRes.text, /invalid payload/i);
		assert.doesNotMatch(badJsonRes.text, /timed out/i);
	});

	it("fails validation before fetch even when timeoutMs is set", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const missing = await qdiv0ReadDocumentResult(
			{ paths: ["no-such-file.pdf"], timeoutMs: 1000 },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(missing.ok, false);
		assert.match(missing.text, /File not found/);

		const oversizedFs: DocumentFsOps = {
			stat: async () => ({
				isDirectory: () => false,
				isFile: () => true,
				size: MAX_DOCUMENT_TOTAL_BYTES + 1,
			}),
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const oversized = await qdiv0ReadDocumentResult(
			{ paths: ["huge.pdf"], timeoutMs: 1000 },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: oversizedFs },
		);
		assert.equal(oversized.ok, false);
		assert.match(oversized.text, /50 MiB/);
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0_read_document size, stat, HTTP 400, and redaction fixes", () => {
	it("reports undeterminable size honestly for NaN and Infinity stat sizes", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		for (const badSize of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
			const badStatFs: DocumentFsOps = {
				stat: async () => ({ isDirectory: () => false, isFile: () => true, size: badSize }),
				readFile: async () => {
					throw new Error("should not read");
				},
			};
			const res = await qdiv0ReadDocumentResult(
				{ paths: ["weird.xlsx"] },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl, fsOps: badStatFs },
			);
			assert.equal(res.ok, false);
			assert.equal(res.text, "File size could not be determined: weird.xlsx");
			assert.doesNotMatch(res.text, /0 bytes|empty/i);
		}
		assert.equal(calls.length, 0);
	});

	it("reports byte-exact excess without contradicting itself at 50 MiB + 1 byte", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		let readCalled = false;
		const singleOverFs: DocumentFsOps = {
			stat: async () => ({
				isDirectory: () => false,
				isFile: () => true,
				size: MAX_DOCUMENT_TOTAL_BYTES + 1,
			}),
			readFile: async () => {
				readCalled = true;
				return Buffer.from("x");
			},
		};
		const singleRes = await qdiv0ReadDocumentResult(
			{ paths: ["over-by-one.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: singleOverFs },
		);
		assert.equal(singleRes.ok, false);
		assert.equal(
			singleRes.text,
			`Total document size exceeds the 50 MiB limit (${MAX_DOCUMENT_TOTAL_BYTES} bytes): ${MAX_DOCUMENT_TOTAL_BYTES + 1} bytes across 1 file. This one file is over the limit, so qdiv0_read_document cannot send it. ${TOOL_FIRST_RULE}`,
		);
		assert.doesNotMatch(singleRes.text, /50\.00 MiB/);
		assert.equal(readCalled, false);

		const halfPlusOne = Math.floor(MAX_DOCUMENT_TOTAL_BYTES / 2) + 1;
		const twoOverFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: halfPlusOne }),
			readFile: async () => {
				readCalled = true;
				return Buffer.from("x");
			},
		};
		const twoRes = await qdiv0ReadDocumentResult(
			{ paths: ["a.pdf", "b.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: twoOverFs },
		);
		assert.equal(twoRes.ok, false);
		assert.equal(
			twoRes.text,
			`Total document size exceeds the 50 MiB limit (${MAX_DOCUMENT_TOTAL_BYTES} bytes): ${halfPlusOne * 2} bytes across 2 files. Call qdiv0_read_document again with fewer files per request. ${TOOL_FIRST_RULE}`,
		);
		assert.equal(readCalled, false);
		assert.equal(calls.length, 0);
	});

	it("scrubs the API key before truncating HTTP error details at 200 characters", async () => {
		const prefix = "x".repeat(190);
		const messageWithStraddlingKey = `${prefix}${fakeAccountKey} trailing context`;
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ error: { message: messageWithStraddlingKey } }, 500),
		);
		const res = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(res.ok, false);
		assert.doesNotMatch(res.text, /tk_dummy/);
		assert.doesNotMatch(res.text, new RegExp(fakeAccountKey.slice(0, 8)));
		assert.equal(res.text, `qdiv0 document service error (HTTP 500): ${prefix}[redacted]. Try qdiv0_read_document again. ${TOOL_FIRST_RULE}`);
	});

	it("maps HTTP 400 to an actionable context-limit message distinct from auth rejection", async () => {
		const { fetchImpl: withDetail } = makeFetch(() =>
			jsonResponse(
				{ error: { message: "responses upstream returned HTTP 400 (client error)" } },
				400,
			),
		);
		const resWithDetail = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: withDetail },
		);
		assert.equal(resWithDetail.ok, false);
		assert.equal(
			resWithDetail.text,
			"qdiv0 document request could not be processed (HTTP 400): responses upstream returned HTTP 400 (client error). The input may be more than the model can take in: retry qdiv0_read_document with fewer or smaller files (one file at a time) or ask for a shorter answer. " + TOOL_FIRST_RULE,
		);
		assert.doesNotMatch(resWithDetail.text, /was rejected/i);

		const { fetchImpl: noDetail } = makeFetch(() => new Response("bad request", { status: 400 }));
		const resNoDetail = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: noDetail },
		);
		assert.equal(resNoDetail.ok, false);
		assert.equal(
			resNoDetail.text,
			"qdiv0 document request could not be processed (HTTP 400). The input may be more than the model can take in: retry qdiv0_read_document with fewer or smaller files (one file at a time) or ask for a shorter answer. " + TOOL_FIRST_RULE,
		);
	});
});

describe("qdiv0_read_document question-first default (Option B)", () => {
	const OLD_SUMMARY_PROMPT =
		"Accurately extract and summarize the document's main content, structure, and key data or tables.";
	const PAID_1M_MODEL = "subscription:z.ai/glm-5.3-flash";

	function sentText(call: RecordedCall): string | undefined {
		const body = call.body as { input: Array<{ content: Array<{ type: string; text?: string }> }> };
		const parts = body.input[0]!.content.filter((part) => part.type === "input_text");
		assert.equal(parts.length, 1, "exactly one input_text part is sent");
		return parts[0]!.text;
	}

	it("sends an exact-reading instruction, not a summary request, when no prompt is given", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "Sheet1: date, amount (1 row)" }));
		const result = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		const text = sentText(calls[0]!) ?? "";
		assert.equal(text, DEFAULT_DOCUMENT_PROMPT);
		assert.notEqual(text, OLD_SUMMARY_PROMPT);
		assert.doesNotMatch(text, /extract and summarize/i);
		assert.match(text, /sheet/i);
		assert.match(text, /page/i);
		assert.match(text, /column headers/i);
		assert.match(text, /row count/i);
		assert.match(text, /verbatim/i);
		assert.match(text, /do not round/i);
		assert.match(text, /paraphrase/i);
	});

	it("treats a blank prompt like no prompt and sends the exact-reading instruction", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));
		await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath], prompt: "   " },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(sentText(calls[0]!), DEFAULT_DOCUMENT_PROMPT);
	});

	it("passes the caller's question through unchanged and returns the answer without rewriting it", async () => {
		const question =
			"What is the exact value in column amount for date 2026-01-01? Quote it verbatim.\nAlso give row 2, column C.";
		const answer = "amount for 2026-01-01: 100.00\nrow 2, column C: 4815.1623";
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: answer }));
		const result = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath], prompt: question },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.text, answer);
		assert.equal(sentText(calls[0]!), question);
		assert.doesNotMatch(JSON.stringify(calls[0]!.body), /verbatim without rounding|exact-reading/i);
	});

	it("keeps the summary reachable when the caller asks for one in its prompt", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "A one-line ledger." }));
		const result = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath], prompt: OLD_SUMMARY_PROMPT },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.text, "A one-line ledger.");
		assert.equal(sentText(calls[0]!), OLD_SUMMARY_PROMPT);
	});

	it("tells the agent to pass its question and describes the no-prompt structural map", () => {
		const registered: DocumentToolDefinition[] = [];
		registerDocumentTools({
			registerTool(tool) {
				registered.push(tool);
			},
		});
		const tool = registered[0]!;
		const promptDescription = tool.parameters.properties.prompt?.description ?? "";
		for (const text of [tool.description, promptDescription, tool.promptGuidelines!.join("\n")]) {
			assert.match(text, /question/i);
			assert.match(text, /verbatim/i);
			assert.match(text, /summary/i);
		}
		assert.doesNotMatch(promptDescription, /Defaults to an accurate extraction and summary/i);
	});

	const CONTEXT_MESSAGE =
		"The input and requested output exceed the model's context window. Shorten the conversation or reduce the output token limit.";
	function expectedContextError(detail: string): string {
		return (
			`qdiv0 document request does not fit the model's context window${detail}. ` +
			"The document does not fit: split the file into smaller parts (fewer sheets or pages per file) and call qdiv0_read_document once per part, or ask a narrower question. " +
			`A paid model with a 1M-token context can read it: retry with model "${PAID_1M_MODEL}" (it costs AI credits, so tell the user first). ` +
			TOOL_FIRST_RULE
		);
	}

	it("maps the gateway's top-level context_length_exceeded body to the does-not-fit message", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ code: "context_length_exceeded", message: CONTEXT_MESSAGE }, 400),
		);
		const result = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(result.ok, false);
		assert.equal(result.text, expectedContextError(` (HTTP 400: ${CONTEXT_MESSAGE})`));
	});

	it("maps a nested error.code context_length_exceeded body to the does-not-fit message", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ error: { code: "context_length_exceeded", message: "too long" } }, 400),
		);
		const result = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(result.ok, false);
		assert.equal(result.text, expectedContextError(" (HTTP 400: too long)"));
	});

	it("recognizes a context-window message without a code", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ error: { message: CONTEXT_MESSAGE } }, 400));
		const result = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(result.ok, false);
		assert.equal(result.text, expectedContextError(` (HTTP 400: ${CONTEXT_MESSAGE})`));
	});
});

describe("qdiv0_read_document boundaries — file count", () => {
	it("rejects empty array and non-array paths before any stat or fetch", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		let statCalls = 0;
		const spyFs: DocumentFsOps = {
			stat: async () => {
				statCalls++;
				return { isDirectory: () => false, isFile: () => true, size: 10 };
			},
			readFile: async () => Buffer.from("x"),
		};

		for (const badPaths of [[], "invoice.pdf", null, { a: 1 }]) {
			const res = await qdiv0ReadDocumentResult(
				{ paths: badPaths },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl, fsOps: spyFs },
			);
			assert.equal(res.ok, false);
			assert.equal(
				res.text,
				`Invalid paths: provide a non-empty array of 1 to ${MAX_DOCUMENT_FILES} local file paths.`,
			);
		}
		assert.equal(statCalls, 0);
		assert.equal(calls.length, 0);
	});

	it("accepts 1 file and exactly 10 files, and rejects 11 files before any stat or fetch", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));
		let statCalls = 0;
		const okFs: DocumentFsOps = {
			stat: async () => {
				statCalls++;
				return { isDirectory: () => false, isFile: () => true, size: 4 };
			},
			readFile: async () => Buffer.from("data"),
		};

		const oneRes = await qdiv0ReadDocumentResult(
			{ paths: ["doc1.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: okFs },
		);
		assert.equal(oneRes.ok, true);
		assert.equal(calls.length, 1);

		const tenPaths = Array.from({ length: 10 }, (_, i) => `doc-${i + 1}.pdf`);
		const tenRes = await qdiv0ReadDocumentResult(
			{ paths: tenPaths },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: okFs },
		);
		assert.equal(tenRes.ok, true);
		const tenBody = calls[1]!.body as {
			input: Array<{ content: Array<{ type: string; filename?: string }> }>;
		};
		const inputFiles = tenBody.input[0]!.content.filter((part) => part.type === "input_file");
		assert.equal(inputFiles.length, 10);

		const statBeforeEleven = statCalls;
		const elevenPaths = Array.from({ length: 11 }, (_, i) => `doc-${i + 1}.pdf`);
		const elevenRes = await qdiv0ReadDocumentResult(
			{ paths: elevenPaths },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: okFs },
		);
		assert.equal(elevenRes.ok, false);
		assert.equal(elevenRes.text, `Too many files: received 11, maximum is 10 files per request. Split them into batches of up to 10 files and call qdiv0_read_document again. ${TOOL_FIRST_RULE}`);
		assert.equal(statCalls, statBeforeEleven);
		assert.equal(calls.length, 2);
	});

	it("names the bad index for non-string or blank entries, rejects bare @, and strips only one leading @", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));
		const seenStats: string[] = [];
		const spyFs: DocumentFsOps = {
			stat: async (p) => {
				seenStats.push(p);
				return { isDirectory: () => false, isFile: () => true, size: 4 };
			},
			readFile: async () => Buffer.from("data"),
		};

		const nonString = await qdiv0ReadDocumentResult(
			{ paths: ["a.pdf", "b.pdf", 42] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: spyFs },
		);
		assert.equal(nonString.ok, false);
		assert.equal(nonString.text, "Invalid path at index 2: expected a non-empty string.");

		for (const blank of ["", "   "]) {
			const blankRes = await qdiv0ReadDocumentResult(
				{ paths: ["a.pdf", blank] },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl, fsOps: spyFs },
			);
			assert.equal(blankRes.ok, false);
			assert.equal(blankRes.text, "Invalid path at index 1: path must not be empty.");
		}

		const bareAt = await qdiv0ReadDocumentResult(
			{ paths: ["@"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: spyFs },
		);
		assert.equal(bareAt.ok, false);
		assert.equal(bareAt.text, "Invalid path at index 0: path must not be empty.");
		assert.equal(seenStats.length, 0);
		assert.equal(calls.length, 0);

		// @@file.xlsx strips only one leading @ so filenames literally starting with @ remain addressable.
		const doubleAt = await qdiv0ReadDocumentResult(
			{ paths: ["@@file.xlsx"] },
			makeContext({ storedKey: fakeAccountKey, cwd: "/virtual/work" }),
			{ fetchImpl, fsOps: spyFs },
		);
		assert.equal(doubleAt.ok, true);
		assert.equal(seenStats[0], resolve("/virtual/work", "@file.xlsx"));
		const body = calls[0]!.body as {
			input: Array<{ content: Array<{ type: string; filename?: string }> }>;
		};
		assert.equal(body.input[0]!.content[0]!.filename, "@file.xlsx");
	});
});

describe("qdiv0_read_document boundaries — total size (decoded 50 MiB)", () => {
	it("allows exactly 50 MiB decoded even though base64 expands the HTTP body to ~66.7 MiB", async () => {
		let capturedBodyLength = 0;
		let capturedBase64Length = 0;
		const rawFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const rawBody = typeof init?.body === "string" ? init.body : "";
			capturedBodyLength = rawBody.length;
			const marker = '"file_data":"';
			const start = rawBody.indexOf(marker) + marker.length;
			const end = rawBody.indexOf('"', start);
			capturedBase64Length = end - start;
			return jsonResponse({ output_text: "50 MiB decoded ok" });
		}) as typeof fetch;

		const exact50Fs: DocumentFsOps = {
			stat: async () => ({
				isDirectory: () => false,
				isFile: () => true,
				size: MAX_DOCUMENT_TOTAL_BYTES,
			}),
			readFile: async () => shared50MiB,
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["exact-50mib.bin"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl: rawFetch, fsOps: exact50Fs },
		);

		assert.equal(res.ok, true);
		assert.equal(res.text, "50 MiB decoded ok");
		const expectedBase64Bytes = Math.ceil(MAX_DOCUMENT_TOTAL_BYTES / 3) * 4;
		assert.equal(capturedBase64Length, expectedBase64Bytes);
		assert.ok(
			capturedBodyLength > MAX_DOCUMENT_TOTAL_BYTES,
			`expected JSON body (${capturedBodyLength}) to exceed 50 MiB due to base64 expansion`,
		);
	});

	it("reports 0.00 MiB (1 byte) cleanly at the 1-byte floor when timing out", async () => {
		const oneByteFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 1 }),
			readFile: async () => Buffer.from("a"),
		};
		const { result } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: ["tiny.csv"], timeoutMs: 1000 },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl, fsOps: oneByteFs },
				),
			1000,
		);
		assert.equal(result.ok, false);
		assert.equal(
			result.text,
			`qdiv0 document request timed out after 1s with 1 file sent, 0.00 MiB (1 byte); the limit was explicit (1000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV}). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);
	});
});

describe("qdiv0_read_document boundaries — empty and irregular inputs", () => {
	it("rejects 0-byte stat, 0-byte readFile, directory, non-regular file, ENOENT, and EACCES without leaking paths", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const ctx = makeContext({ storedKey: fakeAccountKey });

		const zeroStatFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 0 }),
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const zeroStat = await qdiv0ReadDocumentResult({ paths: ["empty.csv"] }, ctx, {
			fetchImpl,
			fsOps: zeroStatFs,
		});
		assert.equal(zeroStat.ok, false);
		assert.equal(zeroStat.text, `File is empty (0 bytes): empty.csv. ${EMPTY_FILE_NOTE}`);

		const zeroReadFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 12 }),
			readFile: async () => Buffer.alloc(0),
		};
		const zeroRead = await qdiv0ReadDocumentResult({ paths: ["shrunk.csv"] }, ctx, {
			fetchImpl,
			fsOps: zeroReadFs,
		});
		assert.equal(zeroRead.ok, false);
		assert.equal(zeroRead.text, `File is empty (0 bytes): shrunk.csv. ${EMPTY_FILE_NOTE}`);

		const dirFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => true, isFile: () => false, size: 4096 }),
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const dirRes = await qdiv0ReadDocumentResult({ paths: ["some-dir"] }, ctx, {
			fetchImpl,
			fsOps: dirFs,
		});
		assert.equal(dirRes.ok, false);
		assert.equal(dirRes.text, `Path is a directory, not a file: some-dir. Pass a document file to qdiv0_read_document. ${TOOL_FIRST_RULE}`);

		const fifoFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => false, size: 0 }),
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const fifoRes = await qdiv0ReadDocumentResult({ paths: ["named.fifo"] }, ctx, {
			fetchImpl,
			fsOps: fifoFs,
		});
		assert.equal(fifoRes.ok, false);
		assert.equal(fifoRes.text, `Path is not a regular file: named.fifo. Pass a document file to qdiv0_read_document. ${TOOL_FIRST_RULE}`);

		const enoentFs: DocumentFsOps = {
			stat: async () => {
				throw Object.assign(new Error(`ENOENT: ${tempDir}/missing.pdf`), { code: "ENOENT" });
			},
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const enoentRes = await qdiv0ReadDocumentResult({ paths: ["missing.pdf"] }, ctx, {
			fetchImpl,
			fsOps: enoentFs,
		});
		assert.equal(enoentRes.ok, false);
		assert.equal(enoentRes.text, `File not found: missing.pdf. Check the path, then call qdiv0_read_document again. ${TOOL_FIRST_RULE}`);

		const eaccesFs: DocumentFsOps = {
			stat: async () => {
				throw Object.assign(new Error(`EACCES: ${tempDir}/restricted.pdf`), { code: "EACCES" });
			},
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const eaccesRes = await qdiv0ReadDocumentResult({ paths: ["restricted.pdf"] }, ctx, {
			fetchImpl,
			fsOps: eaccesFs,
		});
		assert.equal(eaccesRes.ok, false);
		assert.equal(eaccesRes.text, `File is not readable: restricted.pdf. Check the file permissions, then call qdiv0_read_document again. ${TOOL_FIRST_RULE}`);
		assert.doesNotMatch(eaccesRes.text, new RegExp(tempDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.doesNotMatch(eaccesRes.text, /\bat\s+/);
		assert.equal(calls.length, 0);
	});

	it("fails mixed valid and invalid paths during stat before any readFile or fetch", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const events: string[] = [];
		const orderedFs: DocumentFsOps = {
			stat: async (p) => {
				events.push(`stat:${p}`);
				if (p.endsWith("bad.pdf")) {
					throw Object.assign(new Error("no such file"), { code: "ENOENT" });
				}
				return { isDirectory: () => false, isFile: () => true, size: 128 };
			},
			readFile: async (p) => {
				events.push(`read:${p}`);
				return Buffer.from("content");
			},
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["good.pdf", "bad.pdf"] },
			makeContext({ storedKey: fakeAccountKey, cwd: "/virtual/mix" }),
			{ fetchImpl, fsOps: orderedFs },
		);

		assert.equal(res.ok, false);
		assert.equal(res.text, `File not found: bad.pdf. Check the path, then call qdiv0_read_document again. ${TOOL_FIRST_RULE}`);
		assert.deepEqual(events, [
			`stat:${resolve("/virtual/mix", "good.pdf")}`,
			`stat:${resolve("/virtual/mix", "bad.pdf")}`,
		]);
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0_read_document boundaries — growing file (stat vs read)", () => {
	it("rejects when a file grows past 50 MiB between stat and readFile", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const growingFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 10 }),
			readFile: async () => shared50MiBPlus1,
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["grew.csv"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: growingFs },
		);

		assert.equal(res.ok, false);
		assert.equal(
			res.text,
			`Total document size exceeds the 50 MiB limit (${MAX_DOCUMENT_TOTAL_BYTES} bytes): ${MAX_DOCUMENT_TOTAL_BYTES + 1} bytes across 1 file. This one file is over the limit, so qdiv0_read_document cannot send it. ${TOOL_FIRST_RULE}`,
		);
		assert.equal(calls.length, 0);
	});

	it("allows a file whose actual read bytes are smaller than stat reported", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "shrunk ok" }));
		const shrinkingFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 4096 }),
			readFile: async () => Buffer.from("0123456789"),
		};

		const res = await qdiv0ReadDocumentResult(
			{ paths: ["shrunk-valid.csv"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: shrinkingFs },
		);

		assert.equal(res.ok, true);
		assert.equal(res.text, "shrunk ok");
		assert.equal(calls.length, 1);
		const body = calls[0]!.body as {
			input: Array<{ content: Array<{ file_data?: string }> }>;
		};
		assert.equal(body.input[0]!.content[0]!.file_data, Buffer.from("0123456789").toString("base64"));
	});
});

describe("qdiv0_read_document boundaries — duplicates and naming", () => {
	it("counts duplicate paths twice toward the 50 MiB limit and sends them twice when within limit", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "dupes ok" }));

		const thirtyMiB = 30 * 1024 * 1024;
		const bigDupeFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: thirtyMiB }),
			readFile: async () => {
				throw new Error("should not read");
			},
		};
		const overRes = await qdiv0ReadDocumentResult(
			{ paths: ["same.pdf", "same.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: bigDupeFs },
		);
		assert.equal(overRes.ok, false);
		assert.equal(
			overRes.text,
			`Total document size exceeds the 50 MiB limit (${MAX_DOCUMENT_TOTAL_BYTES} bytes): ${thirtyMiB * 2} bytes across 2 files. Call qdiv0_read_document again with fewer files per request. ${TOOL_FIRST_RULE}`,
		);
		assert.equal(calls.length, 0);

		const smallRes = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath, sampleCsvPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl },
		);
		assert.equal(smallRes.ok, true);
		const body = calls[0]!.body as {
			input: Array<{ content: Array<{ type: string; filename?: string }> }>;
		};
		const files = body.input[0]!.content.filter((c) => c.type === "input_file");
		assert.equal(files.length, 2);
		assert.equal(files[0]!.filename, "ledger.csv");
		assert.equal(files[1]!.filename, "ledger.csv");
	});

	it("preserves spaces, accents, emoji, and CJK in filenames and resolves relative, absolute, and default cwd paths", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "named ok" }));
		const unicodeName = "reporte año 2026 📊 財務.xlsx";
		const seenStats: string[] = [];
		const spyFs: DocumentFsOps = {
			stat: async (p) => {
				seenStats.push(p);
				return { isDirectory: () => false, isFile: () => true, size: 8 };
			},
			readFile: async () => Buffer.from("payload!"),
		};

		const customCwd = "/virtual/custom-cwd";
		const absPath = "/virtual/abs/absolute.pdf";
		const relAndAbs = await qdiv0ReadDocumentResult(
			{ paths: [unicodeName, absPath] },
			makeContext({ storedKey: fakeAccountKey, cwd: customCwd }),
			{ fetchImpl, fsOps: spyFs },
		);
		assert.equal(relAndAbs.ok, true);
		assert.equal(seenStats[0], resolve(customCwd, unicodeName));
		assert.equal(seenStats[1], resolve(absPath));
		const body = calls[0]!.body as {
			input: Array<{ content: Array<{ filename?: string }> }>;
		};
		assert.equal(body.input[0]!.content[0]!.filename, unicodeName);
		assert.equal(body.input[0]!.content[1]!.filename, "absolute.pdf");

		// Missing ctx.cwd falls back to process.cwd()
		const noCwdCtx: DocumentToolContext = {
			modelRegistry: { getApiKeyForProvider: async () => fakeAccountKey },
		};
		const fallbackRes = await qdiv0ReadDocumentResult(
			{ paths: ["rel-fallback.csv"] },
			noCwdCtx,
			{ fetchImpl, fsOps: spyFs },
		);
		assert.equal(fallbackRes.ok, true);
		assert.equal(seenStats[2], resolve(process.cwd(), "rel-fallback.csv"));
	});
});

describe("qdiv0_read_document boundaries — prompt and model", () => {
	it("handles omitted, whitespace, non-string, 100k-char, and Spanish prompts plus model trimming and validation", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "ok" }));
		const ctx = makeContext({ storedKey: fakeAccountKey });

		// Omitted prompt and model -> defaults
		await qdiv0ReadDocumentResult({ paths: [sampleCsvPath] }, ctx, { fetchImpl });
		const body0 = calls[0]!.body as {
			model: string;
			input: Array<{ content: Array<{ text?: string }> }>;
		};
		assert.equal(body0.model, DEFAULT_DOCUMENT_MODEL);
		assert.equal(body0.input[0]!.content[1]!.text, DEFAULT_DOCUMENT_PROMPT);

		// Whitespace prompt -> default prompt
		await qdiv0ReadDocumentResult({ paths: [sampleCsvPath], prompt: "   \t\n  " }, ctx, { fetchImpl });
		const body1 = calls[1]!.body as { input: Array<{ content: Array<{ text?: string }> }> };
		assert.equal(body1.input[0]!.content[1]!.text, DEFAULT_DOCUMENT_PROMPT);

		// Non-string prompt -> exact error
		const badPrompt = await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath], prompt: { text: "no" } },
			ctx,
			{ fetchImpl },
		);
		assert.equal(badPrompt.ok, false);
		assert.equal(badPrompt.text, "Invalid prompt: expected a string.");

		// 100,000-character prompt -> sent untruncated
		const longPrompt = "A".repeat(100_000);
		await qdiv0ReadDocumentResult({ paths: [sampleCsvPath], prompt: longPrompt }, ctx, { fetchImpl });
		const body2 = calls[2]!.body as { input: Array<{ content: Array<{ text?: string }> }> };
		assert.equal(body2.input[0]!.content[1]!.text, longPrompt);
		assert.equal(body2.input[0]!.content[1]!.text?.length, 100_000);

		// Spanish prompt with accents and ñ -> byte-exact
		const spanishPrompt =
			"Extrae cada fila con encabezados literales, años, montos, fórmulas y notas de facturación.";
		await qdiv0ReadDocumentResult(
			{ paths: [sampleCsvPath], prompt: spanishPrompt, model: "  qwen/qwen3-8b  " },
			ctx,
			{ fetchImpl },
		);
		const body3 = calls[3]!.body as {
			model: string;
			input: Array<{ content: Array<{ text?: string }> }>;
		};
		assert.equal(body3.input[0]!.content[1]!.text, spanishPrompt);
		assert.equal(body3.model, "qwen/qwen3-8b");

		// Empty / whitespace model -> exact error
		for (const badModel of ["", "   "]) {
			const res = await qdiv0ReadDocumentResult(
				{ paths: [sampleCsvPath], model: badModel },
				ctx,
				{ fetchImpl },
			);
			assert.equal(res.ok, false);
			assert.equal(res.text, "Invalid model: expected a non-empty string.");
		}
		assert.equal(calls.length, 4);
	});
});

describe("qdiv0_read_document boundaries — time", () => {
	it("accepts exact minimum (1000) and maximum (1800000) timeoutMs bounds as given", async () => {
		const { result: minRes } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: [samplePdfPath], timeoutMs: MIN_TIMEOUT_MS },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl },
				),
			MIN_TIMEOUT_MS,
		);
		assert.match(minRes.text, /^qdiv0 document request timed out after 1s /);

		const { result: maxRes } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: [samplePdfPath], timeoutMs: MAX_TIMEOUT_MS },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl },
				),
			MAX_TIMEOUT_MS,
		);
		assert.match(maxRes.text, /^qdiv0 document request timed out after 1800s /);
	});

	it("leaves zero dangling timers after success, timeout, cancellation, and HTTP error", async () => {
		// 1. Success
		await withMockTimers(async ({ activeTimerCount }) => {
			const { fetchImpl } = makeFetch(() => jsonResponse({ output_text: "fast ok" }));
			const res = await qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath], timeoutMs: 5000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl },
			);
			assert.equal(res.ok, true);
			assert.equal(activeTimerCount(), 0, "timer must be cleared after success");
		});

		// 2. Timeout
		const { activeTimerCountAfter } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: [samplePdfPath], timeoutMs: 2000 },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl },
				),
			2000,
		);
		assert.equal(activeTimerCountAfter, 0, "timer must be cleared after timeout");

		// 3. Cancellation
		await withMockTimers(async ({ activeTimerCount }) => {
			const outer = new AbortController();
			const { fetchImpl } = makeFetch(
				(call) =>
					new Promise<Response>((_resolve, reject) => {
						call.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						outer.abort();
					}),
			);
			const res = await qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath], timeoutMs: 5000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl, signal: outer.signal },
			);
			assert.equal(res.ok, false);
			assert.equal(res.text, "qdiv0 document request was cancelled.");
			assert.equal(activeTimerCount(), 0, "timer must be cleared after cancellation");
		});

		// 4. HTTP error
		await withMockTimers(async ({ activeTimerCount }) => {
			const { fetchImpl } = makeFetch(() => jsonResponse({ message: "boom" }, 500));
			const res = await qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath], timeoutMs: 5000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl },
			);
			assert.equal(res.ok, false);
			assert.equal(activeTimerCount(), 0, "timer must be cleared after HTTP error");
		});
	});

	it("lets success win when the response resolves at the exact deadline tick", async () => {
		await withMockTimers(async ({ tick, activeTimerCount }) => {
			let resolveResponse: ((res: Response) => void) | undefined;
			let resolveCalled: (() => void) | undefined;
			const called = new Promise<void>((resolve) => {
				resolveCalled = resolve;
			});
			// Schedule the response resolution at t = 5000 ms before the request registers its 5000 ms timeout.
			setTimeout(() => {
				resolveResponse?.(jsonResponse({ output_text: "made it right at the buzzer" }));
			}, 5000);

			const { fetchImpl } = makeFetch(
				() =>
					new Promise<Response>((resolve) => {
						resolveResponse = resolve;
						resolveCalled?.();
					}),
			);
			const pending = qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath], timeoutMs: 5000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl },
			);
			await called;
			await flushMicrotasks();

			tick(5000);
			await flushMicrotasks();
			const res = await pending;
			assert.equal(res.ok, true);
			assert.equal(res.text, "made it right at the buzzer");
			assert.equal(activeTimerCount(), 0);
		});
	});

	it("does not turn a completed response into cancelled when outer signal aborts after body read", async () => {
		const outer = new AbortController();
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				output_text: "completed response",
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			}),
		);
		const res = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{
				fetchImpl,
				signal: outer.signal,
				appendUsage: () => {
					// Fires after response.text() has already completed.
					outer.abort();
				},
			},
		);
		assert.equal(res.ok, true);
		assert.equal(res.text, "completed response");
	});

	it("reports timeout cleanly when the deadline hits during body read", async () => {
		await withMockTimers(async ({ tick, activeTimerCount }) => {
			let resolveBodyStarted: (() => void) | undefined;
			const bodyStarted = new Promise<void>((resolve) => {
				resolveBodyStarted = resolve;
			});
			const { fetchImpl } = makeFetch(
				(call) =>
					({
						ok: true,
						status: 200,
						text: () =>
							new Promise<string>((_resolve, reject) => {
								resolveBodyStarted?.();
								call.signal?.addEventListener("abort", () => reject(new Error("body aborted")), {
									once: true,
								});
							}),
					}) as unknown as Response,
			);

			const pending = qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath], timeoutMs: 3000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl },
			);
			await bodyStarted;
			await flushMicrotasks();

			tick(3000);
			await flushMicrotasks();
			const res = await pending;
			assert.equal(res.ok, false);
			assert.equal(
				res.text,
				`qdiv0 document request timed out after 3s with 1 file sent, 0.00 MiB (${samplePdfBytes.byteLength} bytes); the limit was explicit (3000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV}). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
			);
			assert.equal(activeTimerCount(), 0);
		});
	});

	it("reports cancelled when outer abort and timeout fire in the same tick", async () => {
		await withMockTimers(async ({ tick }) => {
			const outer = new AbortController();
			const { fetchImpl, waitForCall } = makeHangingFetch();
			const pending = qdiv0ReadDocumentResult(
				{ paths: [samplePdfPath], timeoutMs: 2000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl, signal: outer.signal },
			);
			await waitForCall();
			await flushMicrotasks();

			// Fire both in the same tick: outer abort plus deadline tick.
			outer.abort();
			tick(2000);
			await flushMicrotasks();
			const res = await pending;
			assert.equal(res.ok, false);
			assert.equal(res.text, "qdiv0 document request was cancelled.");
		});
	});

	it("skips both fsOps.readFile and fetch when the outer signal is already aborted", async () => {
		const preAborted = new AbortController();
		preAborted.abort();
		let readCalled = false;
		const spyFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 16 }),
			readFile: async () => {
				readCalled = true;
				return Buffer.from("should not read");
			},
		};
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ output_text: "nope" }));
		const res = await qdiv0ReadDocumentResult(
			{ paths: ["doc.pdf"] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: spyFs, signal: preAborted.signal },
		);
		assert.equal(res.ok, false);
		assert.equal(res.text, "qdiv0 document request was cancelled.");
		assert.equal(readCalled, false);
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0_read_document boundaries — response", () => {
	it("maps 401, 403, 413, 422, 429, 500, 503, and unlisted 418 statuses cleanly without leaking keys", async () => {
		const ctx = makeContext({ storedKey: fakeAccountKey });

		const cases: Array<{ status: number; body: Response; expected: string }> = [
			{
				status: 401,
				body: jsonResponse({ error: { message: `bad ${fakeAccountKey}` } }, 401),
				expected: `qdiv0 document request was rejected (HTTP 401): bad [redacted]. Check your qdiv0 API key with \`/login qdiv0\` or ${QDIV0_API_KEY_ENV}, then retry qdiv0_read_document. ${TOOL_FIRST_RULE}`,
			},
			{
				status: 403,
				body: jsonResponse({ message: `forbidden ${fakeAccountKey}` }, 403),
				expected: `qdiv0 document request was rejected (HTTP 403): forbidden [redacted]. Check your qdiv0 API key with \`/login qdiv0\` or ${QDIV0_API_KEY_ENV}, then retry qdiv0_read_document. ${TOOL_FIRST_RULE}`,
			},
			{
				status: 413,
				body: jsonResponse({ message: "request entity too large" }, 413),
				expected:
					"qdiv0 document request was too large (HTTP 413): request entity too large. Retry qdiv0_read_document with fewer or smaller files, one file per call. " + TOOL_FIRST_RULE,
			},
			{
				status: 422,
				body: jsonResponse({ error: { message: "document could not be converted to text" } }, 422),
				expected: "qdiv0 document request returned HTTP 422: document could not be converted to text. Retry qdiv0_read_document first (one file per call shows which file fails). " + TOOL_FIRST_RULE,
			},
			{
				status: 429,
				body: jsonResponse({ message: "too many requests" }, 429),
				expected: "qdiv0 rate limit (HTTP 429): too many requests. Retry later. Retry qdiv0_read_document later. " + TOOL_FIRST_RULE,
			},
			{
				status: 429,
				body: jsonResponse({ message: "GPU selection or capacity is unavailable." }, 429),
				expected:
					"qdiv0 capacity limit (HTTP 429): GPU selection or capacity is unavailable. QDivZero has no capacity for this model right now; this is not your plan's simultaneous-request limit. Retry later or use another model. Retry qdiv0_read_document later. " + TOOL_FIRST_RULE,
			},
			{
				status: 429,
				body: jsonResponse({ message: "Too many concurrent requests" }, 429),
				expected:
					"qdiv0 concurrency limit (HTTP 429): Too many concurrent requests. The plan's limit on simultaneous requests counts per account: Lite 2, Basic and Pro 5. Another request from Pi (a subagent or a background task) may be using a slot. Wait for it to finish or retry. Retry qdiv0_read_document when the other request finishes. " + TOOL_FIRST_RULE,
			},
			{
				status: 500,
				body: jsonResponse({ message: "server exploded" }, 500),
				expected: "qdiv0 document service error (HTTP 500): server exploded. Try qdiv0_read_document again. " + TOOL_FIRST_RULE,
			},
			{
				status: 503,
				body: jsonResponse({ message: "upstream unavailable" }, 503),
				expected: "qdiv0 document service error (HTTP 503): upstream unavailable. Try qdiv0_read_document again. " + TOOL_FIRST_RULE,
			},
			{
				status: 418,
				body: jsonResponse({ message: "I am a teapot" }, 418),
				expected: "qdiv0 document request returned HTTP 418: I am a teapot. Retry qdiv0_read_document first (one file per call shows which file fails). " + TOOL_FIRST_RULE,
			},
			{
				status: 502,
				body: new Response("<html>Bad Gateway</html>", { status: 502 }),
				expected: "qdiv0 document service error (HTTP 502). Try qdiv0_read_document again. " + TOOL_FIRST_RULE,
			},
		];

		for (const c of cases) {
			const { fetchImpl } = makeFetch(() => c.body);
			const res = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, { fetchImpl });
			assert.equal(res.ok, false, `HTTP ${c.status} must fail`);
			assert.equal(res.text, c.expected, `HTTP ${c.status} exact message`);
			assert.doesNotMatch(res.text, new RegExp(fakeAccountKey));
		}
	});

	it("truncates a 10,000-character error message at 200 characters and scrubs echoed keys in 200 output", async () => {
		const ctx = makeContext({ storedKey: fakeAccountKey });
		const hugeDetail = "z".repeat(10_000);
		const { fetchImpl: longErrFetch } = makeFetch(() =>
			jsonResponse({ error: { message: hugeDetail } }, 500),
		);
		const longErrRes = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: longErrFetch,
		});
		assert.equal(longErrRes.ok, false);
		assert.equal(longErrRes.text, `qdiv0 document service error (HTTP 500): ${"z".repeat(200)}. Try qdiv0_read_document again. ${TOOL_FIRST_RULE}`);

		const { fetchImpl: secret200Fetch } = makeFetch(() =>
			jsonResponse({ output_text: `Summary mentions ${fakeAccountKey} inline.` }),
		);
		const secret200Res = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: secret200Fetch,
		});
		assert.equal(secret200Res.ok, true);
		assert.equal(secret200Res.text, "Summary mentions [redacted] inline.");
		assert.doesNotMatch(secret200Res.text, new RegExp(fakeAccountKey));
	});

	it("handles 200 empty body, {}, whitespace-only output_text, and appendUsage once or throwing", async () => {
		const ctx = makeContext({ storedKey: fakeAccountKey });

		const { fetchImpl: emptyBodyFetch } = makeFetch(() => new Response("", { status: 200 }));
		const emptyBody = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: emptyBodyFetch,
		});
		assert.equal(emptyBody.ok, false);
		assert.equal(emptyBody.text, "qdiv0 document request returned an invalid payload. Try qdiv0_read_document again. " + TOOL_FIRST_RULE);

		const { fetchImpl: emptyObjFetch } = makeFetch(() => jsonResponse({}, 200));
		const emptyObj = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: emptyObjFetch,
		});
		assert.equal(emptyObj.ok, false);
		assert.equal(emptyObj.text, "qdiv0 document request returned an empty response. Try qdiv0_read_document again with one file per call or a narrower prompt. " + TOOL_FIRST_RULE);

		const { fetchImpl: wsFetch } = makeFetch(() => jsonResponse({ output_text: "  \n\t  " }, 200));
		const wsRes = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: wsFetch,
		});
		assert.equal(wsRes.ok, false);
		assert.equal(wsRes.text, "qdiv0 document request returned an empty response. Try qdiv0_read_document again with one file per call or a narrower prompt. " + TOOL_FIRST_RULE);

		let usageCalls = 0;
		const { fetchImpl: okUsageFetch } = makeFetch(() =>
			jsonResponse({
				output_text: "ok",
				usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
			}),
		);
		const okUsageRes = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: okUsageFetch,
			appendUsage: () => {
				usageCalls++;
			},
		});
		assert.equal(okUsageRes.ok, true);
		assert.equal(usageCalls, 1);

		const throwingUsageRes = await qdiv0ReadDocumentResult({ paths: [samplePdfPath] }, ctx, {
			fetchImpl: okUsageFetch,
			appendUsage: () => {
				throw new Error("usage sink failed");
			},
		});
		assert.equal(throwingUsageRes.ok, true);
		assert.equal(throwingUsageRes.text, "ok");
	});
});

describe("qdiv0_read_document boundaries — headline regressions (Tier D)", () => {
	it("reproduces the ~130 KB / 1200-row CSV timeout at its automatic limit and succeeds with a raised timeoutMs", async () => {
		const header = "row_id,account_code,department,region,description,currency,amount,notes\n";
		const rows = Array.from(
			{ length: 1200 },
			(_, i) =>
				`${i + 1},ACC-${String(i + 1).padStart(4, "0")},Finance,LATAM,Monthly billing line item number ${i + 1} with detailed audit note,USD,${(100 + i * 0.25).toFixed(2)},verified-row-${i + 1}\n`,
		);
		const csvBuffer = Buffer.from(header + rows.join(""), "utf8");
		assert.ok(
			csvBuffer.byteLength >= 120_000 && csvBuffer.byteLength <= 150_000,
			`expected ~130 KB CSV fixture, got ${csvBuffer.byteLength} bytes`,
		);

		const csvFs: DocumentFsOps = {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: csvBuffer.byteLength }),
			readFile: async () => csvBuffer,
		};
		const prompt = "extract in maximum detail every row";

		// 1. The automatic limit (120 s base + 300 s per MiB) times out with the exact actionable message
		const automaticCsvTimeoutMs =
			DEFAULT_TIMEOUT_MS + Math.floor((300_000 * csvBuffer.byteLength) / (1024 * 1024));
		const { result: timedOutRes } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: ["ledger-1200-rows.csv"], prompt },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl, fsOps: csvFs },
				),
			automaticCsvTimeoutMs,
		);
		assert.equal(timedOutRes.ok, false);
		const expectedMiB = (csvBuffer.byteLength / (1024 * 1024)).toFixed(2);
		const automaticSeconds = Math.max(1, Math.round(automaticCsvTimeoutMs / 1000));
		assert.equal(
			timedOutRes.text,
			`qdiv0 document request timed out after ${automaticSeconds}s with 1 file sent, ${expectedMiB} MiB (${csvBuffer.byteLength} bytes); the limit was automatic (${automaticCsvTimeoutMs} ms computed from this request). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);

		// 2. Raised timeoutMs (300 s) succeeds when the response arrives at 150 s
		await withMockTimers(async ({ tick, activeTimerCount }) => {
			let resolveSlow: ((res: Response) => void) | undefined;
			let resolveCalled: (() => void) | undefined;
			const called = new Promise<void>((resolve) => {
				resolveCalled = resolve;
			});
			const { fetchImpl } = makeFetch(
				(call) =>
					new Promise<Response>((resolve, reject) => {
						resolveSlow = resolve;
						resolveCalled?.();
						call.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					}),
			);

			const pending = qdiv0ReadDocumentResult(
				{ paths: ["ledger-1200-rows.csv"], prompt, timeoutMs: 300_000 },
				makeContext({ storedKey: fakeAccountKey }),
				{ fetchImpl, fsOps: csvFs },
			);
			await called;
			await flushMicrotasks();

			tick(150_000);
			await flushMicrotasks();
			resolveSlow?.(jsonResponse({ output_text: "All 1200 rows extracted." }));
			const okRes = await pending;
			assert.equal(okRes.ok, true);
			assert.equal(okRes.text, "All 1200 rows extracted.");
			assert.equal(activeTimerCount(), 0);
		});
	});

	it("sends the reported 850 KB two-workbook pair intact and maps upstream HTTP 400 to our actionable message", async () => {
		const ingresosName = "Ingresos FAP Wake - Claude - Septiembre.xlsx";
		const facturacionName = "Facturacion - PYG - FAP Wake - Septiembre.xlsx";
		const ingresosBuf = Buffer.alloc(458_750, 0x49);
		const facturacionBuf = Buffer.alloc(394_889, 0x46);
		const spanishPrompt =
			"Extrae cada fila en detalle completo, encabezados literales, tablas por tier, fórmulas, montos exactos y notas de las 22 hojas de Ingresos y las 25 hojas de Facturación PYG.";

		const workbooksFs: DocumentFsOps = {
			stat: async (p) => {
				const buf = p.endsWith(ingresosName) ? ingresosBuf : facturacionBuf;
				return { isDirectory: () => false, isFile: () => true, size: buf.byteLength };
			},
			readFile: async (p) => (p.endsWith(ingresosName) ? ingresosBuf : facturacionBuf),
		};

		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse(
				{ error: { message: "responses upstream returned HTTP 400 (client error)" } },
				400,
			),
		);

		const res = await qdiv0ReadDocumentResult(
			{ paths: [ingresosName, facturacionName], prompt: spanishPrompt },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, fsOps: workbooksFs },
		);

		assert.equal(calls.length, 1);
		const body = calls[0]!.body as {
			model: string;
			store: boolean;
			input: Array<{
				role: string;
				content: Array<{ type: string; filename?: string; file_data?: string; text?: string }>;
			}>;
		};
		assert.equal(body.store, false);
		assert.equal(body.model, DEFAULT_DOCUMENT_MODEL);
		const content = body.input[0]!.content;
		assert.equal(content.length, 3);
		assert.equal(content[0]!.type, "input_file");
		assert.equal(content[0]!.filename, ingresosName);
		assert.equal(Buffer.from(content[0]!.file_data ?? "", "base64").byteLength, 458_750);
		assert.equal(content[1]!.type, "input_file");
		assert.equal(content[1]!.filename, facturacionName);
		assert.equal(Buffer.from(content[1]!.file_data ?? "", "base64").byteLength, 394_889);
		assert.equal(content[2]!.type, "input_text");
		assert.equal(content[2]!.text, spanishPrompt);

		assert.equal(res.ok, false);
		assert.equal(
			res.text,
			"qdiv0 document request could not be processed (HTTP 400): responses upstream returned HTTP 400 (client error). The input may be more than the model can take in: retry qdiv0_read_document with fewer or smaller files (one file at a time) or ask for a shorter answer. " + TOOL_FIRST_RULE,
		);
	});
});

describe("qdiv0_read_document automatic timeout and guidance (issue #18)", () => {
	const selfContainedWorkbooksFs = (): DocumentFsOps => {
		const firstBuf = Buffer.alloc(393_216, 0x49);
		const secondBuf = Buffer.alloc(393_216, 0x46);
		return {
			stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 393_216 }),
			readFile: async (p) => (p.endsWith("ingresos.xlsx") ? firstBuf : secondBuf),
		};
	};

	it("derives the automatic timeout from file count and input bytes at the pinned values (T1-T4)", () => {
		const cases: Array<[number, number, number]> = [
			[1, 0, 120_000],
			[1, 65_536, 138_750],
			[1, 393_216, 232_500],
			[2, 786_432, 375_000],
			[3, 786_432, 405_000],
			[1, MAX_DOCUMENT_TOTAL_BYTES, MAX_TIMEOUT_MS],
			[10, MAX_DOCUMENT_TOTAL_BYTES, MAX_TIMEOUT_MS],
		];
		for (const [fileCount, totalBytes, expectedMs] of cases) {
			assert.equal(
				documents.automaticDocumentTimeoutMs(fileCount, totalBytes),
				expectedMs,
				`${fileCount} files / ${totalBytes} bytes`,
			);
		}
		// Hard goal from issue #18: two 0.75 MiB workbooks must get at least 300 s by default.
		assert.ok(documents.automaticDocumentTimeoutMs(2, 786_432) >= 300_000);
	});

	it("never lowers the automatic timeout as files or bytes grow and stays inside the bounds (T3, T4)", () => {
		const byteSizes = [
			0,
			1,
			1_024,
			65_536,
			393_216,
			786_432,
			5 * 1024 * 1024,
			MAX_DOCUMENT_TOTAL_BYTES,
		];
		for (let files = 1; files <= MAX_DOCUMENT_FILES; files++) {
			let previous = 0;
			for (const bytes of byteSizes) {
				const current = documents.automaticDocumentTimeoutMs(files, bytes);
				assert.ok(current >= previous, `files=${files} bytes=${bytes} lowered the limit`);
				assert.ok(current >= DEFAULT_TIMEOUT_MS && current <= MAX_TIMEOUT_MS);
				previous = current;
			}
		}
		for (const bytes of [0, 786_432, 5 * 1024 * 1024]) {
			let previous = 0;
			for (let files = 1; files <= MAX_DOCUMENT_FILES; files++) {
				const current = documents.automaticDocumentTimeoutMs(files, bytes);
				assert.ok(current >= previous, `bytes=${bytes} files=${files} lowered the limit`);
				assert.ok(current >= DEFAULT_TIMEOUT_MS && current <= MAX_TIMEOUT_MS);
				previous = current;
			}
		}
	});

	it("times out a 0.75 MiB two-workbook request at 375 s and reports the automatic limit (T2, T6)", async () => {
		const { result } = await assertEffectiveTimeout(
			(fetchImpl) =>
				qdiv0ReadDocumentResult(
					{ paths: ["ingresos.xlsx", "facturacion.xlsx"] },
					makeContext({ storedKey: fakeAccountKey }),
					{ fetchImpl, fsOps: selfContainedWorkbooksFs() },
				),
			375_000,
		);
		assert.equal(result.ok, false);
		assert.equal(
			result.text,
			`qdiv0 document request timed out after 375s with 2 files sent, 0.75 MiB (786432 bytes); the limit was automatic (375000 ms computed from this request). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);
	});

	it("keeps explicit timeoutMs and QDIV0_DOCUMENT_TIMEOUT_MS ahead of the automatic timeout on a heavy request (T5, T6)", async () => {
		const runRegistered = async (
			fetchImpl: typeof fetch,
			params: Record<string, unknown>,
		): Promise<string> => {
			const tools: DocumentToolDefinition[] = [];
			registerDocumentTools(
				{ registerTool: (t) => tools.push(t) },
				{ fetchImpl, fsOps: selfContainedWorkbooksFs() },
			);
			const out = await tools[0]!.execute(
				"call_auto_precedence",
				params,
				undefined,
				undefined,
				makeContext({ storedKey: fakeAccountKey }),
			);
			return out.content[0]!.text;
		};

		// Explicit timeoutMs beats the 375000 ms automatic value.
		const { result: paramText } = await assertEffectiveTimeout(
			(fetchImpl) =>
				runRegistered(fetchImpl, {
					paths: ["ingresos.xlsx", "facturacion.xlsx"],
					timeoutMs: 5000,
				}),
			5000,
		);
		assert.equal(
			paramText,
			`qdiv0 document request timed out after 5s with 2 files sent, 0.75 MiB (786432 bytes); the limit was explicit (5000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV}). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);

		// QDIV0_DOCUMENT_TIMEOUT_MS beats the 375000 ms automatic value.
		process.env[DOCUMENT_TIMEOUT_ENV] = "7000";
		const { result: envText } = await assertEffectiveTimeout(
			(fetchImpl) => runRegistered(fetchImpl, { paths: ["ingresos.xlsx", "facturacion.xlsx"] }),
			7000,
		);
		assert.equal(
			envText,
			`qdiv0 document request timed out after 7s with 2 files sent, 0.75 MiB (786432 bytes); the limit was explicit (7000 ms from timeoutMs or ${DOCUMENT_TIMEOUT_ENV}). Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_TIMEOUT_MS} ms) or ${DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`,
		);
	});

	it("describes the automatic timeout and conditioned multi-sheet guidance (T7)", () => {
		const registered: DocumentToolDefinition[] = [];
		registerDocumentTools({
			registerTool(tool) {
				registered.push(tool);
			},
		});
		const tool = registered[0]!;
		const description = tool.description;
		assert.match(description, /automatic/i);
		assert.match(description, /120 s base/);
		assert.match(description, /\+30 s per additional file/);
		assert.match(description, /\+300 s per MiB/);
		assert.match(description, /capped at 30 min/);
		assert.match(description, /several small files can be sent together/i);
		assert.match(description, /heavy multi-sheet workbooks/i);
		assert.match(description, /2-4 minutes/);
		assert.match(description, /prefer one file per call/i);
		assert.match(description, /timeoutMs/);
		assert.match(description, /QDIV0_DOCUMENT_TIMEOUT_MS/);

		assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0);
		const guidelines = tool.promptGuidelines!.join(" ");
		assert.match(guidelines, /automatic/i);
		assert.match(guidelines, /120 s base/);
		assert.match(guidelines, /several small files can be sent together/i);
		assert.match(guidelines, /heavy multi-sheet workbooks/i);
		assert.match(guidelines, /2-4 minutes/);
		assert.match(guidelines, /prefer one file per call/i);
		assert.match(guidelines, /timeoutMs/);
		assert.match(guidelines, /QDIV0_DOCUMENT_TIMEOUT_MS/);
		assert.doesNotMatch(guidelines, /always send one file/i);

		const timeoutProp = tool.parameters.properties.timeoutMs as
			| { description?: string }
			| undefined;
		assert.ok(timeoutProp, "schema must expose timeoutMs");
		assert.match(timeoutProp.description ?? "", /automatic/i);
		assert.match(timeoutProp.description ?? "", /120 s base/);
		assert.match(timeoutProp.description ?? "", /capped at 30 min/);
		assert.match(timeoutProp.description ?? "", /QDIV0_DOCUMENT_TIMEOUT_MS/);
	});
});

describe("qdiv0_read_document steering (S1: this tool first, not python)", () => {
	const NO_SHELL_OUT =
		/do not shell out to python, pdftotext, openpyxl or libreoffice, and do not write a parsing script/;
	const USE_FIRST_FILES = /PDF, DOCX, PPTX, XLSX \(including multi-sheet workbooks\) and CSV/;

	function registeredTool(): DocumentToolDefinition {
		const registered: DocumentToolDefinition[] = [];
		registerDocumentTools({
			registerTool(tool) {
				registered.push(tool);
			},
		});
		return registered[0]!;
	}

	it("states the use-first and do-not-shell-out rule in the description, snippet and guidelines", () => {
		const tool = registeredTool();
		assert.match(tool.description, /Use this tool first for /i);
		assert.match(tool.description, USE_FIRST_FILES);
		assert.match(tool.description, NO_SHELL_OUT);
		assert.match(tool.description, /while it is available/i);
		assert.match(
			tool.description,
			/call it again with one file per call, a higher timeoutMs or a narrower prompt, and say why before falling back to another tool/i,
		);

		assert.match(tool.promptSnippet ?? "", /first choice for local PDF, DOCX, PPTX, XLSX and CSV files/i);
		assert.match(tool.promptSnippet ?? "", /use qdiv0_read_document, not python or a parsing script/i);

		assert.ok(Array.isArray(tool.promptGuidelines));
		const [useFirst, , , retryFirst] = tool.promptGuidelines!;
		assert.match(useFirst!, /use qdiv0_read_document first/i);
		assert.match(useFirst!, USE_FIRST_FILES);
		assert.match(useFirst!, NO_SHELL_OUT);
		assert.match(useFirst!, /while this tool is available/i);
		assert.match(retryFirst!, /call it again before any other tool/i);
		assert.match(retryFirst!, /one file per call/);
		assert.match(retryFirst!, /timeoutMs/);
		assert.match(retryFirst!, /narrower prompt/i);
		assert.match(retryFirst!, /say why before falling back to another tool/i);
	});

	it("promises nothing the tool does not do (no sheet selection, page ranges, OCR, local extraction or retries)", () => {
		const tool = registeredTool();
		const steering = [tool.description, tool.promptSnippet ?? "", ...(tool.promptGuidelines ?? [])].join(" ");
		for (const unsupported of [
			/sheet selection/i,
			/page ranges?/i,
			/\bOCR\b/i,
			/local extraction/i,
			/\bretr(?:y|ies|ied|ying)\b/i,
		]) {
			assert.doesNotMatch(steering, unsupported, `steering must not promise: ${unsupported}`);
		}
	});

	it("names qdiv0_read_document as what to retry in every failure the model can act on", async () => {
		const ctx = makeContext({ storedKey: fakeAccountKey });
		const unusedFetch = makeFetch(() => jsonResponse({ output_text: "nope" })).fetchImpl;
		const run = (
			params: Record<string, unknown>,
			options: { fetchImpl?: typeof fetch; fsOps?: DocumentFsOps } = {},
		) => qdiv0ReadDocumentResult(params, ctx, { fetchImpl: unusedFetch, ...options });

		const fsInfo = (
			size: number,
			kind: "file" | "directory" | "other" = "file",
			readFile: DocumentFsOps["readFile"] = async () => samplePdfBytes,
		): DocumentFsOps => ({
			stat: async () => ({ isDirectory: () => kind === "directory", isFile: () => kind === "file", size }),
			readFile,
		});
		const fsStatError = (error: unknown): DocumentFsOps => ({
			stat: async () => {
				throw error;
			},
			readFile: async () => {
				throw new Error("should not read");
			},
		});
		const codedError = (code: string) => Object.assign(new Error(code), { code });

		const failures: Array<[label: string, text: string]> = [];
		const record = async (
			label: string,
			call: () => Promise<{ ok: boolean; text: string }>,
		) => {
			const result = await call();
			assert.equal(result.ok, false, `${label}: expected a failure`);
			failures.push([label, result.text]);
		};

		for (const status of [400, 401, 403, 413, 429, 418, 422, 500, 502, 503]) {
			await record(`HTTP ${status}`, () =>
				run({ paths: [samplePdfPath] }, {
					fetchImpl: makeFetch(() => jsonResponse({ error: { message: `status ${status}` } }, status)).fetchImpl,
				}),
			);
		}
		const timeout = await assertEffectiveTimeout(
			(fetchImpl) => run({ paths: [samplePdfPath], timeoutMs: MIN_TIMEOUT_MS }, { fetchImpl }),
			MIN_TIMEOUT_MS,
		);
		failures.push(["timeout", timeout.result.text]);
		await record("network error", () =>
			run({ paths: [samplePdfPath] }, {
				fetchImpl: makeFetch(() => {
					throw new TypeError("fetch failed");
				}).fetchImpl,
			}),
		);
		await record("invalid payload", () =>
			run({ paths: [samplePdfPath] }, { fetchImpl: makeFetch(() => new Response("not json")).fetchImpl }),
		);
		await record("empty response", () =>
			run({ paths: [samplePdfPath] }, { fetchImpl: makeFetch(() => jsonResponse({})).fetchImpl }),
		);
		await record("ENOENT", () => run({ paths: ["missing.pdf"] }, { fsOps: fsStatError(codedError("ENOENT")) }));
		await record("EACCES", () =>
			run({ paths: ["restricted.pdf"] }, { fsOps: fsStatError(codedError("EACCES")) }),
		);
		await record("EISDIR", () => run({ paths: ["some-dir"] }, { fsOps: fsStatError(codedError("EISDIR")) }));
		await record("uncoded stat error", () =>
			run({ paths: ["odd.pdf"] }, { fsOps: fsStatError(new Error("EIO: control error")) }),
		);
		await record("directory", () => run({ paths: ["some-dir"] }, { fsOps: fsInfo(4096, "directory") }));
		await record("non-regular file", () =>
			run({ paths: ["named.fifo"] }, { fsOps: fsInfo(0, "other") }),
		);
		await record("0-byte stat", () => run({ paths: ["empty.csv"] }, { fsOps: fsInfo(0) }));
		await record("0-byte read", () =>
			run({ paths: ["shrunk.csv"] }, { fsOps: fsInfo(12, "file", async () => Buffer.alloc(0)) }),
		);
		await record("too many files", () =>
			run({ paths: Array.from({ length: MAX_DOCUMENT_FILES + 1 }, () => samplePdfPath) }),
		);
		await record("one file over 50 MiB", () =>
			run({ paths: ["big.xlsx"] }, { fsOps: fsInfo(MAX_DOCUMENT_TOTAL_BYTES + 1) }),
		);
		await record("two files over 50 MiB", () =>
			run(
				{ paths: ["a.xlsx", "b.xlsx"] },
				{ fsOps: fsInfo(MAX_DOCUMENT_TOTAL_BYTES / 2 + 1) },
			),
		);

		assert.ok(failures.length >= 24, `expected every failure family, got ${failures.length}`);
		for (const [label, text] of failures) {
			assert.match(text, /qdiv0_read_document/, `${label}: must name the tool as what to retry`);
			assert.ok(
				text.includes(TOOL_FIRST_RULE) || text.includes(EMPTY_FILE_NOTE),
				`${label}: must tell the model not to switch to another tool`,
			);
			assert.equal(
				(text.match(/python/g) ?? []).length,
				1,
				`${label}: python appears only inside the prohibition`,
			);
		}
	});
});
