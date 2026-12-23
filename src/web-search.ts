import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID, SNAPSHOT_CREDITS } from "./catalog.ts";
import type { Qdiv0UsageRecord } from "./documents.ts";
import { isLimitFailure, limitFailureMessage } from "./concurrency.ts";
import { errorText, resolveQdiv0UserKey, type Qdiv0KeyContext } from "./http.ts";
import { beginQdiv0Request, endQdiv0Request } from "./in-flight.ts";
import { QDIV0_API_KEY_ENV, type StoredCredentialReader } from "./provider.ts";
import { checkAndConfirmSpend, getActiveSpendTracker, type SpendTracker } from "./spend.ts";
import type { Qdiv0ToolResult } from "./tools.ts";

export const DEFAULT_WEB_SEARCH_MODEL = "unlimited:qwen/qwen4-35b" as const;
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 90_000;
export const MIN_WEB_SEARCH_TIMEOUT_MS = 1_000;
export const MAX_WEB_SEARCH_TIMEOUT_MS = 1_800_000;
export const QDIV0_WEB_SEARCH_TIMEOUT_ENV = "QDIV0_WEB_SEARCH_TIMEOUT_MS";
export const MAX_WEB_SEARCH_TEXT_CHARS = 12_000;
export const MAX_WEB_SEARCH_SNIPPET_CHARS = 1_600;
export const MAX_WEB_SEARCH_TOP_N = 10;

const RESPONSES_PATH = "/responses";
const RAW_SEARCH_PATH = "/tools/web_search/try";
const MAX_ERROR_MESSAGE_CHARS = 200;
const MAX_RETRY_AFTER_MS = 30_000;
const SNIPPET_ELLIPSIS = " […]";

/** Raw-lane providers that return results unrelated to the query often enough to never be passed on silently. */
const WEAK_RAW_PROVIDERS: ReadonlySet<string> = new Set(["searxng"]);

/** Very common words that cannot tell whether a result is about the query. */
const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"into",
	"that",
	"this",
	"what",
	"how",
	"why",
	"de",
	"la",
	"el",
	"que",
	"en",
	"para",
	"con",
	"los",
	"las",
	"del",
	"por",
	"una",
	"und",
	"der",
	"die",
	"das",
]);

/** A numbered result line at the start of a line, e.g. `1. [tavily] Title`. */
const RAW_RESULT_START = /^(\d{1,3})\.\s+(.+)$/;
/** The optional provider tag that follows the number. */
const RAW_PROVIDER_TAG = /^\[([a-zA-Z][\w-]{0,39})\]\s*(.*)$/;
/** The line that carries a result URL; it is never dropped by output shaping. */
const RAW_URL_LINE = /^\s*URL:\s*\S/i;

const WEB_SEARCH_DESCRIPTION =
	"Default web search for Pi: call qdiv0_web_search for online information. With a personal uk_ key it returns fast raw results with URLs from /v1/tools/web_search/try (no inference); otherwise or on raw failure it falls back to the free unlimited:qwen/qwen4-35b model (0 AI credits) and returns a sourced summary. A weak provider guard retries once on weak-tagged or unrelated results, then uses the model answer or warns they may be unrelated. Every successful result starts with a Route line naming the lane and provider; validation warnings and errors do not carry a Route line. Options: language, topn (1-10), timeoutMs (1000-1800000 ms; overrides QDIV0_WEB_SEARCH_TIMEOUT_MS, default 90 s) as one total time budget for the whole search shared by raw lane, retry and model fallback. Runs sequentially.";

const WEB_SEARCH_PROMPT_SNIPPET =
	"Default web search via qdiv0: raw results with URLs via your personal uk_ key, else the free unlimited:qwen/qwen4-35b model; weak provider results retried once; timeoutMs is one total time budget";

const WEB_SEARCH_PROMPT_GUIDELINES = [
	"Use qdiv0_web_search as the default web search tool for online information with source URLs: it uses your personal uk_ key for fast raw results with URLs when available, otherwise the free unlimited:qwen/qwen4-35b model (0 AI credits).",
	"qdiv0_web_search guards against weak provider results: when output is tagged weak or shares no query term, it retries once, then replaces it with the model answer or warns results may be unrelated. Every successful result starts with a Route line naming the lane and provider; warnings and errors do not carry one.",
	"qdiv0_web_search accepts optional language, topn (1-10) and timeoutMs (1000-1800000 ms, or QDIV0_WEB_SEARCH_TIMEOUT_MS; default 90 s) as one total time budget for the whole search shared by raw lane, retry and model fallback.",
	"Call qdiv0_web_search one query at a time (it runs sequentially) and keep queries focused.",
];

export interface Qdiv0WebSearchResultText {
	text: string;
	level: "info" | "warning" | "error";
	/** True when a warning-level result is a failure (invalid arguments, missing key, declined confirmation). */
	toolError?: boolean;
	/** Data matching the tool outputSchema, derived from the final (capped) text. */
	structured?: Record<string, unknown>;
}

