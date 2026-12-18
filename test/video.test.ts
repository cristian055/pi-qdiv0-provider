import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import { registerVideoCommands, registerVideoTools } from "../src/video.ts";
import type {
	Qdiv0CommandResult,
	Qdiv0CommandRunner,
	Qdiv0VideoOptions,
	Qdiv0VideoToolDefinition,
} from "../src/video.ts";

const fakeUserKey = "uk_dummy_video_key_do_not_leak_111";
const jobsUrl = `${QDIV0_BASE_URL}/video-jobs`;
const servingUrl = `${QDIV0_BASE_URL}/serving-endpoints`;
const missingReferenceMessage = /Nothing was sent/;

interface RecordedCall {
	url: string;
	method: string;
	headers: Headers;
	body: unknown;
	form: FormData | undefined;
	auth: string | null;
	accountId: string | null;
	idempotencyKey: string | null;
	contentType: string | null;
}

const defaultVideoCatalog = {
	endpoints: [
		{
			name: "h3-release-video",
			state: "running",
			enabled: true,
			workload_kind: "video-generation",
			model_ids: ["h3-release-video"],
		},
	],
};

interface MakeFetchOptions {
	servingCatalog?: unknown | "pass";
	recordCatalog?: boolean;
}

function makeFetch(
	respond: (call: RecordedCall) => Response | Promise<Response>,
	options: MakeFetchOptions = {},
): {
	fetchImpl: typeof fetch;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const form = init?.body instanceof FormData ? init.body : undefined;
		const call: RecordedCall = {
			url: String(input),
			method: init?.method ?? "GET",
			headers,
			body: init?.body,
			form,
			auth: headers.get("authorization"),
			accountId: headers.get("x-account-id"),
			idempotencyKey: headers.get("idempotency-key"),
			contentType: headers.get("content-type"),
		};
		if (call.url === servingUrl && options.servingCatalog !== "pass") {
			if (options.recordCatalog) calls.push(call);
			return jsonResponse(options.servingCatalog ?? defaultVideoCatalog);
		}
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

function fieldOf(form: FormData, name: string): string | undefined {
	const value = form.get(name);
	return typeof value === "string" ? value : undefined;
}

/** Minimal PNG header with the given IHDR color type (2 = opaque RGB, 6 = RGBA with alpha). */
function pngWithColorType(colorType: number): Buffer {
	const buffer = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
	buffer.writeUInt32BE(13, 8);
	buffer.write("IHDR", 12, "ascii");
	buffer.writeUInt32BE(1, 16);
	buffer.writeUInt32BE(1, 20);
	buffer[24] = 8;
	buffer[25] = colorType;
	return buffer;
}

function makeContext(options: { cwd?: string; key?: string } = {}): {
	cwd: string;
	modelRegistry: {
		getApiKeyForProvider(provider: string): Promise<string | undefined>;
		getProviderAuth(provider: string): Promise<undefined>;
	};
	ui: { notify(message: string, type?: string): void };
} {
	return {
		cwd: options.cwd ?? tempRoot,
		modelRegistry: {
			getApiKeyForProvider: async () => options.key,
			getProviderAuth: async () => undefined,
		},
		ui: { notify: () => {} },
	};
}

function makeVideoTool(options: Qdiv0VideoOptions = {}): Qdiv0VideoToolDefinition {
	const registered: Qdiv0VideoToolDefinition[] = [];
	registerVideoTools(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		options,
	);
	assert.equal(registered.length, 1);
	const tool = registered[0]!;
	assert.equal(tool.name, "qdiv0_video");
	return tool;
}

const noStoredCredential = () => undefined;

const tempRoot = mkdtempSync(join(tmpdir(), "qdiv0-video-test-"));
const toolCtx = makeContext();
const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];
const originalAccountKey = process.env[QDIV0_API_KEY_ENV];

beforeEach(() => {
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	delete process.env[QDIV0_API_KEY_ENV];
});

