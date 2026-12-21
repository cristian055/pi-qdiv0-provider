import { afterEach, describe, it } from "node:test";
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
	afterEach(() => {
		while (qdiv0RequestsInFlight() > 0) endQdiv0Request();
	});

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
			model: { provider: "qdiv0", id: "subscription:deepseek/deepseek-v4.1-flash" },
		});
		assert.deepEqual(result, { action: "warm" });
	});

	it("skips warming subscription:openai/* models so no warm replay sends max_tokens 1", () => {
		for (const id of [
			"subscription:openai/gpt-6.3-astra",
			"subscription:openai/gpt-6.2-astra",
			"subscription:openai/gpt-6.1-sol",
			"subscription:openai/gpt-6-luna",
		]) {
			assert.deepEqual(
				qdiv0CacheWarmingDecision(event("stop"), { model: { provider: "qdiv0", id } }),
				{ action: "stop" },
				`${id} must not warm when Pi would stop`,
			);
			assert.deepEqual(
				qdiv0CacheWarmingDecision(event("warm", 0.01, 1), { model: { provider: "qdiv0", id } }),
				{ action: "stop" },
				`${id} must not warm even when Pi would warm`,
			);
		}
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

	it("releases the slot after normal stream completion, consumer break, abort and a mid-stream error", async () => {
		const providerFor = (stream: unknown) =>
			createQdiv0Provider({
				resolveApi: async () => ({
					stream: () => stream as never,
					streamSimple: () => stream as never,
				}),
			});

		{
			const fakeStream = {
				async *[Symbol.asyncIterator]() {
					yield { type: "start" };
					yield { type: "done" };
				},
			};
			const provider = await providerFor(fakeStream);
			const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
			const seen: string[] = [];
			for await (const event of stream) seen.push(event.type);
			assert.deepEqual(seen, ["start", "done"]);
			assert.equal(qdiv0RequestsInFlight(), 0, "normal completion releases the slot");
		}

		{
			let returnCalls = 0;
			const fakeStream = {
				[Symbol.asyncIterator]: () => {
					let sent = false;
					return {
						async next() {
							if (sent) return { done: false, value: { type: "tick" } };
							sent = true;
							return { done: false, value: { type: "start" } };
						},
						async return() {
							returnCalls += 1;
							return { done: true, value: undefined };
						},
					};
				},
			};
			const provider = await providerFor(fakeStream);
			const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
			for await (const event of stream) {
				assert.equal(event.type, "start");
				break;
			}
			assert.equal(returnCalls, 1, "consumer break forwards return() once");
			assert.equal(qdiv0RequestsInFlight(), 0, "consumer break releases the slot");
		}

		{
			const controller = new AbortController();
			let returnCalled = false;
			const fakeStream = {
				[Symbol.asyncIterator]: () => ({
					next: () =>
						new Promise<never>((_resolve, reject) => {
							controller.signal.addEventListener(
								"abort",
								() => reject(new DOMException("aborted", "AbortError")),
								{ once: true },
							);
						}),
					return: async () => {
						returnCalled = true;
						return { done: true, value: undefined };
					},
				}),
				result: () =>
					new Promise((resolve) => {
						controller.signal.addEventListener("abort", () => resolve({ stopReason: "aborted" }), {
							once: true,
						});
					}),
			};
			const provider = await providerFor(fakeStream);
			const stream = provider.stream(
				{ id: "unlimited:fusion" },
				{ messages: [] },
				{ signal: controller.signal },
			) as AsyncIterable<{ type: string }>;
			const iterator = stream[Symbol.asyncIterator]();
			const pending = iterator.next();
			await new Promise((resolve) => setImmediate(resolve));
			controller.abort();
			await assert.rejects(pending);
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(returnCalled, true, "abort closes the underlying iterator");
			assert.equal(qdiv0RequestsInFlight(), 0, "abort releases the slot after the stream settles");
		}

		{
			const boom = new Error("stream failed");
			let returnCalled = false;
			const fakeStream = {
				[Symbol.asyncIterator]: () => {
					let sent = false;
					return {
						async next() {
							if (!sent) {
								sent = true;
								return { done: false, value: { type: "start" } };
							}
							throw boom;
						},
						async return() {
							returnCalled = true;
							return { done: true, value: undefined };
						},
					};
				},
			};
			const provider = await providerFor(fakeStream);
			const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
			await assert.rejects(
				async () => {
					for await (const _event of stream) {
						// Consume until the error.
					}
				},
				boom,
			);
			assert.equal(returnCalled, true, "a mid-stream error closes the underlying iterator");
			assert.equal(qdiv0RequestsInFlight(), 0, "a mid-stream error releases the slot");
		}
	});

	it("handles double close without a double decrement and never goes below zero", async () => {
		let returnCalls = 0;
		const fakeStream = {
			[Symbol.asyncIterator]: () => ({
				async next() {
					return { done: false, value: { type: "start" } };
				},
				async return() {
					returnCalls += 1;
					return { done: true, value: undefined };
				},
			}),
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		await iterator.return?.();
		await iterator.return?.();
		await iterator.return?.();
		assert.equal(returnCalls, 1, "the underlying iterator is closed once");
		assert.equal(qdiv0RequestsInFlight(), 0, "repeated close never decrements below zero");
	});

	it("closes the underlying iterator when the consumer returns before the first next", async () => {
		let returnCalled = false;
		const fakeStream = {
			[Symbol.asyncIterator]: () => ({
				async next() {
					return { done: false, value: { type: "start" } };
				},
				async return() {
					returnCalled = true;
					return { done: true, value: undefined };
				},
			}),
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		const iterator = stream[Symbol.asyncIterator]();
		assert.equal(qdiv0RequestsInFlight(), 1);
		await iterator.return?.();
		assert.equal(returnCalled, true, "return before the first next still closes the underlying iterator");
		assert.equal(qdiv0RequestsInFlight(), 0, "return before the first next releases the slot");
	});

	it("forwards throw() to the underlying iterator and releases the slot", async () => {
		const boom = new Error("consumer stopped");
		let thrownWith: unknown;
		let returnCalled = false;
		const fakeStream = {
			[Symbol.asyncIterator]: () => ({
				async next() {
					return { done: false, value: { type: "start" } };
				},
				async return() {
					returnCalled = true;
					return { done: true, value: undefined };
				},
				async throw(error: unknown) {
					thrownWith = error;
					return { done: true, value: undefined };
				},
			}),
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		const result = await iterator.throw?.(boom);
		assert.equal(result?.done, true);
		assert.equal(thrownWith, boom, "throw() reaches the underlying iterator");
		assert.equal(returnCalled, false, "a forwarded throw does not also call return");
		assert.equal(qdiv0RequestsInFlight(), 0, "a forwarded throw releases the slot");
	});

	it("rejects a forwarded throw() when the underlying iterator has no throw method", async () => {
		const boom = new Error("consumer stopped");
		let returnCalled = false;
		const fakeStream = {
			[Symbol.asyncIterator]: () => ({
				async next() {
					return { done: false, value: { type: "start" } };
				},
				async return() {
					returnCalled = true;
					return { done: true, value: undefined };
				},
			}),
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		const pending = iterator.throw?.(boom);
		assert.ok(pending, "the wrapped iterator exposes throw()");
		await assert.rejects(pending, boom);
		assert.equal(returnCalled, true, "a missing underlying throw() falls back to return()");
		assert.equal(qdiv0RequestsInFlight(), 0, "the rejected throw releases the slot");
	});

	it("releases the slot exactly once when acquiring the underlying iterator throws synchronously", async () => {
		const boom = new Error("iterator factory failed");
		const fakeStream = {
			[Symbol.asyncIterator]: () => {
				throw boom;
			},
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		assert.equal(qdiv0RequestsInFlight(), 1);
		assert.throws(() => stream[Symbol.asyncIterator](), boom);
		assert.equal(qdiv0RequestsInFlight(), 0, "a synchronous acquisition failure releases the slot");
		assert.equal(qdiv0RequestsInFlight(), 0, "the slot is never released twice");
	});

	it("releases the slot exactly once when acquiring the underlying iterator rejects", async () => {
		const boom = new Error("iterator factory rejected");
		const fakeStream = {
			async [Symbol.asyncIterator]() {
				throw boom;
			},
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		const iterator = stream[Symbol.asyncIterator]();
		await assert.rejects(iterator.next(), boom);
		assert.equal(qdiv0RequestsInFlight(), 0, "a rejected acquisition releases the slot");
	});

	it("closes the underlying iterator when a forwarded throw() rejects", async () => {
		const boom = new Error("throw failed");
		let returnCalls = 0;
		const fakeStream = {
			[Symbol.asyncIterator]: () => ({
				async next() {
					return { done: false, value: { type: "start" } };
				},
				async return() {
					returnCalls += 1;
					return { done: true, value: undefined };
				},
				async throw() {
					throw boom;
				},
			}),
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => fakeStream as never,
				streamSimple: () => fakeStream as never,
			}),
		});
		const stream = provider.stream({ id: "unlimited:fusion" }, { messages: [] }) as AsyncIterable<{ type: string }>;
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		const pending = iterator.throw?.(new Error("consumer stop"));
		assert.ok(pending, "the wrapped iterator exposes throw()");
		await assert.rejects(pending, boom);
		assert.equal(returnCalls, 1, "a rejected forwarded throw closes the underlying iterator");
		assert.equal(qdiv0RequestsInFlight(), 0, "a rejected forwarded throw releases the slot");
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
			assert.deepEqual(names, [
				"session_start",
				"input",
				"before_agent_start",
				"turn_start",
				"message_end",
				"agent_settled",
				"cache_warming_decision",
				"tool_result",
				"after_provider_response",
				"agent_end",
				"turn_start",
				"session_shutdown",
				"agent_settled",
			]);
		}
	});
});