export interface Qdiv0WebSearchOptions {
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
	readStoredCredential?: StoredCredentialReader;
	appendUsage?: (record: Qdiv0UsageRecord) => void;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export interface Qdiv0WebSearchParams {
	query?: unknown;
	model?: unknown;
	language?: unknown;
	topn?: unknown;
	timeoutMs?: unknown;
}

interface ValidatedWebSearchParams {
	query: string;
	model: string;
	language?: string;
	topn?: number;
	timeoutMs?: number;
}

/** Why the raw lane produced nothing usable. */
type RawLaneFailure = "timeout" | "network error" | "invalid response" | "empty output" | "no results" | "cancelled" | `HTTP ${number}`;

interface RawLaneOutcome {
	text?: string;
	failure?: RawLaneFailure;
}

/** A raw output that may be unrelated to the query and must not be returned silently. */
interface SuspectRawOutput {
	text: string;
	reason: string;
	providers: string[];
}

interface InferenceOutcome extends Qdiv0WebSearchResultText {
	/** Short label of the failure when `level` is `error`. */
	failure?: string;
}

/**
 * The one time budget of a search. Every request and Retry-After wait spends from it, and a
 * request is aborted when it runs out; no request starts once nothing is left.
 */
interface SearchBudget {
	leftMs: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function sanitizeSecret(value: string, apiKey: string): string {
	if (!apiKey || !value.includes(apiKey)) return value;
	return value.split(apiKey).join("[redacted]");
}

interface TextShape {
	text: string;
	truncated: boolean;
}

function capWebSearchTextDetailed(
	text: string,
	maxChars: number = MAX_WEB_SEARCH_TEXT_CHARS,
): TextShape {
	if (text.length <= maxChars) return { text, truncated: false };
	const total = text.length;
	const noticeFor = (shown: number): string => `\n\n[Truncated: showing ${shown} of ${total} characters.]`;
	let shown = Math.max(0, maxChars - noticeFor(maxChars).length);
	// The notice length depends on the digit count of `shown`; one extra pass settles it.
	shown = Math.max(0, maxChars - noticeFor(shown).length);
	return { text: `${text.slice(0, shown)}${noticeFor(shown)}`, truncated: true };
}

function reportsNoSearchResults(text: string): boolean {
	return /\bno\s+search\s+results\s+found\b/i.test(text);
}

/** Lowercases and strips accents so query terms match regardless of case or diacritics. */
function normalizeForMatching(value: string): string {
	return value
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "");
}

/** Words of the query that can tell whether a result is about it: 3+ characters, not a stopword. */
function meaningfulQueryTokens(query: string): string[] {
	const tokens = normalizeForMatching(query).match(/[\p{L}\p{N}]+/gu) ?? [];
	const meaningful: string[] = [];
	for (const token of tokens) {
		if (token.length < 3 || QUERY_STOPWORDS.has(token) || meaningful.includes(token)) continue;
		meaningful.push(token);
	}
	return meaningful;
}

interface RawResultEntry {
	/** Provider tag of the title line, lowercased; undefined when the line carries none. */
	provider: string | undefined;
	/** Title line and `URL:` lines, verbatim; output shaping always keeps them. */
	head: string[];
	/** Remaining content lines, verbatim. */
	snippetLines: string[];
	/** Trailing blank lines that separate this entry from the next one. */
	separator: string[];
}

interface ParsedRawOutput {
	preamble: string[];
	entries: RawResultEntry[];
}

/**
 * Splits raw-lane output into its preamble and numbered results (`N. [provider] title`).
 * Returns undefined when the output has no numbered result at the start of a line.
 */
function parseRawOutput(text: string): ParsedRawOutput | undefined {
	const preamble: string[] = [];
	const collected: Array<{ lines: string[]; head: number[]; snippet: number[] }> = [];
	let current: (typeof collected)[number] | undefined;
	let nextIndex: number | undefined;

	for (const line of text.split("\n")) {
		const start = RAW_RESULT_START.exec(line);
		if (start && (nextIndex === undefined || Number(start[1]) === nextIndex)) {
			current = { lines: [line], head: [0], snippet: [] };
			collected.push(current);
			nextIndex = Number(start[1]) + 1;
			continue;
		}
		if (!current) {
			preamble.push(line);
			continue;
		}
		if (RAW_URL_LINE.test(line)) current.head.push(current.lines.length);
		else current.snippet.push(current.lines.length);
		current.lines.push(line);
	}

	if (collected.length === 0) return undefined;

	const entries = collected.map((raw): RawResultEntry => {
		const tagged = RAW_PROVIDER_TAG.exec(RAW_RESULT_START.exec(raw.lines[0]!)![2]!);
		const snippetLines = raw.snippet.map((index) => raw.lines[index]!);
		const separator: string[] = [];
		while (snippetLines.length > 0 && snippetLines.at(-1)!.trim() === "") {
			separator.unshift(snippetLines.pop()!);
		}
		return {
			provider: tagged?.[1]?.toLowerCase(),
			head: raw.head.map((index) => raw.lines[index]!),
			snippetLines,
			separator,
		};
	});
	return { preamble, entries };
}

/** Provider tags of a raw output in order of appearance, lowercased and without repeats. */
function providerTags(text: string): string[] {
	const providers: string[] = [];
	for (const entry of parseRawOutput(text)?.entries ?? []) {
		if (entry.provider && !providers.includes(entry.provider)) providers.push(entry.provider);
	}
	return providers;
}

/**
 * Returns why a raw output is suspect, or undefined when it can be returned as is:
 * every result is tagged with a weak provider, or the output shares no meaningful query term.
 */
function suspectReason(text: string, query: string): string | undefined {
	const parsed = parseRawOutput(text);
	const providers = providerTags(text);
	if (
		parsed &&
		parsed.entries.length > 0 &&
		providers.length > 0 &&
		providers.every((provider) => WEAK_RAW_PROVIDERS.has(provider))
	) {
		return `weak provider (${providers.join(", ")})`;
	}
	const tokens = meaningfulQueryTokens(query);
	if (tokens.length > 0) {
		const words = new Set(normalizeForMatching(text).match(/[\p{L}\p{N}]+/gu) ?? []);
		if (!tokens.some((token) => words.has(token))) {
			return "no query terms in results";
		}
	}
	return undefined;
}

interface ShapedEntry {
	head: string[];
	/** Undefined once output shaping removed the snippet to stay within the text cap. */
	snippetLines: string[] | undefined;
	separator: string[];
	shortened: boolean;
}

function truncationNote(shown: number, total: number, shortened: number, removed: number): string {
	const parts = [`showing ${shown} of ${total} results`];
	if (shortened > 0) parts.push(`${shortened} snippet${shortened === 1 ? "" : "s"} shortened`);
	if (removed > 0) parts.push(`${removed} snippet${removed === 1 ? "" : "s"} removed`);
	return `[Truncated: ${parts.join("; ")}.]`;
}

/**
 * Keeps every numbered entry, title and `URL:` line of result-shaped raw output inside the
 * text cap: each snippet is cut to its own cap first, then trailing snippets are removed
 * before any URL, and only then trailing results. Output without numbered results falls
 * back to the plain character cap.
 */
function shapeRawOutput(
	text: string,
	maxChars: number = MAX_WEB_SEARCH_TEXT_CHARS,
): TextShape {
	const parsed = parseRawOutput(text);
	if (!parsed) return capWebSearchTextDetailed(text, maxChars);

	const entries: ShapedEntry[] = parsed.entries.map((entry) => {
		const snippet = entry.snippetLines.join("\n");
		if (snippet.length <= MAX_WEB_SEARCH_SNIPPET_CHARS) {
			return { ...entry, snippetLines: entry.snippetLines, shortened: false };
		}
		const kept = snippet.slice(0, MAX_WEB_SEARCH_SNIPPET_CHARS - SNIPPET_ELLIPSIS.length).trimEnd();
		return { ...entry, snippetLines: [`${kept}${SNIPPET_ELLIPSIS}`], shortened: true };
	});

	const total = entries.length;
	let removed = 0;
	let shown = total;

	// Only snippets still present count as shortened; a shortened snippet that was later
	// removed is reported as removed alone, never as both.
	const keptShortened = (): number =>
		entries
			.slice(0, shown)
			.filter((entry) => entry.shortened && entry.snippetLines !== undefined).length;

	const assemble = (): string => {
		const lines = [...parsed.preamble];
		for (const entry of entries.slice(0, shown)) {
			lines.push(...entry.head, ...(entry.snippetLines ?? []), ...entry.separator);
		}
		const body = lines.join("\n").trimEnd();
		const shortened = keptShortened();
		if (shortened === 0 && removed === 0 && shown === total) return body;
		return `${body}\n\n${truncationNote(shown, total, shortened, removed)}`;
	};

	let output = assemble();
	for (let index = entries.length - 1; index >= 0 && output.length > maxChars; index--) {
		if (!entries[index]!.snippetLines?.length) continue;
		entries[index]!.snippetLines = undefined;
		removed++;
		output = assemble();
	}
	while (shown > 1 && output.length > maxChars) {
		shown--;
		output = assemble();
	}
	if (output.length > maxChars) {
		// A single entry is larger than the cap: cut it by characters but keep the note visible.
		const note = truncationNote(shown, total, keptShortened(), removed);
		const lines = [...parsed.preamble];
		for (const entry of entries.slice(0, shown)) {
			lines.push(...entry.head, ...(entry.snippetLines ?? []), ...entry.separator);
		}
		const body = lines.join("\n").trimEnd().slice(0, maxChars - note.length - 2);
		return { text: `${body.trimEnd()}\n\n${note}`, truncated: true };
	}
	return {
		text: output,
		truncated: keptShortened() > 0 || removed > 0 || shown < total,
	};
}

function buildWebSearchInput(query: string): string {
	return [
		"Search the web to answer the query below.",
		"Answer accurately based on the sources you find, cite the source URLs, and state clearly if the search returned no relevant results.",
		"",
		`Query: ${query}`,
	].join("\n");
}

function extractErrorMessage(payload: unknown): string | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as { message?: unknown; error?: unknown };
	if (typeof record.message === "string" && record.message.trim().length > 0) {
		return record.message.trim();
	}
	if (typeof record.error === "string" && record.error.trim().length > 0) {
		return record.error.trim();
	}
	if (record.error && typeof record.error === "object") {
		const nested = (record.error as { message?: unknown }).message;
		if (typeof nested === "string" && nested.trim().length > 0) {
			return nested.trim();
		}
	}
	return undefined;
}

