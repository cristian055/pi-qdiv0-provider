import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID, SNAPSHOT_CREDITS } from "./catalog.ts";
import type { Qdiv0UsageRecord } from "./documents.ts";
import { errorText, resolveQdiv0UserKey, type Qdiv0KeyContext } from "./http.ts";
import { QDIV0_API_KEY_ENV, type StoredCredentialReader } from "./provider.ts";
import type { Qdiv0ToolResult } from "./tools.ts";

export const DEFAULT_WEB_SEARCH_MODEL = "unlimited:qwen/qwen4-35b" as const;
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 90_000;
export const MIN_WEB_SEARCH_TIMEOUT_MS = 1_000;
export const MAX_WEB_SEARCH_TIMEOUT_MS = 1_800_000;
export const QDIV0_WEB_SEARCH_TIMEOUT_ENV = "QDIV0_WEB_SEARCH_TIMEOUT_MS";
export const MAX_WEB_SEARCH_TEXT_CHARS = 12_000;
export const MAX_WEB_SEARCH_TOP_N = 10;

const RESPONSES_PATH = "/responses";
const RAW_SEARCH_PATH = "/tools/web_search/try";
const MAX_ERROR_MESSAGE_CHARS = 200;
const MAX_RETRY_AFTER_MS = 30_000;

const WEB_SEARCH_DESCRIPTION =
	"Default web search for Pi: call qdiv0_web_search for online information. When a personal uk_ key is available it returns fast raw results with URLs directly from /v1/tools/web_search/try (no model inference); otherwise, or if the raw lane fails, it transparently falls back to qdiv0 /v1/responses with the free unlimited:qwen/qwen4-35b model (0 AI credits) and returns a sourced summary with URLs. Supports optional language, topn (1-10) and timeoutMs (1000-1800000 ms; overrides QDIV0_WEB_SEARCH_TIMEOUT_MS, default 90 s). Runs sequentially to respect backend rate behavior.";

const WEB_SEARCH_PROMPT_SNIPPET =
	"Default web search via qdiv0: fast raw results with URLs through the personal uk_ key when available, otherwise the free unlimited:qwen/qwen4-35b model (timeout configurable with timeoutMs)";

const WEB_SEARCH_PROMPT_GUIDELINES = [
	"Use qdiv0_web_search as the default web search tool when the user asks to search the web or needs current online information with source URLs.",
	"qdiv0_web_search uses your personal uk_ key for fast raw results with URLs when available, and transparently falls back to the free unlimited:qwen/qwen4-35b model (0 AI credits) otherwise.",
	"qdiv0_web_search accepts optional language and topn (1-10) for the raw-results lane, and timeoutMs (1000-1800000 ms, or QDIV0_WEB_SEARCH_TIMEOUT_MS; default 90 s) to adjust the request timeout.",
	"Call qdiv0_web_search one query at a time (it runs sequentially) and keep queries focused.",
];

export interface Qdiv0WebSearchResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0WebSearchOptions {
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
	readStoredCredential?: StoredCredentialReader;
	appendUsage?: (record: Qdiv0UsageRecord) => void;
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

function capWebSearchText(text: string): string {
	if (text.length <= MAX_WEB_SEARCH_TEXT_CHARS) return text;
	const total = text.length;
	const shown = MAX_WEB_SEARCH_TEXT_CHARS;
	return `${text.slice(0, shown)}\n\n[Truncated: showing ${shown} of ${total} characters.]`;
}

function reportsNoSearchResults(text: string): boolean {
	return /\bno\s+search\s+results\s+found\b/i.test(text);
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

	return {
		kind: "tool",
		provider: QDIV0_PROVIDER_ID,
		model: responseModel,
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

function noResultsResult(answer: string, apiKey: string): Qdiv0WebSearchResultText {
	const safe = sanitizeSecret(answer, apiKey).trim();
	const text = /^warning\s*:/i.test(safe) ? safe : `Warning: ${safe}`;
	return { text: capWebSearchText(text), level: "warning" };
}

function cancelledResult(): Qdiv0WebSearchResultText {
	return {
		text: "Could not complete qdiv0 web search: request was cancelled.",
		level: "error",
	};
}

function formatRateLimitError(
	detail: string,
	retryInfo: RetryAfterInfo | undefined,
): Qdiv0WebSearchResultText {
	const retryPart = retryInfo
		? ` Retry after ${retryInfo.label}.`
		: " Please wait before trying again.";
	return {
		text: `qdiv0 web search rate limited (HTTP 429)${detail}.${retryPart}`,
		level: "error",
	};
}

async function tryRawWebSearch(
	fetchFn: typeof fetch,
	rawUrl: string,
	personalKey: string,
	params: ValidatedWebSearchParams,
	timeoutMs: number,
	outerSignal: AbortSignal | undefined,
): Promise<string | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onOuterAbort = () => controller.abort();
	outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

	try {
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

		if (response.status !== 200) return undefined;
		const raw = await response.text();
		if (raw.trim().length === 0) return undefined;

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw) as unknown;
		} catch {
			return undefined;
		}
		const record = asRecord(parsed);
		if (!record || typeof record.output !== "string") return undefined;
		const output = record.output.trim();
		if (output.length === 0 || reportsNoSearchResults(output)) return undefined;
		return capWebSearchText(sanitizeSecret(output, personalKey));
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		outerSignal?.removeEventListener("abort", onOuterAbort);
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

async function runInferenceSearch(
	fetchFn: typeof fetch,
	responsesUrl: string,
	apiKey: string,
	params: ValidatedWebSearchParams,
	timeoutMs: number,
	outerSignal: AbortSignal | undefined,
	appendUsage: Qdiv0WebSearchOptions["appendUsage"],
): Promise<Qdiv0WebSearchResultText> {
	for (let attempt = 0; attempt < 2; attempt++) {
		if (outerSignal?.aborted) return cancelledResult();

		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, timeoutMs);
		const onOuterAbort = () => controller.abort();
		outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

		let retryable = false;
		let retryDelayMs = 0;

		try {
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
					return {
						text: `qdiv0 web search authentication failed (HTTP ${response.status})${detail}. Check your key with \`/login qdiv0\` or ${QDIV0_API_KEY_ENV}.`,
						level: "error",
					};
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
					retryable = true;
					retryDelayMs = 0;
				} else {
					return {
						text: `qdiv0 web search request returned HTTP ${response.status}${detail}`,
						level: "error",
					};
				}
			} else {
				const raw = await response.text();
				if (raw.trim().length === 0) {
					return { text: "qdiv0 web search returned an empty response.", level: "error" };
				}

				let parsed: unknown;
				try {
					parsed = JSON.parse(raw) as unknown;
				} catch {
					return { text: "qdiv0 web search returned an invalid JSON payload.", level: "error" };
				}

				const answer = extractResponseText(parsed);
				if (!answer) {
					return { text: "qdiv0 web search returned no output text.", level: "error" };
				}

				const payload = asRecord(parsed);
				if (payload) reportUsage(appendUsage, payload, params.model);
				if (reportsNoSearchResults(answer)) return noResultsResult(answer, apiKey);

				return {
					text: capWebSearchText(sanitizeSecret(answer, apiKey)),
					level: "info",
				};
			}
		} catch (error) {
			if (outerSignal?.aborted) return cancelledResult();
			if (timedOut) {
				if (attempt === 0) {
					retryable = true;
					retryDelayMs = 0;
				} else {
					return {
						text: "Could not complete qdiv0 web search: request timed out.",
						level: "error",
					};
				}
			} else if (attempt === 0) {
				retryable = true;
				retryDelayMs = 0;
			} else {
				return {
					text: `Could not complete qdiv0 web search: ${sanitizeSecret(errorText(error), apiKey)}`,
					level: "error",
				};
			}
		} finally {
			clearTimeout(timer);
			outerSignal?.removeEventListener("abort", onOuterAbort);
		}

