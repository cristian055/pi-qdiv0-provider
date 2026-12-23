import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QDIV0_PROVIDER_ID } from "./catalog.ts";
import { qdiv0AgentDir } from "./model-filter.ts";
import { localCalendarPeriod, type LocalUsageRecord, type TimeRange, type UsagePeriod, type UsageTokens } from "./stats-reader.ts";
import { bundledPriceForModel, livePriceForModel, priceTokenCounts, type ModelPrice } from "./spend.ts";

export type StatsPeriod = UsagePeriod | "all";
export type PriceSource = "live" | "saved" | "bundled" | "missing" | "mixed";
export type PriceReliability = "reliable" | "partial" | "unknown";

export interface StatsFilter {
	projectId?: string;
	sessionId?: string;
	agent?: string;
	/** Case-insensitive model id substring filter. */
	model?: string;
}

export interface UsageStatsOptions {
	period?: StatsPeriod;
	now?: Date | number;
	filters?: StatsFilter;
	/** Fixture/override payload for Pi models-store.json; production reads the agent-dir file when omitted. */
	modelsStore?: unknown;
	/** Overrides live qdiv0 catalog prices in tests. */
	livePrice?: (modelId: string) => ModelPrice | undefined;
}

export interface AggregateStats {
	requests: { total: number; successful: number; failed: number };
	tokens: UsageTokens;
	estimatedCredits: number;
	baselineCredits: number;
	savingsCredits: number;
	savingsPercent: number;
	cacheHitRate: number;
	pricedRequests: number;
	unpricedRequests: number;
	pricing: { source: PriceSource; reliability: PriceReliability; billed: false };
	diagnostics: string[];
}

export interface ModelStats extends AggregateStats {
	model: string;
}

export interface StatsComparison {
	tokens: number;
	requests: number;
	successful: number;
	failed: number;
	estimatedCredits: number;
	tokensPercent: number | null;
	requestsPercent: number | null;
	estimatedCreditsPercent: number | null;
}

export interface UsageStats {
	period: StatsPeriod;
	range: TimeRange;
	previousRange?: TimeRange;
	overall: AggregateStats;
	models: ModelStats[];
	previous?: { range: TimeRange; overall: AggregateStats; models: ModelStats[] };
	comparison?: StatsComparison;
	billing: { localOnly: true; billed: false; basis: "historical_estimate"; note: string };
}

const BILLING: UsageStats["billing"] = {
	localOnly: true,
	billed: false,
	basis: "historical_estimate",
	note: "Local Pi usage estimated with currently available live, saved, or bundled catalog rates; not historical bills or account billing.",
};

const emptyTokens = (): UsageTokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 });
function addTokens(into: UsageTokens, from: UsageTokens): void {
	into.input += from.input;
	into.output += from.output;
	into.cacheRead += from.cacheRead;
	into.cacheWrite += from.cacheWrite;
	into.reasoning += from.reasoning;
	into.totalTokens += from.totalTokens;
}

interface Accum {
	tokens: UsageTokens;
	total: number;
	successful: number;
	failed: number;
	estimated: number;
	baseline: number;
	priced: number;
	unpriced: number;
}
const emptyAccum = (): Accum => ({
	tokens: emptyTokens(),
	total: 0,
	successful: 0,
	failed: 0,
	estimated: 0,
	baseline: 0,
	priced: 0,
	unpriced: 0,
});

function finalize(acc: Accum, source: PriceSource): AggregateStats {
	const savings = acc.baseline - acc.estimated;
	const prompt = acc.tokens.input + acc.tokens.cacheRead + acc.tokens.cacheWrite;
	const hit = prompt > 0 ? acc.tokens.cacheRead / prompt : 0;
	let reliability: PriceReliability = "unknown";
	if (acc.total > 0 && acc.unpriced === 0) reliability = "reliable";
	else if (acc.priced > 0) reliability = "partial";
	const diagnostics: string[] = [];
	if (acc.failed > 0) diagnostics.push(`${acc.failed} of ${acc.total} requests failed`);
	if (acc.unpriced > 0) diagnostics.push(`${acc.unpriced} of ${acc.total} records have unknown AI-credit cost`);
	if (prompt > 0 && acc.tokens.cacheRead === 0) diagnostics.push("no cached input reused");
	else if (prompt > 0 && hit < 0.25) diagnostics.push(`low cache hit rate (${(hit * 100).toFixed(1)}%)`);
	if (acc.tokens.cacheWrite > 0) diagnostics.push(`${acc.tokens.cacheWrite} prompt tokens written to cache`);
	return {
		requests: { total: acc.total, successful: acc.successful, failed: acc.failed },
		tokens: acc.tokens,
		estimatedCredits: acc.estimated,
		baselineCredits: acc.baseline,
		savingsCredits: savings,
		savingsPercent: acc.baseline > 0 ? (savings / acc.baseline) * 100 : 0,
		cacheHitRate: hit,
		pricedRequests: acc.priced,
		unpricedRequests: acc.unpriced,
		pricing: { source, reliability, billed: false },
		diagnostics,
	};
}

