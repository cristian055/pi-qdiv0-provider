import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	qdiv0ImageResult,
	registerImageCommands,
	registerImageTools,
	type Qdiv0ImageToolDefinition,
} from "../src/image.ts";

const fakeUserKey = "uk_dummy_image_key_do_not_leak_111";
const imageUrl = `${QDIV0_BASE_URL}/images/generations`;
const servingUrl = `${QDIV0_BASE_URL}/serving-endpoints`;

interface RecordedCall {
	url: string;
	method: string;
	headers: Headers;
	body: unknown;
}

function makeFetch(respond: (call: RecordedCall) => Response | Promise<Response>): {
	fetchImpl: typeof fetch;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const call: RecordedCall = {
			url: String(input),
			method: init?.method ?? "GET",
			headers,
			body: init?.body,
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

function imageResponse(bytes: Buffer, contentType = "image/png"): Response {
	return jsonResponse({ data: [{ b64_json: bytes.toString("base64"), content_type: contentType }] });
}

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

const tempRoot = mkdtempSync(join(tmpdir(), "qdiv0-image-test-"));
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

function makeTool(options: Parameters<typeof registerImageTools>[1] = {}): Qdiv0ImageToolDefinition {
	const registered: Qdiv0ImageToolDefinition[] = [];
	registerImageTools({ registerTool: (tool) => void registered.push(tool) }, options);
	assert.equal(registered.length, 1);
	return registered[0]!;
}

const catalogFixture = {
	endpoints: [
		{
			name: "public:h3-image",
			state: "running",
			enabled: true,
			endpoint_type: "public_model",
			workload_kind: "image-generation",
			model_ids: ["minimax/h3-image"],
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

describe("qdiv0_image registration", () => {
	it("registers the command and the tool with model and prompt required", () => {
		const commands = new Map<string, { description: string; handler: Function }>();
		registerImageCommands({
			registerCommand: (name, options) => void commands.set(name, options as never),
		});
		assert.ok(commands.has("qdiv0:image"));

		const tool = makeTool();
		assert.equal(tool.name, "qdiv0_image");
		assert.deepEqual(tool.parameters.required, ["model", "prompt"]);
		assert.ok(tool.parameters.properties.model);
		assert.ok(tool.parameters.properties.prompt);
		assert.ok(tool.parameters.properties.n);
		assert.ok(tool.parameters.properties.size);
		assert.ok(tool.parameters.properties.outputPath);
		assert.equal((tool.parameters.properties.guidance_scale as { exclusiveMinimum?: number }).exclusiveMinimum, 0);
		assert.equal(tool.parameters.additionalProperties, false);
	});
});

describe("qdiv0 image generation", () => {
	it("warns with usage and sends nothing when model or prompt is missing", async () => {
		for (const args of ["", "h3-image", '"only prompt"']) {
			const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
			const result = await qdiv0ImageResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning");
			assert.match(result.text, /Usage: \/qdiv0:image/);
			assert.match(result.text, /Nothing was sent/);
			assert.equal(calls.length, 0);
		}
	});

	it("rejects invalid options before any request", async () => {
		const invalidArgs = [
			'h3-image "a cat" --n 0',
			'h3-image "a cat" --n two',
			'h3-image "a cat" --width -5',
			'h3-image "a cat" --seed 1.5',
			'h3-image "a cat" --guidance-scale 0',
			'h3-image "a cat" --unknown x',
			'h3-image "a cat" --n',
		];
		for (const args of invalidArgs) {
			const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
			const result = await qdiv0ImageResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning", args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("warns without a request when no personal key resolves", async () => {
		const { fetchImpl, calls } = makeFetch(() => imageResponse(pngBytes()));
		delete process.env[QDIV0_USER_API_KEY_ENV];
		try {
			const missing = await qdiv0ImageResult('h3-image "a cat"', fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(missing.level, "warning");
			assert.equal(missing.text, MISSING_KEY_MESSAGE);
		} finally {
			process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		}
		assert.equal(calls.length, 0);
	});

	it("posts the confirmed image request, saves the decoded image and reports path and bytes", async () => {
		const bytes = pngBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			return imageResponse(bytes);
		});
		const output = join(tempRoot, "cat.png");
		const result = await qdiv0ImageResult(
			`h3-image "a cat" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential, accountId: () => "acct_1" },
		);

		assert.equal(result.level, "info");
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(calls[0]!.method, "GET");
		const post = calls[1]!;
		assert.equal(post.url, imageUrl);
		assert.equal(post.method, "POST");
		assert.equal(post.headers.get("authorization"), `Bearer ${fakeUserKey}`);
		assert.equal(post.headers.get("x-account-id"), "acct_1");
		assert.equal(post.headers.get("content-type"), "application/json");
		assert.deepEqual(JSON.parse(String(post.body)), {
			model: "subscription:minimax/h3-image",
			prompt: "a cat",
		});
		assert.equal(existsSync(output), true);
		assert.deepEqual(readFileSync(output), bytes);
		assert.match(result.text, /cat\.png/);
		assert.match(result.text, new RegExp(`${bytes.length} bytes`));
		assert.equal(result.text.includes(fakeUserKey), false);
	});

	it("forwards the confirmed optional fields and numbers multiple images", async () => {
		const bytes = pngBytes();
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({
				data: [
					{ b64_json: bytes.toString("base64"), content_type: "image/png" },
					{ b64_json: bytes.toString("base64"), content_type: "image/jpeg" },
				],
			}),
		);
		const base = join(tempRoot, "multi.png");
		const result = await qdiv0ImageResult(
			`subscription:minimax/h3-image "two cats" --n 2 --size 512x512 --seed 7 --quality high --style vivid --steps 8 --guidance-scale 3.5 --output "${base}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);

		assert.equal(result.level, "info");
		assert.deepEqual(JSON.parse(String(calls[0]!.body)), {
			model: "subscription:minimax/h3-image",
			prompt: "two cats",
			n: 2,
			size: "512x512",
			seed: 7,
			quality: "high",
			style: "vivid",
			num_inference_steps: 8,
			guidance_scale: 3.5,
		});
		const first = join(tempRoot, "multi-1.png");
		const second = join(tempRoot, "multi-2.jpg");
		assert.equal(existsSync(first), true);
		assert.equal(existsSync(second), true);
		assert.match(result.text, new RegExp(first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(result.text, new RegExp(second.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	});

	it("explains the personal key requirement on 403 and never leaks the key", async () => {
		const { fetchImpl } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			return jsonResponse({ message: "forbidden" }, 403);
		});
		const result = await qdiv0ImageResult('h3-image "a cat"', fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
		assert.equal(result.text.includes(fakeUserKey), false);
	});

	it("reports a failed response as an error and never writes an image", async () => {
		const output = join(tempRoot, "never.png");
		const { fetchImpl } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			return jsonResponse({ message: "runtime failure" }, 502);
		});
		const result = await qdiv0ImageResult(`h3-image "a cat" --output "${output}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /Image generation failed/);
		assert.match(result.text, /HTTP 502/);
		assert.doesNotMatch(result.text, /saved/i);
		assert.equal(existsSync(output), false);
	});

	it("treats payloads without base64 image data as an error", async () => {
		for (const payload of [{ data: [] }, { data: [{ url: "https://example.test/x.png" }] }, { nope: true }]) {
			const { fetchImpl } = makeFetch((call) => {
				if (call.url === servingUrl) return jsonResponse(catalogFixture);
				return jsonResponse(payload);
			});
			const result = await qdiv0ImageResult('h3-image "a cat"', fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "error");
			assert.match(result.text, /Image generation failed/);
		}
	});

	it("names the catalog subscription variant when a balance failure occurs", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === imageUrl) return jsonResponse({ message: "Insufficient balance" }, 402);
			return jsonResponse(catalogFixture);
		});
		const output = join(tempRoot, "billing.png");
		const result = await qdiv0ImageResult(`public:h3-image "a cat" --output "${output}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.match(result.text, /Insufficient balance/);
		assert.match(result.text, /subscription:minimax\/h3-image/);
		assert.match(result.text, /AI credits/);
		assert.doesNotMatch(result.text, /saved/i);
		assert.equal(existsSync(output), false);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.url, servingUrl);
	});

	it("triggers the hint lookup on a bare HTTP 402 Payment required without naming a variant the catalog lacks", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === imageUrl) return new Response("Payment required", { status: 402 });
			return jsonResponse({
				endpoints: [
					{
						name: "public:flux-1-dev",
						state: "running",
						endpoint_type: "public_model",
						workload_kind: "image-generation",
						model_ids: ["black-forest-labs/FLUX.1-dev"],
					},
				],
			});
		});
		const result = await qdiv0ImageResult('public:h3-image "a cat"', fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /HTTP 402/);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.url, servingUrl);
		assert.doesNotMatch(result.text, /subscription:/);
		assert.match(result.text, /\/qdiv0:balance/);
		assert.doesNotMatch(result.text, /saved/i);
	});

	it("tool maps parameters and command parses flags into the same result", async () => {
		const bytes = pngBytes();
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			return imageResponse(bytes);
		});
		const tool = makeTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const output = join(tempRoot, "tool.png");
		const toolCtx = fakeCtx();
		const outputResult = await tool.execute(
			"call-1",
			{ model: "h3-image", prompt: "a cat", n: 1, outputPath: output },
			undefined,
			undefined,
			toolCtx,
		);
		assert.match(outputResult.content[0]!.text, /tool\.png/);
		assert.equal(existsSync(output), true);
		assert.equal(calls.filter((call) => call.url === imageUrl).length, 1);

		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const commandOutput = join(tempRoot, "cmd.png");
		registerImageCommands(
			{ registerCommand: (name, options) => void commands.set(name, options as never) },
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const notes: string[] = [];
		const commandCtx = { ...fakeCtx(), ui: { notify: (message: string) => notes.push(message) } };
		await commands.get("qdiv0:image")?.handler(`h3-image "a cat" --output "${commandOutput}"`, commandCtx);
		assert.match(notes[0]!, /cmd\.png/);
		assert.equal(existsSync(commandOutput), true);
	});
});