async function safeErrorDetail(response: Response, apiKey: string): Promise<string> {
	try {
		const payload: unknown = await response.json();
		const message = extractErrorMessage(payload);
		if (message) {
			return `: ${sanitizeSecret(message, apiKey).slice(0, MAX_ERROR_MESSAGE_CHARS)}`;
		}
	} catch {
		// Non-JSON error body: fall back to status code only.
	}
	return "";
}

interface RetryAfterInfo {
	label: string;
	delayMs: number | undefined;
	exceedsLimit: boolean;
}

function parseRetryAfter(headerValue: string | null): RetryAfterInfo | undefined {
	const trimmed = headerValue?.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) {
		const delayMs = Number(trimmed) * 1000;
		return { label: `${trimmed}s`, delayMs, exceedsLimit: delayMs > MAX_RETRY_AFTER_MS };
	}
	const timestamp = Date.parse(trimmed);
	if (Number.isFinite(timestamp)) {
		const delayMs = Math.max(0, timestamp - Date.now());
		return { label: trimmed, delayMs, exceedsLimit: delayMs > MAX_RETRY_AFTER_MS };
	}
	return { label: trimmed, delayMs: undefined, exceedsLimit: false };
}

function timeoutFromEnv(raw: string | undefined): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	if (!Number.isFinite(value) || value <= 0) return undefined;
	const floored = Math.floor(value);
	return Math.min(
		MAX_WEB_SEARCH_TIMEOUT_MS,
		Math.max(MIN_WEB_SEARCH_TIMEOUT_MS, floored),
	);
}

