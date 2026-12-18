import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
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
const voicesUrl = `${QDIV0_BASE_URL}/audio/voices`;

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
		assert.deepEqual(tool.parameters.required, ["model"]);
		assert.ok(tool.parameters.properties.model);
		assert.ok(tool.parameters.properties.text);
		assert.ok(tool.parameters.properties.voice);
		assert.ok(tool.parameters.properties.outputPath);
		assert.equal(tool.parameters.properties.list_voices?.type, "boolean");
		assert.equal(tool.parameters.properties.timeoutMs?.type, "integer");
		assert.equal(tool.parameters.properties.timeoutMs?.minimum, 5000);
		assert.equal(tool.parameters.properties.timeoutMs?.maximum, 1800000);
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
			`subscription:valendra/duende-expressive-1.7b-experimental "Hello there" --voice serena --language en --instructions "calm" --speed 1.2 --seed 7 --output "${output}"`,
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
			model: "subscription:valendra/duende-expressive-1.7b-experimental",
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
		const result = await qdiv0SpeechResult('subscription:valendra/duende-expressive-1.7b-experimental "hi"', fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
	});

	it("reports an empty audio body as an error and never writes a file", async () => {
		const output = join(tempRoot, "empty.mp3");
		const { fetchImpl } = makeFetch(() => audioResponse(Buffer.alloc(0)));
		const result = await qdiv0SpeechResult(`subscription:valendra/duende-expressive-1.7b-experimental "hi" --output "${output}"`, fakeCtx(), {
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
			{ model: "subscription:valendra/duende-expressive-1.7b-experimental", text: "hello", voice: "serena", outputPath: output },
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
		await commands.get("qdiv0:speech")?.handler(`subscription:valendra/duende-expressive-1.7b-experimental "hello" --output "${commandOutput}"`, commandCtx);
		assert.match(notes[0]!, /cmd\.mp3/);
		assert.equal(existsSync(commandOutput), true);
	});
});

