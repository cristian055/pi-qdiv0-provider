import {
	aggregateUsage,
	type AggregateStats,
	type ModelStats,
	type StatsFilter,
	type StatsPeriod,
	type UsageStats,
	type UsageStatsOptions,
} from "./stats.ts";
import {
	readLocalUsage,
	type LocalUsageCounts,
	type LocalUsageRead,
	type UsageTokens,
} from "./stats-reader.ts";
import type { ModelPrice } from "./spend.ts";

export interface StatsQuery {
	period: StatsPeriod;
	model?: string;
	projectId?: string;
	sessionId?: string;
	agent?: string;
	compare: boolean;
	json: boolean;
}
export interface ParsedStatsQuery {
	query: StatsQuery;
	warning?: string;
}
export interface StatsPointResult {
	text: string;
	level: "info" | "warning" | "error";
	structured?: Record<string, unknown>;
}
export interface StatsCliOptions {
	/** Fixture/override reader for tests; production reads Pi's local sessions directory. */
	readUsage?: () => Promise<LocalUsageRead>;
	now?: () => Date;
	/** Fixture/override payload for Pi models-store.json. */
	modelsStore?: unknown;
	/** Overrides live qdiv0 catalog prices in tests. */
	livePrice?: (modelId: string) => ModelPrice | undefined;
}

type ValueField = "model" | "projectId" | "sessionId" | "agent";

const VALUE_MARKERS = new Map<string, ValueField>([
	["model", "model"],
	["--model", "model"],
	["for", "model"],
	["using", "model"],
	["with", "model"],
	["from", "model"],
	["of", "model"],
	["de", "model"],
	["del", "model"],
	["project", "projectId"],
	["--project", "projectId"],
	["proyecto", "projectId"],
	["session", "sessionId"],
	["--session", "sessionId"],
	["sesion", "sessionId"],
	["agent", "agent"],
	["--agent", "agent"],
	["agente", "agent"],
	["subagent", "agent"],
	["subagente", "agent"],
]);

const PERIOD_TOKENS = new Map<string, StatsPeriod>([
	["today", "today"],
	["hoy", "today"],
	["week", "week"],
	["semana", "week"],
	["month", "month"],
	["mes", "month"],
	["all", "all"],
	["historical", "all"],
	["history", "all"],
	["historico", "all"],
	["historial", "all"],
	["ever", "all"],
	["todo", "all"],
]);
const CONNECTOR_MARKERS = new Set(["for", "using", "with", "from", "of", "de", "del"]);
const FIELD_LABELS: Record<ValueField, string> = { model: "model", projectId: "project", sessionId: "session", agent: "agent" };
const COMPARE_WORDS = new Set(["compare", "compared", "comparison", "comparar", "comparado", "comparacion", "vs", "versus"]);
const FILLER_WORDS = new Set([
	"how", "many", "much", "muchos", "cuantos", "cuanto", "cual", "cuales", "what", "whats", "which", "when", "where",
	"did", "do", "does", "can", "could", "you", "we", "tell", "show", "me", "please", "dime", "muestra", "por", "favor",
	"tokens", "token", "have", "has", "he", "han", "ha", "i", "yo", "used", "usado", "use", "using", "my", "mis",
	"usage", "uso", "usado", "gastado", "consumido", "gaste", "tengo", "stats", "statistics", "report", "breakdown",
	"the", "a", "an", "in", "on", "during", "across", "about", "only", "just", "total", "current", "recent",
	"pi", "sessions", "sesiones", "qdiv0", "local", "credit", "credits", "cost", "costs", "estimated", "estimate",
	"cache", "hit", "rate", "errors", "diagnostics", "day", "days", "dias", "dia", "seven", "siete", "last", "past",
	"this", "ultima", "ultimo", "ultimos", "la", "el", "los", "las", "en", "que", "se",
]);
const PROJECT_FILTER = /^p_[A-Za-z0-9]+$/;
const SESSION_FILTER = /^s_[A-Za-z0-9]+$/;
const AGENT_FILTER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const MODEL_FILTER = /^[A-Za-z0-9][A-Za-z0-9 ._:/@+-]{0,199}$/;