		if (retryable && attempt === 0) {
			if (retryDelayMs > 0) {
				const ready = await waitForRetry(retryDelayMs, outerSignal);
				if (!ready) return cancelledResult();
			} else if (outerSignal?.aborted) {
				return cancelledResult();
			}
			continue;
		}
	}

	return {
		text: "Could not complete qdiv0 web search: request was cancelled.",
		level: "error",
	};
}

function textResult(text: string): Qdiv0ToolResult {
	return { content: [{ type: "text", text }], details: undefined };
}

/** Executes a QDivZero web search using the raw personal-key lane with transparent inference fallback. */
export async function qdiv0WebSearchResult(
	params: Qdiv0WebSearchParams,
	ctx: Qdiv0KeyContext,
	options: Qdiv0WebSearchOptions = {},
): Promise<Qdiv0WebSearchResultText> {
	const validated = validateSearchParams(params);
	if ("error" in validated) {
		return { text: validated.error, level: "warning" };
	}

	const resolvedKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!resolvedKey) {
		return {
			text: `No qdiv0 API key configured. Run \`/login qdiv0\` or set ${QDIV0_API_KEY_ENV}.`,
			level: "warning",
		};
	}

	if (options.signal?.aborted) return cancelledResult();

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const timeoutMs = resolveTimeoutMs(validated.timeoutMs, options);

	if (resolvedKey.trim().startsWith("uk_")) {
		const raw = await tryRawWebSearch(
			fetchFn,
			`${baseUrl}${RAW_SEARCH_PATH}`,
			resolvedKey,
			validated,
			timeoutMs,
			options.signal,
		);
		if (raw !== undefined) return { text: raw, level: "info" };
		if (options.signal?.aborted) return cancelledResult();
	}

	return runInferenceSearch(
		fetchFn,
		`${baseUrl}${RESPONSES_PATH}`,
		resolvedKey,
		validated,
		timeoutMs,
		options.signal,
		options.appendUsage,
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
						'Optional qdiv0 model id for the inference fallback (defaults to "unlimited:qwen/qwen4-35b", 0 AI credits).',
				},
				language: {
					type: "string",
					description:
						'Optional language code for raw search results (non-empty string, for example "en" or "es").',
				},
				topn: {
					type: "integer",
					minimum: 1,
					maximum: MAX_WEB_SEARCH_TOP_N,
					description:
						"Optional number of raw search results to request (integer 1 to 10); defaults to the service default when omitted.",
				},
				timeoutMs: {
					type: "integer",
					minimum: MIN_WEB_SEARCH_TIMEOUT_MS,
					maximum: MAX_WEB_SEARCH_TIMEOUT_MS,
					description: `Optional request timeout in milliseconds (integer, ${MIN_WEB_SEARCH_TIMEOUT_MS} to ${MAX_WEB_SEARCH_TIMEOUT_MS}; overrides ${QDIV0_WEB_SEARCH_TIMEOUT_ENV}, default ${DEFAULT_WEB_SEARCH_TIMEOUT_MS} ms).`,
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
			return textResult(result.text);
		},
	});
}
