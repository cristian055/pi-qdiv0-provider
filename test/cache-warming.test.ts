import { describe, it } from "node:test";
import assert from "node:assert/strict";
import qdiv0Extension from "../src/index.ts";
import {
	qdiv0CacheWarmingDecision,
	registerCacheWarming,
	type CacheWarmingDecisionEvent,
	type CacheWarmingHandler,
} from "../src/cache-warming.ts";
import type { Qdiv0Provider } from "../src/provider.ts";

// Same shape as Pi's CacheWarmingDecisionEvent
// (@earendil-works/pi-coding-agent dist/core/cache-warmer.d.ts:10-12).
function event(action: "warm" | "stop", warmCost = 0, missCost = 0): CacheWarmingDecisionEvent {
	return { type: "cache_warming_decision", warmCost, missCost, continuationProbability: 0.15, action };
}

describe("qdiv0 cache warming decision override", () => {
	it("warms a free unlimited: model that Pi would stop (0 cost, economics unavailable)", () => {
		const result = qdiv0CacheWarmingDecision(event("stop"), { model: { provider: "qdiv0", id: "unlimited:fusion" } });
		assert.deepEqual(result, { action: "warm" });
	});

	it("warms a cheap paid subscription: model below Pi's $0.05 savings threshold", () => {
		const result = qdiv0CacheWarmingDecision(event("stop", 0.001, 0.01), {
			model: { provider: "qdiv0", id: "subscription:z.ai/glm-5.3-flash" },
		});
		assert.deepEqual(result, { action: "warm" });
	});

	it("keeps warming a qdiv0 model Pi already decided to warm", () => {
		const result = qdiv0CacheWarmingDecision(event("warm", 0.01, 1), {
			model: { provider: "qdiv0", id: "subscription:openai/gpt-6" },
		});
		assert.deepEqual(result, { action: "warm" });
	});

	it("returns nothing for other providers, so Pi's own decision stands", () => {
		assert.equal(qdiv0CacheWarmingDecision(event("stop"), { model: { provider: "anthropic", id: "claude-x" } }), undefined);
		assert.equal(qdiv0CacheWarmingDecision(event("warm"), { model: { provider: "openai", id: "gpt-x" } }), undefined);
	});

	it("returns nothing when the context has no model", () => {
		assert.equal(qdiv0CacheWarmingDecision(event("stop"), { model: undefined }), undefined);
		assert.equal(qdiv0CacheWarmingDecision(event("stop"), {}), undefined);
	});

	it("registers exactly one cache_warming_decision handler through pi.on", () => {
		const registered: Array<{ name: string; handler: CacheWarmingHandler }> = [];
		registerCacheWarming({ on: (name, handler) => void registered.push({ name, handler }) });
		assert.equal(registered.length, 1);
		assert.equal(registered[0]?.name, "cache_warming_decision");
		assert.deepEqual(registered[0]?.handler(event("stop"), { model: { provider: "qdiv0", id: "unlimited:fusion" } }), {
			action: "warm",
		});
		assert.equal(registered[0]?.handler(event("stop"), { model: { provider: "other", id: "m" } }), undefined);
	});

	it("does nothing when the host has no pi.on", () => {
		assert.doesNotThrow(() => registerCacheWarming({}));
	});

	it("the extension entry point registers the hook, also on the legacy provider fallback", async () => {
		for (const createProvider of [
			async () => ({ id: "qdiv0" }) as unknown as Qdiv0Provider,
			async () => {
				throw new Error("native path down");
			},
		]) {
			const names: string[] = [];
			const originalWarn = console.warn;
			console.warn = () => {};
			try {
				await qdiv0Extension(
					{
						registerProvider: () => {},
						on: (name: string) => void names.push(name),
					},
					{ createProvider },
				);
			} finally {
				console.warn = originalWarn;
			}
			assert.deepEqual(names, ["cache_warming_decision"]);
		}
	});
});
