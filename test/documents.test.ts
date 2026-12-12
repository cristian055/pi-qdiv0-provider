import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

let savedApiKey: string | undefined;

beforeEach(() => {
	savedApiKey = process.env[QDIV0_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
});

afterEach(() => {
	if (savedApiKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = savedApiKey;
});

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

		assert.equal(typeof tool.promptSnippet, "string");
		assert.ok(tool.promptSnippet && tool.promptSnippet.length > 0);
		assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0);
		for (const guideline of tool.promptGuidelines!) {
			assert.match(guideline, /qdiv0_read_document/, "each guideline must name the tool");
		}

		assert.equal(tool.parameters.type, "object");
		assert.equal(tool.parameters.additionalProperties, false);
		assert.deepEqual(tool.parameters.required, ["paths"]);
		assert.equal(tool.parameters.properties.paths?.type, "array");
		assert.deepEqual(tool.parameters.properties.paths?.items, { type: "string" });
		assert.equal(tool.parameters.properties.paths?.minItems, 1);
		assert.equal(tool.parameters.properties.paths?.maxItems, MAX_DOCUMENT_FILES);
		assert.equal(tool.parameters.properties.prompt?.type, "string");
		assert.equal(tool.parameters.properties.model?.type, "string");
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
			[429, { error: { message: "slow down" } }, /rate-limited.*HTTP 429.*slow down/i],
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

	it("reports request timeouts cleanly", async () => {
		const { fetchImpl } = makeFetch(
			(call) =>
				new Promise<Response>((_resolve, reject) => {
					call.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		);
		const res = await qdiv0ReadDocumentResult(
			{ paths: [samplePdfPath] },
			makeContext({ storedKey: fakeAccountKey }),
			{ fetchImpl, timeoutMs: 25 },
		);
		assert.equal(res.ok, false);
		assert.match(res.text, /timed out/i);
	});
});
