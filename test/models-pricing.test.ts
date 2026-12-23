import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import type { Qdiv0KeyContext } from "../src/http.ts";
import { qdiv0ModelsResult, registerModelsTools } from "../src/models.ts";
import { qdiv0PricingResult, registerBillingCommands, registerBillingTools } from "../src/billing.ts";

const chatKey = "tk_dummy_chat_key_111";
const userKey = "uk_dummy_user_key_222";
const modelsUrl = `${QDIV0_BASE_URL}/models`;
const creditsUrl = `${QDIV0_BASE_URL}/billing/subscriptions/credits`;
const servingUrl = `${QDIV0_BASE_URL}/serving-endpoints`;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function fakeFetch(respond: (url: string) => Response | Promise<Response>) {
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

const chatModelsPayload = {
	object: "list",
	data: [
		{ id: "unlimited:qwen/qwen4-35b-pi", capabilities: ["completion", "tools", "vision"] },
		{ id: "subscription:deepseek/deepseek-v4.1-flash-1214", capabilities: ["completion", "tools"] },
		{ id: "subscription:deepseek/deepseek-v4.1-flash-1017", capabilities: ["completion", "tools"] },
		{ id: "subscription:acme/no-price", capabilities: ["completion"] },
		{ id: "public:gpt-6-luna", capabilities: ["completion"] },
		{ id: "public:gpt-6-noprice", capabilities: ["completion"] },
		{ id: "subscription:qwen/qwen3-embedding-8b", capabilities: ["embedding"] },
	],
};

const creditsPayload = {
	allowance: 5000,
	unit: "ai_credits",
	models: [
		{ model: "unlimited:qwen/qwen4-35b-pi", name: "Qwen4 35B-A3B Pi", input_per_million: 0, output_per_million: 0 },
		{
			model: "subscription:deepseek/deepseek-v4.1-flash-1214",
			name: "deepseek-v4.1-flash-1214",
			input_per_million: 55.2,
			cached_input_per_million: 2.76,
			output_per_million: 220.8,
		},
		{
			model: "subscription:deepseek/deepseek-v4.1-flash-1017",
			name: "DeepSeek V4.1 Flash 1017",
			input_per_million: 27.6,
			cached_input_per_million: 5.52,
			output_per_million: 110.4,
		},
	],
};

const servingFixture = {
	endpoints: [
		{
			name: "public:gpt-6-luna",
			display_name: "GPT-6 Luna Public",
			state: "running",
			enabled: true,
			endpoint_type: "public_model",
			public_input_per_million_eur: 0.1,
			public_output_per_million_eur: 0.25,
		},
		{ name: "public:gpt-6-noprice", endpoint_type: "public_model" },
	],
};

function liveFetch() {
	return fakeFetch((url) => {
		if (url === modelsUrl) return jsonResponse(chatModelsPayload);
		if (url === creditsUrl) return jsonResponse(creditsPayload);
		if (url === servingUrl) return jsonResponse(servingFixture);
		throw new Error(`Unexpected URL: ${url}`);
	});
}

const originalChatKey = process.env.QDIV0_API_KEY;
const originalUserKey = process.env.QDIV0_USER_API_KEY;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir = "";

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "qdiv0-model-prices-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.QDIV0_API_KEY = chatKey;
	delete process.env.QDIV0_USER_API_KEY;
});

afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	if (originalChatKey === undefined) delete process.env.QDIV0_API_KEY;
	else process.env.QDIV0_API_KEY = originalChatKey;
	if (originalUserKey === undefined) delete process.env.QDIV0_USER_API_KEY;
	else process.env.QDIV0_USER_API_KEY = originalUserKey;
});