describe("qdiv0 speech model aliases, voices and timeouts", () => {
	it("resolves a short model alias to the subscription endpoint before synthesis", async () => {
		const bytes = Buffer.from("ALIAS_SPEECH");
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			if (call.url === speechUrl) return audioResponse(bytes);
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const output = join(tempRoot, "alias.mp3");
		const result = await qdiv0SpeechResult(
			`duende-expressive-1.7b-experimental "hello" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "info");
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(calls[0]!.method, "GET");
		assert.equal(calls[1]!.url, speechUrl);
		assert.deepEqual(JSON.parse(String(calls[1]!.body)), {
			model: "subscription:valendra/duende-expressive-1.7b-experimental",
			input: "hello",
			response_format: "mp3",
		});
		assert.match(result.text, /subscription:valendra\/duende-expressive-1\.7b-experimental/);
		assert.deepEqual(readFileSync(output), bytes);
	});

	it("fails with candidate names on an ambiguous alias before any paid request", async () => {
		const ambiguous = {
			endpoints: [
				{ name: "subscription:valendra/duende-expressive-1.7b-experimental", endpoint_type: "subscription", workload_kind: "audio-generation" },
				{ name: "subscription:other/duende-expressive-1.7b-experimental", endpoint_type: "subscription", workload_kind: "audio-generation" },
			],
		};
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(ambiguous));
		const output = join(tempRoot, "ambiguous.mp3");
		const result = await qdiv0SpeechResult(
			`duende-expressive-1.7b-experimental "hi" --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /several serving endpoints|ambiguous/i);
		assert.ok(result.text.includes("subscription:valendra/duende-expressive-1.7b-experimental"));
		assert.ok(result.text.includes("subscription:other/duende-expressive-1.7b-experimental"));
		assert.match(result.text, /Nothing was sent/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(existsSync(output), false);
	});

	it("fails with candidate names when no endpoint matches the alias", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(catalogFixture));
		const result = await qdiv0SpeechResult('nope-voice-model "hi"', fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "warning");
		assert.match(result.text, /nope-voice-model/);
		assert.ok(result.text.includes("subscription:valendra/duende-expressive-1.7b-experimental"), result.text);
		assert.match(result.text, /Nothing was sent/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, servingUrl);
	});

	it("lists voices and languages through the tool without generating audio", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			if (call.url.startsWith(voicesUrl)) {
				return jsonResponse({
					voices: [
						{ name: "serena", languages: ["en", "es"] },
						{ id: "dora", language: "es" },
					],
				});
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const tool = makeTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"voices_1",
			{ model: "duende-expressive-1.7b-experimental", list_voices: true },
			undefined,
			undefined,
			fakeCtx(),
		);
		const text = out.content[0]!.text;
		assert.match(text, /serena/);
		assert.match(text, /en/);
		assert.match(text, /es/);
		assert.match(text, /dora/);
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, servingUrl);
		const voicesCall = calls[1]!;
		assert.equal(voicesCall.method, "GET");
		assert.equal(voicesCall.url.startsWith(`${voicesUrl}?model=`), true);
		assert.equal(new URL(voicesCall.url).searchParams.get("model"), "subscription:valendra/duende-expressive-1.7b-experimental");
		assert.equal(voicesCall.headers.get("authorization"), `Bearer ${fakeUserKey}`);
		assert.equal(calls.some((call) => call.url === speechUrl), false, "listing voices must not generate audio");
	});

	it("lists voices through /qdiv0:speech --voices <model> with an alternate payload shape", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			if (call.url.startsWith(voicesUrl)) {
				return jsonResponse({ data: [{ voice: "dora", language: "es" }] });
			}
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		registerSpeechCommands(
			{ registerCommand: (name, options) => void commands.set(name, options as never) },
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const notes: Array<{ message: string; type?: string }> = [];
		const commandCtx = { ...fakeCtx(), ui: { notify: (message: string, type?: string) => notes.push({ message, type }) } };
		await commands.get("qdiv0:speech")?.handler("--voices duende-expressive-1.7b-experimental --timeout-ms 9000", commandCtx);
		assert.equal(notes.length, 1);
		assert.equal(notes[0]!.type, "info");
		assert.match(notes[0]!.message, /dora/);
		assert.match(notes[0]!.message, /es/);
		assert.equal(calls.length, 2);
		assert.equal(calls.some((call) => call.url === speechUrl), false);
	});

	it("validates timeoutMs before any request", async () => {
		const { fetchImpl, calls } = makeFetch(() => audioResponse());
		const tool = makeTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"bad_timeout",
			{ model: "subscription:valendra/duende-expressive-1.7b-experimental", text: "hi", timeoutMs: "fast" },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(out.content[0]!.text, /timeoutMs/);
		assert.match(out.content[0]!.text, /Nothing was sent/);
		assert.equal(calls.length, 0);

		for (const args of [
			'subscription:valendra/duende-expressive-1.7b-experimental "hi" --timeout-ms abc',
			'subscription:valendra/duende-expressive-1.7b-experimental "hi" --timeout-ms -5',
			"--voices",
		]) {
			const commandResult = await qdiv0SpeechResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(commandResult.level, "warning", args);
			assert.match(commandResult.text, /Usage: \/qdiv0:speech/, args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("clamps timeoutMs and names the elapsed time when speech times out", async () => {
		const cases: Array<{ flag: string; expected: number }> = [
			{ flag: "", expected: 120000 },
			{ flag: " --timeout-ms 1", expected: 5000 },
			{ flag: " --timeout-ms 9999999", expected: 1800000 },
		];
		for (const entry of cases) {
			mock.timers.enable({ apis: ["setTimeout"] });
			try {
				let calledResolve: (() => void) | undefined;
				const called = new Promise<void>((resolve) => {
					calledResolve = resolve;
				});
				const hangingFetch = ((_input: unknown, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						calledResolve?.();
						init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					})) as typeof fetch;
				const output = join(tempRoot, "timeout.mp3");
				const pending = qdiv0SpeechResult(
					`subscription:valendra/duende-expressive-1.7b-experimental "hi" --output "${output}"${entry.flag}`,
					fakeCtx(),
					{ fetchImpl: hangingFetch, readStoredCredential: noStoredCredential },
				);
				await called;
				await new Promise<void>((resolve) => setImmediate(resolve));
				mock.timers.tick(entry.expected);
				await new Promise<void>((resolve) => setImmediate(resolve));
				const result = await pending;
				assert.equal(result.level, "error", entry.flag);
				assert.match(result.text, new RegExp(`timed out after ${entry.expected} ms`), entry.flag);
				assert.equal(existsSync(output), false);
			} finally {
				mock.timers.reset();
			}
		}
	});
});