afterEach(() => {
	if (originalUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = originalUserKey;
	if (originalAccountKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = originalAccountKey;
});

after(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

const queuedJob = { id: "vj_1", model: "h3-release-video", prompt: "a cat", status: "queued" };

describe("qdiv0_video registration metadata", () => {
	it("registers the tool with schema, description, promptSnippet and promptGuidelines", () => {
		const tool = makeVideoTool();
		assert.equal(tool.name, "qdiv0_video");
		assert.equal(tool.label, "qdiv0 video");
		assert.match(tool.description, /video/i);
		assert.match(tool.description, /serving/i);
		assert.match(tool.description, /uk_/);
		assert.match(tool.description, /succeeded|saved|MP4/i);
		assert.ok(typeof tool.promptSnippet === "string" && tool.promptSnippet.length > 0);
		assert.match(tool.promptSnippet!, /qdiv0_video/);
		assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0);
		for (const guideline of tool.promptGuidelines!) {
			assert.match(guideline, /qdiv0_video/, "each guideline must name the tool");
		}
		assert.match(tool.promptGuidelines!.join("\n"), /t2va.*fl2va.*ref2va/);
		assert.match(tool.promptGuidelines!.join("\n"), /short_edge/);
		assert.match(tool.promptGuidelines!.join("\n"), /Idempotency-Key|resubmit/i);

		assert.equal(tool.parameters.type, "object");
		assert.equal(tool.parameters.additionalProperties, false);
		const properties = tool.parameters.properties;
		assert.equal(properties.model?.type, "string");
		assert.equal(properties.prompt?.type, "string");
		assert.equal(properties.task?.type, "string");
		assert.equal(properties.duration?.type, "integer");
		assert.equal(properties.duration?.minimum, 4);
		assert.equal(properties.duration?.maximum, 15);
		assert.equal(properties.aspect_ratio?.type, "string");
		assert.equal(properties.short_edge?.type, "integer");
		assert.equal(properties.references?.type, "array");
		assert.deepEqual(properties.references?.items, { type: "string" });
		assert.equal(properties.outputPath?.type, "string");
		assert.equal(properties.wait?.type, "boolean");
		assert.equal(properties.timeoutMs?.type, "integer");
		assert.equal(properties.timeoutMs?.minimum, 5000);
		assert.equal(properties.timeoutMs?.maximum, 1800000);
		assert.equal(properties.jobId?.type, "string");
		assert.equal(properties.action?.type, "string");
		assert.equal(properties.audio?.type, "string");
		assert.equal(properties.audioMode?.type, "string");
		assert.equal(properties.videoAudioVolume?.type, "number");
		assert.equal(properties.videoAudioVolume?.minimum, 0);
		assert.equal(properties.videoAudioVolume?.maximum, 1);
	});

	it("registers the /qdiv0:video command once", () => {
		const commands = new Map<string, { description: string }>();
		registerVideoCommands({
			registerCommand(name, options) {
				commands.set(name, options);
			},
		});
		assert.equal(commands.size, 1);
		const command = commands.get("qdiv0:video");
		assert.ok(command);
		assert.match(command.description, /video/i);
	});
});

describe("qdiv0_video submission and happy path", () => {
	it("submits multipart fields with headers, polls, downloads and reports the saved path", async () => {
		const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
		const outPath = join(tempRoot, "nested", "happy.mp4");
		let jobPolls = 0;
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) return jsonResponse(queuedJob, 202);
			if (call.url === `${jobsUrl}/vj_1`) {
				jobPolls += 1;
				return jsonResponse({ ...queuedJob, status: jobPolls === 1 ? "running" : "succeeded" });
			}
			if (call.url === `${jobsUrl}/vj_1/content`) {
				return jsonResponse({
					url: `${jobsUrl}/vj_1/content/stream`,
					download_url: `${jobsUrl}/vj_1/content/download`,
				});
			}
			if (call.url === `${jobsUrl}/vj_1/content/download`) {
				return new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const sleeps: number[] = [];
		const tool = makeVideoTool({
			fetchImpl,
			accountId: () => "acc_1",
			readStoredCredential: noStoredCredential,
			pollIntervalMs: 1000,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});

		const out = await tool.execute(
			"call_1",
			{ model: "h3-release-video", prompt: "a cat surfing", outputPath: outPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";

		const submit = calls.find((call) => call.method === "POST");
		assert.ok(submit);
		assert.equal(submit.url, jobsUrl);
		assert.equal(submit.auth, `Bearer ${fakeUserKey}`);
		assert.equal(submit.accountId, "acc_1");
		assert.match(submit.idempotencyKey ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
		assert.equal(submit.contentType, null, "multipart content-type must be left to fetch");
		assert.ok(submit.form, "submit body must be multipart FormData");
		assert.equal(fieldOf(submit.form!, "model"), "h3-release-video");
		assert.equal(fieldOf(submit.form!, "prompt"), "a cat surfing");
		assert.equal(fieldOf(submit.form!, "task"), "t2va");
		assert.equal(fieldOf(submit.form!, "duration"), "5");
		assert.equal(fieldOf(submit.form!, "aspect_ratio"), "16:9");
		assert.equal(submit.form!.get("short_edge"), null);
		assert.equal(submit.form!.getAll("input_reference").length, 0);

		assert.equal(jobPolls, 2);
		assert.deepEqual(sleeps, [1000]);
		const content = calls.find((call) => call.url === `${jobsUrl}/vj_1/content`);
		assert.ok(content);
		const download = calls.find((call) => call.url === `${jobsUrl}/vj_1/content/download`);
		assert.ok(download);
		assert.equal(download.auth, `Bearer ${fakeUserKey}`);

		assert.ok(existsSync(outPath), "the MP4 must be written to outputPath");
		assert.deepEqual(readFileSync(outPath), mp4);
		assert.match(text, /Video job vj_1 succeeded/);
		assert.ok(text.includes(outPath));
		assert.ok(text.includes(`${mp4.length} bytes`));
		assert.ok(!text.includes(fakeUserKey), "the key must never appear in the output");
	});

	it("saves under a temp folder when outputPath is omitted and returns the path", async () => {
		const mp4 = Buffer.from("FAKE_MP4_BYTES");
		const { fetchImpl } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) {
				return jsonResponse({ ...queuedJob, id: "vj_temp" }, 202);
			}
			if (call.url === `${jobsUrl}/vj_temp`) return jsonResponse({ ...queuedJob, id: "vj_temp", status: "succeeded" });
			if (call.url === `${jobsUrl}/vj_temp/content`) return jsonResponse({ url: `${jobsUrl}/vj_temp/content/file` });
			if (call.url === `${jobsUrl}/vj_temp/content/file`) return new Response(mp4, { status: 200 });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			accountId: () => "acc_1",
			readStoredCredential: noStoredCredential,
			tempDir: tempRoot,
		});

		const out = await tool.execute(
			"call_2",
			{ model: "h3-release-video", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		const expectedPath = join(tempRoot, "qdiv0-video", "vj_temp.mp4");
		assert.ok(existsSync(expectedPath));
		assert.deepEqual(readFileSync(expectedPath), mp4);
		assert.ok(text.includes(expectedPath));
		assert.ok(text.includes(`${mp4.length} bytes`));
	});

	it("attaches references in order as input_reference with the extra fields", async () => {
		const refOne = join(tempRoot, "one.png");
		const refTwo = join(tempRoot, "two.jpg");
		writeFileSync(refOne, Buffer.from("PNGDATA"));
		writeFileSync(refTwo, Buffer.from("JPEGDATA"));
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST") return jsonResponse({ ...queuedJob, id: "vj_refs" }, 202);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			accountId: () => "acc_1",
			readStoredCredential: noStoredCredential,
		});
		const out = await tool.execute(
			"call_3",
			{
				model: "public:h3-lite",
				prompt: "a logo animation",
				task: "ref2va",
				duration: 8,
				aspect_ratio: "adaptive",
				short_edge: 768,
				references: [refOne, refTwo],
				wait: false,
			},
			undefined,
			undefined,
			toolCtx as never,
		);
		assert.equal(calls.length, 1);
		const form = calls[0]!.form;
		assert.ok(form);
		assert.equal(fieldOf(form!, "model"), "public:h3-lite");
		assert.equal(fieldOf(form!, "task"), "ref2va");
		assert.equal(fieldOf(form!, "duration"), "8");
		assert.equal(fieldOf(form!, "aspect_ratio"), "adaptive");
		assert.equal(fieldOf(form!, "short_edge"), "768");
		const files = form!.getAll("input_reference");
		assert.equal(files.length, 2);
		const first = files[0];
		const second = files[1];
		assert.ok(first instanceof Blob);
		assert.ok(second instanceof Blob);
		assert.equal((first as File).name, "one.png");
		assert.equal(await first.text(), "PNGDATA");
		assert.equal((second as File).name, "two.jpg");
		assert.equal(await second.text(), "JPEGDATA");
		const text = out.content[0]?.text ?? "";
		assert.match(text, /submitted/i);
		assert.match(text, /vj_refs/);
		assert.match(text, /queued/);
		assert.match(text, /--job vj_refs/);
	});

	it("warns when a reference PNG has an alpha channel while still submitting", async () => {
		const logo = join(tempRoot, "logo-alpha.png");
		writeFileSync(logo, pngWithColorType(6));
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST") return jsonResponse({ ...queuedJob, id: "vj_alpha" }, 202);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"alpha_ref",
			{ model: "h3-release-video", prompt: "a logo animation", task: "ref2va", references: [logo], wait: false },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.equal(calls.length, 1, "the reference is still submitted, only warned");
		assert.match(text, /alpha channel|transparent PNG/i);
		assert.match(text, /flat|opaque/i);
		assert.match(text, /vj_alpha/);
	});

	it("does not warn for an opaque PNG reference", async () => {
		const logo = join(tempRoot, "logo-opaque.png");
		writeFileSync(logo, pngWithColorType(2));
		const { fetchImpl } = makeFetch((call) => {
			if (call.method === "POST") return jsonResponse({ ...queuedJob, id: "vj_opaque" }, 202);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"opaque_ref",
			{ model: "h3-release-video", prompt: "a logo animation", task: "ref2va", references: [logo], wait: false },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.ok(!/alpha channel|transparent PNG/i.test(text), text);
		assert.match(text, /vj_opaque/);
	});

	it("does not poll when wait is false", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) {
				return jsonResponse({ ...queuedJob, id: "vj_nowait" }, 202);
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		const out = await tool.execute(
			"call_4",
			{ model: "h3-release-video", prompt: "a cat", wait: false },
			undefined,
			undefined,
			toolCtx as never,
		);
		assert.equal(calls.length, 1);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /Video job submitted/);
		assert.match(text, /vj_nowait/);
		assert.match(text, /status=queued/);
		assert.match(text, /--job vj_nowait/);
	});

	it("uses a fresh Idempotency-Key UUID for each submit and never reuses it", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) {
				return jsonResponse({ ...queuedJob, id: "vj_idem" }, 202);
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		for (const index of [1, 2]) {
			await tool.execute(
				`call_idem_${index}`,
				{ model: "h3-release-video", prompt: "a cat", wait: false },
				undefined,
				undefined,
				toolCtx as never,
			);
		}
		assert.equal(calls.length, 2);
		const first = calls[0]!.idempotencyKey;
		const second = calls[1]!.idempotencyKey;
		assert.match(first ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
		assert.match(second ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
		assert.notEqual(first, second);
	});

	it("omits X-Account-Id when no active account is set", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST") return jsonResponse({ ...queuedJob, id: "vj_noacct" }, 202);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		await tool.execute(
			"call_5",
			{ model: "h3-release-video", prompt: "a cat", wait: false },
			undefined,
			undefined,
			toolCtx as never,
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.accountId, null);
	});
});

describe("qdiv0_video validation", () => {
	const invalidCases: Array<{ name: string; params: Record<string, unknown>; pattern: RegExp; usage?: boolean }> = [
		{ name: "missing model", params: { prompt: "a cat" }, pattern: /Usage: \/qdiv0:video/, usage: true },
		{ name: "missing prompt", params: { model: "h3-release-video" }, pattern: /Usage: \/qdiv0:video/, usage: true },
		{
			name: "unknown task",
			params: { model: "h3-release-video", prompt: "a cat", task: "i2v" },
			pattern: /task must be t2va, fl2va or ref2va/,
		},
		{
			name: "duration below range",
			params: { model: "h3-release-video", prompt: "a cat", duration: 3 },
			pattern: /duration must be an integer from 4 to 15/,
		},
		{
			name: "duration above range",
			params: { model: "h3-release-video", prompt: "a cat", duration: 16 },
			pattern: /duration must be an integer from 4 to 15/,
		},
		{
			name: "duration not integer",
			params: { model: "h3-release-video", prompt: "a cat", duration: 4.5 },
			pattern: /duration must be an integer from 4 to 15/,
		},
		{
			name: "unknown aspect_ratio",
			params: { model: "h3-release-video", prompt: "a cat", aspect_ratio: "2:1" },
			pattern: /aspect_ratio must be one of adaptive, 21:9, 16:9, 4:3, 1:1, 3:4, 9:16/,
		},
		{
			name: "short_edge without adaptive",
			params: { model: "h3-release-video", prompt: "a cat", short_edge: 768 },
			pattern: /short_edge requires aspect_ratio "adaptive"/,
		},
		{
			name: "short_edge without adaptive explicit",
			params: { model: "h3-release-video", prompt: "a cat", aspect_ratio: "16:9", short_edge: 480 },
			pattern: /short_edge requires aspect_ratio "adaptive"/,
		},
		{
			name: "invalid short_edge value",
			params: { model: "h3-release-video", prompt: "a cat", aspect_ratio: "adaptive", short_edge: 500 },
			pattern: /short_edge must be 480 or 768/,
		},
		{
			name: "prompt over 7000 characters",
			params: { model: "h3-release-video", prompt: "x".repeat(7001) },
			pattern: /at most 7000 characters/,
		},
		{
			name: "missing reference file",
			params: { model: "h3-release-video", prompt: "a cat", references: [join(tempRoot, "nope.png")] },
			pattern: /Reference image not found/,
		},
		{
			name: "reference is a directory",
			params: { model: "h3-release-video", prompt: "a cat", references: [tempRoot] },
			pattern: /Reference image is not a file/,
		},
		{
			name: "unknown action",
			params: { jobId: "vj_1", action: "delete" },
			pattern: /action must be status, cancel or download/,
		},
	];

	for (const invalid of invalidCases) {
		it(`rejects ${invalid.name} with a warning and makes no request`, async () => {
			const { fetchImpl, calls } = makeFetch((call) => {
				throw new Error(`no request expected, got ${call.method} ${call.url}`);
			});
			const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
			const out = await tool.execute("bad", invalid.params, undefined, undefined, toolCtx as never);
			const text = out.content[0]?.text ?? "";
			assert.match(text, invalid.pattern);
			if (!invalid.usage) assert.match(text, missingReferenceMessage);
			assert.equal(calls.length, 0);
		});
	}

	it("rejects a reference image larger than 30 MB with no request", async () => {
		const bigPath = join(tempRoot, "big.png");
		writeFileSync(bigPath, Buffer.alloc(0));
		truncateSync(bigPath, 30 * 1024 * 1024 + 1);
		const { fetchImpl, calls } = makeFetch(() => {
			throw new Error("no request expected");
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"bad_size",
			{ model: "h3-release-video", prompt: "a cat", references: [bigPath] },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /limit is 31457280 bytes \(30 MB\)/);
		assert.match(text, /Nothing was sent/);
		assert.equal(calls.length, 0);
	});

	it("rejects an unreadable reference image with no request", async () => {
		const { fetchImpl, calls } = makeFetch(() => {
			throw new Error("no request expected");
		});
		const tool = makeVideoTool({
			fetchImpl,
			readStoredCredential: noStoredCredential,
			fsOps: {
				stat: async () => ({ isFile: () => true, size: 4 }),
				readFile: async () => {
					throw new Error("EACCES: permission denied");
				},
			},
		});
		const out = await tool.execute(
			"bad_read",
			{ model: "h3-release-video", prompt: "a cat", references: [join(tempRoot, "secret.png")] },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /Reference image is not readable/);
		assert.match(text, /Nothing was sent/);
		assert.equal(calls.length, 0);
	});

	it("warns without a request when no personal key is available", async () => {
		delete process.env[QDIV0_USER_API_KEY_ENV];
		const { fetchImpl, calls } = makeFetch(() => {
			throw new Error("no request expected");
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"no_key",
			{ model: "h3-release-video", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		assert.equal(out.content[0]?.text ?? "", MISSING_KEY_MESSAGE);
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0_video honest reporting", () => {
	it("shows the gateway message and a hint for a 400 short_edge rejection", async () => {
		const gatewayMessage = "short_edge requires adaptive aspect_ratio";
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: gatewayMessage }, 400));
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"err_400",
			{ model: "h3-release-video", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.ok(text.includes(gatewayMessage), text);
		assert.match(text, /HTTP 400/);
		assert.match(text, /Hint:.*short_edge/);
		assert.ok(!text.includes("Video job submitted"));
	});

	it("shows the gateway message and a hint for a 400 task rejection", async () => {
		const gatewayMessage = "task must be t2va, fl2va, or ref2va";
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: gatewayMessage }, 400));
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"err_task",
			{ model: "h3-release-video", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.ok(text.includes(gatewayMessage), text);
		assert.match(text, /Hint:.*task/);
	});

	it("explains the personal key requirement on 401 without leaking the key", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: "unauthorized" }, 401));
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"err_401",
			{ model: "h3-release-video", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /qdiv0 video jobs require a personal uk_ key/);
		assert.match(text, /HTTP 401/);
		assert.ok(!text.includes(fakeUserKey));
	});

	it("reports a failed job error and never claims success", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) return jsonResponse({ ...queuedJob, id: "vj_fail" }, 202);
			if (call.url === `${jobsUrl}/vj_fail`) {
				return jsonResponse({ ...queuedJob, id: "vj_fail", status: "failed", error: "Video generation failed at the runtime" });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			readStoredCredential: noStoredCredential,
			sleep: async () => {},
		});
		const out = await tool.execute(
			"fail_job",
			{ model: "h3-release-video", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /Video job vj_fail failed: Video generation failed at the runtime/);
		assert.doesNotMatch(text, /succeeded/i);
		assert.doesNotMatch(text, /Saved \d+ bytes/i);
		assert.ok(!calls.some((call) => call.url.endsWith("/content")));
	});

	it("appends a subscription AI-credit hint when a public model fails on balance or billing", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) return jsonResponse({ ...queuedJob, id: "vj_balance", model: "public:h3-lite" }, 202);
			if (call.url === `${jobsUrl}/vj_balance`) {
				return jsonResponse({
					...queuedJob,
					id: "vj_balance",
					model: "public:h3-lite",
					status: "failed",
					error: "Insufficient balance or video billing unavailable",
				});
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential, sleep: async () => {} });
		const out = await tool.execute(
			"balance_hint",
			{ model: "public:h3-lite", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /Video job vj_balance failed: Insufficient balance or video billing unavailable/);
		assert.ok(text.includes("subscription:h3-lite"), text);
		assert.match(text, /AI credits/i);
		assert.equal(calls.filter((call) => call.method === "POST").length, 1, "must never resubmit");
	});

	it("adds the billing hint on a submission error that mentions balance", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ message: "Insufficient balance or video billing unavailable" }, 402));
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"balance_submit",
			{ model: "public:h3-lite", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.ok(text.includes("subscription:h3-lite"), text);
		assert.match(text, /AI credits/i);
		assert.equal(calls.length, 1);
	});

	it("adds no billing hint for an unrelated failure", async () => {
		const { fetchImpl } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) return jsonResponse({ ...queuedJob, id: "vj_rt", model: "subscription:minimax/h3-lite" }, 202);
			if (call.url === `${jobsUrl}/vj_rt`) {
				return jsonResponse({ ...queuedJob, id: "vj_rt", status: "failed", error: "Video generation failed at the runtime" });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential, sleep: async () => {} });
		const out = await tool.execute(
			"runtime_fail",
			{ model: "subscription:minimax/h3-lite", prompt: "a cat" },
			undefined,
			undefined,
			toolCtx as never,
		);
		assert.ok(!/AI credits/i.test(out.content[0]?.text ?? ""));
	});

	it("reports a still-running job on timeout with jobId and how to check later, without cancelling or resubmitting", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) return jsonResponse({ ...queuedJob, id: "vj_slow" }, 202);
			if (call.url === `${jobsUrl}/vj_slow`) return jsonResponse({ ...queuedJob, id: "vj_slow", status: "queued" });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const sleeps: number[] = [];
		const tool = makeVideoTool({
			fetchImpl,
			readStoredCredential: noStoredCredential,
			pollIntervalMs: 1000,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		const out = await tool.execute(
			"timeout_job",
			{ model: "h3-release-video", prompt: "a cat", timeoutMs: 5000 },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /vj_slow/);
		assert.match(text, /still running/);
		assert.match(text, /after waiting 5000 ms/);
		assert.match(text, /not cancelled or resubmitted/i);
		assert.match(text, /--job vj_slow/);
		assert.match(text, /status/);
		const posts = calls.filter((call) => call.method === "POST");
		assert.equal(posts.length, 1, "must not resubmit");
		assert.ok(!calls.some((call) => call.url.endsWith("/cancel")));
		assert.ok(!calls.some((call) => call.url.endsWith("/content")));
		assert.equal(
			sleeps.reduce((sum, value) => sum + value, 0),
			5000,
		);
	});

	it("clamps timeoutMs below 5000 to 5000 and above 1800000 to 1800000", async () => {
		for (const [requested, expected, pollIntervalMs] of [
			[1, 5000, 5000],
			[9_999_999, 1_800_000, 1_000_000],
		] as const) {
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.method === "POST") return jsonResponse({ ...queuedJob, id: "vj_clamp" }, 202);
				return jsonResponse({ ...queuedJob, id: "vj_clamp", status: "running" });
			});
			const sleeps: number[] = [];
			const tool = makeVideoTool({
				fetchImpl,
				readStoredCredential: noStoredCredential,
				pollIntervalMs,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			});
			const out = await tool.execute(
				"clamp_timeout",
				{ model: "h3-release-video", prompt: "a cat", timeoutMs: requested },
				undefined,
				undefined,
				toolCtx as never,
			);
			const text = out.content[0]?.text ?? "";
			assert.ok(text.includes(`after waiting ${expected} ms`), text);
			assert.equal(
				sleeps.reduce((sum, value) => sum + value, 0),
				expected,
			);
			assert.equal(calls.filter((call) => call.method === "POST").length, 1);
		}
	});
});