const nonNegative = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

/** Parses qdiv0 cost rates from a Pi models-store.json payload (or a fixture override). */
export function parseModelsStorePrices(data: unknown): Map<string, ModelPrice> {
	const prices = new Map<string, ModelPrice>();
	const root = asRecord(data);
	const provider = asRecord(root?.[QDIV0_PROVIDER_ID]);
	const entries = Array.isArray(data) ? data : (provider ?? root)?.models;
	if (!Array.isArray(entries)) return prices;
	for (const raw of entries) {
		const entry = asRecord(raw);
		const cost = asRecord(entry?.cost);
		if (typeof entry?.id !== "string" || !cost) continue;
		const input = nonNegative(cost.input);
		const output = nonNegative(cost.output);
		if (input === undefined || output === undefined) continue;
		// Pi stores 0 for an unpublished subscription rate; unknown is not zero. A model with a
		// bundled rate only saves 0 and 0 when the provider priced it so: it is included.
		const free =
			entry.id.startsWith("unlimited:") ||
			(input === 0 && output === 0 && bundledPriceForModel(entry.id) !== undefined);
		if (!free && (input === 0 || output === 0)) continue;
		const price: ModelPrice = { input, output };
		const cachedInput = nonNegative(cost.cacheRead);
		const cacheWrite = nonNegative(cost.cacheWrite);
		if (cachedInput !== undefined && (free || cachedInput > 0)) price.cachedInput = cachedInput;
		if (cacheWrite !== undefined && (free || cacheWrite > 0)) price.cacheWrite = cacheWrite;
		prices.set(entry.id, price);
	}
	return prices;
}

interface PriceBook {
	price(modelId: string): { source: PriceSource; price?: ModelPrice };
}
function createPriceBook(options: UsageStatsOptions): PriceBook {
	const live = options.livePrice ?? livePriceForModel;
	let saved = new Map<string, ModelPrice>();
	if (options.modelsStore === undefined) {
		try {
			const raw = readFileSync(join(qdiv0AgentDir(), "models-store.json"), "utf8");
			saved = parseModelsStorePrices(JSON.parse(raw.replace(/^\uFEFF/, "")));
		} catch {
			// Missing or unreadable saved catalog falls back to live/bundled rates.
		}
	} else {
		saved = parseModelsStorePrices(options.modelsStore);
	}
	return {
		price: (modelId) => {
			if (modelId.startsWith("unlimited:")) {
				let source: PriceSource = "bundled";
				if (live(modelId)) source = "live";
				else if (saved.has(modelId)) source = "saved";
				return { source, price: { input: 0, output: 0, cachedInput: 0, cacheWrite: 0 } };
			}
			const livePrice = live(modelId);
			if (livePrice) return { source: "live", price: livePrice };
			const savedPrice = saved.get(modelId);
			if (savedPrice) return { source: "saved", price: savedPrice };
			const bundled = bundledPriceForModel(modelId);
			return bundled ? { source: "bundled", price: bundled } : { source: "missing" };
		},
	};
}

function matchesFilters(record: LocalUsageRecord, filter: StatsFilter): boolean {
	if (filter.projectId && record.projectId !== filter.projectId) return false;
	if (filter.sessionId && record.sessionId !== filter.sessionId) return false;
	if (filter.agent && record.agent !== filter.agent) return false;
	const model = filter.model?.trim().toLowerCase();
	if (model && !record.model.toLowerCase().includes(model)) return false;
	return true;
}

