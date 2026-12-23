import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import { registerStatsTools } from "../src/stats-cli.ts";
import { createSpendTracker, registerSpendTools } from "../src/spend.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalUser = process.env[QDIV0_USER_API_KEY_ENV];
const originalAccount = process.env[QDIV0_API_KEY_ENV];
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-output-schemas-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
process.env[QDIV0_USER_API_KEY_ENV] = "uk_dummy_structured_do_not_leak_111";
process.env[QDIV0_API_KEY_ENV] = "tk_dummy_structured_do_not_leak_222";

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	if (originalUser === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = originalUser;
	if (originalAccount === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = originalAccount;
});

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const rawOutput = "Search results (cursor 0):\n1. [tavily] Node.js notes\n   URL: https://example.com/a\n   Snippet A";

const modelsPayload = {
	data: Array.from({ length: 20 }, (_, index) => {
		const id =
			index === 0
				? "unlimited:qwen/qwen4-35b"
				: index < 6
					? `subscription:vendor/model-${index}`
					: `subscription:vendor/extra-${index}`;
		const entry: Record<string, unknown> = {
			id,
			object: "model",
			created: 0,
			owned_by: "valendra",
			context_length: 131072,
			capabilities: ["completion"],
		};
		if (index === 0) {
			entry.downloads = 7;
			entry.has_gguf = true;
			entry.pipeline_tag = "text-generation";
		}
		if (index === 1) {
			entry.repo_id = "vendor/model-1";
			entry.downloads = 1000;
			entry.has_gguf = false;
		}
		return entry;
	}),
};

const creditsPayload = {
	allowance: 5000,
	unit: "ai_credits",
	models: [
		{ model: "unlimited:qwen/qwen4-35b", name: "Qwen4 35B", input_per_million: 0, output_per_million: 0 },
		{ model: "subscription:vendor/model-1", name: "Model 1", input_per_million: 110, output_per_million: 440, cached_input_per_million: 22 },
		{ model: "subscription:vendor/model-2", name: "Model 2", input_per_million: 55.2, output_per_million: 220.8, cached_input_per_million: 2.76 },
	],
};

/** The live /billing/subscriptions shape: a model_credit without banked_resets. */
const liveSubscriptions = {
	current: {
		model_credit: {
			allowance: 5000,
			available: 1326.972,
			reserved: 10,
			unit: "ai_credits",
			period_end: "2026-12-31T00:00:00Z",
		},
	},
};

const gpusFixture = Array.from({ length: 20 }, (_, index) => ({
	display_name: `GPU ${index}`,
	vram_gb: index === 0 ? null : 48 + index,
	gpu_count: index === 1 ? undefined : 1,
	price_per_hour_eur: index === 2 ? null : 1 + index * 0.1,
	provider_codename: "provider",
	capacity_tier: "secure",
	market_type: "on_demand",
	public_gpu_id: index === 3 ? null : `gpu_${index}`,
}));

const deploymentsFixture = {
	instances: [
		{
			id: "inst_1",
			name: "qwen-prod",
			serving_name: null,
			state: "running",
			public_gpu_id: null,
			gpu_count: null,
			public_price_per_hour_eur: null,
			failure_reason: null,
		},
		{ id: "inst_2", state: "failed", failure_reason: null },
	],
};

const servingFixture = {
	endpoints: Array.from({ length: 18 }, (_, index) => ({
		id: `ep_${index}`,
		name: index === 0 ? "qwen-chat" : `endpoint-${index}`,
		display_name: index === 0 ? "Qwen Chat" : undefined,
		state: index === 0 ? "running" : null,
		enabled: index === 0 ? true : undefined,
		endpoint_type: index === 0 ? "chat" : undefined,
		workload_kind: index === 0 ? "llm" : undefined,
		public_input_per_million_eur: index === 0 ? 0.1 : null,
		public_output_per_million_eur: index === 0 ? 0.25 : null,
		public_cached_input_per_million_eur: index === 0 ? 0.02 : undefined,
		public_region: index === 0 ? "EU" : undefined,
		providers: index === 0 ? ["valendra"] : undefined,
		model_ids: index === 0 ? ["qwen"] : undefined,
		supported_protocols: index === 0 ? ["openai"] : undefined,
		supports_thinking: index === 0 ? true : undefined,
		targets: index === 0 ? [{ instance_id: "inst_1" }] : undefined,
	})),
};