describe("qdiv0_video existing jobs", () => {
	it("reports job status by jobId without submitting", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === `${jobsUrl}/vj_status`) {
				return jsonResponse({
					id: "vj_status",
					model: "h3-release-video",
					status: "succeeded",
					task: "t2va",
					duration: 5,
					aspect_ratio: "16:9",
				});
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			accountId: () => "acc_1",
			readStoredCredential: noStoredCredential,
		});
		const out = await tool.execute(
			"status_job",
			{ jobId: "vj_status" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.method, "GET");
		assert.equal(calls[0]!.url, `${jobsUrl}/vj_status`);
		assert.equal(calls[0]!.auth, `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]!.accountId, "acc_1");
		assert.match(text, /Video job vj_status: status=succeeded/);
		assert.match(text, /model=h3-release-video/);
		assert.match(text, /task=t2va/);
		assert.match(text, /duration=5s/);
		assert.match(text, /aspect_ratio=16:9/);
	});

	it("reports the error of a failed job in status", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({
				id: "vj_bad",
				model: "h3-release-video",
				status: "failed",
				error: "Video generation failed at the runtime",
			}),
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute("status_bad", { jobId: "vj_bad" }, undefined, undefined, toolCtx as never);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /status=failed/);
		assert.ok(text.includes("Video generation failed at the runtime"));
		assert.doesNotMatch(text, /succeeded/i);
	});

	it("cancels a job and reports the returned job status", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === `${jobsUrl}/vj_cancel/cancel`) {
				return jsonResponse({ id: "vj_cancel", status: "cancelled", cancel_requested: true });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({
			fetchImpl,
			accountId: () => "acc_1",
			readStoredCredential: noStoredCredential,
		});
		const out = await tool.execute(
			"cancel_job",
			{ jobId: "vj_cancel", action: "cancel" },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.url, `${jobsUrl}/vj_cancel/cancel`);
		assert.equal(calls[0]!.auth, `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]!.accountId, "acc_1");
		assert.match(text, /status=cancelled/);
		assert.match(text, /cancel_requested=true/);
	});

	it("downloads an existing succeeded job to outputPath with size and path", async () => {
		const mp4 = Buffer.from("EXISTING_JOB_MP4");
		const outPath = join(tempRoot, "existing.mp4");
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === `${jobsUrl}/vj_dl`) {
				return jsonResponse({ id: "vj_dl", model: "h3-release-video", status: "succeeded" });
			}
			if (call.url === `${jobsUrl}/vj_dl/content`) {
				return jsonResponse({ url: `${jobsUrl}/vj_dl/content/file`, download_url: `${jobsUrl}/vj_dl/content/file` });
			}
			if (call.url === `${jobsUrl}/vj_dl/content/file`) return new Response(mp4, { status: 200 });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"download_job",
			{ jobId: "vj_dl", action: "download", outputPath: outPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.equal(calls.filter((call) => call.method === "POST").length, 0);
		assert.ok(existsSync(outPath));
		assert.deepEqual(readFileSync(outPath), mp4);
		assert.ok(text.includes(outPath));
		assert.ok(text.includes(`${mp4.length} bytes`));
		assert.match(text, /Video job vj_dl succeeded/);
	});

	it("does not download a job that is still running", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === `${jobsUrl}/vj_wait`) {
				return jsonResponse({ id: "vj_wait", model: "h3-release-video", status: "running" });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"download_running",
			{ jobId: "vj_wait", action: "download", outputPath: join(tempRoot, "never.mp4") },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /still running/);
		assert.match(text, /not succeeded yet/);
		assert.match(text, /nothing was downloaded/i);
		assert.ok(!calls.some((call) => call.url.endsWith("/content")));
		assert.ok(!existsSync(join(tempRoot, "never.mp4")));
	});

	it("does not send the Authorization header to a different download host", async () => {
		const mp4 = Buffer.from("CDN_MP4");
		const outPath = join(tempRoot, "cdn.mp4");
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === `${jobsUrl}/vj_cdn`) {
				return jsonResponse({ id: "vj_cdn", model: "h3-release-video", status: "succeeded" });
			}
			if (call.url === `${jobsUrl}/vj_cdn/content`) {
				return jsonResponse({ url: "https://cdn.example.com/vj_cdn.mp4" });
			}
			if (call.url === "https://cdn.example.com/vj_cdn.mp4") return new Response(mp4, { status: 200 });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"download_cdn",
			{ jobId: "vj_cdn", action: "download", outputPath: outPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const download = calls.find((call) => call.url === "https://cdn.example.com/vj_cdn.mp4");
		assert.ok(download);
		assert.equal(download.auth, null);
		assert.deepEqual(readFileSync(outPath), mp4);
		assert.ok(out.content[0]?.text ?? "".includes(outPath));
	});
});

