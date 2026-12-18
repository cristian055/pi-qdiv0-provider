import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE, type Qdiv0KeyContext } from "../src/http.ts";
import {
	qdiv0ModelsResult,
	qdiv0ServingResult,
	registerModelsCommands,
	registerModelsTools,
} from "../src/models.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const fakeUserKey = "uk_dummy_do_not_leak_111";
const modelsUrl = `${QDIV0_BASE_URL}/models`;
const servingUrl = `${QDIV0_BASE_URL}/serving-endpoints`;

const modelsAuthError =
	"qdiv0 models require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 401)";
const servingAuthError =
	"qdiv0 serving endpoints require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 403)";

function fixtureModel(index: number, overrides: Record<string, unknown> = {}) {
	return {
		repo_id: `org/model-${index}`,
		pipeline_tag: "text-generation",
		downloads: 1000 + index,
		likes: 1,
		has_gguf: index % 2 === 0,
		has_safetensors: true,
		tags: [],
		warnings: [],
		gguf_files: [],
		...overrides,
	};
}

function modelsPayload(count: number) {
	return { models: Array.from({ length: count }, (_, index) => fixtureModel(index)) };
}

const servingFixture = {
	endpoints: [
		{
			id: "ep_1",
			name: "qwen-chat",
			display_name: "Qwen Chat",
			state: "running",
			enabled: true,
			endpoint_type: "chat",
			workload_kind: "llm",
			providers: [],
			targets: [],
			public_input_per_million_eur: 0.1,
			public_output_per_million_eur: 0.25,
			supports_thinking: true,
		},
		{
			id: "ep_2",
			name: "glm-dev",
			state: "stopped",
			enabled: false,
			public_input_per_million_eur: null,
		},
	],
	other: [
		{
			id: "ep_3",
			name: "embed",
			state: "running",
			enabled: true,
			public_input_per_million_eur: 0.02,
			public_output_per_million_eur: 0,
		},
		{ id: "ep_4", plaintext_key: "sk-do-not-leak-222" },
	],
	count: 99,
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function fakeFetch(respond: (url: string) => Response) {
	const calls: { url: string; init?: RequestInit }[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		calls.push({ url, init });
		return respond(url);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

function fakeCtx(storedKey?: string): Qdiv0KeyContext {
	return {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? storedKey : undefined,
			getProviderAuth: async () => undefined,
		},
	} as unknown as Qdiv0KeyContext;
}

const noStoredCredential = () => undefined;

const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];
const originalApiKey = process.env.QDIV0_API_KEY;

beforeEach(() => {
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	delete process.env.QDIV0_API_KEY;
});

afterEach(() => {
	if (originalUserKey === undefined) {
		delete process.env[QDIV0_USER_API_KEY_ENV];
	} else {
		process.env[QDIV0_USER_API_KEY_ENV] = originalUserKey;
	}
	if (originalApiKey === undefined) {
		delete process.env.QDIV0_API_KEY;
	} else {
		process.env.QDIV0_API_KEY = originalApiKey;
	}
});

describe("qdiv0 models", () => {
	it("shows 15 models by default and reports the total", async () => {
		const { fetchImpl, calls } = fakeFetch(() => jsonResponse(modelsPayload(20)));

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		const lines = result.text.split("\n");
		assert.equal(lines[0], "qdiv0 models: showing 15 of 20");
		assert.equal(lines.length, 16);
		assert.equal(lines[1], "org/model-0 · text-generation · 1000 dl · gguf=yes");
		assert.equal(lines[2], "org/model-1 · text-generation · 1001 dl · gguf=no");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.url, modelsUrl);
		assert.equal(calls[0]?.init?.method, "GET");
		assert.equal(
			(calls[0]!.init!.headers as Record<string, string>).Authorization,
			`Bearer ${fakeUserKey}`,
		);
	});

	it("clamps --limit to the 1 to 50 range", async () => {
		const low = fakeFetch(() => jsonResponse(modelsPayload(60)));
		const lowResult = await qdiv0ModelsResult("--limit 0", fakeCtx(), {
			fetchImpl: low.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(lowResult.text.split("\n")[0], "qdiv0 models: showing 1 of 60");

		const high = fakeFetch(() => jsonResponse(modelsPayload(60)));
		const highResult = await qdiv0ModelsResult("--limit 100", fakeCtx(), {
			fetchImpl: high.fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(highResult.text.split("\n")[0], "qdiv0 models: showing 50 of 60");
		assert.equal(highResult.text.split("\n").length, 51);
	});

	it("warns on a non-integer --limit without calling the API", async () => {
		const { fetchImpl, calls } = fakeFetch(() => jsonResponse(modelsPayload(3)));

		const result = await qdiv0ModelsResult("--limit abc", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "Invalid value for --limit: abc", level: "warning" });
		assert.equal(calls.length, 0);
	});

	it("renders missing fields as dashes", async () => {
		const { fetchImpl } = fakeFetch(() =>
			jsonResponse({ models: [{ repo_id: "org/bare" }] }),
		);

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.text.split("\n")[1], "org/bare · - · - dl · gguf=-");
	});

	it("renders an empty catalog as a zero header", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse({ models: [] }));

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "qdiv0 models: showing 0 of 0", level: "info" });
	});

	it("explains that a personal key is needed on 401", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse({ error: "unauthorized" }, 401));

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: modelsAuthError, level: "error" });
	});

	it("warns with the login hint when no key is configured", async () => {
		delete process.env[QDIV0_USER_API_KEY_ENV];
		const { fetchImpl, calls } = fakeFetch(() => jsonResponse(modelsPayload(1)));

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: MISSING_KEY_MESSAGE, level: "warning" });
		assert.equal(calls.length, 0);
	});

	it("prints valid JSON with --json and never echoes the key", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse(modelsPayload(2)));

		const result = await qdiv0ModelsResult("--json", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		const parsed = JSON.parse(result.text) as { total: number; models: { repo_id: string }[] };
		assert.equal(parsed.total, 2);
		assert.deepEqual(
			parsed.models.map((model) => model.repo_id),
			["org/model-0", "org/model-1"],
		);
		assert.equal(result.text.includes(fakeUserKey), false);
	});

	it("caps --json output at 8000 characters with a truncation suffix", async () => {
		const bulky = Array.from({ length: 50 }, (_, index) =>
			fixtureModel(index, { tags: Array.from({ length: 40 }, () => "x".repeat(40)) }),
		);
		const { fetchImpl } = fakeFetch(() => jsonResponse({ models: bulky }));

		const result = await qdiv0ModelsResult("--json --limit 50", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.text.endsWith("…(truncated)"), true);
		assert.ok(result.text.length <= 8000 + "…(truncated)".length);
	});

	it("reports a payload without a models array as a fetch error", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse({ items: [] }));

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.equal(
			result.text,
			"Could not fetch qdiv0 models: qdiv0 models request returned an invalid payload",
		);
	});
});

