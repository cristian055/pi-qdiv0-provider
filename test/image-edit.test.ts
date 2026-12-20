import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import { qdiv0ImageResult, registerImageTools } from "../src/image.ts";
import {
	MAX_IMAGE_EDIT_BYTES,
	qdiv0ImageEditResult,
	registerImageEditCommands,
	registerImageEditTools,
	type Qdiv0ImageEditToolDefinition,
} from "../src/image-edit.ts";

const fakeUserKey = "uk_dummy_image_edit_key_do_not_leak_111";
const editsUrl = `${QDIV0_BASE_URL}/images/edits`;
const generationsUrl = `${QDIV0_BASE_URL}/images/generations`;
const servingUrl = `${QDIV0_BASE_URL}/serving-endpoints`;

interface RecordedCall {
	url: string;
	method: string;
	headers: Headers;
	body: unknown;
	form: FormData | undefined;
}

function makeFetch(
	respond: (call: RecordedCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const call: RecordedCall = {
			url: String(input),
			method: init?.method ?? "GET",
			headers,
			body: init?.body,
			form: init?.body instanceof FormData ? init.body : undefined,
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

function pngBytes(): Buffer {
	const buffer = Buffer.alloc(16);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
	buffer.write("test", 8, "ascii");
	return buffer;
}

function jpegBytes(): Buffer {
	return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
}

function imageResponse(bytes: Buffer, contentType = "image/png"): Response {
	return jsonResponse({ data: [{ b64_json: bytes.toString("base64"), content_type: contentType }] });
}

function multipleImageResponse(entries: Array<{ bytes: Buffer; contentType: string }>): Response {
	return jsonResponse({
		data: entries.map((entry) => ({
			b64_json: entry.bytes.toString("base64"),
			content_type: entry.contentType,
		})),
	});
}

const tempRoot = mkdtempSync(join(tmpdir(), "qdiv0-image-edit-test-"));
const sampleImage = join(tempRoot, "source.png");
const sampleMask = join(tempRoot, "mask.png");
const wrongType = join(tempRoot, "note.txt");
const folderPath = join(tempRoot, "folder");
const bigImage = join(tempRoot, "big.png");
writeFileSync(sampleImage, pngBytes());
writeFileSync(sampleMask, pngBytes());
writeFileSync(wrongType, "not an image");
mkdirSync(folderPath, { recursive: true });
writeFileSync(bigImage, pngBytes());
truncateSync(bigImage, MAX_IMAGE_EDIT_BYTES + 1);

const noStoredCredential = () => undefined;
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

function fakeCtx(options: { cwd?: string; key?: string } = {}) {
	return {
		cwd: options.cwd ?? tempRoot,
		modelRegistry: {
			getApiKeyForProvider: async () => options.key,
			getProviderAuth: async () => undefined,
		},
		ui: { notify: (_message: string, _type?: string) => {} },
	};
}

function makeEditTool(
	options: Parameters<typeof registerImageEditTools>[1] = {},
): Qdiv0ImageEditToolDefinition {
	const registered: Qdiv0ImageEditToolDefinition[] = [];
	registerImageEditTools({ registerTool: (tool) => void registered.push(tool) }, options);
	assert.equal(registered.length, 1);
	return registered[0]!;
}

function makeImageTool(options: Parameters<typeof registerImageTools>[1] = {}) {
	const registered: any[] = [];
	registerImageTools({ registerTool: (tool) => void registered.push(tool) }, options);
	assert.equal(registered.length, 1);
	return registered[0] as {
		execute(
			id: string,
			params: Record<string, unknown>,
			signal: undefined,
			update: undefined,
			ctx: unknown,
		): Promise<{ content: Array<{ text: string }> }>;
	};
}

function formField(form: FormData | undefined, name: string): string | undefined {
	const value = form?.get(name);
	return typeof value === "string" ? value : undefined;
}

async function formBlobBytes(form: FormData | undefined, name: string): Promise<Buffer> {
	const value = form?.get(name);
	assert.ok(value instanceof Blob, `${name} must be a Blob/File`);
	return Buffer.from(await value.arrayBuffer());
}

const imageCatalog = {
	endpoints: [
		{
			name: "public:h3-image",
			state: "running",
			enabled: true,
			endpoint_type: "public_model",
			workload_kind: "image-generation",
			model_ids: ["minimax/h3-image"],
			public_image_price_tiers_eur: [
				{ max_pixels: 1048576, generation_per_image: 0.04, editing_per_image: 0.06 },
				{ max_pixels: 1458000, generation_per_image: 0.09, editing_per_image: 0.12 },
				{ max_pixels: 2097152, generation_per_image: 0.2, editing_per_image: 0.25 },
			],
		},
		{
			name: "subscription:minimax/h3-image",
			state: "running",
			enabled: true,
			endpoint_type: "subscription",
			workload_kind: "image-generation",
			model_ids: ["subscription:minimax/h3-image"],
		},
	],
};

describe("qdiv0_image_edit registration", () => {
	it("registers the command and the tool with model, prompt and image required", () => {
		const commands = new Map<string, { description: string; handler: Function }>();
		registerImageEditCommands({
			registerCommand: (name, options) => void commands.set(name, options as never),
		});
		assert.ok(commands.has("qdiv0:image-edit"));

		const tool = makeEditTool();
		assert.equal(tool.name, "qdiv0_image_edit");
		assert.deepEqual(tool.parameters.required, ["model", "prompt", "image"]);
		assert.ok(tool.parameters.properties.model);
		assert.ok(tool.parameters.properties.prompt);
		assert.ok(tool.parameters.properties.image);
		assert.ok(tool.parameters.properties.mask);
		assert.ok(tool.parameters.properties.strength);
		assert.ok(tool.parameters.properties.size);
		assert.ok(tool.parameters.properties.seed);
		assert.ok(tool.parameters.properties.num_inference_steps);
		assert.ok(tool.parameters.properties.guidance_scale);
		assert.ok(tool.parameters.properties.outputPath);
		assert.equal(tool.parameters.properties.strength.minimum, 0);
		assert.equal(tool.parameters.properties.strength.maximum, 1);
		assert.equal(tool.parameters.properties.num_inference_steps.minimum, 1);
		assert.equal(tool.parameters.properties.num_inference_steps.maximum, 200);
		assert.equal(tool.parameters.properties.guidance_scale.minimum, 0);
		assert.equal(tool.parameters.properties.guidance_scale.maximum, 20);
		assert.equal(tool.parameters.additionalProperties, false);
	});

	it("warns with usage and sends nothing when model, prompt or image is missing", async () => {
		for (const args of ["", "public:h3-image", `public:h3-image "${sampleImage}"`, `public:h3-image "a cat"`]) {
			const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
			const result = await qdiv0ImageEditResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning", args);
			assert.match(result.text, /Usage: \/qdiv0:image-edit/);
			assert.match(result.text, /Nothing was sent/);
			assert.equal(calls.length, 0);
		}

		const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
		const tool = makeEditTool({ fetchImpl, readStoredCredential: noStoredCredential });
		for (const params of [
			{ prompt: "a cat", image: sampleImage },
			{ model: "public:h3-image", image: sampleImage },
			{ model: "public:h3-image", prompt: "a cat" },
		]) {
			const out = await tool.execute("missing", params, undefined, undefined, fakeCtx());
			assert.match(out.content[0]!.text, /Usage: \/qdiv0:image-edit/);
			assert.match(out.content[0]!.text, /Nothing was sent/);
		}
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0 image edit validation", () => {
	it("rejects missing, non-file, wrong-type, unreadable and oversized images or masks before any request", async () => {
		const missing = join(tempRoot, "does-not-exist.png");
		const cases: Array<{
			params: Record<string, unknown>;
			pattern: RegExp;
			options?: Parameters<typeof registerImageEditTools>[1];
		}> = [
			{ params: { model: "public:h3-image", prompt: "x", image: missing }, pattern: /not found|Nothing was sent/ },
			{ params: { model: "public:h3-image", prompt: "x", image: folderPath }, pattern: /not a file|Nothing was sent/ },
			{ params: { model: "public:h3-image", prompt: "x", image: wrongType }, pattern: /Unsupported image type|Nothing was sent/ },
			{ params: { model: "public:h3-image", prompt: "x", image: bigImage }, pattern: /limit|No|Nothing was sent/ },
			{
				params: { model: "public:h3-image", prompt: "x", image: sampleImage },
				pattern: /not readable|Nothing was sent/,
				options: { fsOps: { readFile: async () => { throw new Error("EACCES"); } } },
			},
			{ params: { model: "public:h3-image", prompt: "x", image: sampleImage, mask: missing }, pattern: /Mask file not found|Nothing was sent/ },
			{ params: { model: "public:h3-image", prompt: "x", image: sampleImage, mask: folderPath }, pattern: /Mask path is not a file|Nothing was sent/ },
			{ params: { model: "public:h3-image", prompt: "x", image: sampleImage, mask: wrongType }, pattern: /Unsupported image type|Nothing was sent/ },
			{ params: { model: "public:h3-image", prompt: "x", image: sampleImage, mask: bigImage }, pattern: /limit|Nothing was sent/ },
			{
				params: { model: "public:h3-image", prompt: "x", image: sampleImage, mask: sampleMask },
				pattern: /Mask file is not readable|Nothing was sent/,
				options: { fsOps: { readFile: async () => { throw new Error("EACCES"); } } },
			},
		];
		for (const entry of cases) {
			const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
			const tool = makeEditTool({
				fetchImpl,
				readStoredCredential: noStoredCredential,
				...entry.options,
			});
			const out = await tool.execute("invalid", entry.params, undefined, undefined, fakeCtx());
			const text = out.content[0]!.text;
			assert.match(text, entry.pattern, JSON.stringify(entry.params));
			assert.match(text, /Nothing was sent/, JSON.stringify(entry.params));
			assert.equal(calls.length, 0, JSON.stringify(entry.params));
		}
	});

	it("rejects out-of-range strength, steps, guidance, seed and size before any request", async () => {
		const output = join(tempRoot, "never-created.png");
		const invalidParams = [
			{ strength: -0.1 },
			{ strength: 1.1 },
			{ strength: "0.5" },
			{ strength: Number.NaN },
			{ num_inference_steps: 0 },
			{ num_inference_steps: 201 },
			{ num_inference_steps: 1.5 },
			{ guidance_scale: -0.1 },
			{ guidance_scale: 20.1 },
			{ guidance_scale: "3" },
			{ seed: 1.5 },
			{ size: "big" },
			{ size: "0x1024" },
		];
		for (const extra of invalidParams) {
			const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
			const tool = makeEditTool({ fetchImpl, readStoredCredential: noStoredCredential });
			const out = await tool.execute(
				"range",
				{ model: "public:h3-image", prompt: "x", image: sampleImage, outputPath: output, ...extra },
				undefined,
				undefined,
				fakeCtx(),
			);
			assert.match(out.content[0]!.text, /Nothing was sent/, JSON.stringify(extra));
			assert.equal(calls.length, 0, JSON.stringify(extra));
			assert.equal(existsSync(output), false, JSON.stringify(extra));
		}

		const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
		const result = await qdiv0ImageEditResult(
			`public:h3-image "${sampleImage}" "x" --strength 2 --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /Nothing was sent/);
		assert.equal(calls.length, 0);
		assert.equal(existsSync(output), false);
	});

	it("warns without a request when no personal key resolves", async () => {
		delete process.env[QDIV0_USER_API_KEY_ENV];
		try {
			const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
			const result = await qdiv0ImageEditResult(
				`public:h3-image "${sampleImage}" "x"`,
				fakeCtx(),
				{ fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(result.level, "warning");
			assert.equal(result.text, MISSING_KEY_MESSAGE);
			assert.equal(calls.length, 0);
		} finally {
			process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		}
	});
});

describe("qdiv0 image edit request and output", () => {
	it("posts multipart with exact field names, account header, and writes numbered outputs with sizes", async () => {
		const first = pngBytes();
		const second = jpegBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === editsUrl) {
				return multipleImageResponse([
					{ bytes: first, contentType: "image/png" },
					{ bytes: second, contentType: "image/jpeg" },
				]);
			}
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const base = join(tempRoot, "edited.png");
		const result = await qdiv0ImageEditResult(
			`public:h3-image "${sampleImage}" "a cat" --mask "${sampleMask}" --strength 0.5 --size 1024x1024 --seed 7 --steps 8 --guidance-scale 3.5 --output "${base}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential, accountId: () => "acct_1" },
		);

		assert.equal(result.level, "info", result.text);
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, editsUrl);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]!.headers.get("x-account-id"), "acct_1");
		assert.notEqual(calls[0]!.headers.get("content-type"), "application/json");
		const form = calls[0]!.form;
		assert.ok(form, "body must be multipart FormData");
		assert.deepEqual(
			Array.from(form.keys()).sort(),
			[
				"guidance_scale",
				"image",
				"mask",
				"model",
				"num_inference_steps",
				"prompt",
				"seed",
				"size",
				"strength",
			],
		);
		assert.equal(formField(form, "model"), "public:h3-image");
		assert.equal(formField(form, "prompt"), "a cat");
		assert.equal(formField(form, "strength"), "0.5");
		assert.equal(formField(form, "size"), "1024x1024");
		assert.equal(formField(form, "seed"), "7");
		assert.equal(formField(form, "num_inference_steps"), "8");
		assert.equal(formField(form, "guidance_scale"), "3.5");
		assert.deepEqual(await formBlobBytes(form, "image"), pngBytes());
		assert.deepEqual(await formBlobBytes(form, "mask"), pngBytes());
		assert.equal((form.get("image") as File).name, "source.png");
		assert.equal((form.get("mask") as File).name, "mask.png");

		const firstPath = join(tempRoot, "edited-1.png");
		const secondPath = join(tempRoot, "edited-2.jpg");
		assert.equal(existsSync(firstPath), true);
		assert.equal(existsSync(secondPath), true);
		assert.deepEqual(readFileSync(firstPath), first);
		assert.deepEqual(readFileSync(secondPath), second);
		assert.match(result.text, /edited-1\.png/);
		assert.match(result.text, /edited-2\.jpg/);
		assert.match(result.text, new RegExp(`${first.length} bytes`));
		assert.match(result.text, new RegExp(`${second.length} bytes`));
		assert.match(result.text, /public:h3-image/);
		assert.match(result.text, /euro balance/);
		assert.match(result.text, /estimate from the serving catalog/i);
		assert.match(result.text, /€0\.06/);
		assert.match(result.text, /€0\.12/);
		assert.match(result.text, /editing/);
		assert.equal(result.text.includes(fakeUserKey), false);
		assert.equal(calls[1]!.url, servingUrl);
	});

	it("tool maps parameters and the command parses flags into the same result", async () => {
		const bytes = pngBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === editsUrl) return imageResponse(bytes);
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeEditTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const output = join(tempRoot, "tool-edit.png");
		const out = await tool.execute(
			"edit-1",
			{ model: "public:h3-image", prompt: "a cat", image: sampleImage, outputPath: output },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(out.content[0]!.text, /tool-edit\.png/);
		assert.equal(existsSync(output), true);
		assert.equal(calls.length, 2);
		const toolForm = calls[0]!.form;
		assert.deepEqual(Array.from(toolForm!.keys()).sort(), ["image", "model", "prompt"]);
		assert.equal(formField(toolForm, "prompt"), "a cat");

		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const commandOutput = join(tempRoot, "cmd-edit.png");
		registerImageEditCommands(
			{ registerCommand: (name, options) => void commands.set(name, options as never) },
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const notes: string[] = [];
		const commandCtx = { ...fakeCtx(), ui: { notify: (message: string) => notes.push(message) } };
		await commands
			.get("qdiv0:image-edit")
			?.handler(
				`public:h3-image "${sampleImage}" "a cat" --mask "${sampleMask}" --strength 0.4 --size 512x512 --seed 3 --steps 4 --guidance-scale 2.5 --output "${commandOutput}"`,
				commandCtx,
			);
		assert.match(notes[0]!, /cmd-edit\.png/);
		assert.equal(existsSync(commandOutput), true);
		const commandForm = calls[2]!.form;
		assert.equal(formField(commandForm, "strength"), "0.4");
		assert.equal(formField(commandForm, "size"), "512x512");
		assert.equal(formField(commandForm, "seed"), "3");
		assert.equal(formField(commandForm, "num_inference_steps"), "4");
		assert.equal(formField(commandForm, "guidance_scale"), "2.5");
		assert.equal(formField(commandForm, "prompt"), "a cat");
	});

	it("saves a single image to the exact outputPath when one image is returned", async () => {
		const bytes = pngBytes();
		const { fetchImpl } = makeFetch((call) => {
			if (call.url === editsUrl) return imageResponse(bytes);
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const output = join(tempRoot, "single-edit.png");
		const result = await qdiv0ImageEditResult(
			`public:h3-image "${sampleImage}" "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "info", result.text);
		assert.deepEqual(readFileSync(output), bytes);
		assert.match(result.text, /Image edited with public:h3-image: saved/);
		assert.match(result.text, new RegExp(`${bytes.length} bytes`));
	});
});

describe("qdiv0 image edit errors and timeout", () => {
	it("treats empty, invalid and non-base64 payloads as errors and writes no file", async () => {
		const output = join(tempRoot, "payload-never.png");
		const badResponses: Array<() => Response> = [
			() => jsonResponse({ data: [] }),
			() => jsonResponse({ data: [{ url: "https://example.test/x.png" }] }),
			() => jsonResponse({ nope: true }),
			() => jsonResponse({ data: [{ b64_json: "not base64!!" }] }),
			() => jsonResponse({ data: [{ b64_json: "====" }] }),
			() => new Response("", { status: 200 }),
			() => new Response("<html>not json</html>", { status: 200 }),
		];
		for (const response of badResponses) {
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.url === editsUrl) return response();
				if (call.url === servingUrl) return jsonResponse(imageCatalog);
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			});
			const result = await qdiv0ImageEditResult(
				`public:h3-image "${sampleImage}" "a cat" --output "${output}"`,
				fakeCtx(),
				{ fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /Image edit failed/);
			assert.doesNotMatch(result.text, /saved/i);
			assert.equal(existsSync(output), false);
			assert.equal(calls.some((call) => call.url === editsUrl), true);
			assert.equal(calls.filter((call) => call.url === editsUrl).length, 1);
		}
	});

	it("explains the personal key requirement on 401 and 403 and never leaks the key", async () => {
		for (const status of [401, 403]) {
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.url === editsUrl) return jsonResponse({ message: "forbidden" }, status);
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			});
			const output = join(tempRoot, `auth-${status}.png`);
			const result = await qdiv0ImageEditResult(
				`public:h3-image "${sampleImage}" "a cat" --output "${output}"`,
				fakeCtx(),
				{ fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /personal uk_ key/);
			assert.match(result.text, new RegExp(`HTTP ${status}`));
			assert.equal(result.text.includes(fakeUserKey), false);
			assert.equal(existsSync(output), false);
			assert.equal(calls.length, 1);
		}
	});

	it("names the catalog subscription variant on 402 and never retries", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === editsUrl) return jsonResponse({ message: "Insufficient balance" }, 402);
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const output = join(tempRoot, "billing-edit.png");
		const result = await qdiv0ImageEditResult(
			`public:h3-image "${sampleImage}" "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "error");
		assert.match(result.text, /Insufficient balance/);
		assert.match(result.text, /subscription:minimax\/h3-image/);
		assert.match(result.text, /AI credits/);
		assert.match(result.text, /HTTP 402/);
		assert.doesNotMatch(result.text, /saved/i);
		assert.equal(existsSync(output), false);
		assert.equal(calls.filter((call) => call.url === editsUrl).length, 1);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.url, servingUrl);
	});

	it("reports a gateway failure and a timeout clearly without writing a file", async () => {
		const output = join(tempRoot, "failed-edit.png");
		const { fetchImpl } = makeFetch((call) => {
			if (call.url === editsUrl) return jsonResponse({ message: "runtime failure" }, 502);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const failed = await qdiv0ImageEditResult(
			`public:h3-image "${sampleImage}" "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(failed.level, "error");
		assert.match(failed.text, /Image edit failed/);
		assert.match(failed.text, /HTTP 502/);
		assert.equal(existsSync(output), false);

		const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			})) as typeof fetch;
		const timedOut = await qdiv0ImageEditResult(
			`public:h3-image "${sampleImage}" "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl: hangingFetch, readStoredCredential: noStoredCredential, timeoutMs: 10 },
		);
		assert.equal(timedOut.level, "error");
		assert.match(timedOut.text, /Image edit failed/);
		assert.match(timedOut.text, /timed out after 10 ms/);
		assert.equal(existsSync(output), false);
	});
});

describe("image tools model aliases", () => {
	it("resolves a short alias for image edits to the subscription endpoint before posting", async () => {
		const bytes = pngBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			if (call.url === editsUrl) return imageResponse(bytes);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const output = join(tempRoot, "alias-edit.png");
		const result = await qdiv0ImageEditResult(
			`h3-image "${sampleImage}" "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "info", result.text);
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(calls[0]!.method, "GET");
		assert.equal(calls[1]!.url, editsUrl);
		assert.equal(formField(calls[1]!.form, "model"), "subscription:minimax/h3-image");
		assert.match(result.text, /subscription:minimax\/h3-image/);
		assert.match(result.text, /AI credits/);
		assert.match(result.text, /no price is reported/);
		assert.deepEqual(readFileSync(output), bytes);
	});

	it("uses an exact serving endpoint name and a prefixed name as-is", async () => {
		const exactCatalog = {
			endpoints: [
				{ name: "h3-image", workload_kind: "image-generation" },
				{
					name: "subscription:minimax/h3-image",
					endpoint_type: "subscription",
					workload_kind: "image-generation",
				},
			],
		};
		const exactFetch = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(exactCatalog);
			if (call.url === editsUrl) return imageResponse(pngBytes());
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		await qdiv0ImageEditResult(`h3-image "${sampleImage}" "a cat"`, fakeCtx(), {
			fetchImpl: exactFetch.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(exactFetch.calls.length, 2);
		assert.equal(exactFetch.calls[0]!.url, servingUrl);
		assert.equal(formField(exactFetch.calls[1]!.form, "model"), "h3-image");

		const prefixedFetch = makeFetch((call) => {
			if (call.url === editsUrl) return imageResponse(pngBytes());
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		await qdiv0ImageEditResult(`public:h3-image "${sampleImage}" "a cat"`, fakeCtx(), {
			fetchImpl: prefixedFetch.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(prefixedFetch.calls.length, 2);
		assert.equal(prefixedFetch.calls[0]!.url, editsUrl);
		assert.equal(formField(prefixedFetch.calls[0]!.form, "model"), "public:h3-image");
	});

	it("fails with candidate names on an ambiguous or unmatched alias before any paid request", async () => {
		const ambiguousCatalog = {
			endpoints: [
				{ name: "subscription:minimax/h3-image", endpoint_type: "subscription", workload_kind: "image-generation" },
				{ name: "subscription:other/h3-image", endpoint_type: "subscription", workload_kind: "image-generation" },
			],
		};
		const output = join(tempRoot, "ambiguous-edit.png");
		const ambiguous = makeFetch(() => jsonResponse(ambiguousCatalog));
		const ambiguousResult = await qdiv0ImageEditResult(
			`h3-image "${sampleImage}" "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl: ambiguous.fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(ambiguousResult.level, "warning");
		assert.match(ambiguousResult.text, /several serving endpoints|ambiguous/i);
		assert.ok(ambiguousResult.text.includes("subscription:minimax/h3-image"));
		assert.ok(ambiguousResult.text.includes("subscription:other/h3-image"));
		assert.match(ambiguousResult.text, /Nothing was sent/);
		assert.equal(ambiguous.calls.length, 1);
		assert.equal(ambiguous.calls[0]!.url, servingUrl);
		assert.equal(ambiguous.calls.some((call) => call.method === "POST"), false);
		assert.equal(existsSync(output), false);

		const unmatched = makeFetch(() => jsonResponse(imageCatalog));
		const unmatchedResult = await qdiv0ImageEditResult(
			`nope-image "${sampleImage}" "a cat"`,
			fakeCtx(),
			{ fetchImpl: unmatched.fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(unmatchedResult.level, "warning");
		assert.match(unmatchedResult.text, /nope-image/);
		assert.ok(unmatchedResult.text.includes("public:h3-image"), unmatchedResult.text);
		assert.ok(unmatchedResult.text.includes("subscription:minimax/h3-image"), unmatchedResult.text);
		assert.match(unmatchedResult.text, /Nothing was sent/);
		assert.equal(unmatched.calls.length, 1);
		assert.equal(unmatched.calls[0]!.url, servingUrl);
		assert.equal(unmatched.calls.some((call) => call.method === "POST"), false);
	});

	it("keeps the personal-key 401 and 403 error when an alias catalog read rejects", async () => {
		for (const status of [401, 403]) {
			const image = makeFetch((call) => {
				if (call.url === servingUrl) return jsonResponse({ message: "forbidden" }, status);
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			});
			const imageResult = await qdiv0ImageResult('h3-image "a cat"', fakeCtx(), {
				fetchImpl: image.fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(imageResult.level, "error");
			assert.match(imageResult.text, /personal uk_ key/);
			assert.match(imageResult.text, new RegExp(`HTTP ${status}`));
			assert.equal(imageResult.text.includes(fakeUserKey), false);
			assert.equal(image.calls.length, 1);
			assert.equal(image.calls[0]!.url, servingUrl);
			assert.equal(image.calls.some((call) => call.method === "POST"), false);

			const edit = makeFetch((call) => {
				if (call.url === servingUrl) return jsonResponse({ message: "forbidden" }, status);
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			});
			const output = join(tempRoot, `alias-auth-${status}.png`);
			const editResult = await qdiv0ImageEditResult(
				`h3-image "${sampleImage}" "a cat" --output "${output}"`,
				fakeCtx(),
				{ fetchImpl: edit.fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(editResult.level, "error");
			assert.match(editResult.text, /personal uk_ key/);
			assert.match(editResult.text, new RegExp(`HTTP ${status}`));
			assert.equal(editResult.text.includes(fakeUserKey), false);
			assert.equal(edit.calls.length, 1);
			assert.equal(edit.calls[0]!.url, servingUrl);
			assert.equal(edit.calls.some((call) => call.method === "POST"), false);
			assert.equal(existsSync(output), false);
		}
	});

	it("resolves a short alias for qdiv0_image and keeps ambiguous or unmatched aliases unpaid", async () => {
		const bytes = pngBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			if (call.url === generationsUrl) return imageResponse(bytes);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const output = join(tempRoot, "alias-gen.png");
		const result = await qdiv0ImageResult(
			`h3-image "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "info", result.text);
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(calls[0]!.method, "GET");
		assert.equal(calls[1]!.url, generationsUrl);
		assert.deepEqual(JSON.parse(String(calls[1]!.body)), {
			model: "subscription:minimax/h3-image",
			prompt: "a cat",
		});
		assert.match(result.text, /subscription:minimax\/h3-image/);
		assert.match(result.text, /AI credits/);
		assert.match(result.text, /no price is reported/);
		assert.deepEqual(readFileSync(output), bytes);

		const ambiguousCatalog = {
			endpoints: [
				{ name: "subscription:minimax/h3-image", endpoint_type: "subscription", workload_kind: "image-generation" },
				{ name: "subscription:other/h3-image", endpoint_type: "subscription", workload_kind: "image-generation" },
			],
		};
		const ambiguous = makeFetch(() => jsonResponse(ambiguousCatalog));
		const ambiguousResult = await qdiv0ImageResult('h3-image "a cat"', fakeCtx(), {
			fetchImpl: ambiguous.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(ambiguousResult.level, "warning");
		assert.match(ambiguousResult.text, /several serving endpoints|ambiguous/i);
		assert.ok(ambiguousResult.text.includes("subscription:other/h3-image"));
		assert.match(ambiguousResult.text, /Nothing was sent/);
		assert.equal(ambiguous.calls.length, 1);
		assert.equal(ambiguous.calls.some((call) => call.method === "POST"), false);

		const unmatched = makeFetch(() => jsonResponse(imageCatalog));
		const unmatchedResult = await qdiv0ImageResult('missing-image "a cat"', fakeCtx(), {
			fetchImpl: unmatched.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(unmatchedResult.level, "warning");
		assert.match(unmatchedResult.text, /missing-image/);
		assert.ok(unmatchedResult.text.includes("public:h3-image"));
		assert.match(unmatchedResult.text, /Nothing was sent/);
		assert.equal(unmatched.calls.length, 1);
		assert.equal(unmatched.calls.some((call) => call.method === "POST"), false);
	});
});

describe("image model and price visibility", () => {
	it("matches price tier boundaries for generation and uses the lower tier on equality", async () => {
		const cases: Array<{ size: string; expected: string; tierPx: string; n?: number }> = [
			{ size: "1024x1024", expected: "€0.04", tierPx: "1048576" },
			{ size: "1200x1215", expected: "€0.09", tierPx: "1458000" },
			{ size: "1600x1000", expected: "€0.20", tierPx: "2097152" },
			{ size: "1024x1024", expected: "€0.08", tierPx: "1048576", n: 2 },
		];
		for (const entry of cases) {
			const bytes = pngBytes();
			const { fetchImpl, calls } = makeFetch((call) => {
				if (call.url === generationsUrl) {
					return entry.n === 2
						? multipleImageResponse([
								{ bytes, contentType: "image/png" },
								{ bytes, contentType: "image/png" },
							])
						: imageResponse(bytes);
				}
				if (call.url === servingUrl) return jsonResponse(imageCatalog);
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			});
			const output = join(tempRoot, `price-gen-${entry.size}-${entry.n ?? 1}.png`);
			const result = await qdiv0ImageResult(
				`public:h3-image "a cat" --size ${entry.size} --n ${entry.n ?? 1} --output "${output}"`,
				fakeCtx(),
				{ fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(result.level, "info", result.text);
			assert.equal(calls.length, 2);
			assert.equal(calls[0]!.url, generationsUrl);
			assert.equal(calls[1]!.url, servingUrl);
			assert.match(result.text, /public:h3-image/);
			assert.match(result.text, /euro balance/);
			assert.match(result.text, /estimate from the serving catalog/i);
			assert.match(result.text, /generation/);
			assert.ok(result.text.includes(entry.expected), `${result.text} should include ${entry.expected}`);
			assert.ok(result.text.includes(`tier up to ${entry.tierPx} px`), result.text);
		}
	});

	it("matches editing price tiers and reports no price when the area exceeds every tier", async () => {
		const cases: Array<{ size: string; expected?: string; tierPx?: string; noPrice?: boolean }> = [
			{ size: "1024x1024", expected: "€0.06", tierPx: "1048576" },
			{ size: "1200x1215", expected: "€0.12", tierPx: "1458000" },
			{ size: "1600x1000", expected: "€0.25", tierPx: "2097152" },
			{ size: "3000x3000", noPrice: true },
		];
		for (const entry of cases) {
			const { fetchImpl } = makeFetch((call) => {
				if (call.url === editsUrl) return imageResponse(pngBytes());
				if (call.url === servingUrl) return jsonResponse(imageCatalog);
				throw new Error(`unexpected request ${call.method} ${call.url}`);
			});
			const result = await qdiv0ImageEditResult(
				`public:h3-image "${sampleImage}" "a cat" --size ${entry.size}`,
				fakeCtx(),
				{ fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(result.level, "info", result.text);
			assert.match(result.text, /public:h3-image/);
			assert.match(result.text, /euro balance/);
			assert.match(result.text, /editing/);
			if (entry.noPrice) {
				assert.match(result.text, /no price is reported/);
				assert.doesNotMatch(result.text, /€/);
			} else {
				assert.ok(result.text.includes(entry.expected!), result.text);
				assert.ok(result.text.includes(`tier up to ${entry.tierPx} px`), result.text);
			}
		}
	});

	it("says no price is reported when the catalog has no tiers or no size was requested, and still succeeds", async () => {
		const noTiersCatalog = {
			endpoints: [
				{
					name: "public:h3-image",
					endpoint_type: "public_model",
					workload_kind: "image-generation",
					model_ids: ["minimax/h3-image"],
				},
			],
		};
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === generationsUrl) return imageResponse(pngBytes());
			if (call.url === servingUrl) return jsonResponse(noTiersCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const output = join(tempRoot, "no-tiers.png");
		const result = await qdiv0ImageResult(
			`public:h3-image "a cat" --size 1024x1024 --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "info", result.text);
		assert.equal(existsSync(output), true);
		assert.match(result.text, /no price is reported/);
		assert.doesNotMatch(result.text, /€/);
		assert.equal(calls.length, 2);

		const withoutSize = makeFetch((call) => {
			if (call.url === generationsUrl) return imageResponse(pngBytes());
			if (call.url === servingUrl) return jsonResponse(imageCatalog);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const noSizeResult = await qdiv0ImageResult('public:h3-image "a cat"', fakeCtx(), {
			fetchImpl: withoutSize.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(noSizeResult.level, "info", noSizeResult.text);
		assert.match(noSizeResult.text, /no price is reported/);
		assert.doesNotMatch(noSizeResult.text, /€/);

		const catalogFailure = makeFetch((call) => {
			if (call.url === generationsUrl) return imageResponse(pngBytes());
			throw new Error("catalog unavailable");
		});
		const failureResult = await qdiv0ImageResult(
			`public:h3-image "a cat" --size 1024x1024 --output "${join(tempRoot, "catalog-fail.png")}"`,
			fakeCtx(),
			{ fetchImpl: catalogFailure.fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(failureResult.level, "info", failureResult.text);
		assert.match(failureResult.text, /no price is reported/);
		assert.match(failureResult.text, /euro balance/);
	});
});

describe("qdiv0_image generation golden contract", () => {
	it("keeps old explicit model requests byte-identical and saves the returned bytes", async () => {
		const first = pngBytes();
		const second = jpegBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === generationsUrl) {
				return multipleImageResponse([
					{ bytes: first, contentType: "image/png" },
					{ bytes: second, contentType: "image/jpeg" },
				]);
			}
			if (call.url === servingUrl) return jsonResponse({ endpoints: [] });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const base = join(tempRoot, "golden.png");
		const result = await qdiv0ImageResult(
			`subscription:minimax/h3-image "two cats" --n 2 --size 512x512 --seed 7 --quality high --style vivid --steps 8 --guidance-scale 3.5 --output "${base}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "info", result.text);
		const post = calls.find((call) => call.url === generationsUrl);
		assert.ok(post);
		assert.equal(
			String(post.body),
			'{"model":"subscription:minimax/h3-image","prompt":"two cats","n":2,"seed":7,"num_inference_steps":8,"size":"512x512","quality":"high","style":"vivid","guidance_scale":3.5}',
		);
		assert.deepEqual(readFileSync(join(tempRoot, "golden-1.png")), first);
		assert.deepEqual(readFileSync(join(tempRoot, "golden-2.jpg")), second);

		const simpleFetch = makeFetch((call) => {
			if (call.url === generationsUrl) return imageResponse(first);
			if (call.url === servingUrl) return jsonResponse({ endpoints: [] });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const simpleOutput = join(tempRoot, "golden-simple.png");
		const simpleTool = makeImageTool({ fetchImpl: simpleFetch.fetchImpl, readStoredCredential: noStoredCredential });
		await simpleTool.execute(
			"golden-simple",
			{ model: "public:h3-image", prompt: "a cat", outputPath: simpleOutput },
			undefined,
			undefined,
			fakeCtx(),
		);
		const simplePost = simpleFetch.calls.find((call) => call.url === generationsUrl);
		assert.ok(simplePost);
		assert.equal(String(simplePost.body), '{"model":"public:h3-image","prompt":"a cat"}');
		assert.deepEqual(readFileSync(simpleOutput), first);
	});
});
