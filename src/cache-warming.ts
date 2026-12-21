import { QDIV0_PROVIDER_ID, isOpenAiSubscriptionModel } from "./catalog.ts";
import { qdiv0RequestsInFlight } from "./in-flight.ts";

/**
 * Mirror of Pi's `CacheWarmingDecisionEvent`
 * (@earendil-works/pi-coding-agent dist/core/cache-warmer.d.ts:10-12). The event carries
 * only Pi's cost estimates and its decision; the model comes from the handler context.
 */
export interface CacheWarmingDecisionEvent {
	type: "cache_warming_decision";
	warmCost: number;
	missCost: number;
	continuationProbability: number;
	action: "warm" | "stop";
}

/** Mirror of Pi's `CacheWarmingDecisionEventResult` (cache-warmer.d.ts:13-16). */
export interface CacheWarmingDecisionEventResult {
	action?: "warm" | "stop";
}

/** The part of Pi's `ExtensionContext` this handler reads (`ctx.model`). */
export interface CacheWarmingContext {
	model?: { provider: string; id: string };
}

export type CacheWarmingHandler = (
	event: CacheWarmingDecisionEvent,
	ctx: CacheWarmingContext,
) => CacheWarmingDecisionEventResult | undefined;

export interface CacheWarmingHost {
	on?(event: "cache_warming_decision", handler: CacheWarmingHandler): void;
}

/**
 * Keep the qdiv0 prompt cache warm while Pi's own warming schedule runs, even when Pi's
 * economics check would stop it.
 *
 * Pi calls this before each refresh (at `min(0.9 * TTL, TTL - 10 s)` after the last
 * request, then again after each refresh) only when the model declares
 * `promptCache.short`, the `cacheWarming` setting is not `off`, and the request kept
 * caching on. Pi's caps still apply on top of this override: idle warming ends 30 minutes
 * after the last real request and streaming warming after 60 minutes, and a new real
 * request restarts the schedule. With the 540 s TTL that is at most 3 idle refreshes.
 *
 * Why override: Pi warms only when it expects to save at least $0.05, with a 15% chance
 * of continuation while idle. The free `unlimited:` models cost 0, so Pi always decides
 * `stop` for them (economics unavailable), and cheap paid models rarely pass the
 * threshold, so the next turn after a break of about 10 minutes misses the cache.
 *
 * Cost tradeoff: on every other qdiv0 model, a refresh replays the last request with
 * `maxTokens` 1, so it costs one cache read of the prompt plus one output token. On free
 * `unlimited:` models that is 0 credits. On paid models it is the cached-input price of
 * the prompt, usually 10-20% of the input price, paid up to 3 times per idle break; a
 * miss would bill the whole prompt at the full input price.
 *
 * `subscription:openai/*` models are never warmed. After QDivZero's 2026-12-21
 * billing fix, a replay with `maxTokens` 1 returns HTTP 503 "Service unavailable"
 * on `gpt-6.3-astra` (3 of 3, billed 0), so it would fail and never refresh the
 * cache. Measured before QDivZero's 2026-12-21 fix, hitting `max_tokens` also
 * billed a hidden charge (`input x (input rate + output rate) +
 * (max_tokens + 267) x output rate`). The handler answers `stop` for those models
 * to keep warming from sending those failing replays; normal requests are unaffected.
 *
 * Only qdiv0 models are touched. For every other provider, or without a model in the
 * context, the handler returns nothing, so Pi's (or a later extension's) decision stands.
 *
 * While another qdiv0 request from this process is in flight (a chat turn, a subagent, a
 * document read or a web-search model call), the handler answers `stop`: Lite allows only
 * two simultaneous requests, so a warm replay must not take a slot a real request needs.
 */
export const qdiv0CacheWarmingDecision: CacheWarmingHandler = (_event, ctx) => {
	if (ctx.model?.provider !== QDIV0_PROVIDER_ID) return undefined;
	// A warm replay must never take a request slot that a real request still needs.
	if (qdiv0RequestsInFlight() > 0) return { action: "stop" };
	// A 1-token replay returns HTTP 503 on these models, so it cannot warm the cache.
	if (isOpenAiSubscriptionModel(ctx.model.id)) return { action: "stop" };
	return { action: "warm" };
};

export function registerCacheWarming(pi: CacheWarmingHost): void {
	if (typeof pi.on !== "function") return;
	pi.on("cache_warming_decision", qdiv0CacheWarmingDecision);
}