function defaultFetch(url: string): Response {
	if (url.includes("/instance-config/gpus")) return json({ gpus: gpusFixture });
	if (url.endsWith("/instances")) return json(deploymentsFixture);
	if (url.includes("/billing/subscriptions/credits")) return json(creditsPayload);
	if (url.endsWith("/models")) return json(modelsPayload);
	if (url.endsWith("/billing/balance")) {
		return json({
			account_id: "acc_1",
			balance: 12.5,
			ai_credits: 1326.972,
			ai_credits_remaining: 1433.819,
		});
	}
	if (url.includes("/billing/subscriptions")) {
		return json({ current: { model_credit: { banked_resets: [], allowance: 0, unit: "ai_credits" } } });
	}
	if (url.endsWith("/serving-endpoints")) return json(servingFixture);
	if (url.includes("web_search")) return json({ output: rawOutput, session_id: "s1" });
	throw new Error(`unexpected url ${url}`);
}

async function load(fetchImpl: typeof fetch = (async (input: unknown) => defaultFetch(String(input))) as typeof fetch) {
	const tools = new Map<string, any>();
	const pi: any = {
		registerProvider() {},
		registerCommand() {},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		on() {},
		getAllTools() {
			return [];
		},
		getActiveTools() {
			return [];
		},
		setActiveTools() {},
	};
	await qdiv0Extension(pi, { createProvider: async () => ({}) as Qdiv0Provider, fetchImpl });
	return tools;
}

const ctx = {
	modelRegistry: {
		getApiKeyForProvider: async () => undefined,
		getProviderAuth: async () => undefined,
	},
	ui: { notify() {} },
};