function resolveTimeoutMs(validatedTimeoutMs: number | undefined, options: Qdiv0WebSearchOptions): number {
	if (validatedTimeoutMs !== undefined) return validatedTimeoutMs;
	if (
		typeof options.timeoutMs === "number" &&
		Number.isFinite(options.timeoutMs) &&
		options.timeoutMs > 0
	) {
		return Math.floor(options.timeoutMs);
	}
	return (
		timeoutFromEnv(process.env[QDIV0_WEB_SEARCH_TIMEOUT_ENV]) ?? DEFAULT_WEB_SEARCH_TIMEOUT_MS
	);
}

function validateSearchParams(
	params: Qdiv0WebSearchParams,
): ValidatedWebSearchParams | { error: string } {
	if (typeof params.query !== "string" || params.query.trim().length === 0) {
		return {
			error: "Invalid value for query: provide a non-empty search query.",
		};
	}
	const query = params.query.trim();

	let model: string = DEFAULT_WEB_SEARCH_MODEL;
	if (params.model !== undefined) {
		if (typeof params.model !== "string" || params.model.trim().length === 0) {
			return {
				error: "Invalid value for model: provide a non-empty model id or omit it to use the default.",
			};
		}
		model = params.model.trim();
	}

	let language: string | undefined;
	if (params.language !== undefined) {
		if (typeof params.language !== "string" || params.language.trim().length === 0) {
			return {
				error: "Invalid value for language: provide a non-empty language code, or omit it.",
			};
		}
		language = params.language.trim();
	}

	let topn: number | undefined;
	if (params.topn !== undefined) {
		if (
			typeof params.topn !== "number" ||
			!Number.isInteger(params.topn) ||
			params.topn < 1 ||
			params.topn > MAX_WEB_SEARCH_TOP_N
		) {
			return {
				error: `Invalid value for topn: provide an integer between 1 and ${MAX_WEB_SEARCH_TOP_N}, or omit it to use the service default.`,
			};
		}
		topn = params.topn;
	}

	let timeoutMs: number | undefined;
	if (params.timeoutMs !== undefined) {
		if (
			typeof params.timeoutMs !== "number" ||
			!Number.isInteger(params.timeoutMs) ||
			params.timeoutMs < MIN_WEB_SEARCH_TIMEOUT_MS ||
			params.timeoutMs > MAX_WEB_SEARCH_TIMEOUT_MS
		) {
			return {
				error: `Invalid value for timeoutMs: provide an integer between ${MIN_WEB_SEARCH_TIMEOUT_MS} and ${MAX_WEB_SEARCH_TIMEOUT_MS} milliseconds, or omit it to use the default.`,
			};
		}
		timeoutMs = params.timeoutMs;
	}

	return { query, model, language, topn, timeoutMs };
}

/**
 * Extracts final assistant text from a `/v1/responses` payload:
 * prefers non-empty top-level `output_text`, then falls back to `output_text`
 * parts inside `type === "message"` items, never exposing `reasoning` items.
 */
function extractResponseText(payload: unknown): string | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as { output_text?: unknown; output?: unknown };

	if (typeof record.output_text === "string" && record.output_text.trim().length > 0) {
		return record.output_text.trim();
	}

	if (!Array.isArray(record.output)) return undefined;
	const parts: string[] = [];
	for (const item of record.output) {
		if (!item || typeof item !== "object") continue;
		const entry = item as { type?: unknown; content?: unknown };
		if (entry.type !== "message" || !Array.isArray(entry.content)) continue;
		for (const part of entry.content) {
			if (!part || typeof part !== "object") continue;
			const block = part as { type?: unknown; text?: unknown };
			if (block.type === "output_text" && typeof block.text === "string" && block.text.trim().length > 0) {
				parts.push(block.text.trim());
			}
		}
	}

	return parts.length > 0 ? parts.join("\n") : undefined;
}