function replacePhrases(input: string): string {
	const plain = input.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
	return plain
		.replace(/\b(?:last|past)\s+(?:seven|7)\s+days?\b/gi, " week ")
		.replace(/\b(?:last|past)\s+week\b/gi, " week ")
		.replace(/\b(?:all[\s-]+time|all[\s-]+history)\b/gi, " all ")
		.replace(/\bultima\s+semana\b/gi, " week ")
		.replace(/\bultimos\s+(?:7|siete)\s+dias\b/gi, " week ");
}

function tokenize(text: string): string[] {
	const tokens: string[] = [];
	for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|[^\s,;]+/g)) {
		const value = (match[1] ?? match[2] ?? match[0]).trim();
		if (value.length > 0) tokens.push(value);
	}
	return tokens;
}

function cleanToken(raw: string): string {
	return raw
		.replace(/['’]s$/i, "")
		.replace(/[?!.,;:]+$/, "")
		.trim();
}

/** Deterministic local parser for command flags and natural-language stats queries; no network or model. */
export function parseStatsQuery(input: string): ParsedStatsQuery {
	let period: StatsPeriod = "today";
	let compare = false;
	let json = false;
	const values: Partial<Record<Exclude<ValueField, "model">, string>> = {};
	const modelParts: string[] = [];
	const leftoverParts: string[] = [];
	let pending: { field: ValueField; connector: boolean } | undefined;
	const missingValue = (field: ValueField): ParsedStatsQuery => ({
		query: { period, compare, json },
		warning: `Invalid ${FIELD_LABELS[field]} filter: missing value.`,
	});
	for (const rawToken of tokenize(replacePhrases(input))) {
		const token = cleanToken(rawToken);
		if (token.length === 0) continue;
		const lower = token.toLowerCase();
		const equals = lower.indexOf("=");
		const colon = lower.indexOf(":");
		const separator = equals >= 0 ? equals : colon;
		let inlineField: ValueField | undefined;
		let inlineTail = "";
		if (separator > 0) {
			const head = lower.slice(0, separator);
			const field = VALUE_MARKERS.get(head);
			if (field) {
				inlineField = field;
				inlineTail = token.slice(separator + 1);
			}
		}
		if (pending && !pending.connector) {
			if (lower.startsWith("--") || VALUE_MARKERS.has(lower) || inlineField) {
				return missingValue(pending.field);
			}
			if (pending.field === "model") modelParts.push(token);
			else values[pending.field] = token;
			pending = undefined;
			continue;
		}
		if (inlineField) {
			pending = undefined;
			if (inlineTail.length > 0) {
				if (inlineField === "model") modelParts.push(inlineTail);
				else values[inlineField] = inlineTail;
			} else {
				pending = { field: inlineField, connector: false };
			}
			continue;
		}
		if (lower === "--json" || lower === "json") {
			json = true;
			pending = undefined;
			continue;
		}
		if (lower === "--compare" || COMPARE_WORDS.has(lower)) {
			compare = true;
			pending = undefined;
			continue;
		}
		const flagPeriod = lower.startsWith("--") ? PERIOD_TOKENS.get(lower.slice(2)) : undefined;
		if (flagPeriod) {
			period = flagPeriod;
			pending = undefined;
			continue;
		}
		const marker = VALUE_MARKERS.get(lower);
		if (marker) {
			pending = { field: marker, connector: CONNECTOR_MARKERS.has(lower) };
			continue;
		}
		const periodToken = PERIOD_TOKENS.get(lower);
		if (periodToken) {
			period = periodToken;
			pending = undefined;
			continue;
		}
		if (FILLER_WORDS.has(lower)) {
			pending = undefined;
			continue;
		}
		if (pending) {
			if (pending.field === "model") modelParts.push(token);
			else values[pending.field] = token;
			pending = undefined;
			continue;
		}
		leftoverParts.push(token);
	}
	if (pending) return missingValue(pending.field);
	const baseQuery: StatsQuery = { period, compare, json };
	const model = [...modelParts, ...leftoverParts].join(" ").trim();
	if (model.length > 0 && !MODEL_FILTER.test(model)) {
		return { query: baseQuery, warning: "Invalid model filter; use a model id or substring, not a path or control characters." };
	}
	if (values.projectId !== undefined && !PROJECT_FILTER.test(values.projectId)) {
		return { query: baseQuery, warning: "Invalid project filter; use an opaque project id like p_<hex>." };
	}
	if (values.sessionId !== undefined && !SESSION_FILTER.test(values.sessionId)) {
		return { query: baseQuery, warning: "Invalid session filter; use an opaque session id like s_<hex>." };
	}
	if (values.agent !== undefined && !AGENT_FILTER.test(values.agent)) {
		return { query: baseQuery, warning: "Invalid agent filter; use a safe agent name such as explorer." };
	}
	const query: StatsQuery = { ...baseQuery };
	if (model.length > 0) query.model = model;
	if (values.projectId !== undefined) query.projectId = values.projectId;
	if (values.sessionId !== undefined) query.sessionId = values.sessionId;
	if (values.agent !== undefined) query.agent = values.agent;
	return { query };
}

const formatCredits = (value: number): string => value.toFixed(6);
const formatPercent = (value: number): string => `${value.toFixed(1)}%`;

function localDate(ms: number): string {
	const date = new Date(ms);
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function tokensLine(tokens: UsageTokens): string {
	return `tokens: ${tokens.totalTokens} total (input=${tokens.input} output=${tokens.output} cacheRead=${tokens.cacheRead} cacheWrite=${tokens.cacheWrite} reasoning=${tokens.reasoning})`;
}

function pricingLines(stats: AggregateStats): string[] {
	const total = stats.requests.total;
	const rate = `rate reliability: ${stats.pricing.reliability} (source: ${stats.pricing.source})`;
	if (total === 0) {
		return ["estimated AI credits: unknown (no records)", "cache savings: unknown", rate];
	}
	if (stats.pricedRequests === 0) {
		return [
			`estimated AI credits: unknown (${stats.unpricedRequests} of ${total} records unpriced)`,
			"cache savings: unknown",
			rate,
		];
	}
	const partial = stats.unpricedRequests > 0 ? ` (${stats.unpricedRequests} of ${total} records unpriced)` : "";
	return [
		`estimated AI credits: ${formatCredits(stats.estimatedCredits)}${partial}`,
		`cache savings: baseline ${formatCredits(stats.baselineCredits)} - estimated ${formatCredits(stats.estimatedCredits)} = ${formatCredits(stats.savingsCredits)} (${formatPercent(stats.savingsPercent)} of baseline)`,
		rate,
	];
}

function modelLines(model: ModelStats): string[] {
	const lines = [`  ${model.model}:`];
	lines.push(`    requests: ${model.requests.total} total (${model.requests.successful} successful, ${model.requests.failed} failed)`);
	lines.push(`    ${tokensLine(model.tokens)}`);
	lines.push(`    cache hit rate: ${formatPercent(model.cacheHitRate * 100)}`);
	for (const line of pricingLines(model)) lines.push(`    ${line}`);
	return lines;
}

function formatDelta(value: number, percent: number | null, digits: number): string {
	const delta = digits === 0 ? String(value) : value.toFixed(digits);
	const sign = value >= 0 ? "+" : "";
	const percentText = percent === null ? "n/a" : `${percent >= 0 ? "+" : ""}${percent.toFixed(1)}%`;
	return `${sign}${delta} (${percentText})`;
}

function previousLine(stats: UsageStats): string | undefined {
	const previous = stats.previous;
	if (!previous) return undefined;
	const overall = previous.overall;
	const estimate =
		overall.requests.total === 0 || overall.pricedRequests === 0
			? "unknown"
			: formatCredits(overall.estimatedCredits);
	const reliability = `${overall.pricing.reliability} (source: ${overall.pricing.source})`;
	return `Previous period: requests=${overall.requests.total} tokens=${overall.tokens.totalTokens} estimated AI credits=${estimate} rate reliability=${reliability}`;
}

function comparisonLine(stats: UsageStats): string | undefined {
	const comparison = stats.comparison;
	const previous = stats.previous;
	if (!comparison || !previous) return undefined;
	const currentKnown = stats.overall.pricedRequests > 0;
	const previousKnown = previous.overall.pricedRequests > 0;
	const creditText =
		currentKnown && previousKnown
			? formatDelta(comparison.estimatedCredits, comparison.estimatedCreditsPercent, 6)
			: "unknown";
	return `Comparison: tokens ${formatDelta(comparison.tokens, comparison.tokensPercent, 0)}, requests ${formatDelta(comparison.requests, comparison.requestsPercent, 0)}, estimated AI credits ${creditText}`;
}

function filtersLine(query: StatsQuery): string | undefined {
	const parts: string[] = [];
	if (query.model) parts.push(`model=${query.model}`);
	if (query.projectId) parts.push(`project=${query.projectId}`);
	if (query.sessionId) parts.push(`session=${query.sessionId}`);
	if (query.agent) parts.push(`agent=${query.agent}`);
	return parts.length > 0 ? `Filters: ${parts.join(" ")}` : undefined;
}

function formatStatsReport(stats: UsageStats, query: StatsQuery, counts: LocalUsageCounts): string {
	const overall = stats.overall;
	const range =
		stats.period === "all"
			? "all recorded history"
			: `local ${localDate(stats.range.start)} to ${localDate(stats.range.end)} (exclusive)`;
	const lines = [
		`qdiv0 local stats · ${stats.period} · ${range}`,
		"Billing: local usage estimate from currently available rates; not billed charges or account balance.",
	];
	const filters = filtersLine(query);
	if (filters) lines.push(filters);
	lines.push(`Requests: ${overall.requests.total} total (${overall.requests.successful} successful, ${overall.requests.failed} failed)`);
	lines.push(`Tokens: ${overall.tokens.totalTokens} total (input=${overall.tokens.input} output=${overall.tokens.output} cacheRead=${overall.tokens.cacheRead} cacheWrite=${overall.tokens.cacheWrite} reasoning=${overall.tokens.reasoning})`);
	lines.push(`Cache hit rate: ${formatPercent(overall.cacheHitRate * 100)}`);
	for (const line of pricingLines(overall)) {
		const capitalized = line.charAt(0).toUpperCase() + line.slice(1);
		lines.push(capitalized);
	}
	if (stats.models.length === 0) {
		lines.push("Models: none");
	} else {
		lines.push("Models:");
		for (const model of stats.models) lines.push(...modelLines(model));
	}
	const previous = previousLine(stats);
	if (previous) lines.push(previous);
	const comparison = comparisonLine(stats);
	if (comparison) lines.push(comparison);
	lines.push(
		`Scan: files=${counts.filesScanned} read=${counts.filesRead} unreadable=${counts.filesUnreadable} directoriesUnreadable=${counts.directoriesUnreadable} malformedLines=${counts.malformedLines} invalidRecords=${counts.invalidRecords} duplicateRecords=${counts.duplicateRecords} symlinksSkipped=${counts.symlinksSkipped}`,
	);
	if (overall.diagnostics.length > 0) {
		lines.push("Diagnostics:");
		for (const diagnostic of overall.diagnostics) lines.push(`  - ${diagnostic}`);
	}
	return lines.join("\n");
}

function publicFilters(query: StatsQuery): Record<string, string> {
	const filters: Record<string, string> = {};
	if (query.model) filters.model = query.model;
	if (query.projectId) filters.projectId = query.projectId;
	if (query.sessionId) filters.sessionId = query.sessionId;
	if (query.agent) filters.agent = query.agent;
	return filters;
}

export async function qdiv0StatsResult(
	input: string | { query?: string; json?: boolean },
	options: StatsCliOptions = {},
): Promise<StatsPointResult> {
	const text = typeof input === "string" ? input : (input.query ?? "");
	const parsed = parseStatsQuery(text);
	if (parsed.warning) return { text: parsed.warning, level: "warning" };
	if (typeof input !== "string" && input.json === true) parsed.query.json = true;
	const read = options.readUsage ? await options.readUsage() : await readLocalUsage();
	const filter: StatsFilter = {};
	if (parsed.query.model) filter.model = parsed.query.model;
	if (parsed.query.projectId) filter.projectId = parsed.query.projectId;
	if (parsed.query.sessionId) filter.sessionId = parsed.query.sessionId;
	if (parsed.query.agent) filter.agent = parsed.query.agent;
	const aggregateOptions: UsageStatsOptions = {
		period: parsed.query.period,
		now: options.now ? options.now() : new Date(),
		filters: filter,
	};
	if (options.modelsStore !== undefined) aggregateOptions.modelsStore = options.modelsStore;
	if (options.livePrice) aggregateOptions.livePrice = options.livePrice;
	const stats = aggregateUsage(read.records, aggregateOptions);
	// structuredContent is the same payload as --json, so every field reachable there stays reachable.
	const payload = { ...stats, filters: publicFilters(parsed.query), scan: read.counts };
	const structured: Record<string, unknown> = payload;
	if (parsed.query.json) {
		return { text: JSON.stringify(payload, null, 2), level: "info", structured };
	}
	return { text: formatStatsReport(stats, parsed.query, read.counts), level: "info", structured };
}

export interface StatsCommandHost {
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (args: string, ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } }) => Promise<void>;
		},
	): void;
}