describe("qdiv0 chat model prices", () => {
	it("lists only usable chat models with prices in AI credits, cheapest first", async () => {
		const { fetchImpl, calls } = liveFetch();

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			now: () => Date.UTC(2026, 11, 21, 12, 0, 0),
		});

		assert.equal(result.level, "info");
		assert.deepEqual(result.text.split("\n"), [
			"qdiv0 chat model prices: 4 models · unit: AI credits per 1M tokens · source: live",
			"Qwen4 35B-A3B Pi · unlimited:qwen/qwen4-35b-pi · free (included) · unlimited",
			"DeepSeek V4.1 Flash 1017 · subscription:deepseek/deepseek-v4.1-flash-1017 · in 27.6 · cached 5.52 · out 110.4 · subscription · AI credits per 1M tokens",
			"deepseek-v4.1-flash-1214 · subscription:deepseek/deepseek-v4.1-flash-1214 · in 55.2 · cached 2.76 · out 220.8 · subscription · AI credits per 1M tokens",
			"subscription:acme/no-price · subscription:acme/no-price · in unknown · cached unknown · out unknown · subscription · AI credits per 1M tokens",
		]);
		assert.equal(result.text.includes("public:"), false);
		assert.equal(result.text.includes("EUR"), false);
		assert.equal(result.text.includes("embedding"), false);
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.url, modelsUrl);
		assert.equal(calls[1]?.url, creditsUrl);
		for (const call of calls) {
			const headers = call.init?.headers as Record<string, string>;
			assert.equal(headers.Authorization, `Bearer ${chatKey}`);
		}
	});

	it("works with the account tk_ key even when a personal uk_ key is also configured", async () => {
		process.env.QDIV0_USER_API_KEY = userKey;
		const { fetchImpl, calls } = liveFetch();

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		for (const call of calls) {
			const headers = call.init?.headers as Record<string, string>;
			assert.equal(headers.Authorization, `Bearer ${chatKey}`);
		}
	});

	it("lists every chat model by default and keeps --limit working", async () => {
		const many = {
			object: "list",
			data: Array.from({ length: 20 }, (_, index) => ({
				id: `subscription:acme/model-${String(index).padStart(2, "0")}`,
				capabilities: ["completion"],
			})),
		};
		const credits = {
			models: Array.from({ length: 20 }, (_, index) => ({
				model: `subscription:acme/model-${String(index).padStart(2, "0")}`,
				name: `Model ${index}`,
				input_per_million: 10 + index,
				cached_input_per_million: 1,
				output_per_million: 20 + index,
			})),
		};
		const { fetchImpl } = fakeFetch((url) =>
			url === modelsUrl ? jsonResponse(many) : jsonResponse(credits),
		);

		const all = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(all.text.split("\n").length, 21);
		assert.equal(all.text.split("\n")[0], "qdiv0 chat model prices: 20 models · unit: AI credits per 1M tokens · source: live");

		const limited = await qdiv0ModelsResult("--limit 3", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(limited.text.split("\n").length, 4);
		assert.equal(
			limited.text.split("\n")[0],
			"qdiv0 chat model prices: showing 3 of 20 models · unit: AI credits per 1M tokens · source: live",
		);
		assert.match(limited.text, /Model 0 · subscription:acme\/model-00/);
	});

	it("rejects a non-integer --limit without calling the API", async () => {
		const { fetchImpl, calls } = liveFetch();
		const result = await qdiv0ModelsResult("--limit abc", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.deepEqual(result, { text: "Invalid value for --limit: abc", level: "warning" });
		assert.equal(calls.length, 0);
	});

	it("warns when --public is combined with --catalog instead of silently ignoring it", async () => {
		const { fetchImpl, calls } = liveFetch();
		const result = await qdiv0ModelsResult("--catalog --public", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "warning");
		assert.match(result.text, /--public cannot be combined with --catalog/);
		assert.equal(calls.length, 0);
	});

	it("warns without a key and sends nothing", async () => {
		delete process.env.QDIV0_API_KEY;
		delete process.env.QDIV0_USER_API_KEY;
		const { fetchImpl, calls } = liveFetch();
		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "warning");
		assert.match(result.text, /account tk_ key/);
		assert.match(result.text, /\/login qdiv0/);
		assert.equal(calls.length, 0);
	});

	it("marks models hidden by the user's model filter and still lists them", async () => {
		writeFileSync(
			join(agentDir, "qdiv0.json"),
			JSON.stringify({ hiddenModels: ["*flash-1214*"] }),
		);
		const { fetchImpl } = liveFetch();

		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		const lines = result.text.split("\n");
		assert.equal(lines[0], "qdiv0 chat model prices: 4 models · unit: AI credits per 1M tokens · source: live");
		const hidden = lines.find((line) => line.includes("subscription:deepseek/deepseek-v4.1-flash-1214"));
		assert.ok(hidden, "the hidden model must still be listed");
		assert.ok(hidden.endsWith(" · hidden in /model"));
		const visible = lines.find((line) => line.includes("subscription:deepseek/deepseek-v4.1-flash-1017"));
		assert.equal(visible?.includes("hidden in /model"), false);
		assert.equal(
			lines.some(
				(line) => line.includes("subscription:acme/no-price") && line.includes("hidden in /model"),
			),
			false,
		);
	});

	it("shows a missing price as unknown, never as zero", async () => {
		const partial = {
			models: [
				{ model: "subscription:acme/no-price", name: "No Price" },
				{
					model: "subscription:deepseek/deepseek-v4.1-flash-1214",
					name: "deepseek-v4.1-flash-1214",
					input_per_million: 55.2,
					output_per_million: 220.8,
				},
			],
		};
		const { fetchImpl } = fakeFetch((url) =>
			url === modelsUrl ? jsonResponse(chatModelsPayload) : jsonResponse(partial),
		);
		const result = await qdiv0ModelsResult("acme", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.match(result.text, /No Price · subscription:acme\/no-price · in unknown · cached unknown · out unknown/);
		assert.equal(result.text.includes("in 0 "), false);

		const { fetchImpl: secondFetch } = fakeFetch((url) =>
			url === modelsUrl ? jsonResponse(chatModelsPayload) : jsonResponse(partial),
		);
		const cached = await qdiv0ModelsResult("1214", fakeCtx(), {
			fetchImpl: secondFetch,
			readStoredCredential: noStoredCredential,
		});
		assert.match(cached.text, /cached unknown/);
	});

	it("returns structured JSON price rows with data freshness", async () => {
		const { fetchImpl } = liveFetch();
		const result = await qdiv0ModelsResult("--json", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			now: () => Date.UTC(2026, 11, 21, 12, 0, 0),
		});
		const parsed = JSON.parse(result.text) as {
			unit: string;
			source: string;
			fetchedAt: string;
			total: number;
			models: {
				id: string;
				name: string;
				lane: string;
				unit: string;
				input: number | null;
				cachedInput: number | null;
				output: number | null;
				hiddenInModelPicker: boolean;
			}[];
		};
		assert.equal(parsed.unit, "AI credits per 1M tokens");
		assert.equal(parsed.source, "live");
		assert.equal(parsed.fetchedAt, "2026-12-21T12:00:00.000Z");
		assert.equal(parsed.total, 4);
		assert.deepEqual(
			parsed.models.map((row) => [row.id, row.lane, row.input, row.cachedInput, row.output]),
			[
				["unlimited:qwen/qwen4-35b-pi", "unlimited", 0, 0, 0],
				["subscription:deepseek/deepseek-v4.1-flash-1017", "subscription", 27.6, 5.52, 110.4],
				["subscription:deepseek/deepseek-v4.1-flash-1214", "subscription", 55.2, 2.76, 220.8],
				["subscription:acme/no-price", "subscription", null, null, null],
			],
		);
		assert.equal(parsed.models[0]?.unit, "free (included)");
		assert.equal(parsed.models[2]?.unit, "AI credits per 1M tokens");
		assert.equal(parsed.models.every((row) => typeof row.hiddenInModelPicker === "boolean"), true);
		assert.equal("public" in parsed, false);
		assert.equal(result.text.includes(chatKey), false);
	});

	it("marks hiddenInModelPicker in JSON", async () => {
		writeFileSync(
			join(agentDir, "qdiv0.json"),
			JSON.stringify({ visibleModels: ["*deepseek*"] }),
		);
		const { fetchImpl } = liveFetch();
		const result = await qdiv0ModelsResult("--json", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			now: () => Date.UTC(2026, 11, 21, 12, 0, 0),
		});
		const parsed = JSON.parse(result.text) as {
			models: { id: string; hiddenInModelPicker: boolean }[];
		};
		const byId = new Map(parsed.models.map((row) => [row.id, row.hiddenInModelPicker]));
		assert.equal(byId.get("subscription:deepseek/deepseek-v4.1-flash-1214"), false);
		assert.equal(byId.get("unlimited:qwen/qwen4-35b-pi"), true);
		assert.equal(byId.get("subscription:acme/no-price"), true);
	});

	it("keeps the raw catalog unchanged behind --catalog", async () => {
		const legacy = {
			models: [
				{
					repo_id: "org/model-0",
					pipeline_tag: "text-generation",
					downloads: 7,
					has_gguf: true,
				},
			],
		};
		const { fetchImpl, calls } = fakeFetch(() => jsonResponse(legacy));
		const result = await qdiv0ModelsResult("--catalog", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.deepEqual(result, {
			text: "qdiv0 models: showing 1 of 1\norg/model-0 · text-generation · 7 dl · gguf=yes",
			level: "info",
			structured: {
				source: "catalog",
				total: 1,
				truncated: false,
				models: [
					{
						repo_id: "org/model-0",
						pipeline_tag: "text-generation",
						downloads: 7,
						has_gguf: true,
						id: "org/model-0",
						name: "org/model-0",
						kind: "text-generation",
						hasGguf: true,
					},
				],
			},
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.url, modelsUrl);
		assert.equal(
			(calls[0]?.init?.headers as Record<string, string>).Authorization,
			`Bearer ${chatKey}`,
		);
	});

	it("forwards the active account as X-Account-Id", async () => {
		const { fetchImpl, calls } = liveFetch();
		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			accountId: () => "acc_active",
		});
		assert.equal(result.level, "info");
		for (const call of calls) {
			assert.equal((call.init?.headers as Record<string, string>)["X-Account-Id"], "acc_active");
		}
	});
});