describe("qdiv0:video command", () => {
	interface RegisteredCommand {
		description: string;
		handler(args: string, ctx: any): Promise<void>;
	}

	function makeCommand(options: Qdiv0VideoOptions): {
		command: RegisteredCommand;
		notifications: Array<{ message: string; type?: string }>;
		ctx: ReturnType<typeof makeContext>;
	} {
		const commands = new Map<string, RegisteredCommand>();
		registerVideoCommands(
			{
				registerCommand(name, opts) {
					commands.set(name, opts as RegisteredCommand);
				},
			},
			options,
		);
		const command = commands.get("qdiv0:video");
		assert.ok(command, "qdiv0:video must be registered");
		const notifications: Array<{ message: string; type?: string }> = [];
		const ctx = makeContext();
		ctx.ui.notify = (message: string, type?: string) => {
			notifications.push({ message, type });
		};
		return { command, notifications, ctx };
	}

	it("runs the model + prompt happy path from quoted command arguments", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) return jsonResponse({ ...queuedJob, id: "vj_cmd" }, 202);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const { command, notifications, ctx } = makeCommand({
			fetchImpl,
			accountId: () => "acc_1",
			readStoredCredential: noStoredCredential,
			cwd: tempRoot,
		});
		const outPath = join(tempRoot, "from-command.mp4");
		await command.handler(
			`h3-release-video "a cat surfing" --task ref2va --duration 6 --aspect-ratio 9:16 --output ${outPath} --no-wait`,
			ctx,
		);
		assert.equal(calls.length, 1);
		const form = calls[0]!.form;
		assert.ok(form);
		assert.equal(fieldOf(form!, "model"), "h3-release-video");
		assert.equal(fieldOf(form!, "prompt"), "a cat surfing");
		assert.equal(fieldOf(form!, "task"), "ref2va");
		assert.equal(fieldOf(form!, "duration"), "6");
		assert.equal(fieldOf(form!, "aspect_ratio"), "9:16");
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]!.type, "info");
		assert.match(notifications[0]!.message, /vj_cmd/);
		assert.match(notifications[0]!.message, /submitted/i);
	});

	it("warns with usage and makes no request when arguments are missing", async () => {
		const { fetchImpl, calls } = makeFetch(() => {
			throw new Error("no request expected");
		});
		const { command, notifications, ctx } = makeCommand({
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		await command.handler("", ctx);
		assert.equal(calls.length, 0);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]!.type, "warning");
		assert.match(notifications[0]!.message, /Usage: \/qdiv0:video/);
	});

	it("returns a warning level and makes no request when validation fails", async () => {
		const { fetchImpl, calls } = makeFetch(() => {
			throw new Error("no request expected");
		});
		const { command, notifications, ctx } = makeCommand({
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		await command.handler("h3-release-video a-cat --task i2v", ctx);
		assert.equal(calls.length, 0);
		assert.equal(notifications[0]!.type, "warning");
		assert.match(notifications[0]!.message, /task must be t2va, fl2va or ref2va/);
	});

	it("handles --job cancel through the command", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === `${jobsUrl}/vj_9/cancel`) {
				return jsonResponse({ id: "vj_9", status: "cancelled", cancel_requested: true });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const { command, notifications, ctx } = makeCommand({
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		await command.handler("--job vj_9 cancel", ctx);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, `${jobsUrl}/vj_9/cancel`);
		assert.equal(notifications[0]!.type, "info");
		assert.match(notifications[0]!.message, /status=cancelled/);
	});
});

