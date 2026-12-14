import {
	SNAPSHOT_CREDITS,
	SNAPSHOT_MODELS,
	type Qdiv0CreditEntry,
	type Qdiv0ModelEntry,
} from "./snapshot.ts";

export { SNAPSHOT_CREDITS };
export type { Qdiv0CreditEntry, Qdiv0ModelEntry };

export const QDIV0_PROVIDER_ID = "qdiv0" as const;
export const QDIV0_BASE_URL = "https://api.qdiv0.com/v1" as const;
export const DEFAULT_CONTEXT_WINDOW = 131072;
export const DEFAULT_MAX_TOKENS = 16384;

/**
 * Measured lifetime of the qdiv0 prefix cache: 30 minutes (observed 30-60, planned
 * for the lower bound). Pi reads `promptCache.short` (seconds) to schedule its warm
 * replay at 90% of this TTL, so declaring it keeps the cached prefix alive.
 */
export const QDIV0_PROMPT_CACHE_SECONDS = 1800;

/**
 * qdiv0 ids that accept image input even if `/v1/models` does not report the
 * `vision` capability for them (verified against the captured catalog fixture and
 * live probes, including an image round-trip for `unlimited:fusion`).
 * Live `/v1/models` now reports `vision` on the `unlimited:` entries and the
 * bundled snapshot mirrors that, so this list is a defensive fallback for catalogs
 * that omit the capability again. Capability-derived `vision` still applies to
 * every other model.
 */
const VISION_OVERRIDE_IDS = new Set<string>([
	"unlimited:qwen/qwen4-35b",
	"unlimited:qwen/qwen3.6-35b",
	"unlimited:qwen/qwen-3.8-27b",
	"unlimited:fusion",
]);

export interface Qdiv0PiModel {
	id: string;
	name: string;
	api: "openai-completions";
	provider: "qdiv0";
	baseUrl: string;
	input: ("text" | "image")[];
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	reasoning: boolean;
	/** Short note shown next to the model in `/model`, `/scoped-models`, and search (Pi 1.10.0). */
	label: string;
	/**
	 * Place among similar matches in model lists and fuzzy lookups (Pi 1.10.0).
	 * Lower sorts first, one scale across all providers: `unlimited:` (0-credit)
	 * models rank 0 so they win, `subscription:` models rank 1.
	 */
	rank: number;
	/**
	 * Prompt-cache lifetime in seconds, declared only when the model has a cached-input
	 * price. Only the short tier is set (decision D2): long retention is unconfirmed.
	 */
	promptCache?: { short: number };
	thinkingLevelMap?: Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh", "none" | "low" | "high">;
	contextWindow: number;
	maxTokens: number;
}

export interface FetchOptions {
	apiKey: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
	baseUrl?: string;
}

export interface LoadCatalogOptions extends FetchOptions {}

export interface CatalogResult {
	models: Qdiv0PiModel[];
	source: "live" | "snapshot";
}

export function isAllowedTier(id: string): boolean {
	return id.startsWith("unlimited:") || id.startsWith("subscription:");
}

export function isChatModel(entry: Qdiv0ModelEntry): boolean {
	return Array.isArray(entry.capabilities) && entry.capabilities.includes("completion");
}

export function deriveModelName(id: string): string {
	const withoutTier = id.replace(/^(?:unlimited|subscription):/, "");
	const slug = withoutTier.includes("/") ? withoutTier.split("/").slice(1).join("/") : withoutTier;
	return slug || id;
}