describe("qdiv0 public model prices", () => {
	it("hides public models by default and shows them in their own EUR section with --public", async () => {
		process.env.QDIV0_USER_API_KEY = userKey;
		const { fetchImpl, calls } = liveFetch();

		const defaultResult = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(defaultResult.text.includes("public:"), false);
		assert.equal(defaultResult.text.includes("EUR per 1M tokens"), false);
		assert.equal(calls.length, 2);

		const { fetchImpl: publicFetch, calls: publicCalls } = liveFetch();
		const result = await qdiv0ModelsResult("--public", fakeCtx(), {
			fetchImpl: publicFetch,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "info");
		const lines = result.text.split("\n");
		assert.equal(lines[0], "qdiv0 chat model prices: 4 models · unit: AI credits per 1M tokens · source: live");
		assert.equal(
			lines[5],
			"qdiv0 public models (euro balance, pay-per-use): 2 models · unit: EUR per 1M tokens · source: live",
		);
		assert.equal(lines[6], "GPT-6 Luna Public · public:gpt-6-luna · in 0.1 · out 0.25 · public · EUR per 1M tokens");
		assert.equal(
			lines[7],
			"public:gpt-6-noprice · public:gpt-6-noprice · in unknown · out unknown · public · EUR per 1M tokens",
		);
		assert.equal(publicCalls.length, 3);
		assert.equal(publicCalls[2]?.url, servingUrl);
		const servingHeaders = publicCalls[2]?.init?.headers as Record<string, string>;
		assert.equal(servingHeaders.Authorization, `Bearer ${userKey}`);
	});

	it("includes the public section in --json only when asked", async () => {
		process.env.QDIV0_USER_API_KEY = userKey;
		const { fetchImpl } = liveFetch();
		const result = await qdiv0ModelsResult("--public --json", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			now: () => Date.UTC(2026, 11, 21, 12, 0, 0),
		});
		const parsed = JSON.parse(result.text) as {
			public?: {
				unit: string;
				source: string;
				fetchedAt: string;
				total: number;
				models: {
					id: string;
					lane: string;
					unit: string;
					input: number | null;
					output: number | null;
					cachedInput: number | null;
				}[];
			};
		};
		assert.ok(parsed.public, "public section must be present");
		assert.equal(parsed.public?.unit, "EUR per 1M tokens");
		assert.equal(parsed.public?.source, "live");
		assert.equal(parsed.public?.fetchedAt, "2026-12-21T12:00:00.000Z");
		assert.equal(parsed.public?.total, 2);
		assert.deepEqual(
			parsed.public?.models.map((row) => [
				row.id,
				row.lane,
				row.unit,
				row.input,
				row.output,
				row.cachedInput,
			]),
			[
				["public:gpt-6-luna", "public", "EUR per 1M tokens", 0.1, 0.25, null],
				["public:gpt-6-noprice", "public", "EUR per 1M tokens", null, null, null],
			],
		);
	});

	it("still lists public models with unknown prices when the serving catalog fails", async () => {
		process.env.QDIV0_USER_API_KEY = userKey;
		const { fetchImpl } = fakeFetch((url) => {
			if (url === modelsUrl) return jsonResponse(chatModelsPayload);
			if (url === creditsUrl) return jsonResponse(creditsPayload);
			throw new Error("serving unavailable");
		});
		const result = await qdiv0ModelsResult("--public", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.match(result.text, /in unknown · out unknown · public · EUR per 1M tokens/);
	});
});

describe("qdiv0 chat model prices offline fallback", () => {
	const savedStore = {
		qdiv0: {
			checkedAt: Date.UTC(2026, 11, 20, 10, 0, 0),
			models: [
				{
					id: "unlimited:qwen/qwen4-35b-pi",
					name: "Qwen4 35B-A3B Pi",
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				{
					id: "subscription:deepseek/deepseek-v4.1-flash-1214",
					name: "DeepSeek V4.1 Flash 1214",
					cost: { input: 55.2, output: 220.8, cacheRead: 2.76, cacheWrite: 0 },
				},
				{
					id: "subscription:zero/model",
					name: "Zero",
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		},
	};

	it("falls back to the saved catalog and states when it was fetched", async () => {
		const { fetchImpl } = fakeFetch(() => {
			throw new Error("network down");
		});
		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			modelsStore: savedStore,
		});
		assert.equal(result.level, "info");
		assert.deepEqual(result.text.split("\n"), [
			"qdiv0 chat model prices: 3 models · unit: AI credits per 1M tokens · source: saved catalog fetched 2026-12-20T10:00:00.000Z",
			"Qwen4 35B-A3B Pi · unlimited:qwen/qwen4-35b-pi · free (included) · unlimited",
			"DeepSeek V4.1 Flash 1214 · subscription:deepseek/deepseek-v4.1-flash-1214 · in 55.2 · cached 2.76 · out 220.8 · subscription · AI credits per 1M tokens",
			"Zero · subscription:zero/model · in unknown · cached unknown · out unknown · subscription · AI credits per 1M tokens",
		]);
	});

	it("falls back when only the credits request fails", async () => {
		const { fetchImpl } = fakeFetch((url) => {
			if (url === modelsUrl) return jsonResponse(chatModelsPayload);
			throw new Error("credits down");
		});
		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			modelsStore: savedStore,
		});
		assert.equal(result.level, "info");
		assert.match(
			result.text.split("\n")[0] ?? "",
			/source: saved catalog fetched 2026-12-20T10:00:00.000Z/,
		);
	});

	it("reports saved source and fetchedAt in JSON", async () => {
		const { fetchImpl } = fakeFetch(() => {
			throw new Error("network down");
		});
		const result = await qdiv0ModelsResult("--json", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			modelsStore: savedStore,
		});
		const parsed = JSON.parse(result.text) as {
			source: string;
			fetchedAt: string | null;
			models: { id: string; input: number | null; cachedInput: number | null; output: number | null }[];
		};
		assert.equal(parsed.source, "saved");
		assert.equal(parsed.fetchedAt, "2026-12-20T10:00:00.000Z");
		const zero = parsed.models.find((row) => row.id === "subscription:zero/model");
		assert.deepEqual(zero && [zero.input, zero.cachedInput, zero.output], [null, null, null]);
	});

	it("reports an error when the network fails and no saved catalog exists", async () => {
		const { fetchImpl } = fakeFetch(() => {
			throw new Error("network down");
		});
		const result = await qdiv0ModelsResult("", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.equal(result.text, "Could not fetch qdiv0 chat model prices: network down");
	});
});

