import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalog, QDIV0_BASE_URL } from "../src/catalog.ts";
import { qdiv0ChatPricesResult } from "../src/model-prices.ts";
import { createSpendTracker } from "../src/spend.ts";
import { aggregateUsage } from "../src/stats.ts";
import { readLocalUsage, type LocalUsageRecord } from "../src/stats-reader.ts";
import { qdiv0WebSearchResult } from "../src/web-search.ts";

const flash = "subscription:deepseek/deepseek-v4.1-flash-1214";
const glm = "subscription:z.ai/glm-5.3-flash";
const glmFree = "unlimited:z.ai/glm-5.3-flash";
const luna = "subscription:openai/gpt-6-luna";

const models = [flash, glm, glmFree, luna].map((id) => ({ id, capabilities: ["completion"] }));
const rate = (model: string, input: number, output: number, cached?: number) => ({
	model,
	input_per_million: input,
	output_per_million: output,
	...(cached === undefined ? {} : { cached_input_per_million: cached }),
});
/** Pro lists included models at 0/0 without a cached rate and drops the subscription GLM id. */
const proCredits = [rate(glmFree, 0, 0), rate(flash, 0, 0), rate(luna, 20, 80, 2)];
const basicCredits = [rate(glmFree, 0, 0), rate(flash, 55.2, 220.8, 2.76), rate(glm, 110, 440, 22), rate(luna, 20, 80, 2)];

function gateway(credits: unknown[] | undefined): typeof fetch {
	return (async (input: unknown) => {
		const url = String(input);
		if (url === `${QDIV0_BASE_URL}/models`) return Response.json({ data: models });
		if (url.endsWith("/billing/subscriptions/credits")) {
			return credits ? Response.json({ models: credits }) : new Response(null, { status: 500 });
		}
		return Response.json({
			id: "resp_1",
			model: flash,
			output_text: "Found it.\nSource: https://example.com/a",
			usage: { input_tokens: 5000, output_tokens: 100, input_tokens_details: { cached_tokens: 1000 } },
		});
	}) as typeof fetch;
}

const ctx = {
	modelRegistry: {
		getApiKeyForProvider: async () => "tk_dummy_included",
		getProviderAuth: async () => undefined,
	},
};

async function piCosts(credits: unknown[] | undefined) {
	const catalog = await loadCatalog({ apiKey: "tk_dummy_included", fetch: gateway(credits) });
	return new Map(catalog.models.map((model) => [model.id, model.cost]));
}

async function priceList(credits: unknown[], json: boolean) {
	return qdiv0ChatPricesResult({ json, query: "", includePublic: false }, ctx as never, {
		fetchImpl: gateway(credits),
		readStoredCredential: async () => undefined,
	});
}

const spendOnCachedTurn = (model: string) => {
	const tracker = createSpendTracker();
	tracker.recordChatUsage({ model, usage: { input: 4000, cacheRead: 1000, output: 100 } });
	return tracker.entries()[0]!;
};