function buildUsageRecord(
	payload: Record<string, unknown>,
	requestedModel: string,
): Qdiv0UsageRecord | undefined {
	const rawUsage = asRecord(payload.usage);
	if (!rawUsage) return undefined;

	const input = finiteNumber(rawUsage.input_tokens) ?? finiteNumber(rawUsage.prompt_tokens);
	const output = finiteNumber(rawUsage.output_tokens) ?? finiteNumber(rawUsage.completion_tokens);
	const total = finiteNumber(rawUsage.total_tokens);
	if (input === undefined && output === undefined && total === undefined) return undefined;

	const inputTokens = input ?? 0;
	const outputTokens = output ?? 0;
	const inputDetails = asRecord(rawUsage.input_tokens_details);
	const outputDetails = asRecord(rawUsage.output_tokens_details);
	const cacheRead = finiteNumber(inputDetails?.cached_tokens) ?? 0;
	const cacheWrite = 0;
	const reasoning = finiteNumber(outputDetails?.reasoning_tokens);
	const totalTokens = total ?? inputTokens + outputTokens;

	const responseModel =
		typeof payload.model === "string" && payload.model.trim().length > 0
			? payload.model.trim()
			: requestedModel;
	const creditInfo = responseModel.startsWith("unlimited:")
		? undefined
		: SNAPSHOT_CREDITS.get(responseModel);

	const inputCost = creditInfo ? (inputTokens * creditInfo.input_per_million) / 1_000_000 : 0;
	const outputCost = creditInfo ? (outputTokens * creditInfo.output_per_million) / 1_000_000 : 0;
	const cacheReadCost =
		creditInfo && typeof creditInfo.cached_input_per_million === "number"
			? (cacheRead * creditInfo.cached_input_per_million) / 1_000_000
			: 0;

	const responseId =
		typeof payload.id === "string"
			? payload.id
			: typeof payload.response_id === "string"
				? payload.response_id
				: undefined;

	return {
		kind: "tool",
		provider: QDIV0_PROVIDER_ID,
		model: responseModel,
		...(responseId ? { requestId: responseId } : {}),
		usage: {
			input: inputTokens,
			output: outputTokens,
			cacheRead,
			cacheWrite,
			...(reasoning === undefined ? {} : { reasoning }),
			totalTokens,
			cost: {
				input: inputCost,
				output: outputCost,
				cacheRead: cacheReadCost,
				cacheWrite: 0,
				total: inputCost + outputCost + cacheReadCost,
			},
		},
		note: "qdiv0_web_search",
	};
}

function reportUsage(
	appendUsage: ((record: Qdiv0UsageRecord) => void) | undefined,
	payload: Record<string, unknown>,
	requestedModel: string,
): void {
	if (typeof appendUsage !== "function") return;
	const usageRecord = buildUsageRecord(payload, requestedModel);
	if (!usageRecord) return;
	try {
		appendUsage(usageRecord);
	} catch {
		// Usage reporting is optional and must not fail the web search.
	}
}

function noResultsResult(answer: string, apiKey: string): InferenceOutcome {
	const safe = sanitizeSecret(answer, apiKey).trim();
	const text = /^warning\s*:/i.test(safe) ? safe : `Warning: ${safe}`;
	return { text, level: "warning" };
}

function cancelledOutcome(): InferenceOutcome {
	return {
		text: "Could not complete qdiv0 web search: request was cancelled.",
		level: "error",
		failure: "cancelled",
	};
}

function timedOutOutcome(): InferenceOutcome {
	return {
		text: "Could not complete qdiv0 web search: request timed out.",
		level: "error",
		failure: "timeout",
	};
}

function cancelledResult(): Qdiv0WebSearchResultText {
	return {
		text: "Could not complete qdiv0 web search: request was cancelled.",
		level: "error",
	};
}

function errorOutcome(text: string, failure: string): InferenceOutcome {
	return { text, level: "error", failure };
}

function formatRateLimitError(
	detail: string,
	retryInfo: RetryAfterInfo | undefined,
): InferenceOutcome {
	const retryPart = retryInfo ? ` Retry after ${retryInfo.label}.` : "";
	return errorOutcome(
		`${limitFailureMessage({ status: 429, detail })}${retryPart}`,
		"HTTP 429",
	);
}

/** Builds the one-line route diagnostic that opens every successful result. */
function routeHeader(
	route: "raw" | "model",
	providers: readonly string[],
	notes: ReadonlyArray<string | undefined>,
): string {
	const label = providers.filter((provider) => provider.length > 0).join(", ");
	let header = `Route: ${route}${label ? ` (${label})` : ""}`;
	for (const note of notes) {
		if (note) header += ` — ${note}`;
	}
	return header;
}

/**
 * Prefixes a result body with the one-line route diagnostic and keeps the whole returned text,
 * header included, inside the 12,000-character cap.
 */
interface StructuredSearchResult {
	title: string;
	url?: string;
	snippet?: string;
	provider?: string;
}

/** Extracts the results still present in the final capped raw text. */
function structuredRawResults(body: string): StructuredSearchResult[] {
	const parsed = parseRawOutput(body);
	if (!parsed) return [];
	const results: StructuredSearchResult[] = [];
	for (const entry of parsed.entries) {
		const firstLine = entry.head[0] ?? "";
		const numbered = RAW_RESULT_START.exec(firstLine);
		const numberedText = numbered?.[2] ?? firstLine.trim();
		const tagged = RAW_PROVIDER_TAG.exec(numberedText);
		const title = (tagged?.[2] ?? numberedText).trim();
		if (title.length === 0) continue;
		const item: StructuredSearchResult = { title };
		if (entry.provider !== undefined) item.provider = entry.provider;
		const urlLine = entry.head.find((line) => RAW_URL_LINE.test(line));
		const urlMatch = urlLine ? /^\s*URL:\s*(\S+)/i.exec(urlLine) : null;
		if (urlMatch?.[1]) item.url = urlMatch[1];
		const snippet = (entry.snippetLines ?? []).join("\n").trim();
		if (snippet.length > 0) item.snippet = snippet;
		results.push(item);
	}
	return results;
}