function makeAudioJobFetch(mp4: Buffer, jobId: string) {
	return makeFetch((call) => {
		if (call.method === "POST" && call.url === jobsUrl) {
			return jsonResponse({ ...queuedJob, id: jobId }, 202);
		}
		if (call.url === `${jobsUrl}/${jobId}`) {
			return jsonResponse({ ...queuedJob, id: jobId, status: "succeeded" });
		}
		if (call.url === `${jobsUrl}/${jobId}/content`) {
			return jsonResponse({ url: `${jobsUrl}/${jobId}/content/file` });
		}
		if (call.url === `${jobsUrl}/${jobId}/content/file`) {
			return new Response(new Uint8Array(mp4), { status: 200 });
		}
		throw new Error(`unexpected request ${call.method} ${call.url}`);
	});
}

function makeFfmpegRunner(
	respond: (command: string, args: string[]) => Qdiv0CommandResult | Promise<Qdiv0CommandResult>,
): { ffmpegRunner: Qdiv0CommandRunner; calls: Array<{ command: string; args: string[] }> } {
	const calls: Array<{ command: string; args: string[] }> = [];
	const ffmpegRunner: Qdiv0CommandRunner = async (command, args) => {
		calls.push({ command, args });
		return respond(command, args);
	};
	return { ffmpegRunner, calls };
}