describe("qdiv0 serving endpoints", () => {
	it("flattens every endpoint array and renders one line per endpoint", async () => {
		const { fetchImpl, calls } = fakeFetch(() => jsonResponse(servingFixture));

		const result = await qdiv0ServingResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.equal(calls[0]?.url, servingUrl);
		assert.deepEqual(result.text.split("\n"), [
			"qdiv0 serving endpoints: 4",
			"qwen-chat · running · enabled=true · in=0.1000 out=0.2500 €/M",
			"glm-dev · stopped · enabled=false · in=- out=- €/M",
			"embed · running · enabled=true · in=0.0200 out=0.0000 €/M",
			"- · - · enabled=- · in=- out=- €/M",
		]);
	});

	it("renders an empty list as a zero header", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse({ endpoints: [] }));

		const result = await qdiv0ServingResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "qdiv0 serving endpoints: 0", level: "info" });
	});

	it("explains that a personal key is needed on 403", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse({ message: "forbidden" }, 403));

		const result = await qdiv0ServingResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: servingAuthError, level: "error" });
	});

	it("prints valid JSON with --json, redacts plaintext keys and never echoes the key", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse(servingFixture));

		const result = await qdiv0ServingResult("--json", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		const parsed = JSON.parse(result.text) as { total: number; endpoints: { id: string }[] };
		assert.equal(parsed.total, 4);
		assert.equal(result.text.includes("sk-do-not-leak-222"), false);
		assert.equal(result.text.includes("[redacted]"), true);
		assert.equal(result.text.includes(fakeUserKey), false);
	});

	it("rejects a payload that is not an object", async () => {
		const { fetchImpl } = fakeFetch(() => jsonResponse(["nope"]));

		const result = await qdiv0ServingResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.equal(
			result.text,
			"Could not fetch qdiv0 serving endpoints: qdiv0 serving endpoints request returned an invalid payload",
		);
	});
});