function routeResult(
	route: "raw" | "model",
	providers: readonly string[],
	result: Qdiv0WebSearchResultText & { rawOutput?: boolean },
	...notes: Array<string | undefined>
): Qdiv0WebSearchResultText {
	const header = routeHeader(route, providers, notes);
	const bodyBudget = Math.max(0, MAX_WEB_SEARCH_TEXT_CHARS - header.length - 1);
	const shaped = result.rawOutput
		? shapeRawOutput(result.text, bodyBudget)
		: capWebSearchTextDetailed(result.text, bodyBudget);
	const body = shaped.text;
	const structured: Record<string, unknown> = {
		route,
		providers: [...providers],
		notes: notes.filter((note): note is string => typeof note === "string" && note.length > 0),
		truncated: shaped.truncated,
	};
	if (route === "raw") structured.results = structuredRawResults(body);
	else structured.answer = body;
	return { text: `${header}\n${body}`, level: result.level, structured };
}

/** Accounts for a finished request: one that timed out used the whole rest of the budget. */
function spendBudget(budget: SearchBudget, startedAt: number, timedOut: boolean): void {
	budget.leftMs = timedOut ? 0 : Math.max(0, budget.leftMs - (Date.now() - startedAt));
}

/**
 * Runs one raw-lane request inside the shared budget: it is aborted when the budget runs
 * out, and no request starts when none is left.
 */
async function tryRawWebSearch(
	fetchFn: typeof fetch,
	rawUrl: string,
	personalKey: string,
	params: ValidatedWebSearchParams,
	budget: SearchBudget,
	outerSignal: AbortSignal | undefined,
): Promise<RawLaneOutcome> {
	if (outerSignal?.aborted) return { failure: "cancelled" };
	if (budget.leftMs <= 0) return { failure: "timeout" };

	const startedAt = Date.now();
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, budget.leftMs);
	const onOuterAbort = () => controller.abort();
	outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

	try {
		beginQdiv0Request();
		const config: Record<string, unknown> = { query: params.query };
		if (params.language !== undefined) config.language = params.language;
		if (params.topn !== undefined) config.topn = params.topn;

		const response = await fetchFn(rawUrl, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${personalKey}`,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({ config }),
			signal: controller.signal,
		});

		if (response.status !== 200) return { failure: `HTTP ${response.status}` };
		const raw = await response.text();
		if (raw.trim().length === 0) return { failure: "empty output" };

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw) as unknown;
		} catch {
			return { failure: "invalid response" };
		}
		const record = asRecord(parsed);
		if (!record || typeof record.output !== "string") return { failure: "empty output" };
		const output = record.output.trim();
		if (output.length === 0) return { failure: "empty output" };
		if (reportsNoSearchResults(output)) return { failure: "no results" };
		return { text: sanitizeSecret(output, personalKey) };
	} catch {
		if (outerSignal?.aborted) return { failure: "cancelled" };
		return { failure: timedOut ? "timeout" : "network error" };
	} finally {
		endQdiv0Request();
		clearTimeout(timer);
		outerSignal?.removeEventListener("abort", onOuterAbort);
		spendBudget(budget, startedAt, timedOut);
	}
}

function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
	if (ms <= 0) return Promise.resolve(!signal?.aborted);
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise<boolean>((resolve) => {
		let timer: ReturnType<typeof setTimeout>;
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(false);
		};
		timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Runs the inference lane inside the shared budget: every attempt and Retry-After wait
 * is bounded by the time left, and no request starts once the budget is spent.
 */
async function runInferenceSearch(
	fetchFn: typeof fetch,
	responsesUrl: string,
	apiKey: string,
	params: ValidatedWebSearchParams,
	budget: SearchBudget,
	outerSignal: AbortSignal | undefined,
	appendUsage: Qdiv0WebSearchOptions["appendUsage"],
): Promise<InferenceOutcome> {
	for (let attempt = 0; attempt < 2; attempt++) {
		if (outerSignal?.aborted) return cancelledOutcome();

		if (budget.leftMs <= 0) return timedOutOutcome();

		const startedAt = Date.now();
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, budget.leftMs);
		const onOuterAbort = () => controller.abort();
		outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

		let retryable = false;
		let retryDelayMs = 0;

		try {
			beginQdiv0Request();
			const response = await fetchFn(responsesUrl, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify({
					model: params.model,
					store: false,
					input: buildWebSearchInput(params.query),
					tools: [{ type: "web_search" }],
				}),
				signal: controller.signal,
			});

			if (!response.ok) {
				const detail = await safeErrorDetail(response, apiKey);
				if (response.status === 401 || response.status === 403) {
					return errorOutcome(
						`qdiv0 web search authentication failed (HTTP ${response.status})${detail}. Check your key with \`/login qdiv0\` or ${QDIV0_API_KEY_ENV}.`,
						`HTTP ${response.status}`,
					);
				}
				if (response.status === 429) {
					const retryInfo = parseRetryAfter(response.headers.get("retry-after"));
					const canRetry = attempt === 0 && (retryInfo === undefined || !retryInfo.exceedsLimit);
					if (canRetry) {
						retryable = true;
						retryDelayMs = retryInfo?.delayMs ?? 0;
					} else {
						return formatRateLimitError(detail, retryInfo);
					}
				} else if (response.status >= 500 && attempt === 0) {
					// Keep the baseline 5xx retry before any concurrency wording is applied.
					retryable = true;
					retryDelayMs = 0;
				} else if (isLimitFailure({ status: response.status, message: detail })) {
					return errorOutcome(
						limitFailureMessage({ status: response.status, detail }),
						`HTTP ${response.status}`,
					);
				} else {
					return errorOutcome(
						`qdiv0 web search request returned HTTP ${response.status}${detail}`,
						`HTTP ${response.status}`,
					);
				}
			} else {
				const raw = await response.text();
				if (raw.trim().length === 0) {
					return errorOutcome("qdiv0 web search returned an empty response.", "empty response");
				}

				let parsed: unknown;
				try {
					parsed = JSON.parse(raw) as unknown;
				} catch {
					return errorOutcome(
						"qdiv0 web search returned an invalid JSON payload.",
						"invalid response",
					);
				}

				const answer = extractResponseText(parsed);
				if (!answer) {
					return errorOutcome("qdiv0 web search returned no output text.", "empty response");
				}

				const payload = asRecord(parsed);
				if (payload) reportUsage(appendUsage, payload, params.model);
				if (reportsNoSearchResults(answer)) return noResultsResult(answer, apiKey);

				return { text: sanitizeSecret(answer, apiKey), level: "info" };
			}
		} catch (error) {
			if (outerSignal?.aborted) return cancelledOutcome();
			if (timedOut) {
				// The attempt's abort timer was the rest of the budget, so nothing is left to retry with.
				return timedOutOutcome();
			} else if (attempt === 0) {
				retryable = true;
				retryDelayMs = 0;
			} else {
				return errorOutcome(
					`Could not complete qdiv0 web search: ${sanitizeSecret(errorText(error), apiKey)}`,
					"network error",
				);
			}
		} finally {
			endQdiv0Request();
			clearTimeout(timer);
			outerSignal?.removeEventListener("abort", onOuterAbort);
			spendBudget(budget, startedAt, timedOut);
		}

		if (retryable && attempt === 0) {
			if (retryDelayMs > 0) {
				if (retryDelayMs >= budget.leftMs) return timedOutOutcome();
				budget.leftMs -= retryDelayMs;
				const ready = await waitForRetry(retryDelayMs, outerSignal);
				if (!ready) return cancelledOutcome();
			} else if (outerSignal?.aborted) {
				return cancelledOutcome();
			}
			continue;
		}
	}

	return cancelledOutcome();
}

