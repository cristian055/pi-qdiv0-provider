import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import {
	QDIV0_GPU_CACHE_TTL_MS,
	createQdiv0GpuCache,
	qdiv0GpuCache,
	qdiv0GpuCacheKey,
	resetQdiv0GpuCache,
	type Qdiv0GpuCacheLoadOptions,
} from "../src/gpu-cache.ts";
import type { Qdiv0GpuOffer } from "../src/deployments.ts";

const baseUrl = "https://api.qdiv0.com/v1";
const otherBaseUrl = "https://staging.qdiv0.example/v1";
const keyA = "uk_cache_key_a_do_not_leak_111";
const keyB = "uk_cache_key_b_do_not_leak_222";

const catalogA: Qdiv0GpuOffer[] = [
	{ display_name: "H100", vram_gb: 80, gpu_count: 1, price_per_hour_eur: 1.25 },
];
const catalogB: Qdiv0GpuOffer[] = [
	{ display_name: "L40S", vram_gb: 48, gpu_count: 2, price_per_hour_eur: 0.5 },
];

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function createClock(start = 5_000_000): { now: () => number; advance(ms: number): void } {
	let current = start;
	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
		},
	};
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	assert.fail(`timed out waiting for ${label}`);
}

function loadOptions(
	overrides: Partial<Qdiv0GpuCacheLoadOptions> = {},
): Qdiv0GpuCacheLoadOptions {
	return { apiKey: keyA, baseUrl, download: async () => catalogA, ...overrides };
}

describe("qdiv0 GPU cache key", () => {
	it("is the base URL plus the SHA-256 hash of the key and never the key itself", () => {
		const cacheKey = qdiv0GpuCacheKey(baseUrl, keyA);

		assert.ok(cacheKey.includes(baseUrl), "the entry key must include the base URL");
		assert.ok(cacheKey.includes(sha256(keyA)), "the entry key must include the key hash");
		assert.ok(!cacheKey.includes(keyA), "the entry key must never include the API key");
		assert.notEqual(cacheKey, qdiv0GpuCacheKey(baseUrl, keyB));
		assert.notEqual(cacheKey, qdiv0GpuCacheKey(otherBaseUrl, keyA));
	});

	it("differs per account and from the no-account key", () => {
		const none = qdiv0GpuCacheKey(baseUrl, keyA);
		const a = qdiv0GpuCacheKey(baseUrl, keyA, "acct_a");
		assert.notEqual(a, none);
		assert.notEqual(a, qdiv0GpuCacheKey(baseUrl, keyA, "acct_b"));
	});

	it("ignores trailing slashes on the base URL", () => {
		assert.equal(qdiv0GpuCacheKey(`${baseUrl}/`, keyA), qdiv0GpuCacheKey(baseUrl, keyA));
	});
});

describe("qdiv0 GPU catalog cache accounts", () => {
	it("does not serve account A's catalog to account B", async () => {
		const cache = createQdiv0GpuCache();
		await cache.load(loadOptions({ accountId: "acct_a", download: async () => catalogA }));
		const b = await cache.load(loadOptions({ accountId: "acct_b", download: async () => catalogB }));
		assert.deepEqual(b.gpus, catalogB);
		assert.equal(b.age.kind, "fresh");
	});
});