const ffmpegSuccessStderr =
	"Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'vj.mp4':\n  Duration: 00:00:15.08, start: 0.000000, bitrate: 1000 kb/s\n" +
	"Input #1, mp3, from 'voice.mp3':\n  Duration: 00:00:15.04, start: 0.000000, bitrate: 128 kb/s\n" +
	"size=       0kB time=00:00:15.04 bitrate=   0.1kbits/s speed= 120x\n";

function successRunner(writeBytes = "COMBINED_MP4"): {
	ffmpegRunner: Qdiv0CommandRunner;
	calls: Array<{ command: string; args: string[] }>;
} {
	return makeFfmpegRunner((_command, args) => {
		const outPath = args[args.length - 1]!;
		writeFileSync(outPath, Buffer.from(writeBytes));
		return { ok: true, code: 0, stderr: ffmpegSuccessStderr };
	});
}

describe("qdiv0_video audio mixing", () => {
	it("mixes the voice into the default temp video and reports path, size and duration", async () => {
		const mp4 = Buffer.from("NATIVE_MP4");
		const voice = join(tempRoot, "mix-voice.mp3");
		writeFileSync(voice, Buffer.from("VOICE_BYTES"));
		const { fetchImpl, calls } = makeAudioJobFetch(mp4, "vj_mix");
		const { ffmpegRunner, calls: ffmpegCalls } = successRunner("MIXED_MP4");
		const tool = makeVideoTool({
			fetchImpl,
			ffmpegRunner,
			readStoredCredential: noStoredCredential,
			tempDir: tempRoot,
			sleep: async () => {},
		});
		const out = await tool.execute(
			"audio_mix",
			{ model: "h3-release-video", prompt: "a cat", audio: voice },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		const expectedFinal = join(tempRoot, "qdiv0-video", "vj_mix-with-audio.mp4");
		const expectedRaw = join(tempRoot, "qdiv0-video", "vj_mix.mp4");
		assert.ok(existsSync(expectedFinal), text);
		assert.equal(readFileSync(expectedFinal, "utf8"), "MIXED_MP4");
		assert.equal(existsSync(expectedRaw), false, "the raw video must be cleaned up after combining");
		assert.ok(text.includes(expectedFinal), text);
		assert.match(text, /duration 15\.04s/);
		assert.match(text, new RegExp(`${Buffer.byteLength("MIXED_MP4")} bytes`));
		assert.match(text, /mixed with voice at 1\.0 and video audio at 0\.35/);
		assert.equal(calls.filter((call) => call.method === "POST").length, 1);
		assert.equal(ffmpegCalls.length, 1);
		const { command, args } = ffmpegCalls[0]!;
		assert.equal(command, "ffmpeg");
		const joined = args.join(" ");
		assert.ok(args.includes("-i"), "ffmpeg gets input files");
		assert.ok(args.includes(expectedRaw), "ffmpeg reads the downloaded raw video");
		assert.ok(args.includes(voice), "ffmpeg reads the voice audio");
		assert.match(joined, /volume=0\.35/);
		assert.match(joined, /volume=1(\.0)?/);
		assert.match(joined, /amix/);
		assert.match(joined, /-c:v copy/);
		assert.match(joined, /-c:a aac/);
		assert.match(joined, /-b:a 192k/);
		assert.match(joined, /-ar 48000/);
		assert.match(joined, /-ac 2/);
		assert.match(joined, /-shortest/);
		assert.notEqual(args[args.length - 1], expectedFinal, "ffmpeg writes a partial file first");
		assert.equal(args[args.length - 1]!.endsWith(".mp4"), true);
		const files = existsSync(join(tempRoot, "qdiv0-video")) ? readdirSync(join(tempRoot, "qdiv0-video")) : [];
		assert.equal(files.some((name) => name.includes("partial")), false, "no partial file may remain");
	});

	it("mixes at a custom volume to outputPath when given", async () => {
		const mp4 = Buffer.from("NATIVE_MP4");
		const voice = join(tempRoot, "custom-voice.wav");
		writeFileSync(voice, Buffer.from("WAV_BYTES"));
		const { fetchImpl } = makeAudioJobFetch(mp4, "vj_custom");
		const { ffmpegRunner, calls: ffmpegCalls } = successRunner("CUSTOM_MP4");
		const tool = makeVideoTool({
			fetchImpl,
			ffmpegRunner,
			readStoredCredential: noStoredCredential,
			tempDir: tempRoot,
			sleep: async () => {},
		});
		const outputPath = join(tempRoot, "audio-out", "combined.mp4");
		const out = await tool.execute(
			"audio_custom_volume",
			{ model: "h3-release-video", prompt: "a cat", audio: voice, videoAudioVolume: 0.5, outputPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.ok(existsSync(outputPath), text);
		assert.equal(readFileSync(outputPath, "utf8"), "CUSTOM_MP4");
		assert.ok(text.includes(outputPath));
		assert.match(text, /duration 15\.04s/);
		assert.match(text, /video audio at 0\.5/);
		assert.equal(ffmpegCalls.length, 1);
		const args = ffmpegCalls[0]!.args;
		assert.match(args.join(" "), /volume=0\.5/);
		const dirFiles = readdirSync(join(tempRoot, "audio-out"));
		assert.deepEqual(dirFiles, ["combined.mp4"], "raw and partial files must be cleaned up");
	});

	it("replaces the native video audio when audioMode is replace", async () => {
		const mp4 = Buffer.from("NATIVE_MP4");
		const voice = join(tempRoot, "replace-voice.m4a");
		writeFileSync(voice, Buffer.from("M4A_BYTES"));
		const { fetchImpl } = makeAudioJobFetch(mp4, "vj_replace");
		const { ffmpegRunner, calls: ffmpegCalls } = successRunner("REPLACED_MP4");
		const tool = makeVideoTool({
			fetchImpl,
			ffmpegRunner,
			readStoredCredential: noStoredCredential,
			tempDir: tempRoot,
			sleep: async () => {},
		});
		const outputPath = join(tempRoot, "replace-out.mp4");
		const out = await tool.execute(
			"audio_replace",
			{ model: "h3-release-video", prompt: "a cat", audio: voice, audioMode: "replace", outputPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.ok(existsSync(outputPath), text);
		assert.match(text, /replaced with voice/);
		assert.equal(ffmpegCalls.length, 1);
		const joined = ffmpegCalls[0]!.args.join(" ");
		assert.ok(!/amix|volume=/.test(joined), "replace must not mix the native audio");
		assert.match(joined, /-map 0:v:0/);
		assert.match(joined, /-map 1:a:0/);
		assert.match(joined, /-c:v copy/);
		assert.match(joined, /-shortest/);
	});

	it("validates the audio options before any request or ffmpeg call", async () => {
		const voice = join(tempRoot, "valid.mp3");
		writeFileSync(voice, Buffer.from("VOICE"));
		const cases: Array<{ name: string; params: Record<string, unknown>; pattern: RegExp; fsOps?: Qdiv0VideoOptions["fsOps"] }> = [
			{
				name: "missing audio",
				params: { audio: join(tempRoot, "nope.mp3") },
				pattern: /Audio file not found/,
			},
			{
				name: "audio is a directory",
				params: { audio: tempRoot },
				pattern: /Audio path is not a file/,
			},
			{
				name: "unsupported extension",
				params: { audio: join(tempRoot, "notes.txt") },
				pattern: /Unsupported audio format/,
			},
			{
				name: "unreadable audio",
				params: { audio: voice },
				pattern: /Audio file is not readable/,
				fsOps: {
					readFile: async () => {
						throw new Error("EACCES: permission denied");
					},
				},
			},
			{
				name: "invalid audioMode",
				params: { audio: voice, audioMode: "fade" },
				pattern: /audioMode must be mix or replace/,
			},
			{
				name: "volume below range",
				params: { audio: voice, videoAudioVolume: -0.1 },
				pattern: /videoAudioVolume must be a number from 0 to 1/,
			},
			{
				name: "volume above range",
				params: { audio: voice, videoAudioVolume: 1.5 },
				pattern: /videoAudioVolume must be a number from 0 to 1/,
			},
			{
				name: "volume not a number",
				params: { audio: voice, videoAudioVolume: "loud" },
				pattern: /videoAudioVolume must be a number from 0 to 1/,
			},
			{
				name: "volume with replace",
				params: { audio: voice, audioMode: "replace", videoAudioVolume: 0.5 },
				pattern: /only valid with audioMode "mix"/,
			},
			{
				name: "audioMode without audio",
				params: { audioMode: "mix" },
				pattern: /audioMode requires audio/,
			},
			{
				name: "videoAudioVolume without audio",
				params: { videoAudioVolume: 0.5 },
				pattern: /videoAudioVolume requires audio/,
			},
		];
		writeFileSync(join(tempRoot, "notes.txt"), Buffer.from("not audio"));
		for (const invalid of cases) {
			const { fetchImpl, calls } = makeFetch(() => {
				throw new Error(`no request expected for ${invalid.name}`);
			});
			const { ffmpegRunner, calls: ffmpegCalls } = makeFfmpegRunner(() => {
				throw new Error(`no ffmpeg expected for ${invalid.name}`);
			});
			const tool = makeVideoTool({
				fetchImpl,
				ffmpegRunner,
				readStoredCredential: noStoredCredential,
				fsOps: invalid.fsOps,
			});
			const out = await tool.execute(
				"invalid_audio",
				{ model: "h3-release-video", prompt: "a cat", outputPath: join(tempRoot, "never-audio.mp4"), ...invalid.params },
				undefined,
				undefined,
				toolCtx as never,
			);
			const text = out.content[0]?.text ?? "";
			assert.match(text, invalid.pattern, invalid.name);
			assert.match(text, /Nothing was sent/, invalid.name);
			assert.equal(calls.length, 0, invalid.name);
			assert.equal(ffmpegCalls.length, 0, invalid.name);
			assert.equal(existsSync(join(tempRoot, "never-audio.mp4")), false, invalid.name);
		}
	});

	it("reports a missing ffmpeg as an error and leaves no combined or partial file", async () => {
		const mp4 = Buffer.from("NATIVE_MP4");
		const voice = join(tempRoot, "missing-ffmpeg.mp3");
		writeFileSync(voice, Buffer.from("VOICE"));
		const { fetchImpl } = makeAudioJobFetch(mp4, "vj_no_ffmpeg");
		const { ffmpegRunner } = makeFfmpegRunner(() => ({
			ok: false,
			missing: true,
			error: "spawn ffmpeg ENOENT",
		}));
		const tool = makeVideoTool({
			fetchImpl,
			ffmpegRunner,
			readStoredCredential: noStoredCredential,
			tempDir: tempRoot,
			sleep: async () => {},
		});
		const outDir = join(tempRoot, "no-ffmpeg-out");
		const outputPath = join(outDir, "combined.mp4");
		const out = await tool.execute(
			"no_ffmpeg",
			{ model: "h3-release-video", prompt: "a cat", audio: voice, outputPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /ffmpeg/i);
		assert.match(text, /not found|install/i);
		assert.doesNotMatch(text, /succeeded/i);
		assert.equal(existsSync(outputPath), false);
		assert.equal(existsSync(outDir) ? readdirSync(outDir).length : 0, 0, "no raw or partial file may remain");
	});

	it("reports an ffmpeg failure with its detail and leaves no partial file", async () => {
		const mp4 = Buffer.from("NATIVE_MP4");
		const voice = join(tempRoot, "fail-ffmpeg.ogg");
		writeFileSync(voice, Buffer.from("VOICE"));
		const { fetchImpl } = makeAudioJobFetch(mp4, "vj_ffmpeg_fail");
		const { ffmpegRunner } = makeFfmpegRunner(() => ({
			ok: false,
			code: 1,
			stderr: "Invalid data found when processing input",
		}));
		const tool = makeVideoTool({
			fetchImpl,
			ffmpegRunner,
			readStoredCredential: noStoredCredential,
			tempDir: tempRoot,
			sleep: async () => {},
		});
		const outDir = join(tempRoot, "ffmpeg-fail-out");
		const outputPath = join(outDir, "combined.mp4");
		const out = await tool.execute(
			"ffmpeg_fail",
			{ model: "h3-release-video", prompt: "a cat", audio: voice, outputPath },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /ffmpeg/i);
		assert.match(text, /Invalid data found when processing input/);
		assert.doesNotMatch(text, /succeeded/i);
		assert.equal(existsSync(outputPath), false);
		assert.equal(existsSync(outDir) ? readdirSync(outDir).length : 0, 0, "no raw or partial file may remain");
	});

	it("parses the audio flags in /qdiv0:video and submits without ffmpeg on --no-wait", async () => {
		const voice = join(tempRoot, "cmd-voice.flac");
		writeFileSync(voice, Buffer.from("FLAC"));
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.method === "POST" && call.url === jobsUrl) {
				return jsonResponse({ ...queuedJob, id: "vj_cmd_audio" }, 202);
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const { ffmpegRunner, calls: ffmpegCalls } = makeFfmpegRunner(() => {
			throw new Error("no ffmpeg expected with --no-wait");
		});
		const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
		registerVideoCommands(
			{ registerCommand: (name, opts) => void commands.set(name, opts as never) },
			{ fetchImpl, ffmpegRunner, readStoredCredential: noStoredCredential, cwd: tempRoot },
		);
		const notes: Array<{ message: string; type?: string }> = [];
		const ctx = makeContext();
		ctx.ui.notify = (message: string, type?: string) => {
			notes.push({ message, type });
		};
		await commands.get("qdiv0:video")?.handler(
			`h3-release-video "a cat" --audio "${voice}" --audio-mode mix --video-audio-volume 0.2 --no-wait`,
			ctx,
		);
		assert.equal(notes.length, 1);
		assert.equal(notes[0]!.type, "info");
		assert.equal(calls.length, 1);
		assert.equal(ffmpegCalls.length, 0);
	});
});

const videoAliasCatalog = {
	endpoints: [
		{
			name: "public:h3-lite",
			state: "running",
			enabled: true,
			endpoint_type: "public_model",
			workload_kind: "video-generation",
			model_ids: ["h3-lite"],
		},
		{
			name: "subscription:minimax/h3-lite",
			state: "running",
			enabled: true,
			endpoint_type: "subscription",
			workload_kind: "video-generation",
			model_ids: ["subscription:minimax/h3-lite"],
		},
	],
};

describe("qdiv0_video model aliases", () => {
	it("resolves a short alias to the subscription endpoint before submitting", async () => {
		const { fetchImpl, calls } = makeFetch(
			(call) => {
				if (call.method === "POST" && call.url === jobsUrl) {
					return jsonResponse({ ...queuedJob, id: "vj_alias", model: "subscription:minimax/h3-lite" }, 202);
				}
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			},
			{ servingCatalog: videoAliasCatalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"alias",
			{ model: "h3-lite", prompt: "a cat", wait: false },
			undefined,
			undefined,
			toolCtx as never,
		);
		const text = out.content[0]?.text ?? "";
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.method, "GET");
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(calls[0]!.auth, `Bearer ${fakeUserKey}`);
		assert.equal(calls[1]!.method, "POST");
		assert.equal(fieldOf(calls[1]!.form!, "model"), "subscription:minimax/h3-lite");
		assert.match(text, /vj_alias/);
	});

	it("prefers an unprefixed deployment over public: after the subscription endpoint", async () => {
		const catalog = {
			endpoints: [
				{
					name: "public:h3-lite",
					state: "running",
					enabled: true,
					endpoint_type: "public_model",
					workload_kind: "video-generation",
					model_ids: ["h3-lite"],
				},
				{
					name: "my-h3-lite",
					state: "running",
					enabled: true,
					workload_kind: "video-generation",
					model_ids: ["my-h3-lite"],
				},
			],
		};
		const { fetchImpl, calls } = makeFetch(
			(call) => {
				if (call.method === "POST" && call.url === jobsUrl) {
					return jsonResponse({ ...queuedJob, id: "vj_unprefixed" }, 202);
				}
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			},
			{ servingCatalog: catalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		await tool.execute("alias_unprefixed", { model: "h3-lite", prompt: "a cat", wait: false }, undefined, undefined, toolCtx as never);
		assert.equal(fieldOf(calls[1]!.form!, "model"), "my-h3-lite");
	});

	it("falls back to the public: endpoint when no subscription or unprefixed match exists", async () => {
		const catalog = { endpoints: [videoAliasCatalog.endpoints[0]!] };
		const { fetchImpl, calls } = makeFetch(
			(call) => {
				if (call.method === "POST" && call.url === jobsUrl) {
					return jsonResponse({ ...queuedJob, id: "vj_public" }, 202);
				}
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			},
			{ servingCatalog: catalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		await tool.execute("alias_public", { model: "h3-lite", prompt: "a cat", wait: false }, undefined, undefined, toolCtx as never);
		assert.equal(fieldOf(calls[1]!.form!, "model"), "public:h3-lite");
	});

	it("uses an exact serving endpoint name as-is even when a subscription variant exists", async () => {
		const catalog = {
			endpoints: [
				{ name: "h3-release-video", workload_kind: "video-generation" },
				{ name: "subscription:minimax/h3-release-video", endpoint_type: "subscription", workload_kind: "video-generation" },
			],
		};
		const { fetchImpl, calls } = makeFetch(
			(call) => {
				if (call.method === "POST" && call.url === jobsUrl) {
					return jsonResponse({ ...queuedJob, id: "vj_exact" }, 202);
				}
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			},
			{ servingCatalog: catalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		await tool.execute("alias_exact", { model: "h3-release-video", prompt: "a cat", wait: false }, undefined, undefined, toolCtx as never);
		assert.equal(calls.length, 2);
		assert.equal(fieldOf(calls[1]!.form!, "model"), "h3-release-video");
	});

	it("fails with the candidate names when an alias is ambiguous and sends nothing paid", async () => {
		const catalog = {
			endpoints: [
				{ name: "subscription:minimax/h3-lite", endpoint_type: "subscription", workload_kind: "video-generation" },
				{ name: "subscription:other/h3-lite", endpoint_type: "subscription", workload_kind: "video-generation" },
			],
		};
		const { fetchImpl, calls } = makeFetch(
			() => {
				throw new Error("no paid request expected");
			},
			{ servingCatalog: catalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute("alias_ambiguous", { model: "h3-lite", prompt: "a cat" }, undefined, undefined, toolCtx as never);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /several serving endpoints|ambiguous/i);
		assert.ok(text.includes("subscription:minimax/h3-lite"), text);
		assert.ok(text.includes("subscription:other/h3-lite"), text);
		assert.match(text, /Nothing was sent/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.method, "GET");
		assert.ok(!calls.some((call) => call.method === "POST"));
	});

	it("fails with the candidate names when no serving endpoint matches the alias", async () => {
		const { fetchImpl, calls } = makeFetch(
			() => {
				throw new Error("no paid request expected");
			},
			{ servingCatalog: videoAliasCatalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute("alias_none", { model: "unknown-video", prompt: "a cat" }, undefined, undefined, toolCtx as never);
		const text = out.content[0]?.text ?? "";
		assert.match(text, /unknown-video/);
		assert.ok(text.includes("public:h3-lite"), text);
		assert.ok(text.includes("subscription:minimax/h3-lite"), text);
		assert.match(text, /Nothing was sent/);
		assert.equal(calls.length, 1);
		assert.ok(!calls.some((call) => call.method === "POST"));
	});

	it("uses a prefixed serving name as-is without a catalog lookup", async () => {
		const { fetchImpl, calls } = makeFetch(
			(call) => {
				if (call.method === "POST" && call.url === jobsUrl) {
					return jsonResponse({ ...queuedJob, id: "vj_prefixed" }, 202);
				}
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			},
			{ servingCatalog: videoAliasCatalog, recordCatalog: true },
		);
		const tool = makeVideoTool({ fetchImpl, readStoredCredential: noStoredCredential });
		await tool.execute(
			"alias_prefixed",
			{ model: "public:h3-lite", prompt: "a cat", wait: false },
			undefined,
			undefined,
			toolCtx as never,
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, jobsUrl);
		assert.equal(fieldOf(calls[0]!.form!, "model"), "public:h3-lite");
	});
});