export function registerStatsCommands(pi: StatsCommandHost, options: StatsCliOptions = {}): void {
	pi.registerCommand("qdiv0:stats", {
		description:
			"Show local Pi usage statistics across sessions (default today; week/month/all, model substring, compare, opaque project/session and agent filters; --json for structured output)",
		handler: async (args, ctx) => {
			const result = await qdiv0StatsResult(args, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

export interface Qdiv0StatsToolDefinition {
	name: string;
	label: string;
	description: string;
	outputSchema?: Record<string, unknown>;
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string }>;
		required?: readonly string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	): Promise<{
		content: Array<{ type: "text"; text: string }>;
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}>;
}

const AGGREGATE_STATS_PROPERTIES = {
	requests: {
		type: "object",
		required: ["total", "successful", "failed"],
		properties: {
			total: { type: "number" },
			successful: { type: "number" },
			failed: { type: "number" },
		},
	},
	tokens: {
		type: "object",
		properties: {
			input: { type: "number" },
			output: { type: "number" },
			cacheRead: { type: "number" },
			cacheWrite: { type: "number" },
			reasoning: { type: "number" },
			totalTokens: { type: "number" },
		},
	},
	estimatedCredits: { type: "number" },
	baselineCredits: { type: "number" },
	savingsCredits: { type: "number" },
	savingsPercent: { type: "number" },
	cacheHitRate: { type: "number" },
	pricedRequests: { type: "number" },
	unpricedRequests: { type: "number" },
	pricing: { type: "object" },
	diagnostics: { type: "array", items: { type: "string" } },
};

const STATS_OUTPUT_SCHEMA = {
	type: "object",
	required: ["period", "range", "overall", "models", "billing", "filters", "scan"],
	properties: {
		period: { type: "string" },
		range: { type: "object" },
		previousRange: { type: "object" },
		overall: {
			type: "object",
			required: ["requests", "tokens", "estimatedCredits", "cacheHitRate"],
			properties: AGGREGATE_STATS_PROPERTIES,
		},
		models: {
			type: "array",
			items: {
				type: "object",
				required: ["model", "requests", "tokens", "estimatedCredits"],
				properties: { model: { type: "string" }, ...AGGREGATE_STATS_PROPERTIES },
			},
		},
		previous: { type: "object" },
		comparison: { type: "object" },
		billing: { type: "object" },
		filters: { type: "object" },
		scan: { type: "object" },
	},
};

export function registerStatsTools(
	pi: { registerTool(tool: Qdiv0StatsToolDefinition): void },
	options: StatsCliOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_stats",
		label: "qdiv0 Local Stats",
		description:
			"Read-only local qdiv0 usage statistics aggregated across Pi sessions, defaulting to local today. Accepts deterministic natural-language queries such as \"today\", \"last seven days model astra compare\", \"this month\", \"all history\", and opaque project p_…, session s_… or agent filters. Reports tokens, cache hit rate, estimated AI credits and cache savings with rate reliability; missing rates stay unknown. Local estimates only, never billed charges or account balance; no network or key needed and no paths or transcripts are exposed.",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Natural-language local stats query (period, model substring, compare, opaque project/session or agent).",
				},
				json: { type: "boolean", description: "Return structured stats JSON instead of text." },
			},
			additionalProperties: false,
		},
		outputSchema: STATS_OUTPUT_SCHEMA,
		async execute(_toolCallId, params) {
			const result = await qdiv0StatsResult(
				{ query: typeof params.query === "string" ? params.query : "", json: params.json === true },
				options,
			);
			const output: {
				content: Array<{ type: "text"; text: string }>;
				details: undefined;
				isError?: boolean;
				structuredContent?: Record<string, unknown>;
			} = {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
			};
			if (result.level !== "info") output.isError = true;
			if (result.structured !== undefined) output.structuredContent = result.structured;
			return output;
		},
	});
}
