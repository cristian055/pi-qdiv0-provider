import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { aggregateUsage } from "../src/stats.ts";
import type { LocalUsageRecord, UsageTokens } from "../src/stats-reader.ts";

const paid = "subscription:z.ai/glm-5.3-flash"; // bundled: input 110, cached 22, output 440 credits/M
const free = "unlimited:qwen/qwen4-35b";
const now = new Date(2026, 2, 15, 14, 30, 0);
const base = { now, modelsStore: {}, livePrice: () => undefined };
let seq = 0;

function tokens(input: number, cacheRead: number, output: number, extra: Partial<UsageTokens> = {}): UsageTokens {
	const cacheWrite = extra.cacheWrite ?? 0;
	const reasoning = extra.reasoning ?? 0;
	return { input, output, cacheRead, cacheWrite, reasoning, totalTokens: input + output + cacheRead + cacheWrite };
}
function rec(overrides: Partial<LocalUsageRecord> = {}): LocalUsageRecord {
	seq += 1;
	return {
		entryId: `e${seq}`,
		timestamp: new Date(2026, 2, 15, 12).getTime(),
		projectId: "p_a",
		sessionId: "s_a",
		source: "assistant",
		kind: "chat",
		model: paid,
		tokens: tokens(0, 0, 0),
		successful: true,
		...overrides,
	};
}
function close(actual: number, expected: number): void {
	assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

describe("local usage aggregation and estimates", () => {
	it("aggregates today by model and overall at bundled rates with cache savings, hit rate, filters and previous comparison", () => {
		const today = new Date(2026, 2, 15, 12).getTime();
		const yesterday = new Date(2026, 2, 14, 12).getTime();
		const records = [
			rec({ timestamp: today, tokens: tokens(1000, 4000, 500), projectId: "p_keep", sessionId: "s_keep" }),
			rec({ timestamp: today, model: free, tokens: tokens(100, 0, 50), projectId: "p_keep", sessionId: "s_keep" }),
			rec({ timestamp: today, tokens: tokens(10, 0, 5), successful: false, projectId: "p_other" }),
			rec({ timestamp: yesterday, tokens: tokens(999, 0, 999), projectId: "p_keep", sessionId: "s_keep" }),
		];
		const stats = aggregateUsage(records, { ...base, period: "today", filters: { projectId: "p_keep", sessionId: "s_keep" } });
		assert.equal(stats.period, "today");
		assert.deepEqual(stats.overall.requests, { total: 2, successful: 2, failed: 0 });
		assert.equal(stats.overall.tokens.input, 1100);
		assert.equal(stats.overall.tokens.cacheRead, 4000);
		assert.equal(stats.overall.tokens.output, 550);
		const paidStats = stats.models.find((m) => m.model === paid)!;
		assert.equal(paidStats.requests.total, 1);
		assert.equal(paidStats.pricing.source, "bundled");
		assert.equal(paidStats.pricing.reliability, "reliable");
		assert.equal(paidStats.pricing.billed, false);
		close(paidStats.estimatedCredits, 0.418);
		close(paidStats.baselineCredits, 0.77);
		close(paidStats.savingsCredits, 0.352);
		close(paidStats.savingsPercent, (0.352 / 0.77) * 100);
		close(paidStats.cacheHitRate, 0.8);
		assert.equal(paidStats.unpricedRequests, 0);
		const freeStats = stats.models.find((m) => m.model === free)!;
		assert.equal(freeStats.estimatedCredits, 0);
		assert.equal(freeStats.savingsCredits, 0);
		assert.equal(stats.billing.billed, false);
		assert.equal(stats.billing.localOnly, true);
		assert.equal(stats.previous?.overall.requests.total, 1);
		assert.equal(stats.previous?.overall.tokens.input, 999);
		assert.equal(stats.comparison?.tokens, 1100 + 4000 + 550 - (999 + 999));
	});

	it("tags live, saved and bundled price sources and keeps missing rates and nonzero cache writes unknown", () => {
		const savedFixture = {
			qdiv0: {
				models: [
					{ id: paid, cost: { input: 100, output: 400, cacheRead: 20, cacheWrite: 0 } },
					{ id: "subscription:saved/cache-write", cost: { input: 100, output: 200, cacheRead: 10, cacheWrite: 5 } },
					{ id: "subscription:saved/no-cache-rate", cost: { input: 100, output: 200 } },
				],
			},
			other: { models: [{ id: "subscription:other/model", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }] },
		};
		const saved = aggregateUsage([rec({ tokens: tokens(1000, 0, 1000) })], { ...base, modelsStore: savedFixture });
		assert.equal(saved.overall.pricing.source, "saved");
		assert.equal(saved.overall.pricing.reliability, "reliable");
		close(saved.overall.estimatedCredits, 0.5);

		const live = aggregateUsage([rec({ tokens: tokens(1000, 0, 1000) })], {
			...base,
			modelsStore: savedFixture,
			livePrice: (id) => (id === paid ? { input: 10, output: 20, cachedInput: 1 } : undefined),
		});
		assert.equal(live.overall.pricing.source, "live");
		close(live.overall.estimatedCredits, 0.03);

		const missing = aggregateUsage([rec({ model: "subscription:missing/model", tokens: tokens(1000, 0, 1000) })], base);
		assert.equal(missing.overall.pricing.source, "missing");
		assert.equal(missing.overall.pricing.reliability, "unknown");
		assert.equal(missing.overall.pricedRequests, 0);
		assert.equal(missing.overall.unpricedRequests, 1);
		assert.equal(missing.overall.estimatedCredits, 0);

		const bundledCacheWrite = aggregateUsage([rec({ tokens: tokens(1000, 0, 0, { cacheWrite: 10 }) })], base);
		assert.equal(bundledCacheWrite.overall.pricing.source, "bundled");
		assert.equal(bundledCacheWrite.overall.pricing.reliability, "unknown");
		assert.equal(bundledCacheWrite.overall.unpricedRequests, 1);
		assert.equal(bundledCacheWrite.overall.estimatedCredits, 0);

		const savedCacheWrite = aggregateUsage(
			[rec({ model: "subscription:saved/cache-write", tokens: tokens(1000, 0, 1000, { cacheWrite: 1000 }) })],
			{ ...base, modelsStore: savedFixture },
		);
		assert.equal(savedCacheWrite.overall.pricing.source, "saved");
		close(savedCacheWrite.overall.estimatedCredits, 0.305);

		const zeroSavedCacheWrite = aggregateUsage(
			[rec({ model: paid, tokens: tokens(1000, 0, 0, { cacheWrite: 1000 }) })],
			{ ...base, modelsStore: savedFixture },
		);
		assert.equal(zeroSavedCacheWrite.overall.unpricedRequests, 1);
		assert.equal(zeroSavedCacheWrite.overall.estimatedCredits, 0);

		const noCacheRate = aggregateUsage(
			[rec({ model: "subscription:saved/no-cache-rate", tokens: tokens(1000, 1000, 0) })],
			{ ...base, modelsStore: savedFixture },
		);
		assert.equal(noCacheRate.overall.unpricedRequests, 1);
		assert.equal(noCacheRate.overall.pricing.reliability, "unknown");
		assert.equal(noCacheRate.overall.estimatedCredits, 0);
	});

	it("filters by opaque agent, supports week/month/all periods, and exposes aggregates only", () => {
		const explorer = rec({ projectId: "p_x", sessionId: "s_x", agent: "explorer", source: "usage", kind: "subagent", tokens: tokens(30, 0, 0) });
		const other = rec({ projectId: "p_x", sessionId: "s_x", tokens: tokens(10, 0, 0) });
		assert.equal(aggregateUsage([other, explorer], { ...base, filters: { agent: "explorer" } }).overall.tokens.input, 30);
		assert.equal(aggregateUsage([other, explorer], { ...base, filters: { projectId: "p_x", sessionId: "s_x" } }).overall.tokens.input, 40);

		const week = aggregateUsage(
			[rec({ timestamp: new Date(2026, 2, 9).getTime() }), rec({ timestamp: new Date(2026, 2, 8, 23, 59, 59).getTime() })],
			{ ...base, period: "week" },
		);
		assert.equal(week.overall.requests.total, 1);
		const month = aggregateUsage(
			[rec({ timestamp: new Date(2026, 2, 1).getTime() }), rec({ timestamp: new Date(2026, 1, 28, 23, 59, 59).getTime() })],
			{ ...base, period: "month" },
		);
		assert.equal(month.overall.requests.total, 1);

		const all = aggregateUsage(
			[
				rec({ timestamp: new Date(2020, 0, 1).getTime(), entryId: "entry_secret", projectId: "p_secret_proj", sessionId: "s_secret_sess" }),
				rec(),
			],
			{ ...base, period: "all" },
		);
		assert.equal(all.overall.requests.total, 2);
		assert.equal(all.previous, undefined);
		assert.equal(all.comparison, undefined);
		assert.equal(all.previousRange, undefined);
		assert.deepEqual(Object.keys(all).sort(), ["billing", "models", "overall", "period", "range"]);
		const serialized = JSON.stringify(all);
		assert.ok(!serialized.includes("p_secret_proj"));
		assert.ok(!serialized.includes("s_secret_sess"));
		assert.ok(!serialized.includes("entry_secret"));
	});

	it("reports partial pricing, meaningful diagnostics and current-vs-previous percent changes", () => {
		const savedFixture = { qdiv0: { models: [{ id: paid, cost: { input: 100, output: 400, cacheRead: 20 } }] } };
		const partial = aggregateUsage(
			[
				rec({ tokens: tokens(1000, 0, 1000) }),
				rec({ tokens: tokens(1000, 0, 0, { cacheWrite: 1000 }) }),
			],
			{ ...base, modelsStore: savedFixture },
		);
		assert.equal(partial.overall.pricedRequests, 1);
		assert.equal(partial.overall.unpricedRequests, 1);
		assert.equal(partial.overall.pricing.reliability, "partial");
		close(partial.overall.estimatedCredits, 0.5);
		assert.ok(partial.overall.diagnostics.some((line) => line.includes("unknown AI-credit cost")));

		const failed = aggregateUsage([rec({ successful: false, stopReason: "error", tokens: tokens(1000, 0, 0) })], base);
		assert.ok(failed.overall.diagnostics.some((line) => line.includes("failed")));
		assert.ok(failed.overall.diagnostics.some((line) => line.includes("no cached input reused")));
		const lowHit = aggregateUsage([rec({ tokens: tokens(1000, 100, 0) })], base);
		assert.ok(lowHit.overall.diagnostics.some((line) => /low cache hit rate/.test(line)));

		const todayRec = rec({ timestamp: new Date(2026, 2, 15, 12).getTime(), tokens: tokens(1000, 0, 1000) });
		const yesterdayRec = rec({ timestamp: new Date(2026, 2, 14, 12).getTime(), tokens: tokens(500, 0, 0) });
		const compared = aggregateUsage([todayRec, yesterdayRec], { ...base, period: "today" });
		const cmp = compared.comparison;
		assert.ok(cmp);
		if (cmp) {
			assert.equal(cmp.tokens, 1500);
			assert.equal(cmp.tokensPercent, 300);
			assert.equal(cmp.requests, 0);
			assert.equal(cmp.requestsPercent, 0);
			close(cmp.estimatedCredits, 0.55 - 0.055);
			close(cmp.estimatedCreditsPercent ?? Number.NaN, 900);
		}
	});

	it("keeps zero-record price reliability unknown instead of reporting it reliable", () => {
		const empty = aggregateUsage([], base);
		assert.equal(empty.overall.requests.total, 0);
		assert.equal(empty.overall.pricing.source, "missing");
		assert.equal(empty.overall.pricing.reliability, "unknown");
	});

	it("orders equal-token models by code point independent of locale", () => {
		const lower = rec({ model: "subscription:a", tokens: tokens(10, 0, 0) });
		const upper = rec({ model: "subscription:B", tokens: tokens(10, 0, 0) });
		const stats = aggregateUsage([lower, upper], { ...base, period: "all" });
		assert.deepEqual(stats.models.map((model) => model.model), ["subscription:B", "subscription:a"]);
	});

	it("ignores records with non-finite timestamps", () => {
		const nan = rec({ timestamp: Number.NaN, tokens: tokens(100, 0, 0) });
		const infinite = rec({ timestamp: Number.POSITIVE_INFINITY, tokens: tokens(200, 0, 0) });
		const finite = rec({ timestamp: new Date(2026, 2, 15, 12).getTime(), tokens: tokens(1, 0, 0) });
		const stats = aggregateUsage([nan, infinite, finite], { ...base, period: "all" });
		assert.equal(stats.overall.requests.total, 1);
		assert.equal(stats.overall.tokens.totalTokens, 1);
	});

	it("filters records by case-insensitive model substring", () => {
		const astra = rec({ model: "subscription:qdiv0/astra-6.3", tokens: tokens(10, 0, 0) });
		const other = rec({ model: "subscription:z.ai/glm-5.3-flash", tokens: tokens(100, 0, 0) });
		const stats = aggregateUsage([astra, other], {
			...base,
			period: "all",
			filters: { model: "ASTRA" },
		});
		assert.equal(stats.overall.requests.total, 1);
		assert.equal(stats.overall.tokens.input, 10);
		assert.deepEqual(stats.models.map((model) => model.model), ["subscription:qdiv0/astra-6.3"]);
	});
});