/** Validates a structured value against the tool's own outputSchema (object, array, union and primitive types). */
function assertMatches(schema: any, value: any, path = "structuredContent"): void {
	const type = schema?.type;
	if (type === "object") {
		assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${path} is an object`);
		for (const required of schema.required ?? []) {
			assert.ok(required in value && value[required] !== undefined, `${path}.${required} is required`);
		}
		if (schema.properties === undefined) return;
		const declared = schema.properties;
		for (const key of Object.keys(value)) {
			assert.ok(key in declared, `${path}.${key} is declared in the outputSchema`);
		}
		for (const [key, propSchema] of Object.entries(declared)) {
			if (value[key] === undefined) continue;
			assertMatches(propSchema, value[key], `${path}.${key}`);
		}
		return;
	}
	if (type === "array") {
		assert.ok(Array.isArray(value), `${path} is an array`);
		if (schema.items) for (const [index, item] of value.entries()) assertMatches(schema.items, item, `${path}[${index}]`);
		return;
	}
	if (Array.isArray(type)) {
		const ok = type.some((entry: string) => {
			if (entry === "null") return value === null;
			if (entry === "array") return Array.isArray(value);
			if (entry === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
			return typeof value === entry;
		});
		assert.ok(ok, `${path} matches ${type.join(" or ")} (got ${JSON.stringify(value)})`);
		if (Array.isArray(value) && schema.items) {
			for (const [index, item] of value.entries()) assertMatches(schema.items, item, `${path}[${index}]`);
		}
		return;
	}
	if (type === "string") assert.equal(typeof value, "string", path);
	else if (type === "number") {
		assert.equal(typeof value, "number", path);
		assert.ok(Number.isFinite(value), `${path} is finite`);
	} else if (type === "boolean") assert.equal(typeof value, "boolean", path);
}


function statsRecords() {
	const now = new Date(2026, 2, 15, 14, 30, 0);
	return Array.from({ length: 12 }, (_, index) => ({
		entryId: `entry_${index}`,
		timestamp: now.getTime(),
		projectId: "p_keep",
		sessionId: "s_keep",
		source: "assistant" as const,
		kind: "chat" as const,
		model: index % 2 === 0 ? "unlimited:qwen/qwen4-35b" : `subscription:vendor/model-${index % 4}`,
		tokens: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 0, reasoning: 0, totalTokens: 1500 },
		successful: index !== 11,
	}));
}

function statsCounts() {
	return {
		filesScanned: 2,
		filesRead: 2,
		filesUnreadable: 0,
		symlinksSkipped: 0,
		directoriesUnreadable: 0,
		linesRead: 12,
		malformedLines: 0,
		invalidRecords: 0,
		duplicateRecords: 0,
	};
}

/** Every field path in an output object; arrays use `[]` after the field name. */
function collectFieldPaths(value: unknown, prefix = "", out = new Set<string>()): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) collectFieldPaths(item, prefix, out);
		return out;
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			const path = prefix ? `${prefix}.${key}` : key;
			out.add(path);
			collectFieldPaths(item, path, out);
		}
	}
	return out;
}

function hasPath(value: unknown, segments: readonly string[]): boolean {
	if (segments.length === 0) return value !== undefined;
	if (Array.isArray(value)) return value.some((item) => hasPath(item, segments));
	if (value === null || typeof value !== "object") return false;
	const [head, ...rest] = segments;
	if (head === undefined) return true;
	return hasPath((value as Record<string, unknown>)[head], rest);
}

function hasStructuredPath(
	structured: Record<string, unknown>,
	jsonPath: string,
	aliases: Record<string, string>,
): boolean {
	let jsonLeaf = jsonPath;
	for (const [jsonKey, alias] of Object.entries(aliases)) {
		if (jsonLeaf === jsonKey || jsonLeaf.endsWith(`.${jsonKey}`)) {
			jsonLeaf = jsonLeaf.slice(0, jsonLeaf.length - jsonKey.length) + alias;
			break;
		}
	}
	const segments: string[] = [];
	for (const part of jsonLeaf.split(".")) {
		segments.push(...part.split("[]").filter((entry) => entry.length > 0));
	}
	return hasPath(structured, segments);
}

const dataTools = [
	"qdiv0_web_search",
	"qdiv0_gpus",
	"qdiv0_models",
	"qdiv0_balance",
	"qdiv0_deployments",
	"qdiv0_serving",
	"qdiv0_spend",
	"qdiv0_stats",
];

describe("structured output for data tools", () => {
	it("declares an object outputSchema and returns matching structuredContent for all eight data tools", async () => {
		const tools = await load();
		const calls: Array<[string, Record<string, unknown>]> = [
			["qdiv0_web_search", { query: "Node.js notes example" }],
			["qdiv0_gpus", {}],
			["qdiv0_models", { catalog: true }],
			["qdiv0_balance", {}],
			["qdiv0_deployments", {}],
			["qdiv0_serving", {}],
			["qdiv0_spend", {}],
			["qdiv0_stats", { query: "today" }],
		];
		for (const name of dataTools) {
			const tool = tools.get(name);
			assert.ok(tool, `${name} is registered`);
			assert.equal(tool.outputSchema?.type, "object", `${name} declares an object outputSchema`);
		}
		for (const [name, params] of calls) {
			const tool = tools.get(name);
			const out = await tool.execute(`structured_${name}`, params, undefined, undefined, ctx);
			assert.notEqual(out.isError, true, `${name} succeeds`);
			assert.ok(out.structuredContent !== undefined, `${name} returns structuredContent`);
			assertMatches(tool.outputSchema, out.structuredContent, name);
			const jsonText = JSON.stringify(out.structuredContent);
			assert.doesNotMatch(jsonText, /uk_dummy_structured|tk_dummy_structured/, `${name} leaks no credential`);
		}
		const gpus = await tools.get("qdiv0_gpus").execute("g", { limit: 5 }, undefined, undefined, ctx);
		assert.equal(gpus.structuredContent.offers.length, 5);
		assert.equal(gpus.structuredContent.total, 20);
		assert.equal(gpus.structuredContent.truncated, true);
		assert.equal(gpus.structuredContent.offers[0].provider, "provider");
		assert.equal(gpus.structuredContent.offers[0].marketType, "on_demand");
		const deployments = await tools.get("qdiv0_deployments").execute("d", {}, undefined, undefined, ctx);
		assert.deepEqual(deployments.structuredContent.deployments, [
			{ name: "qwen-prod", state: "running" },
			{ state: "failed" },
		]);
		const models = await tools.get("qdiv0_models").execute("m", { catalog: true, limit: 5 }, undefined, undefined, ctx);
		assert.equal(models.structuredContent.models.length, 5);
		assert.equal(models.structuredContent.total, 20);
		assert.equal(models.structuredContent.truncated, true);
		assert.equal(models.structuredContent.models[0].context_length, 131072);
		const balance = await tools.get("qdiv0_balance").execute("b", {}, undefined, undefined, ctx);
		assert.deepEqual(balance.structuredContent, {
			balance: 12.5,
			accountId: "acc_1",
			credits: {
				available: 1326.972,
				remaining: 1433.819,
				unit: "ai_credits",
				allowance: 0,
				reserved: null,
				consumed: null,
				periodEnd: null,
			},
			resets: [],
			resetsTotal: 0,
			resetsUnknown: false,
		});
		const serving = await tools.get("qdiv0_serving").execute("s", {}, undefined, undefined, ctx);
		assert.equal(serving.structuredContent.total, 18);
		assert.equal(serving.structuredContent.endpoints.length, 18);
		assert.equal(serving.structuredContent.endpoints[0].name, "qwen-chat");
		assert.equal(serving.structuredContent.endpoints[0].kind, "chat");
		assert.equal(serving.structuredContent.endpoints[0].display_name, "Qwen Chat");
		assert.equal(serving.structuredContent.endpoints[0].public_input_per_million_eur, 0.1);
		assert.equal(serving.structuredContent.endpoints[0].public_output_per_million_eur, 0.25);
		assert.equal("publicInputPerMillionEur" in serving.structuredContent.endpoints[0], false);
		assert.equal("publicOutputPerMillionEur" in serving.structuredContent.endpoints[0], false);
		const web = await tools.get("qdiv0_web_search").execute(
			"w",
			{ query: "Node.js notes example" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(web.structuredContent.route, "raw");
		assert.deepEqual(web.structuredContent.results, [
			{ title: "Node.js notes", url: "https://example.com/a", snippet: "Snippet A", provider: "tavily" },
		]);
	});

	it("keeps the web search schema minimal", async () => {
		const tools = await load();
		const schema = tools.get("qdiv0_web_search").outputSchema;
		assert.deepEqual(Object.keys(schema.properties).sort(), [
			"answer",
			"notes",
			"providers",
			"results",
			"route",
			"truncated",
		]);
		assert.deepEqual(schema.required, ["route"]);
	});

	it("keeps structured web search results correct when the text is capped", async () => {
		const entries = Array.from({ length: 30 }, (_, index) => {
			return `${index + 1}. [tavily] Node.js notes ${index}\n   URL: https://example.com/${index}\n   ${"snippet ".repeat(80)}`;
		}).join("\n");
		const hugeOutput = `Search results (cursor 0):\n${entries}`;
		const tools = await load((async (input: unknown) => {
			const url = String(input);
			if (url.includes("web_search")) return json({ output: hugeOutput, session_id: "s1" });
			return defaultFetch(url);
		}) as typeof fetch);
		const out = await tools.get("qdiv0_web_search").execute(
			"w_capped",
			{ query: "Node.js notes" },
			undefined,
			undefined,
			ctx,
		);
		assert.ok(out.content[0].text.length <= 12_000);
		assert.match(out.content[0].text, /\[Truncated:/);
		assert.equal(out.structuredContent.truncated, true);
		for (const result of out.structuredContent.results) {
			assert.ok(out.content[0].text.includes(result.url), `${result.url} is in the capped text`);
		}
	});

	it("reports unknown resets as null instead of zero when the subscriptions read fails", async () => {
		const tools = await load((async (input: unknown) => {
			const url = String(input);
			if (url.endsWith("/billing/balance")) return json({ account_id: "acc_1", balance: 12.5 });
			if (url.includes("/billing/subscriptions")) return json({ error: "unavailable" }, 500);
			return defaultFetch(url);
		}) as typeof fetch);
		const tool = tools.get("qdiv0_balance");
		const out = await tool.execute("b_fail", {}, undefined, undefined, ctx);
		assert.equal(
			out.content[0].text,
			[
				"qdiv0 balance: 12.5 (euro balance) (account acc_1)",
				"Banked resets: unknown (the subscriptions lookup failed; this does not mean zero)",
			].join("\n"),
			"unknown resets are explicit in the text",
		);
		assert.deepEqual(out.structuredContent, {
			balance: 12.5,
			accountId: "acc_1",
			credits: {
				available: null,
				remaining: null,
				unit: "ai_credits",
				allowance: null,
				reserved: null,
				consumed: null,
				periodEnd: null,
			},
			resets: null,
			resetsTotal: null,
			resetsUnknown: true,
		});
		assertMatches(tool.outputSchema, out.structuredContent, "qdiv0_balance");
	});

	it("reports totals and truncation for sliced gpus and models lists", async () => {
		const tools = await load();
		const gpusDefault = await tools.get("qdiv0_gpus").execute("g_def", {}, undefined, undefined, ctx);
		assert.equal(gpusDefault.structuredContent.offers.length, 15);
		assert.equal(gpusDefault.structuredContent.total, 20);
		assert.equal(gpusDefault.structuredContent.truncated, true);
		const gpusLimited = await tools.get("qdiv0_gpus").execute("g_lim", { limit: 5 }, undefined, undefined, ctx);
		assert.equal(gpusLimited.structuredContent.offers.length, 5);
		assert.equal(gpusLimited.structuredContent.total, 20);
		assert.equal(gpusLimited.structuredContent.truncated, true);

		const price = await tools.get("qdiv0_models").execute("m_price", { limit: 2 }, undefined, undefined, ctx);
		assert.equal(price.structuredContent.models.length, 2);
		assert.ok(price.structuredContent.total > 2, "price list reports the full matched total");
		assert.equal(price.structuredContent.truncated, true);
		const priceAll = await tools.get("qdiv0_models").execute("m_price_all", {}, undefined, undefined, ctx);
		assert.equal(priceAll.structuredContent.truncated, false);
		assert.equal(priceAll.structuredContent.total, priceAll.structuredContent.models.length);
		for (const key of ["lane", "unit", "input", "cachedInput", "output", "hiddenInModelPicker"]) {
			assert.ok(key in priceAll.structuredContent.models[0], `price rows return declared field ${key}`);
		}
		assert.equal(typeof priceAll.structuredContent.unit, "string");
		assert.equal(typeof priceAll.structuredContent.fetchedAt, "string");
		assert.equal("hidden" in priceAll.structuredContent.models[0], false);
		const catalog = await tools.get("qdiv0_models").execute("m_cat", { catalog: true, limit: 5 }, undefined, undefined, ctx);
		assert.equal(catalog.structuredContent.models.length, 5);
		assert.equal(catalog.structuredContent.total, 20);
		assert.equal(catalog.structuredContent.truncated, true);
	});

	it("validates realistic structured content of all eight tools against their own outputSchema", async () => {
		const tools = await load();
		const validated: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [];

		const web = await tools.get("qdiv0_web_search").execute(
			"r_web",
			{ query: "Node.js notes example" },
			undefined,
			undefined,
			ctx,
		);
		validated.push(["qdiv0_web_search", web.structuredContent, tools.get("qdiv0_web_search").outputSchema]);

		const gpus = await tools.get("qdiv0_gpus").execute("r_gpus", { limit: 5 }, undefined, undefined, ctx);
		validated.push(["qdiv0_gpus", gpus.structuredContent, tools.get("qdiv0_gpus").outputSchema]);

		const modelsPrice = await tools.get("qdiv0_models").execute("r_models_price", { limit: 2 }, undefined, undefined, ctx);
		validated.push(["qdiv0_models(price)", modelsPrice.structuredContent, tools.get("qdiv0_models").outputSchema]);
		const modelsCatalog = await tools.get("qdiv0_models").execute(
			"r_models_catalog",
			{ catalog: true, limit: 5 },
			undefined,
			undefined,
			ctx,
		);
		validated.push(["qdiv0_models(catalog)", modelsCatalog.structuredContent, tools.get("qdiv0_models").outputSchema]);
		const modelsPublic = await tools.get("qdiv0_models").execute(
			"r_models_public",
			{ limit: 2, public: true },
			undefined,
			undefined,
			ctx,
		);
		assert.ok(modelsPublic.structuredContent.public, "includePublic returns the public section");
		validated.push(["qdiv0_models(public)", modelsPublic.structuredContent, tools.get("qdiv0_models").outputSchema]);

		const balance = await tools.get("qdiv0_balance").execute("r_balance", {}, undefined, undefined, ctx);
		validated.push(["qdiv0_balance", balance.structuredContent, tools.get("qdiv0_balance").outputSchema]);

		const deployments = await tools.get("qdiv0_deployments").execute("r_deployments", {}, undefined, undefined, ctx);
		validated.push(["qdiv0_deployments", deployments.structuredContent, tools.get("qdiv0_deployments").outputSchema]);

		const serving = await tools.get("qdiv0_serving").execute("r_serving", {}, undefined, undefined, ctx);
		validated.push(["qdiv0_serving", serving.structuredContent, tools.get("qdiv0_serving").outputSchema]);

		// Stats with realistic local records across several models.
		const statsTools = new Map<string, any>();
		const now = new Date(2026, 2, 15, 14, 30, 0);
		const records = Array.from({ length: 12 }, (_, index) => ({
			entryId: `entry_${index}`,
			timestamp: now.getTime(),
			projectId: "p_keep",
			sessionId: "s_keep",
			source: "assistant" as const,
			kind: "chat" as const,
			model: index % 2 === 0 ? "unlimited:qwen/qwen4-35b" : `subscription:vendor/model-${index % 4}`,
			tokens: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 0, reasoning: 0, totalTokens: 1500 },
			successful: index !== 11,
		}));
		registerStatsTools(
			{ registerTool: (tool: any) => void statsTools.set(tool.name, tool) },
			{
				readUsage: async () => ({
					records,
					counts: {
						filesScanned: 2,
						filesRead: 2,
						filesUnreadable: 0,
						symlinksSkipped: 0,
						directoriesUnreadable: 0,
						linesRead: 12,
						malformedLines: 0,
						invalidRecords: 0,
						duplicateRecords: 0,
					},
				}),
				now: () => now,
				modelsStore: {},
				livePrice: () => undefined,
			},
		);
		const stats = await statsTools.get("qdiv0_stats").execute("r_stats", { query: "today" }, undefined, undefined, ctx);
		assert.notEqual(stats.isError, true);
		assert.equal(stats.structuredContent.overall.requests.total, 12, "stats keeps every record, no slice");
		assert.equal(stats.structuredContent.models.length, 3, "stats returns every matching model, no slice");
		validated.push(["qdiv0_stats", stats.structuredContent, statsTools.get("qdiv0_stats").outputSchema]);

		// Spend with realistic tracker entries across two turns.
		const tracker = createSpendTracker({ budgetAiCredits: 10 });
		tracker.beginTurn();
		tracker.recordChatUsage({
			model: "subscription:z.ai/glm-5.3-flash",
			timestamp: 1000,
			stopReason: "stop",
			usage: {
				input: 1000,
				output: 500,
				cacheRead: 2000,
				cacheWrite: 0,
				totalTokens: 3500,
			},
		});
		tracker.beginTurn();
		tracker.recordChatUsage({
			model: "unlimited:qwen/qwen4-35b",
			timestamp: 2000,
			stopReason: "stop",
			usage: {
				input: 500,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 600,
			},
		});
		const spendTools = new Map<string, any>();
		registerSpendTools(
			{ registerTool: (tool: any) => void spendTools.set(tool.name, tool) },
			{ tracker },
		);
		const spend = await spendTools.get("qdiv0_spend").execute("r_spend", {}, undefined, undefined, {});
		assert.notEqual(spend.isError, true);
		assert.equal(spend.structuredContent.turns.length, 2, "spend returns every turn, no slice");
		assert.equal(spend.structuredContent.budget.aiCredits, 10, "structured spend preserves the budget");
		validated.push(["qdiv0_spend", spend.structuredContent, spendTools.get("qdiv0_spend").outputSchema]);

		assert.equal(validated.length, 10, "all eight tools, with models price, catalog and public payloads, are validated");
		for (const [label, value, schema] of validated) {
			assert.ok(value !== undefined, `${label} returned structuredContent`);
			assertMatches(schema, value, label);
		}
	});
	it("adds the AI credit figures to qdiv0_balance text and structured output with the credits-code names", async () => {
		const tools = await load();
		const out = await tools.get("qdiv0_balance").execute("b_credits", {}, undefined, undefined, ctx);
		const text = out.content[0].text as string;
		assert.match(text, /^qdiv0 balance: 12\.5 \(euro balance\) \(account acc_1\)/m);
		assert.match(text, /^AI credits \(separate from the euro balance\): 1326\.972 available · 1433\.819 remaining$/m);
		assert.deepEqual(out.structuredContent.credits, {
			available: 1326.972,
			remaining: 1433.819,
			unit: "ai_credits",
			allowance: 0,
			reserved: null,
			consumed: null,
			periodEnd: null,
		});
		const schema = tools.get("qdiv0_balance").outputSchema;
		assert.match(schema.properties.balance.description ?? "", /euro/i);
		assert.match(schema.properties.credits.properties.available.description ?? "", /available/i);
		assert.match(schema.properties.credits.properties.remaining.description ?? "", /remaining/i);
		assert.match(schema.properties.resets.description ?? "", /null.*unknown|unknown.*null/i);
		assert.match(schema.properties.resetsTotal.description ?? "", /null.*unknown|unknown.*null/i);
	});

	it("keeps every field present in a tool's JSON output reachable in structured content", async () => {
		const tools = await load((async (input: unknown) => {
			const url = String(input);
			if (url.includes("/billing/subscriptions/credits")) return json(creditsPayload);
			if (url.includes("/billing/subscriptions")) return json(liveSubscriptions);
			return defaultFetch(url);
		}) as typeof fetch);
		const aliases: Record<string, Record<string, string>> = {
			qdiv0_balance: {
				account_id: "accountId",
				ai_credits: "credits.available",
				ai_credits_remaining: "credits.remaining",
				banked_resets: "resets",
				allowance: "credits.allowance",
				available: "credits.available",
				reserved: "credits.reserved",
				credits_consumed: "credits.consumed",
				period_end: "credits.periodEnd",
				unit: "credits.unit",
			},
		};
		const cases: Array<[string, Record<string, unknown>, Array<Record<string, unknown>>, Record<string, unknown>]> = [
			["qdiv0_models", { limit: 2, public: true }, [], { limit: 2, json: true, public: true }],
			["qdiv0_models", { catalog: true, limit: 5 }, [], { catalog: true, limit: 5, json: true }],
			["qdiv0_balance", {}, [], { json: true }],
			["qdiv0_serving", {}, [], { json: true }],
			["qdiv0_spend", {}, [], { json: true }],
		];
		for (const [name, params, , jsonParams] of cases) {
			const tool = tools.get(name);
			const plain = await tool.execute(`parity_${name}`, params, undefined, undefined, ctx);
			const jsonOut = await tool.execute(`parity_json_${name}`, jsonParams, undefined, undefined, ctx);
			const parsed = JSON.parse(jsonOut.content[0].text as string) as Record<string, unknown>;
			const jsonPaths = collectFieldPaths(parsed);
			const structured = plain.structuredContent as Record<string, unknown>;
			for (const path of jsonPaths) {
				assert.ok(hasStructuredPath(structured, path, aliases[name] ?? {}), `${name}: JSON field ${path} must be reachable in structuredContent`);
			}
		}
		const balance = await tools.get("qdiv0_balance").execute("parity_values", {}, undefined, undefined, ctx);
		assert.deepEqual(balance.structuredContent.credits, {
			available: 1326.972,
			remaining: 1433.819,
			unit: "ai_credits",
			allowance: 5000,
			reserved: 10,
			consumed: 5000 - 1326.972 - 10,
			periodEnd: "2026-12-31T00:00:00Z",
		});
		assert.deepEqual(balance.structuredContent.resets, []);
		// qdiv0_stats has its own local fixture with readUsage.
		const statsTools = new Map<string, any>();
		registerStatsTools(
			{ registerTool: (tool: any) => void statsTools.set(tool.name, tool) },
			{
				readUsage: async () => ({ records: statsRecords(), counts: statsCounts() }),
				now: () => new Date(2026, 2, 15, 14, 30, 0),
				modelsStore: {},
				livePrice: () => undefined,
			},
		);
		const statsPlain = await statsTools.get("qdiv0_stats").execute("parity_stats", { query: "today" }, undefined, undefined, ctx);
		const statsJson = await statsTools.get("qdiv0_stats").execute("parity_stats_json", { query: "today", json: true }, undefined, undefined, ctx);
		const statsPaths = collectFieldPaths(JSON.parse(statsJson.content[0].text));
		for (const path of statsPaths) {
			assert.ok(hasStructuredPath(statsPlain.structuredContent, path, {}), `qdiv0_stats: JSON field ${path} must be reachable in structuredContent`);
		}
	});

	it("keeps every useful text field reachable in structured content for text-only tools", async () => {
		const fullOffer = {
			display_name: "RTX PRO 6000",
			vram_gb: 96,
			gpu_count: 2,
			price_per_hour_eur: 2.73,
			provider_codename: "rt6000",
			capacity_tier: "secure",
			market_type: "on_demand",
			public_gpu_id: "gpu_rtx",
		};
		const fullDeployment = {
			id: "inst_1",
			name: "qwen-prod",
			serving_name: "qwen3.8",
			state: "running",
			public_gpu_id: "RTX-PRO-6000",
			gpu_count: 2,
			public_price_per_hour_eur: 2.484,
			failure_reason: "none",
		};
		const tools = await load((async (input: unknown) => {
			const url = String(input);
			if (url.includes("/instance-config/gpus")) return json({ gpus: [fullOffer] });
			if (url.endsWith("/instances")) return json({ instances: [fullDeployment] });
			return defaultFetch(url);
		}) as typeof fetch);
		const gpus = await tools.get("qdiv0_gpus").execute("text_gpus", { limit: 1, refresh: true }, undefined, undefined, ctx);
		const offer = gpus.structuredContent.offers[0];
		for (const key of ["id", "name", "gpuCount", "vramGb", "hourlyEur", "tier", "provider", "marketType"]) {
			assert.ok(key in offer, `qdiv0_gpus text field ${key} must be in structuredContent`);
		}
		assert.equal(gpus.structuredContent.total, 1);
		assert.equal(gpus.structuredContent.truncated, false);

		const deployments = await tools.get("qdiv0_deployments").execute("text_deployments", {}, undefined, undefined, ctx);
		const deployment = deployments.structuredContent.deployments[0];
		for (const key of ["name", "servingName", "state", "gpuId", "gpuCount", "pricePerHourEur", "failureReason"]) {
			assert.ok(key in deployment, `qdiv0_deployments text field ${key} must be in structuredContent`);
		}
		assert.equal(deployments.structuredContent.deployments.length, 1);

		const rawTools = await load((async (input: unknown) => {
			const url = String(input);
			if (url.includes("web_search")) {
				return json({
					output: "Search results (cursor 0):\n1. [tavily] Node.js notes\n   URL: https://example.com/a\n   Snippet A",
					session_id: "s1",
				});
			}
			return defaultFetch(url);
		}) as typeof fetch);
		const web = await rawTools.get("qdiv0_web_search").execute(
			"text_web",
			{ query: "Node.js notes example" },
			undefined,
			undefined,
			ctx,
		);
		const structured = web.structuredContent;
		for (const key of ["route", "providers", "results", "truncated", "notes"]) {
			assert.ok(key in structured, `qdiv0_web_search text field ${key} must be in structuredContent`);
		}
		for (const key of ["title", "url", "snippet", "provider"]) {
			assert.ok(key in structured.results[0], `qdiv0_web_search result field ${key} must be in structuredContent`);
		}
		assert.ok(Array.isArray(structured.notes));
	});

});