describe("qdiv0 GPU catalog cache", () => {
	it("uses a ten-minute TTL", () => {
		assert.equal(QDIV0_GPU_CACHE_TTL_MS, 600_000);
	});

	it("reuses a catalog for 10 minutes and reports the age of the cached copy", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};

		const downloaded = await cache.load(loadOptions({ download }));
		assert.deepEqual(downloaded.age, { kind: "fresh" });
		assert.deepEqual(downloaded.gpus, catalogA);

		clock.advance(QDIV0_GPU_CACHE_TTL_MS - 1);
		const cached = await cache.load(loadOptions({ download }));
		assert.deepEqual(cached.age, { kind: "cached", ageMs: QDIV0_GPU_CACHE_TTL_MS - 1 });
		assert.deepEqual(cached.gpus, catalogA);
		assert.equal(downloads, 1, "a catalog younger than the TTL must be reused");

		clock.advance(1);
		const expired = await cache.load(loadOptions({ download }));
		assert.deepEqual(expired.age, { kind: "fresh" });
		assert.equal(downloads, 2, "a catalog that reached the TTL must be downloaded again");
	});

	it("honours a custom ttlMs", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now, ttlMs: 1_000 });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};

		await cache.load(loadOptions({ download }));
		clock.advance(999);
		const cached = await cache.load(loadOptions({ download }));
		assert.deepEqual(cached.age, { kind: "cached", ageMs: 999 });

		clock.advance(1);
		const expired = await cache.load(loadOptions({ download }));
		assert.deepEqual(expired.age, { kind: "fresh" });
		assert.equal(downloads, 2);
	});

	it("refresh downloads again and replaces the cached copy", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return downloads === 1 ? catalogA : catalogB;
		};

		await cache.load(loadOptions({ download }));
		const refreshed = await cache.load(loadOptions({ download, refresh: true }));
		assert.deepEqual(refreshed.age, { kind: "fresh" });
		assert.deepEqual(refreshed.gpus, catalogB);
		assert.equal(downloads, 2);

		const cached = await cache.load(loadOptions({ download }));
		assert.deepEqual(cached.age, { kind: "cached", ageMs: 0 });
		assert.deepEqual(cached.gpus, catalogB, "refresh must replace the cached copy");
		assert.equal(downloads, 2);
	});

	it("keeps a separate entry per key and per base URL", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};

		await cache.load(loadOptions({ download }));
		await cache.load(loadOptions({ download }));
		assert.equal(downloads, 1, "the same key and base URL must reuse the entry");

		await cache.load(loadOptions({ download, apiKey: keyB }));
		assert.equal(downloads, 2, "a different key must not reuse another key's catalog");

		await cache.load(loadOptions({ download, baseUrl: otherBaseUrl }));
		assert.equal(downloads, 3, "a different base URL must not reuse another catalog");
	});

	it("never caches a failed download", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			throw new Error("qdiv0 GPUs request returned HTTP 500");
		};

		await assert.rejects(cache.load(loadOptions({ download })), /HTTP 500/);
		await assert.rejects(cache.load(loadOptions({ download })), /HTTP 500/);
		assert.equal(downloads, 2, "a failed download must not leave a cache entry");
	});

	it("never caches a download aborted by the timeout", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			throw new DOMException("This operation was aborted", "AbortError");
		};

		await assert.rejects(cache.load(loadOptions({ download })), /aborted/);
		await assert.rejects(cache.load(loadOptions({ download })), /aborted/);
		assert.equal(downloads, 2, "an aborted download must not leave a cache entry");
	});

	it("keeps a previous valid entry when a refresh fails", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};
		const failing = async () => {
			downloads += 1;
			throw new Error("qdiv0 GPUs request returned HTTP 500");
		};

		await cache.load(loadOptions({ download }));
		await assert.rejects(cache.load(loadOptions({ download: failing, refresh: true })), /HTTP 500/);

		const cached = await cache.load(loadOptions({ download }));
		assert.deepEqual(cached.gpus, catalogA);
		assert.equal(cached.age.kind, "cached");
		assert.equal(downloads, 2, "the failed refresh must not replace the valid entry");
	});

	it("drops an expired entry so a failed download never serves stale data", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};
		const failing = async () => {
			downloads += 1;
			throw new Error("qdiv0 GPUs request returned HTTP 500");
		};

		await cache.load(loadOptions({ download }));
		clock.advance(QDIV0_GPU_CACHE_TTL_MS);

		await assert.rejects(cache.load(loadOptions({ download: failing })), /HTTP 500/);
		await assert.rejects(cache.load(loadOptions({ download: failing })), /HTTP 500/);
		assert.equal(downloads, 3, "an expired entry must be dropped before the download starts");
	});

	it("shares one in-flight download between overlapping calls", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		let release: (() => void) | undefined;
		const download = async () => {
			downloads += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return catalogA;
		};

		const first = cache.load(loadOptions({ download }));
		const second = cache.load(loadOptions({ download, refresh: true }));
		await waitFor(() => release !== undefined, "the download to start");
		assert.equal(downloads, 1, "the refresh call must join the download in flight");
		if (release === undefined) throw new Error("the download should have started");
		release();

		const [a, b] = await Promise.all([first, second]);
		assert.deepEqual(a.gpus, catalogA);
		assert.deepEqual(b.gpus, catalogA);
		assert.equal(a.age.kind, "fresh");
		assert.equal(b.age.kind, "fresh");
		assert.equal(downloads, 1);
	});

	it("shares one in-flight download when the refresh call starts it", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		let release: (() => void) | undefined;
		const download = async () => {
			downloads += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return catalogA;
		};

		const refreshing = cache.load(loadOptions({ download, refresh: true }));
		const plain = cache.load(loadOptions({ download }));
		await waitFor(() => release !== undefined, "the download to start");
		assert.equal(downloads, 1, "the later call must join the download the refresh started");
		if (release === undefined) throw new Error("the download should have started");
		release();

		const [a, b] = await Promise.all([refreshing, plain]);
		assert.deepEqual(a.gpus, catalogA);
		assert.deepEqual(b.gpus, catalogA);
		assert.equal(a.age.kind, "fresh");
		assert.equal(b.age.kind, "fresh");
		assert.equal(downloads, 1);
	});

	// The documented choice: a valid cached copy is answered without waiting for the refresh
	// download that is already in flight, and it does not start a second download of its own.
	it("answers from a valid cached copy while a refresh download is in flight", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		let release: (() => void) | undefined;

		await cache.load(loadOptions({ download: async () => catalogA }));
		const refreshing = cache.load(
			loadOptions({
				refresh: true,
				download: async () => {
					downloads += 1;
					await new Promise<void>((resolve) => {
						release = resolve;
					});
					return catalogB;
				},
			}),
		);
		await waitFor(() => release !== undefined, "the refresh download to start");

		const cached = await cache.load(
			loadOptions({
				download: async () => {
					downloads += 1;
					return catalogB;
				},
			}),
		);
		assert.deepEqual(cached.gpus, catalogA, "a valid cached copy wins over the download in flight");
		assert.equal(cached.age.kind, "cached");
		assert.equal(downloads, 1, "the cached call must not start a download");

		if (release === undefined) throw new Error("the refresh download should have started");
		release();
		const refreshed = await refreshing;
		assert.deepEqual(refreshed.gpus, catalogB);
		assert.deepEqual(refreshed.age, { kind: "fresh" });
	});

	it("rethrows the download error unchanged and adds no key material", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		const failure = new Error("qdiv0 GPUs request returned HTTP 500");

		let caught: unknown;
		try {
			await cache.load(
				loadOptions({
					download: async () => {
						throw failure;
					},
				}),
			);
			} catch (error) {
				caught = error;
			}

		assert.equal(caught, failure, "the download error must be rethrown unchanged");
		const detail = `${(caught as Error).message}\n${(caught as Error).stack ?? ""}`;
		assert.ok(!detail.includes(keyA), "a rethrown error must not contain the API key");
		assert.ok(!detail.includes(sha256(keyA)), "a rethrown error must not contain the key hash");
	});

	it("clear forgets every entry", async () => {
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};

		await cache.load(loadOptions({ download }));
		cache.clear();
		await cache.load(loadOptions({ download }));
		assert.equal(downloads, 2);
	});

	it("exposes no API key material through its results or its public surface", async () => {
		resetQdiv0GpuCache();
		const clock = createClock();
		const cache = createQdiv0GpuCache({ now: clock.now });
		const catalog = await cache.load(loadOptions({ download: async () => catalogA }));
		await qdiv0GpuCache.load(loadOptions({ download: async () => catalogA }));

		const exposed = [
			inspect(catalog, { depth: Infinity }),
			JSON.stringify(catalog),
			inspect(cache, { depth: Infinity }),
			inspect(qdiv0GpuCache, { depth: Infinity }),
		];
		for (const text of exposed) {
			assert.ok(!text.includes(keyA), `the cache must not expose the API key: ${text}`);
			assert.ok(!text.includes(sha256(keyA)), `the cache must not expose the key hash: ${text}`);
		}
		resetQdiv0GpuCache();
	});
});

describe("qdiv0 shared GPU cache", () => {
	it("reuses one catalog until it is reset", async () => {
		resetQdiv0GpuCache();
		let downloads = 0;
		const download = async () => {
			downloads += 1;
			return catalogA;
		};

		const first = await qdiv0GpuCache.load(loadOptions({ download }));
		assert.deepEqual(first.age, { kind: "fresh" });

		const cached = await qdiv0GpuCache.load(loadOptions({ download }));
		assert.equal(cached.age.kind, "cached");
		assert.equal(downloads, 1, "the process-wide cache must be shared by every caller");

		resetQdiv0GpuCache();
		const afterReset = await qdiv0GpuCache.load(loadOptions({ download }));
		assert.deepEqual(afterReset.age, { kind: "fresh" });
		assert.equal(downloads, 2, "resetQdiv0GpuCache must forget the shared entry");
	});
});