describe("qdiv0_models price tool", () => {
	it("advertises the searchable price keywords and price parameters", () => {
		const tools = new Map<
			string,
			{ description: string; parameters: { properties: Record<string, unknown> } }
		>();
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ readStoredCredential: noStoredCredential },
		);
		const tool = tools.get("qdiv0_models");
		assert.ok(tool, "qdiv0_models must be registered");
		assert.match(tool.description, /price/i);
		assert.match(tool.description, /cost/i);
		assert.match(tool.description, /AI credits/i);
		assert.match(tool.description, /per million tokens/i);
		assert.match(tool.description, /chat models/i);
		assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
			"catalog",
			"json",
			"limit",
			"public",
			"query",
		]);
	});

	it("returns the same price rows by default", async () => {
		const tools = new Map<string, { execute: Function }>();
		const { fetchImpl } = liveFetch();
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const out = await tools.get("qdiv0_models")?.execute("call-1", {}, undefined, undefined, fakeCtx());
		const text = out.content[0].text as string;
		assert.equal(
			text.split("\n")[0],
			"qdiv0 chat model prices: 4 models · unit: AI credits per 1M tokens · source: live",
		);
		assert.match(text, /subscription:deepseek\/deepseek-v4.1-flash-1214/);
	});

	it("filters rows by a model query", async () => {
		const tools = new Map<string, { execute: Function }>();
		const { fetchImpl } = liveFetch();
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const out = await tools.get("qdiv0_models")?.execute(
			"call-2",
			{ query: "deepseek 1214" },
			undefined,
			undefined,
			fakeCtx(),
		);
		const text = out.content[0].text as string;
		assert.deepEqual(text.split("\n"), [
			'qdiv0 chat model prices: 1 model matching "deepseek 1214" · unit: AI credits per 1M tokens · source: live',
			"deepseek-v4.1-flash-1214 · subscription:deepseek/deepseek-v4.1-flash-1214 · in 55.2 · cached 2.76 · out 220.8 · subscription · AI credits per 1M tokens",
		]);
		assert.equal(text.includes("subscription:deepseek/deepseek-v4.1-flash-1017"), false);
	});

	it("maps public, catalog, limit and json parameters onto the shared parser", async () => {
		process.env.QDIV0_USER_API_KEY = userKey;
		const tools = new Map<string, { execute: Function }>();
		const { fetchImpl } = liveFetch();
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const publicOut = await tools.get("qdiv0_models")?.execute(
			"call-3",
			{ public: true, limit: 1 },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(
			publicOut.content[0].text,
			/qdiv0 public models \(euro balance, pay-per-use\): showing 1 of 2 models/,
		);

		const limitedOut = await tools.get("qdiv0_models")?.execute(
			"call-4",
			{ json: true, query: "1214" },
			undefined,
			undefined,
			fakeCtx(),
		);
		const parsed = JSON.parse(limitedOut.content[0].text) as {
			query?: string;
			total: number;
			models: { id: string }[];
		};
		assert.equal(parsed.query, "1214");
		assert.equal(parsed.total, 1);
		assert.equal(parsed.models[0]?.id, "subscription:deepseek/deepseek-v4.1-flash-1214");
	});
	it("warns when catalog and public are both requested through the tool", async () => {
		const tools = new Map<string, { execute: Function }>();
		const { fetchImpl, calls } = liveFetch();
		registerModelsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const out = await tools.get("qdiv0_models")?.execute(
			"call-5",
			{ catalog: true, public: true },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(out.content[0].text, /--public cannot be combined with --catalog/);
		assert.equal(calls.length, 0);
	});
});