let agentDir = "";
const saved = { agent: process.env.PI_CODING_AGENT_DIR, chat: process.env.QDIV0_API_KEY, user: process.env.QDIV0_USER_API_KEY };
before(() => {
	agentDir = mkdtempSync(join(tmpdir(), "qdiv0-included-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.QDIV0_API_KEY;
	delete process.env.QDIV0_USER_API_KEY;
});
after(() => {
	rmSync(agentDir, { recursive: true, force: true });
	for (const [key, value] of [
		["PI_CODING_AGENT_DIR", saved.agent],
		["QDIV0_API_KEY", saved.chat],
		["QDIV0_USER_API_KEY", saved.user],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

describe("models included in the plan (live 0 input and 0 output)", () => {
	it("prices cached input at 0 in Pi model cost, spend and the price list", async () => {
		assert.deepEqual((await piCosts(proCredits)).get(flash), zero);
		const entry = spendOnCachedTurn(flash);
		assert.equal(entry.priced, true);
		assert.equal(entry.cost?.total, 0);

		const text = (await priceList(proCredits, false)).text;
		assert.match(text, new RegExp(`· ${flash} · included in the plan · subscription$`, "m"));
		assert.doesNotMatch(text, new RegExp(`${flash} .*unknown`));
		assert.match(text, new RegExp(`${luna} · in 20 · cached 2 · out 80`));
		const rows = JSON.parse((await priceList(proCredits, true)).text).models as Array<Record<string, unknown>>;
		const row = rows.find((item) => item.id === flash)!;
		assert.deepEqual([row.unit, row.input, row.cachedInput, row.output], ["included in the plan", 0, 0, 0]);
	});

	it("counts nothing for an included model used by web search", async () => {
		await piCosts(proCredits);
		const costs: number[] = [];
		await qdiv0WebSearchResult({ query: "q", model: flash }, { modelRegistry: { ...ctx.modelRegistry, getProviderAuth: async () => ({ auth: {}, env: { QDIV0_USER_API_KEY: "uk_dummy_included" } }) } } as never, {
			fetchImpl: gateway(proCredits),
			readStoredCredential: async () => undefined,
			appendUsage: (record) => void costs.push(record.usage.cost.total),
		});
		assert.deepEqual(costs, [0]);
	});

	it("treats a subscription id missing from the credits list as its included unlimited twin", async () => {
		assert.deepEqual((await piCosts(proCredits)).get(glm), zero);
		assert.equal(spendOnCachedTurn(glm).cost?.total, 0);
		const text = (await priceList(proCredits, false)).text;
		assert.match(text, new RegExp(`· ${glm} · included in the plan · subscription$`, "m"));
	});

	it("keeps Basic prices exactly as published", async () => {
		const costs = await piCosts(basicCredits);
		assert.deepEqual(costs.get(flash), { input: 55.2, output: 220.8, cacheRead: 2.76, cacheWrite: 0 });
		assert.deepEqual(costs.get(glm), { input: 110, output: 440, cacheRead: 22, cacheWrite: 0 });
		assert.ok(spendOnCachedTurn(flash).cost!.total > 0);
		const text = (await priceList(basicCredits, false)).text;
		assert.match(text, new RegExp(`${glm} · in 110 · cached 22 · out 440`));
		assert.doesNotMatch(text, /included in the plan/);
	});

	it("keeps the bundled fallback when the credits read fails", async () => {
		assert.deepEqual((await piCosts(undefined)).get(glm), { input: 110, output: 440, cacheRead: 22, cacheWrite: 0 });
	});
});

const unbundled = "subscription:acme/not-bundled";
/** models-store.json rows as Pi saves them: 0 for an included model. */
const savedStore = { models: [flash, unbundled].map((id) => ({ id, cost: zero })) };
const usageRecord = (model: string, cost?: number): LocalUsageRecord => ({
	entryId: `e_${model}_${cost}`,
	timestamp: 1,
	projectId: "p",
	sessionId: "s",
	source: "assistant",
	kind: "chat",
	model,
	tokens: { input: 4000, output: 100, cacheRead: 1000, cacheWrite: 0, reasoning: 0, totalTokens: 5100 },
	successful: true,
	...(cost === undefined ? {} : { cost }),
});
const offlineStats = (records: LocalUsageRecord[]) =>
	aggregateUsage(records, { period: "all", modelsStore: savedStore, livePrice: () => undefined }).overall;

describe("included models without live prices in memory", () => {
	it("reads a saved 0 as included when the model has a bundled price, unknown otherwise", () => {
		const included = offlineStats([usageRecord(flash)]);
		assert.deepEqual([included.estimatedCredits, included.unpricedRequests], [0, 0]);
		assert.equal(offlineStats([usageRecord(unbundled)]).unpricedRequests, 1);
	});

	it("shows the same in the saved-catalog price list", async () => {
		const offline = (async () => new Response(null, { status: 500 })) as typeof fetch;
		const result = await qdiv0ChatPricesResult({ json: false, query: "", includePublic: false }, ctx as never, {
			fetchImpl: offline,
			readStoredCredential: async () => undefined,
			modelsStore: savedStore,
		});
		assert.match(result.text, new RegExp(`${flash} · included in the plan · subscription`));
		assert.match(result.text, new RegExp(`${unbundled} · in unknown · cached unknown · out unknown`));
	});

	it("keeps the cost Pi recorded for usage that was charged before the model was included", () => {
		const stats = offlineStats([usageRecord(flash, 0.5), usageRecord(flash, 0)]);
		assert.equal(stats.estimatedCredits, 0.5);
		assert.equal(stats.baselineCredits, 0.5);
		assert.equal(stats.unpricedRequests, 0);
	});

	it("ignores the recorded cost for a model that is not included now", () => {
		const paid = aggregateUsage([usageRecord(flash, 0.5)], { period: "all", modelsStore: {} }).overall;
		assert.notEqual(paid.estimatedCredits, 0.5);
		assert.ok(paid.estimatedCredits > 0);
	});

	it("reads usage.cost.total from session records", async () => {
		const root = join(agentDir, "sessions", "project");
		mkdirSync(root, { recursive: true });
		const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.25 } };
		const timestamp = "2026-03-15T12:00:00.000Z";
		writeFileSync(
			join(root, "s.jsonl"),
			[
				{ type: "session", id: "s1", timestamp, cwd: "/tmp/p" },
				{ type: "message", id: "m1", timestamp, message: { role: "assistant", provider: "qdiv0", model: flash, usage, stopReason: "stop" } },
				{ type: "usage", id: "u1", timestamp, provider: "qdiv0", model: flash, kind: "other", usage },
			]
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		const read = await readLocalUsage({ sessionsRoot: join(agentDir, "sessions") });
		assert.deepEqual(read.records.map((record) => record.cost), [0.25, 0.25]);
	});
});