function textResult(
	text: string,
	isError = false,
	structuredContent?: Record<string, unknown>,
): Qdiv0ToolResult {
	const result: Qdiv0ToolResult = { content: [{ type: "text", text }], details: undefined };
	if (isError) result.isError = true;
	if (structuredContent !== undefined) result.structuredContent = structuredContent;
	return result;
}

const WEB_SEARCH_OUTPUT_SCHEMA = {
	type: "object",
	required: ["route"],
	properties: {
		route: { type: "string" },
		providers: { type: "array", items: { type: "string" } },
		results: {
			type: "array",
			items: {
				type: "object",
				required: ["title"],
				properties: {
					title: { type: "string" },
					url: { type: "string" },
					snippet: { type: "string" },
					provider: { type: "string" },
				},
			},
		},
		answer: { type: "string" },
		truncated: { type: "boolean" },
		notes: { type: "array", items: { type: "string" } },
	},
};

/**
 * Executes a QDivZero web search using the raw personal-key lane with transparent inference fallback.
 * The whole call is bounded by one time budget; suspect raw output is retried once and never
 * returned without a warning, and every successful result starts with a route header.
 */
export async function qdiv0WebSearchResult(
	params: Qdiv0WebSearchParams,
	ctx: Qdiv0KeyContext,
	options: Qdiv0WebSearchOptions = {},
): Promise<Qdiv0WebSearchResultText> {
	const validated = validateSearchParams(params);
	if ("error" in validated) {
		return { text: validated.error, level: "warning", toolError: true };
	}

	const resolvedKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!resolvedKey) {
		return {
			text: `No qdiv0 API key configured. Run \`/login qdiv0\` or set ${QDIV0_API_KEY_ENV}.`,
			level: "warning",
			toolError: true,
		};
	}

	if (options.signal?.aborted) return cancelledResult();

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const budget: SearchBudget = { leftMs: resolveTimeoutMs(validated.timeoutMs, options) };

	// Why the raw lane was left for the model lane, and why its suspect retry produced nothing.
	let rawReason: string | undefined;
	let retryFailure: string | undefined;
	let suspect: SuspectRawOutput | undefined;

	if (resolvedKey.trim().startsWith("uk_")) {
		const rawUrl = `${baseUrl}${RAW_SEARCH_PATH}`;
		const first = await tryRawWebSearch(
			fetchFn,
			rawUrl,
			resolvedKey,
			validated,
			budget,
			options.signal,
		);
		if (first.failure === "cancelled") return cancelledResult();

		if (first.text !== undefined) {
			const firstReason = suspectReason(first.text, validated.query);
			if (!firstReason) {
				return routeResult("raw", providerTags(first.text), {
					text: first.text,
					rawOutput: true,
					level: "info",
				});
			}

			rawReason = firstReason;
			suspect = { text: first.text, reason: firstReason, providers: providerTags(first.text) };
			if (budget.leftMs > 0) {
				const retry = await tryRawWebSearch(
					fetchFn,
					rawUrl,
					resolvedKey,
					validated,
					budget,
					options.signal,
				);
				if (retry.failure === "cancelled") return cancelledResult();
				if (retry.text !== undefined) {
					const retryReason = suspectReason(retry.text, validated.query);
					if (!retryReason) {
						return routeResult(
							"raw",
							providerTags(retry.text),
							{ text: retry.text, rawOutput: true, level: "info" },
							`retried: first attempt ${firstReason}`,
						);
					}
					rawReason = retryReason;
					suspect = { text: retry.text, reason: retryReason, providers: providerTags(retry.text) };
				} else {
					retryFailure = retry.failure;
				}
			} else {
				retryFailure = "time budget exhausted";
			}
		} else {
			rawReason = first.failure;
		}
		if (options.signal?.aborted) return cancelledResult();
	}

	if (!validated.model.startsWith("unlimited:")) {
		const gate = await checkAndConfirmSpend(ctx as never, options.spend ?? getActiveSpendTracker(), {
			title: "qdiv0 soft budget",
			intent: `Run the paid web-search model ${validated.model}. The final cost is estimated from gateway usage; an exact preflight estimate is unavailable.`,
			model: validated.model,
			unpriced: true,
			source: "command",
			signal: options.signal,
		});
		if (!gate.ok) return { text: gate.text, level: gate.level, toolError: true };
	}
	const inference = await runInferenceSearch(
		fetchFn,
		`${baseUrl}${RESPONSES_PATH}`,
		resolvedKey,
		validated,
		budget,
		options.signal,
		options.appendUsage,
	);
	if (inference.level === "error") {
		if (options.signal?.aborted || inference.failure === "cancelled") return cancelledResult();
		if (suspect) {
			// Nothing better than the suspect raw output exists: return it, clearly flagged.
			return routeResult(
				"raw",
				suspect.providers,
				{ text: suspect.text, rawOutput: true, level: "warning" },
				`warning: ${suspect.reason}; results may be unrelated`,
				retryFailure ? `retry: ${retryFailure}` : undefined,
				`model lane: ${inference.failure ?? "failed"}`,
			);
		}
		return { text: inference.text, level: inference.level };
	}

	const rawNote = rawReason ? `raw lane: ${rawReason}${retryFailure ? `; retry: ${retryFailure}` : ""}` : undefined;
	return routeResult(
		"model",
		[validated.model],
		{ text: inference.text, level: inference.level },
		rawNote,
	);
}

