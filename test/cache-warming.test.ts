import { describe, it } from "node:test";
import assert from "node:assert/strict";
import qdiv0Extension from "../src/index.ts";
import {
	qdiv0CacheWarmingDecision,
	registerCacheWarming,
	type CacheWarmingDecisionEvent,
	type CacheWarmingHandler,
} from "../src/cache-warming.ts";
import { createQdiv0Provider, type Qdiv0Provider } from "../src/provider.ts";
import {
	beginQdiv0Request,
	endQdiv0Request,
	qdiv0RequestsInFlight,
} from "../src/in-flight.ts";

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

	it("stops warming while another qdiv0 request from this process is in flight", () => {
		const ctx = { model: { provider: "qdiv0", id: "unlimited:fusion" } };
		assert.deepEqual(qdiv0CacheWarmingDecision(event("stop"), ctx), { action: "warm" });
		beginQdiv0Request();
		try {
			assert.deepEqual(qdiv0CacheWarmingDecision(event("stop"), ctx), { action: "stop" });
			assert.equal(
				qdiv0CacheWarmingDecision(event("stop"), { model: { provider: "openai", id: "gpt-x" } }),
				undefined,
			);
		} finally {
			endQdiv0Request();
		}
		assert.deepEqual(qdiv0CacheWarmingDecision(event("stop"), ctx), { action: "warm" });
		assert.equal(qdiv0RequestsInFlight(), 0);
	});

	it("counts a provider stream as in flight until its result settles", async () => {
		let release!: (message: { stopReason: string }) => void;
		const resultPromise = new Promise<{ stopReason: string }>((resolve) => {
			release = resolve;
		});
		const fakeStream = {
			async *[Symbol.asyncIterator]() {},
			result: () => resultPromise,
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as {
			result(): Promise<{ stopReason: string }>;
		};
		assert.equal(qdiv0RequestsInFlight(), 1);
		const pending = stream.result();
		assert.equal(qdiv0RequestsInFlight(), 1);
		release({ stopReason: "stop" });
		await pending;
		assert.equal(qdiv0RequestsInFlight(), 0);
	});

	it("closes the wrapped iterator on early exit and stays in flight until the stream settles", async () => {
		let closed = false;
		let release!: (message: { stopReason: string }) => void;
		const resultPromise = new Promise<{ stopReason: string }>((resolve) => {
			release = resolve;
		});
		const fakeStream = {
			[Symbol.asyncIterator]: () => {
				let sent = false;
				return {
					async next() {
						if (sent) return { done: true, value: undefined };
						sent = true;
						return { done: false, value: { type: "start" } };
					},
					async return() {
						closed = true;
						return { done: true, value: undefined };
					},
				};
			},
			result: () => resultPromise,
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		for await (const event of stream) {
			assert.equal(event.type, "start");
			break;
		}
		assert.equal(closed, true, "early exit must close the wrapped iterator");
		assert.equal(qdiv0RequestsInFlight(), 1, "the request stays in flight until the stream settles");
		release({ stopReason: "stop" });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(qdiv0RequestsInFlight(), 0);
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