describe("qdiv0 pricing help points chat prices to qdiv0_models", () => {
	it("states GPU deployment prices in €/hour and not chat prices in the tool description", () => {
		const tools = new Map<string, { description: string }>();
		registerBillingTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ readStoredCredential: noStoredCredential },
		);
		const description = tools.get("qdiv0_pricing")?.description ?? "";
		assert.match(description, /€\/hour|EUR\s*\/\s*hour/i);
		assert.match(description, /GPU deployment price/i);
		assert.match(description, /not chat prices/i);
		assert.match(description, /qdiv0_models/);
	});

	it("states the same in the command description and its usage line", async () => {
		const commands = new Map<string, { description: string }>();
		registerBillingCommands(
			{
				registerCommand: (name, options) => {
					commands.set(name, options as never);
				},
			},
			{ readStoredCredential: noStoredCredential },
		);
		const commandDescription = commands.get("qdiv0:pricing")?.description ?? "";
		assert.match(commandDescription, /€\/hour|EUR\s*\/\s*hour/i);
		assert.match(commandDescription, /GPU deployment prices/i);
		assert.match(commandDescription, /not chat prices/i);
		assert.match(commandDescription, /\/qdiv0:models/);

		const { fetchImpl, calls } = fakeFetch(() => jsonResponse({}));
		const usage = await qdiv0PricingResult("tokens", fakeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});
		assert.equal(usage.level, "warning");
		assert.match(usage.text, /\[gpus\|models\]/);
		assert.match(usage.text, /GPU deployment prices in €\/hour/i);
		assert.match(usage.text, /not chat prices/i);
		assert.match(usage.text, /\/qdiv0:models/);
		assert.equal(calls.length, 0);
	});
});