export interface Qdiv0WebSearchToolProperty {
	type: string;
	description: string;
	minimum?: number;
	maximum?: number;
}

export interface Qdiv0WebSearchToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	executionMode?: "parallel" | "sequential";
	outputSchema?: Record<string, unknown>;
	parameters: {
		type: "object";
		properties: Record<string, Qdiv0WebSearchToolProperty>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<Qdiv0ToolResult>;
}

export function registerWebSearchTools(
	pi: {
		registerTool(tool: Qdiv0WebSearchToolDefinition): void;
		appendUsage?(record: Qdiv0UsageRecord): void;
	},
	options: Qdiv0WebSearchOptions = {},
): void {
	const appendUsage =
		options.appendUsage ??
		(typeof pi.appendUsage === "function" ? pi.appendUsage.bind(pi) : undefined);

	pi.registerTool({
		name: "qdiv0_web_search",
		label: "qdiv0 web search",
		description: WEB_SEARCH_DESCRIPTION,
		executionMode: "sequential",
		outputSchema: WEB_SEARCH_OUTPUT_SCHEMA,
		promptSnippet: WEB_SEARCH_PROMPT_SNIPPET,
		promptGuidelines: WEB_SEARCH_PROMPT_GUIDELINES,
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Search query or web research question (required, non-empty).",
				},
				model: {
					type: "string",
					description:
						'Fallback model id; defaults to "unlimited:qwen/qwen4-35b" (0 AI credits).',
				},
				language: {
					type: "string",
					description:
						'Raw-lane result language code, e.g. "en" or "es".',
				},
				topn: {
					type: "integer",
					minimum: 1,
					maximum: MAX_WEB_SEARCH_TOP_N,
					description:
						"Raw results to request (integer 1-10); service default when omitted.",
				},
				timeoutMs: {
					type: "integer",
					minimum: MIN_WEB_SEARCH_TIMEOUT_MS,
					maximum: MAX_WEB_SEARCH_TIMEOUT_MS,
					description: `Total time budget in ms for the whole search (${MIN_WEB_SEARCH_TIMEOUT_MS}-${MAX_WEB_SEARCH_TIMEOUT_MS}); shared by raw lane, retry and model fallback; overrides ${QDIV0_WEB_SEARCH_TIMEOUT_ENV}, default ${DEFAULT_WEB_SEARCH_TIMEOUT_MS} ms.`,
				},
			},
			required: ["query"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await qdiv0WebSearchResult(params as Qdiv0WebSearchParams, ctx, {
				...options,
				appendUsage,
				signal,
			});
			return textResult(
				result.text,
				result.level === "error" || result.toolError === true,
				result.structured,
			);
		},
	});
}
