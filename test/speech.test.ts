import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	qdiv0SpeechResult,
	registerSpeechCommands,
	registerSpeechTools,
	type Qdiv0SpeechToolDefinition,
} from "../src/speech.ts";

const fakeUserKey = "uk_dummy_speech_key_do_not_leak_111";
const speechUrl = `${QDIV0_BASE_URL}/audio/speech`;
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

function audioResponse(bytes = Buffer.from("ID3fake-audio-bytes"), contentType = "audio/mpeg"): Response {
	return new Response(bytes, { status: 200, headers: { "content-type": contentType } });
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

const tempRoot = mkdtempSync(join(tmpdir(), "qdiv0-speech-test-"));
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

function makeTool(options: Parameters<typeof registerSpeechTools>[1] = {}): Qdiv0SpeechToolDefinition {
	const registered: Qdiv0SpeechToolDefinition[] = [];
	registerSpeechTools({ registerTool: (tool) => void registered.push(tool) }, options);
	assert.equal(registered.length, 1);
	return registered[0]!;
}

const catalogFixture = {
	endpoints: [
		{
			name: "public:duende-expressive-1.7b-experimental",
			state: "running",
			enabled: true,
			endpoint_type: "public_model",
			workload_kind: "audio-generation",
			model_ids: ["valendra/duende-expressive-1.7b-experimental"],
		},
		{
			name: "subscription:valendra/duende-expressive-1.7b-experimental",
			state: "running",
			enabled: true,
			endpoint_type: "subscription",
			workload_kind: "audio-generation",
			model_ids: ["subscription:valendra/duende-expressive-1.7b-experimental"],
		},
	],
};

describe("qdiv0_speech registration", () => {
	it("registers the command and the tool with model and text required", () => {
		const commands = new Map<string, { description: string; handler: Function }>();
		registerSpeechCommands({
			registerCommand: (name, options) => void commands.set(name, options as never),
		});
		assert.ok(commands.has("qdiv0:speech"));

		const tool = makeTool();
		assert.equal(tool.name, "qdiv0_speech");
		assert.deepEqual(tool.parameters.required, ["model", "text"]);
		assert.ok(tool.parameters.properties.model);
		assert.ok(tool.parameters.properties.text);
		assert.ok(tool.parameters.properties.voice);
		assert.ok(tool.parameters.properties.outputPath);
		assert.equal((tool.parameters.properties.speed as { exclusiveMinimum?: number }).exclusiveMinimum, 0);
		assert.equal(tool.parameters.additionalProperties, false);
	});
});

describe("qdiv0 speech synthesis", () => {
	it("warns with usage and sends nothing when model or text is missing", async () => {
		for (const args of ["", "duende-expressive", '"only text"']) {
			const { fetchImpl, calls } = makeFetch(() => audioResponse());
			const result = await qdiv0SpeechResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning");
			assert.match(result.text, /Usage: \/qdiv0:speech/);
			assert.match(result.text, /Nothing was sent/);
			assert.equal(calls.length, 0);
		}
	});

	it("rejects invalid options before any request", async () => {
		const invalidArgs = [
			'duende-expressive "hello" --speed -1',
			'duende-expressive "hello" --speed 0',
			'duende-expressive "hello" --speed fast',
			'duende-expressive "hello" --seed 1.5',
			'duende-expressive "hello" --unknown x',
			'duende-expressive "hello" --voice',
		];
		for (const args of invalidArgs) {
			const { fetchImpl, calls } = makeFetch(() => audioResponse());
			const result = await qdiv0SpeechResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning", args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("warns without a request when no personal key resolves", async () => {
		const { fetchImpl, calls } = makeFetch(() => audioResponse());
		delete process.env[QDIV0_USER_API_KEY_ENV];
		try {
			const missing = await qdiv0SpeechResult('duende-expressive "hello"', fakeCtx(), {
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

	it("posts the confirmed speech request, saves the audio and reports path and bytes", async () => {
		const bytes = Buffer.from("ID3fake-speech-bytes");
		const { fetchImpl, calls } = makeFetch(() => audioResponse(bytes));
		const output = join(tempRoot, "voice.mp3");
		const result = await qdiv0SpeechResult(
			`duende-expressive "Hello there" --voice serena --language en --instructions "calm" --speed 1.2 --seed 7 --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential, accountId: () => "acct_1" },
		);

		assert.equal(result.level, "info");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, speechUrl);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]!.headers.get("x-account-id"), "acct_1");
		assert.equal(calls[0]!.headers.get("content-type"), "application/json");
		assert.deepEqual(JSON.parse(String(calls[0]!.body)), {
			model: "duende-expressive",
			input: "Hello there",
			voice: "serena",
			language: "en",
			instructions: "calm",
			response_format: "mp3",
			speed: 1.2,
			seed: 7,
		});
		assert.equal(existsSync(output), true);
		assert.deepEqual(readFileSync(output), bytes);
		assert.match(result.text, /voice\.mp3/);
		assert.match(result.text, new RegExp(`${bytes.length} bytes`));
		assert.equal(result.text.includes(fakeUserKey), false);
	});

	it("explains the personal key requirement on 401", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: "no" }, 401));
		const result = await qdiv0SpeechResult('duende-expressive "hi"', fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
	});

	it("reports an empty audio body as an error and never writes a file", async () => {
		const output = join(tempRoot, "empty.mp3");
		const { fetchImpl } = makeFetch(() => audioResponse(Buffer.alloc(0)));
		const result = await qdiv0SpeechResult(`duende-expressive "hi" --output "${output}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /Speech generation failed/);
		assert.doesNotMatch(result.text, /saved/i);
		assert.equal(existsSync(output), false);
	});

	it("names the catalog subscription variant when a credits failure occurs", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === speechUrl) return jsonResponse({ message: "Insufficient AI Credits" }, 402);
			return jsonResponse(catalogFixture);
		});
		const output = join(tempRoot, "credits.mp3");
		const result = await qdiv0SpeechResult(
			`public:duende-expressive-1.7b-experimental "hi" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "error");
		assert.match(result.text, /Insufficient AI Credits/);
		assert.match(result.text, /subscription:valendra\/duende-expressive-1\.7b-experimental/);
		assert.match(result.text, /AI credits/);
		assert.doesNotMatch(result.text, /saved/i);
		assert.equal(existsSync(output), false);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.url, servingUrl);
	});

	it("triggers the hint lookup on a bare HTTP 402 Payment required and names a catalog variant when known", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === speechUrl) return new Response("Payment required", { status: 402 });
			return jsonResponse(catalogFixture);
		});
		const result = await qdiv0SpeechResult(
			'public:duende-expressive-1.7b-experimental "hi"',
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "error");
		assert.match(result.text, /HTTP 402/);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.url, servingUrl);
		assert.match(result.text, /subscription:valendra\/duende-expressive-1\.7b-experimental/);
	});

	it("tool maps parameters and command parses flags into the same result", async () => {
		const bytes = Buffer.from("ID3tool");
		const { fetchImpl, calls } = makeFetch(() => audioResponse(bytes));
		const tool = makeTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const output = join(tempRoot, "tool.mp3");
		const toolResult = await tool.execute(
			"call-1",
			{ model: "duende-expressive", text: "hello", voice: "serena", outputPath: output },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(toolResult.content[0]!.text, /tool\.mp3/);
		assert.equal(existsSync(output), true);
		assert.equal(calls.length, 1);

		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const commandOutput = join(tempRoot, "cmd.mp3");
		registerSpeechCommands(
			{ registerCommand: (name, options) => void commands.set(name, options as never) },
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const notes: string[] = [];
		const commandCtx = { ...fakeCtx(), ui: { notify: (message: string) => notes.push(message) } };
		await commands.get("qdiv0:speech")?.handler(`duende-expressive "hello" --output "${commandOutput}"`, commandCtx);
		assert.match(notes[0]!, /cmd\.mp3/);
		assert.equal(existsSync(commandOutput), true);
	});
});