describe("models registration", () => {
	it("registers /qdiv0:models and /qdiv0:serving commands that notify their result", async () => {
		const commands = new Map<
			string,
			{ handler: (args: string, ctx: unknown) => Promise<void> }
		>();
		const { fetchImpl } = fakeFetch((url) =>
			url === modelsUrl ? jsonResponse(modelsPayload(1)) : jsonResponse(servingFixture),
		);
		registerModelsCommands(
			{
				registerCommand: (name, options) => {
					commands.set(name, options as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.deepEqual([...commands.keys()].sort(), ["qdiv0:models", "qdiv0:serving"]);

		const notifications: { message: string; type?: string }[] = [];
		const ctx = {
			...fakeCtx(),
			ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
		};
		await commands.get("qdiv0:models")?.handler("--limit 1", ctx);
		await commands.get("qdiv0:serving")?.handler("", ctx);

		assert.equal(notifications.length, 2);
		assert.equal(notifications[0]?.message.split("\n")[0], "qdiv0 models: showing 1 of 1");
		assert.equal(notifications[1]?.message.split("\n")[0], "qdiv0 serving endpoints: 4");
	});

	it("registers qdiv0_models and qdiv0_serving tools that map their parameters to the same results", async () => {
		const tools = new Map<string, { parameters?: unknown; execute: Function }>();
		const { fetchImpl } = fakeFetch((url) =>
			url === modelsUrl ? jsonResponse(modelsPayload(5)) : jsonResponse(servingFixture),
		);
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		assert.deepEqual([...tools.keys()].sort(), ["qdiv0_models", "qdiv0_serving"]);

		const models = tools.get("qdiv0_models");
		const serving = tools.get("qdiv0_serving");
		assert.equal((models!.parameters as { type: string }).type, "object");
		assert.equal((serving!.parameters as { type: string }).type, "object");

		const ctx = fakeCtx();
		const modelsOutput = await models?.execute("call-1", { limit: 2 }, undefined, undefined, ctx);
		assert.equal(modelsOutput.content[0].text.split("\n")[0], "qdiv0 models: showing 2 of 5");

		const servingOutput = await serving?.execute("call-2", { json: true }, undefined, undefined, ctx);
		assert.equal(JSON.parse(servingOutput.content[0].text).total, 4);
	});

	it("qdiv0_models calls /models with the personal key and X-Account-Id and reads the OpenAI data payload", async () => {
		const tools = new Map<string, { execute: Function }>();
		const { fetchImpl, calls } = fakeFetch(() =>
			jsonResponse({
				object: "list",
				data: [
					{ id: "unlimited:qwen/qwen4-35b", capabilities: ["completion", "vision"] },
					{ id: "subscription:z.ai/glm-5.3-flash", capabilities: ["completion"] },
				],
			}),
		);
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential, accountId: () => "acc_active" },
		);

		const out = await tools.get("qdiv0_models")?.execute("call-3", { limit: 5 }, undefined, undefined, fakeCtx());
		const text = out.content[0].text as string;
		assert.match(text, /^qdiv0 models: showing 2 of 2/);
		assert.match(text, /unlimited:qwen\/qwen4-35b/);
		assert.match(text, /completion,vision/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.url, modelsUrl);
		const headers = calls[0]?.init?.headers as Record<string, string>;
		assert.equal(headers.Authorization, `Bearer ${fakeUserKey}`);
		assert.equal(headers["X-Account-Id"], "acc_active");
	});
});
