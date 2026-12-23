import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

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

function defaultFetch(url: string): Response {
	if (url.includes("/instance-config/gpus")) {
		return json({
			gpus: [
				{
					display_name: "RTX PRO 6000",
					vram_gb: 96,
					gpu_count: 1,
					price_per_hour_eur: 2.73,
					provider_codename: "rt6000",
					capacity_tier: "secure",
					market_type: "on_demand",
					public_gpu_id: "gpu_rtx",
					country: "eu",
				},
			],
		});
	}
	if (url.endsWith("/instances")) {
		return json({
			instances: [
				{
					id: "inst_1",
					name: "qwen-prod",
					serving_name: "qwen3.8",
					state: "running",
					public_gpu_id: "RTX-PRO-6000",
					gpu_count: 2,
					public_price_per_hour_eur: 2.484,
				},
			],
		});
	}
	if (url.endsWith("/models")) {
		return json({ data: [{ id: "unlimited:qwen/qwen4-35b", capabilities: ["completion"] }] });
	}
	if (url.endsWith("/billing/balance")) return json({ account_id: "acc_1", balance: 12.5 });
	if (url.includes("/billing/subscriptions")) return json({ subscriptions: [] });
	if (url.endsWith("/serving-endpoints")) {
		return json({
			endpoints: [
				{
					id: "ep_1",
					name: "qwen-chat",
					state: "running",
					enabled: true,
					endpoint_type: "chat",
					public_input_per_million_eur: 0.1,
					public_output_per_million_eur: 0.25,
				},
			],
		});
	}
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

function assertMatches(schema: any, value: any, path = "structuredContent"): void {
	const type = schema?.type;
	if (type === "object") {
		assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${path} is an object`);
		for (const required of schema.required ?? []) assert.ok(required in value, `${path}.${required} is required`);
		for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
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
		const ok = type.some((entry: string) => (entry === "null" ? value === null : typeof value === entry));
		assert.ok(ok, `${path} matches ${type.join(" or ")} (got ${JSON.stringify(value)})`);
		return;
	}
	if (type === "string") assert.equal(typeof value, "string", path);
	else if (type === "number") assert.equal(typeof value, "number", path);
	else if (type === "boolean") assert.equal(typeof value, "boolean", path);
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
		const gpus = await tools.get("qdiv0_gpus").execute("g", {}, undefined, undefined, ctx);
		assert.deepEqual(gpus.structuredContent.offers[0], {
			id: "gpu_rtx",
			name: "RTX PRO 6000",
			gpuCount: 1,
			vramGb: 96,
			hourlyEur: 2.73,
			tier: "secure",
		});
		const deployments = await tools.get("qdiv0_deployments").execute("d", {}, undefined, undefined, ctx);
		assert.deepEqual(deployments.structuredContent.deployments[0], {
			name: "qwen-prod",
			servingName: "qwen3.8",
			state: "running",
			gpuId: "RTX-PRO-6000",
			gpuCount: 2,
			pricePerHourEur: 2.484,
		});
		const models = await tools.get("qdiv0_models").execute("m", { catalog: true }, undefined, undefined, ctx);
		assert.equal(models.structuredContent.models[0].id, "unlimited:qwen/qwen4-35b");
		const balance = await tools.get("qdiv0_balance").execute("b", {}, undefined, undefined, ctx);
		assert.deepEqual(balance.structuredContent, {
			balance: 12.5,
			accountId: "acc_1",
			resets: [],
			resetsTotal: 0,
		});
		const serving = await tools.get("qdiv0_serving").execute("s", {}, undefined, undefined, ctx);
		assert.equal(serving.structuredContent.endpoints[0].name, "qwen-chat");
		assert.equal(serving.structuredContent.endpoints[0].kind, "chat");
		const web = await tools.get("qdiv0_web_search").execute(
			"w",
			{ query: "Node.js notes example" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(web.structuredContent.route, "raw");
		assert.deepEqual(web.structuredContent.results, [
			{ title: "Node.js notes", url: "https://example.com/a", snippet: "Snippet A" },
		]);
	});

	it("keeps the web search schema minimal", async () => {
		const tools = await load();
		const schema = tools.get("qdiv0_web_search").outputSchema;
		assert.deepEqual(Object.keys(schema.properties).sort(), [
			"answer",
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
});