function compareModelNames(a: string, b: string): number {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

function aggregateRange(
	records: readonly LocalUsageRecord[],
	range: TimeRange,
	book: PriceBook,
): { overall: AggregateStats; models: ModelStats[] } {
	const groups = new Map<string, LocalUsageRecord[]>();
	for (const record of records) {
		if (record.timestamp < range.start || record.timestamp >= range.end) continue;
		const list = groups.get(record.model);
		if (list) list.push(record);
		else groups.set(record.model, [record]);
	}
	const overall = emptyAccum();
	const sources = new Set<PriceSource>();
	const models: ModelStats[] = [];
	for (const [model, list] of groups) {
		const resolved = book.price(model);
		const included = resolved.price?.input === 0 && resolved.price.output === 0;
		sources.add(resolved.source);
		const acc = emptyAccum();
		for (const record of list) {
			for (const target of [acc, overall]) {
				target.total += 1;
				if (record.successful) target.successful += 1;
				else target.failed += 1;
				addTokens(target.tokens, record.tokens);
				// Usage charged before the model was included keeps the cost recorded then.
				const charged = included && record.cost !== undefined && record.cost > 0 ? record.cost : undefined;
				const priced =
					charged === undefined
						? priceTokenCounts(resolved.price, {
								input: record.tokens.input,
								cachedInput: record.tokens.cacheRead,
								cacheWrite: record.tokens.cacheWrite,
								output: record.tokens.output,
							})
						: { priced: true as const, cost: { total: charged }, baseline: charged };
				if (priced.priced) {
					target.estimated += priced.cost.total;
					target.baseline += priced.baseline;
					target.priced += 1;
				} else {
					target.unpriced += 1;
				}
			}
		}
		models.push({ model, ...finalize(acc, resolved.source) });
	}
	models.sort((a, b) => b.tokens.totalTokens - a.tokens.totalTokens || compareModelNames(a.model, b.model));
	const sourceList = [...sources];
	let overallSource: PriceSource = "missing";
	if (sourceList.length === 1 && sourceList[0]) overallSource = sourceList[0];
	else if (sourceList.length > 1) overallSource = "mixed";
	return { overall: finalize(overall, overallSource), models };
}

function percentChange(current: number, previous: number): number | null {
	return previous === 0 ? null : ((current - previous) / previous) * 100;
}

export function aggregateUsage(
	records: readonly LocalUsageRecord[],
	options: UsageStatsOptions = {},
): UsageStats {
	const period = options.period ?? "today";
	const now = options.now ?? new Date();
	const filter = options.filters ?? {};
	const filtered = records.filter(
		(record) => Number.isFinite(record.timestamp) && matchesFilters(record, filter),
	);
	const book = createPriceBook(options);
	let range: TimeRange;
	let previousRange: TimeRange | undefined;
	if (period === "all") range = { start: 0, end: Number.MAX_SAFE_INTEGER };
	else {
		const calendar = localCalendarPeriod(period, now);
		range = calendar.current;
		previousRange = calendar.previous;
	}
	const current = aggregateRange(filtered, range, book);
	const previous = previousRange
		? { range: previousRange, ...aggregateRange(filtered, previousRange, book) }
		: undefined;
	const comparison: StatsComparison | undefined = previous
		? {
				tokens: current.overall.tokens.totalTokens - previous.overall.tokens.totalTokens,
				requests: current.overall.requests.total - previous.overall.requests.total,
				successful: current.overall.requests.successful - previous.overall.requests.successful,
				failed: current.overall.requests.failed - previous.overall.requests.failed,
				estimatedCredits: current.overall.estimatedCredits - previous.overall.estimatedCredits,
				tokensPercent: percentChange(current.overall.tokens.totalTokens, previous.overall.tokens.totalTokens),
				requestsPercent: percentChange(current.overall.requests.total, previous.overall.requests.total),
				estimatedCreditsPercent: percentChange(current.overall.estimatedCredits, previous.overall.estimatedCredits),
			}
		: undefined;
	return {
		period,
		range,
		...(previousRange ? { previousRange } : {}),
		overall: current.overall,
		models: current.models,
		...(previous ? { previous } : {}),
		...(comparison ? { comparison } : {}),
		billing: { ...BILLING },
	};
}