export function mapToPiModel(
	entry: Qdiv0ModelEntry,
	creditInfo?: Qdiv0CreditEntry,
	fallbackCreditInfo?: Qdiv0CreditEntry,
): Qdiv0PiModel {
	const isUnlimited = entry.id.startsWith("unlimited:");
	const hasVision =
		VISION_OVERRIDE_IDS.has(entry.id) ||
		(Array.isArray(entry.capabilities) && entry.capabilities.includes("vision"));
	const input: ("text" | "image")[] = hasVision ? ["text", "image"] : ["text"];
	const contextWindow =
		typeof entry.context_length === "number" && entry.context_length > 0
			? entry.context_length
			: DEFAULT_CONTEXT_WINDOW;

	const resolvedCredit = creditInfo ?? fallbackCreditInfo;
	const cost = isUnlimited
		? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
		: {
				input: resolvedCredit?.input_per_million ?? 0,
				output: resolvedCredit?.output_per_million ?? 0,
				cacheRead: resolvedCredit?.cached_input_per_million ?? 0,
				cacheWrite: 0,
			};

	return {
		id: entry.id,
		// The name is serialized in the system prompt head; deriving it from live credit
		// data would let a catalog refresh rewrite the head and invalidate the prefix cache.
		name: SNAPSHOT_CREDITS.get(entry.id)?.name ?? deriveModelName(entry.id),
		label: isUnlimited ? "unlimited" : "subscription",
		rank: isUnlimited ? 0 : 1,
		api: "openai-completions",
		provider: QDIV0_PROVIDER_ID,
		baseUrl: QDIV0_BASE_URL,
		input,
		cost,
		...(cost.cacheRead > 0 ? { promptCache: { short: QDIV0_PROMPT_CACHE_SECONDS } } : {}),
		reasoning: true,
		...(isUnlimited
			? {
					thinkingLevelMap: {
						off: "none",
						minimal: "low",
						low: "low",
						medium: "high",
						high: "high",
						xhigh: "high",
					} as const,
				}
			: {}),
		contextWindow,
		maxTokens: DEFAULT_MAX_TOKENS,
	};
}

export async function fetchModels(options: FetchOptions): Promise<Qdiv0ModelEntry[]> {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const response = await fetchFn(`${baseUrl}/models`, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${options.apiKey}`,
			Accept: "application/json",
		},
		signal: options.signal,
	});
	if (!response.ok) {
		throw new Error(`qdiv0 /models returned HTTP ${response.status}`);
	}
	const payload = (await response.json()) as { data?: unknown };
	if (!payload || !Array.isArray(payload.data)) {
		throw new Error("qdiv0 /models returned invalid payload");
	}
	return payload.data as Qdiv0ModelEntry[];
}

export async function fetchCredits(options: FetchOptions): Promise<Map<string, Qdiv0CreditEntry>> {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const response = await fetchFn(`${baseUrl}/billing/subscriptions/credits`, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${options.apiKey}`,
			Accept: "application/json",
		},
		signal: options.signal,
	});
	if (!response.ok) {
		throw new Error(`qdiv0 /billing/subscriptions/credits returned HTTP ${response.status}`);
	}
	const payload = (await response.json()) as { models?: unknown };
	if (!payload || !Array.isArray(payload.models)) {
		throw new Error("qdiv0 /billing/subscriptions/credits returned invalid payload");
	}
	const map = new Map<string, Qdiv0CreditEntry>();
	for (const item of payload.models as Qdiv0CreditEntry[]) {
		if (item && typeof item.model === "string") {
			map.set(item.model, item);
		}
	}
	return map;
}

export async function loadCatalog(options: LoadCatalogOptions): Promise<CatalogResult> {
	let rawModels: readonly Qdiv0ModelEntry[];
	let source: "live" | "snapshot";

	try {
		const live = await fetchModels(options);
		if (live.length === 0) {
			throw new Error("qdiv0 /models returned empty list");
		}
		rawModels = live;
		source = "live";
	} catch {
		rawModels = SNAPSHOT_MODELS;
		source = "snapshot";
	}

	let liveCredits: Map<string, Qdiv0CreditEntry> | undefined;
	try {
		liveCredits = await fetchCredits(options);
	} catch {
		liveCredits = undefined;
	}

	const models = rawModels
		.filter((entry) => isAllowedTier(entry.id) && isChatModel(entry))
		.map((entry) =>
			mapToPiModel(entry, liveCredits?.get(entry.id), SNAPSHOT_CREDITS.get(entry.id)),
		);

	return { models, source };
}
