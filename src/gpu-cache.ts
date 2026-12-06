import { createHash } from "node:crypto";
import type { Qdiv0GpuOffer } from "./deployments.ts";

/** The cached catalog is reused for ten minutes after a successful download (S1). */
export const QDIV0_GPU_CACHE_TTL_MS = 600_000;

/** Where the catalog a call returns came from (S3). */
export type GpuCatalogAge = { kind: "fresh" } | { kind: "cached"; ageMs: number };

export interface Qdiv0GpuCatalog {
	gpus: Qdiv0GpuOffer[];
	age: GpuCatalogAge;
}

export interface Qdiv0GpuCacheLoadOptions {
	apiKey: string;
	baseUrl: string;
	/** Ignores the cached copy and downloads again (S2); joins a download already in flight. */
	refresh?: boolean;
	/** Downloads the catalog for this call; a rejection is never cached (S6). */
	download: () => Promise<Qdiv0GpuOffer[]>;
}

export interface Qdiv0GpuCache {
	/**
	 * Serves the cached catalog while it is younger than the TTL and downloads it otherwise (S1),
	 * never storing a rejection (S6). Overlapping calls for the same key share one download (S5),
	 * and a `refresh` caller joins the download already in flight instead of starting a second
	 * one. A call without `refresh` prefers a valid cached copy, even while a refresh download
	 * runs.
	 */
	load(options: Qdiv0GpuCacheLoadOptions): Promise<Qdiv0GpuCatalog>;
	/** Forgets every entry. A download still in flight keeps running for its callers. */
	clear(): void;
}

export interface CreateQdiv0GpuCacheOptions {
	now?: () => number;
	ttlMs?: number;
}

interface CacheEntry {
	gpus: Qdiv0GpuOffer[];
	downloadedAt: number;
}

/**
 * Entry key for the GPU catalog (S1): the base URL plus a SHA-256 hash of the API key, so a
 * different key never reuses another key's catalog and the key itself is never stored.
 */
export function qdiv0GpuCacheKey(baseUrl: string, apiKey: string): string {
	const hash = createHash("sha256").update(apiKey).digest("hex");
	return `${baseUrl.replace(/\/+$/, "")}\n${hash}`;
}

export function createQdiv0GpuCache(options: CreateQdiv0GpuCacheOptions = {}): Qdiv0GpuCache {
	const now = options.now ?? Date.now;
	const ttlMs = options.ttlMs ?? QDIV0_GPU_CACHE_TTL_MS;
	const entries = new Map<string, CacheEntry>();
	const inFlight = new Map<string, Promise<Qdiv0GpuOffer[]>>();

	// S5: every caller waiting on the same cache key shares this download, `refresh` included.
	const download = (
		key: string,
		loadOptions: Qdiv0GpuCacheLoadOptions,
	): Promise<Qdiv0GpuOffer[]> => {
		const shared = inFlight.get(key);
		if (shared) return shared;

		const pending = (async () => {
			const gpus = await loadOptions.download();
			entries.set(key, { gpus, downloadedAt: now() });
			return gpus;
		})().finally(() => {
			inFlight.delete(key);
		});
		inFlight.set(key, pending);
		return pending;
	};

	return {
		async load(loadOptions) {
			const key = qdiv0GpuCacheKey(loadOptions.baseUrl, loadOptions.apiKey);

			if (!loadOptions.refresh) {
				const entry = entries.get(key);
				if (entry) {
					const ageMs = now() - entry.downloadedAt;
					if (ageMs < ttlMs) return { gpus: entry.gpus, age: { kind: "cached", ageMs } };
					// S6: an expired entry is dropped up front, so a failed download never shows it.
					entries.delete(key);
				}
			}

			return { gpus: await download(key, loadOptions), age: { kind: "fresh" } };
		},
		clear() {
			entries.clear();
		},
	};
}

/** S8: the process-wide cache, so the command and the agent tools reuse one catalog. */
export const qdiv0GpuCache = createQdiv0GpuCache();

/** Forgets the process-wide cache. */
export function resetQdiv0GpuCache(): void {
	qdiv0GpuCache.clear();
}
