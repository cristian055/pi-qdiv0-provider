import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	qdiv0TranscribeResult,
	registerTranscribeCommands,
	registerTranscribeTools,
	type Qdiv0TranscribeToolDefinition,
} from "../src/transcribe.ts";

const fakeUserKey = "uk_dummy_transcribe_key_do_not_leak_111";
const transcribeUrl = `${QDIV0_BASE_URL}/audio/transcriptions`;
const servingUrl = `${QDIV0_BASE_URL}/serving-endpoints`;

interface RecordedCall {
	url: string;
	method: string;
	headers: Headers;
	form: FormData | undefined;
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

const tempRoot = mkdtempSync(join(tmpdir(), "qdiv0-transcribe-test-"));
const sampleAudio = join(tempRoot, "sample.mp3");
writeFileSync(sampleAudio, Buffer.from("ID3sample-audio"));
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

function makeTool(
	options: Parameters<typeof registerTranscribeTools>[1] = {},
): Qdiv0TranscribeToolDefinition {
	const registered: Qdiv0TranscribeToolDefinition[] = [];
	registerTranscribeTools({ registerTool: (tool) => void registered.push(tool) }, options);
	assert.equal(registered.length, 1);
	return registered[0]!;
}

const catalogFixture = {
	endpoints: [
		{
			name: "public:whisper-large-v3",
			state: "running",
			enabled: true,
			endpoint_type: "public_model",
			workload_kind: "audio-transcription",
			model_ids: ["whisper-large-v3"],
		},
		{
			name: "subscription:openai/whisper-large-v3",
			state: "running",
			enabled: true,
			endpoint_type: "subscription",
			workload_kind: "audio-transcription",
			model_ids: ["subscription:openai/whisper-large-v3"],
		},
	],
};

describe("qdiv0_transcribe registration", () => {
	it("registers the command and the tool with model and file required", () => {
		const commands = new Map<string, { description: string; handler: Function }>();
		registerTranscribeCommands({
			registerCommand: (name, options) => void commands.set(name, options as never),
		});
		assert.ok(commands.has("qdiv0:transcribe"));

		const tool = makeTool();
		assert.equal(tool.name, "qdiv0_transcribe");
		assert.deepEqual(tool.parameters.required, ["model", "file"]);
		assert.ok(tool.parameters.properties.model);
		assert.ok(tool.parameters.properties.file);
		assert.ok(tool.parameters.properties.language);
		assert.ok(tool.parameters.properties.response_format);
		assert.ok(tool.parameters.properties.outputPath);
		assert.equal((tool.parameters.properties.timeoutMs as { type?: string } | undefined)?.type, "integer");
		assert.equal((tool.parameters.properties.timeoutMs as { minimum?: number } | undefined)?.minimum, 5000);
		assert.equal((tool.parameters.properties.timeoutMs as { maximum?: number } | undefined)?.maximum, 1800000);
		assert.equal(tool.parameters.additionalProperties, false);
	});
});

describe("qdiv0 transcription", () => {
	it("warns with usage and sends nothing when model or file is missing", async () => {
		for (const args of ["", "whisper-large-v3", `whisper-large-v3 "${sampleAudio}" --bad`]) {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ text: "hi" }));
			const result = await qdiv0TranscribeResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning", args);
			assert.match(result.text, /Usage: \/qdiv0:transcribe/, args);
			assert.match(result.text, /Nothing was sent/, args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("rejects a missing file, a directory and an invalid format before any request", async () => {
		const missing = join(tempRoot, "missing.mp3");
		const invalidArgs = [
			`whisper-large-v3 "${missing}"`,
			`whisper-large-v3 "${tempRoot}"`,
			`whisper-large-v3 "${sampleAudio}" --format srt`,
		];
		for (const args of invalidArgs) {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({ text: "hi" }));
			const result = await qdiv0TranscribeResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning", args);
			assert.match(result.text, /Nothing was sent/, args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("warns without a request when no personal key resolves", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ text: "hi" }));
		delete process.env[QDIV0_USER_API_KEY_ENV];
		try {
			const missing = await qdiv0TranscribeResult(
				`whisper-large-v3 "${sampleAudio}"`,
				fakeCtx(),
				{ fetchImpl, readStoredCredential: noStoredCredential },
			);
			assert.equal(missing.level, "warning");
			assert.equal(missing.text, MISSING_KEY_MESSAGE);
		} finally {
			process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		}
		assert.equal(calls.length, 0);
	});

	it("posts the confirmed multipart request, prints the transcript and optionally saves it", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ text: "Hello from the recording." }));
		const output = join(tempRoot, "transcript.txt");
		const result = await qdiv0TranscribeResult(
			`subscription:openai/whisper-large-v3 "${sampleAudio}" --language es --format verbose_json --output "${output}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential, accountId: () => "acct_1" },
		);

		assert.equal(result.level, "info");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, transcribeUrl);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]!.headers.get("x-account-id"), "acct_1");
		const form = calls[0]!.form!;
		assert.equal(form.get("model"), "subscription:openai/whisper-large-v3");
		assert.equal(form.get("language"), "es");
		assert.equal(form.get("response_format"), "verbose_json");
		const file = form.get("file");
		assert.ok(file instanceof File);
		assert.equal(file.name, "sample.mp3");
		assert.match(result.text, /Hello from the recording\./);
		assert.equal(existsSync(output), true);
		assert.equal(readFileSync(output, "utf8"), "Hello from the recording.");
		assert.match(result.text, /transcript\.txt/);
		assert.equal(result.text.includes(fakeUserKey), false);
	});

	it("prints only the transcript when no output path is given", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ text: "just text" }));
		const result = await qdiv0TranscribeResult(`subscription:openai/whisper-large-v3 "${sampleAudio}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "info");
		assert.match(result.text, /just text/);
		assert.doesNotMatch(result.text, /saved/i);
	});

	it("explains the personal key requirement on 403", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: "forbidden" }, 403));
		const result = await qdiv0TranscribeResult(`subscription:openai/whisper-large-v3 "${sampleAudio}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
	});

	it("treats a payload without text as an error", async () => {
		for (const payload of [{}, { text: 5 }, { nope: true }]) {
			const { fetchImpl } = makeFetch(() => jsonResponse(payload));
			const result = await qdiv0TranscribeResult(`subscription:openai/whisper-large-v3 "${sampleAudio}"`, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "error");
			assert.match(result.text, /Transcription failed/);
		}
	});

	it("names the catalog subscription variant when a credits failure occurs", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === transcribeUrl) return jsonResponse({ message: "Insufficient AI Credits" }, 402);
			return jsonResponse(catalogFixture);
		});
		const result = await qdiv0TranscribeResult(
			`public:whisper-large-v3 "${sampleAudio}"`,
			fakeCtx(),
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.equal(result.level, "error");
		assert.match(result.text, /Insufficient AI Credits/);
		assert.match(result.text, /subscription:openai\/whisper-large-v3/);
		assert.match(result.text, /AI credits/);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.url, servingUrl);
	});

	it("tool maps parameters and command parses flags into the same result", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ text: "tool transcript" }));
		const tool = makeTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const toolResult = await tool.execute(
			"call-1",
			{ model: "subscription:openai/whisper-large-v3", file: sampleAudio, language: "en" },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(toolResult.content[0]!.text, /tool transcript/);
		assert.equal(calls.length, 1);

		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		registerTranscribeCommands(
			{ registerCommand: (name, options) => void commands.set(name, options as never) },
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const notes: string[] = [];
		const commandCtx = { ...fakeCtx(), ui: { notify: (message: string) => notes.push(message) } };
		await commands.get("qdiv0:transcribe")?.handler(`subscription:openai/whisper-large-v3 "${sampleAudio}"`, commandCtx);
		assert.match(notes[0]!, /tool transcript/);
	});
});

describe("qdiv0 transcription model aliases and timeouts", () => {
	it("resolves a short model alias to the subscription endpoint before transcribing", async () => {
		const { fetchImpl, calls } = makeFetch((call) => {
			if (call.url === servingUrl) return jsonResponse(catalogFixture);
			if (call.url === transcribeUrl) return jsonResponse({ text: "alias transcript" });
			throw new Error(`unexpected request ${call.method} ${call.url}`);
		});
		const result = await qdiv0TranscribeResult(`whisper-large-v3 "${sampleAudio}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "info");
		assert.match(result.text, /alias transcript/);
		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.url, servingUrl);
		assert.equal(calls[0]!.method, "GET");
		assert.equal(calls[1]!.url, transcribeUrl);
		assert.equal(calls[1]!.form!.get("model"), "subscription:openai/whisper-large-v3");
	});

	it("fails with candidate names when no endpoint matches the alias", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(catalogFixture));
		const result = await qdiv0TranscribeResult(`no-such-whisper "${sampleAudio}"`, fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "warning");
		assert.match(result.text, /no-such-whisper/);
		assert.ok(result.text.includes("subscription:openai/whisper-large-v3"), result.text);
		assert.match(result.text, /Nothing was sent/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, servingUrl);
	});

	it("validates timeoutMs before any request", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ text: "hi" }));
		const tool = makeTool({ fetchImpl, readStoredCredential: noStoredCredential });
		const out = await tool.execute(
			"bad_timeout",
			{ model: "subscription:openai/whisper-large-v3", file: sampleAudio, timeoutMs: "fast" },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(out.content[0]!.text, /timeoutMs/);
		assert.match(out.content[0]!.text, /Nothing was sent/);
		assert.equal(calls.length, 0);

		for (const args of [
			`subscription:openai/whisper-large-v3 "${sampleAudio}" --timeout-ms abc`,
			`subscription:openai/whisper-large-v3 "${sampleAudio}" --timeout-ms -5`,
		]) {
			const result = await qdiv0TranscribeResult(args, fakeCtx(), {
				fetchImpl,
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning", args);
			assert.match(result.text, /Usage: \/qdiv0:transcribe/, args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("clamps timeoutMs and names the elapsed time when transcription times out", async () => {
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
				const pending = qdiv0TranscribeResult(
					`subscription:openai/whisper-large-v3 "${sampleAudio}"${entry.flag}`,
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
			} finally {
				mock.timers.reset();
			}
		}
	});
});
