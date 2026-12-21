/**
 * Chat failure recovery and sanitized recent-attempt diagnostics.
 *
 * Recovery is deliberately narrow: only a transient HTTP failure that arrives
 * before any response stream starts may be retried, at most once, honoring the
 * server's Retry-After delay up to a bounded cap. A failure after stream content
 * has started is never retried because it could duplicate a billed request.
 * Diagnostics keep metadata only (no prompts, tool payloads, response text,
 * credentials or private headers) in a bounded in-memory ring.
 */

export const DIAGNOSTIC_HISTORY_LIMIT = 20 as const;
export const PRE_STREAM_MAX_RETRIES = 1 as const;
export const PRE_STREAM_RETRY_DELAY_CAP_MS = 30_000 as const;
export const PRE_STREAM_BASE_BACKOFF_MS = 500 as const;

/**
 * A 503 HTML capacity page is treated as context overflow only when the request
 * is large relative to the model's declared context window. The size estimate
 * mirrors pi-ai's `estimateContextTokens` heuristic (dist/utils/estimate.js):
 * 3.5 characters per token for text and 4,800 chars per image/binary content
 * part, counting message content instead of the serialized body so base64
 * images and files do not inflate it. Evidence (2026-12-21): on a 1,048,576-token
 * window, a 300,026-token request succeeded while 1.06M and 1.25M-token bodies
 * (6.36 MB / 7.5 MB) got the 503 HTML page. The 90% threshold sits well above
 * the accepted 300k probe and marks requests that clearly fill the window.
 */
const LARGE_REQUEST_CONTEXT_RATIO = 0.9;
const ESTIMATE_CHARS_PER_TOKEN = 3.5;
const ESTIMATE_IMAGE_CHARS = 4800;

export type DiagnosticStreamPhase = "pre_stream" | "streaming" | "completed" | "failed" | "aborted";

export interface Qdiv0DiagnosticAttempt {
	timestamp: string;
	attempt: number;
	model: string | null;
	status: number | null;
	requestId: string | null;
	responseId: string | null;
	retryAfter: string | null;
	retryAfterMs: number | null;
	retryDelayMs: number | null;
	streamPhase: DiagnosticStreamPhase;
	termination: string | null;
	finishReason: string | null;
	stopReason: string | null;
	category: string;
	recovery: string | null;
}

export interface ResponseShape {
	text: boolean;
	reasoning: boolean;
	toolCalls: boolean;
	chunks: number;
}

export interface StreamDiagnosticsState {
	modelId: string | null;
	modelMaxTokens: number | null;
	modelContextWindow: number | null;
	attempts: number;
	current: Qdiv0DiagnosticAttempt | null;
	shape: ResponseShape;
	responseId: string | null;
	retrySkippedCapMs: number | null;
	recoveryRetriesUsed: number;
}

export type RetrySleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const recentDiagnostics: Qdiv0DiagnosticAttempt[] = [];

const TOKEN_PATTERN = /\b(?:tk_|uk_|sk-)[A-Za-z0-9._-]+/g;
const BEARER_PATTERN = /\bBearer\s+\S+/gi;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/** Remove control characters and credential-like tokens, and bound the length. */
export function sanitizeDiagnosticValue(value: string, maxLength = 200): string {
	const cleaned = value
		.replace(CONTROL_CHARS, " ")
		.replace(BEARER_PATTERN, "Bearer [redacted]")
		.replace(TOKEN_PATTERN, "[redacted]")
		.trim();
	return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...` : cleaned;
}

function emptyShape(): ResponseShape {
	return { text: false, reasoning: false, toolCalls: false, chunks: 0 };
}

export function createStreamDiagnosticsState(
	modelId: string | null,
	modelMaxTokens: number | null,
	modelContextWindow: number | null = null,
): StreamDiagnosticsState {
	return {
		modelId: modelId ? sanitizeDiagnosticValue(modelId, 200) : null,
		modelMaxTokens,
		modelContextWindow,
		attempts: 0,
		current: null,
		shape: emptyShape(),
		responseId: null,
		retrySkippedCapMs: null,
		recoveryRetriesUsed: 0,
	};
}

function baseDiagnosticAttempt(): Qdiv0DiagnosticAttempt {
	return {
		timestamp: new Date().toISOString(),
		attempt: 1,
		model: null,
		status: null,
		requestId: null,
		responseId: null,
		retryAfter: null,
		retryAfterMs: null,
		retryDelayMs: null,
		streamPhase: "pre_stream",
		termination: null,
		finishReason: null,
		stopReason: null,
		category: "pending",
		recovery: null,
	};
}

function rememberAttempt(record: Qdiv0DiagnosticAttempt): void {
	recentDiagnostics.push(record);
	while (recentDiagnostics.length > DIAGNOSTIC_HISTORY_LIMIT) recentDiagnostics.shift();
}

export function startDiagnosticAttempt(
	state: StreamDiagnosticsState,
	options: { status: number | null; category?: string } = { status: null },
): Qdiv0DiagnosticAttempt {
	state.attempts += 1;
	const record: Qdiv0DiagnosticAttempt = {
		...baseDiagnosticAttempt(),
		attempt: state.attempts,
		model: state.modelId,
		status: options.status,
		category: options.category ?? (options.status === null ? "pending" : statusCategory(options.status)),
	};
	rememberAttempt(record);
	state.current = record;
	return record;
}

export function markDiagnosticAttempt(
	state: StreamDiagnosticsState,
	patch: Partial<
		Pick<
			Qdiv0DiagnosticAttempt,
			| "streamPhase"
			| "termination"
			| "finishReason"
			| "stopReason"
			| "category"
			| "recovery"
			| "retryDelayMs"
		>
	>,
): void {
	const record = state.current ?? startDiagnosticAttempt(state);
	if (patch.streamPhase !== undefined) record.streamPhase = patch.streamPhase;
	if (patch.termination !== undefined) {
		record.termination =
			patch.termination === null ? null : sanitizeDiagnosticValue(patch.termination, 80);
	}
	if (patch.finishReason !== undefined) {
		record.finishReason =
			patch.finishReason === null ? null : sanitizeDiagnosticValue(patch.finishReason, 80);
	}
	if (patch.stopReason !== undefined) {
		record.stopReason = patch.stopReason === null ? null : sanitizeDiagnosticValue(patch.stopReason, 80);
	}
	if (patch.category !== undefined) record.category = sanitizeDiagnosticValue(patch.category, 80);
	if (patch.recovery !== undefined) {
		record.recovery = patch.recovery === null ? null : sanitizeDiagnosticValue(patch.recovery, 80);
	}
	if (patch.retryDelayMs !== undefined) {
		record.retryDelayMs = patch.retryDelayMs === null ? null : patch.retryDelayMs;
	}
}

export function getRecentDiagnostics(): Qdiv0DiagnosticAttempt[] {
	return recentDiagnostics.map((entry) => ({ ...entry }));
}

export function clearDiagnostics(): void {
	recentDiagnostics.length = 0;
}

function readHeader(source: Headers | Record<string, string> | undefined, name: string): string | null {
	if (!source) return null;
	if (typeof (source as Headers).get === "function") {
		const value = (source as Headers).get(name);
		return value && value.trim().length > 0 ? value.trim() : null;
	}
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(source as Record<string, string>)) {
		if (key.toLowerCase() === lower && typeof value === "string" && value.trim().length > 0) {
			return value.trim();
		}
	}
	return null;
}

const REQUEST_ID_HEADERS = ["x-request-id", "request-id", "openai-request-id", "x-amzn-requestid"];

export function extractRequestId(headers: Headers | Record<string, string> | undefined): string | null {
	for (const header of REQUEST_ID_HEADERS) {
		const value = readHeader(headers, header);
		if (value) return sanitizeDiagnosticValue(value, 128);
	}
	return null;
}

export interface RetryAfterInfo {
	raw: string | null;
	ms: number | null;
}

export function extractRetryAfter(
	headers: Headers | Record<string, string> | undefined,
	nowMs: number = Date.now(),
): RetryAfterInfo {
	const msHeader = readHeader(headers, "retry-after-ms");
	const afterHeader = readHeader(headers, "retry-after");
	const rawValue = afterHeader ?? msHeader;
	let ms: number | null = null;
	if (msHeader !== null) {
		const parsed = Number.parseFloat(msHeader);
		if (Number.isFinite(parsed) && parsed >= 0) ms = Math.ceil(parsed);
	} else if (afterHeader !== null) {
		const seconds = Number.parseFloat(afterHeader);
		if (!Number.isNaN(seconds) && Number.isFinite(seconds) && seconds >= 0) {
			ms = Math.ceil(seconds * 1000);
		} else {
			const when = Date.parse(afterHeader);
			if (Number.isFinite(when)) ms = Math.max(0, when - nowMs);
		}
	}
	return { raw: rawValue === null ? null : sanitizeDiagnosticValue(rawValue, 80), ms };
}

function statusCategory(status: number): string {
	if (status === 402) return "insufficient_credits";
	if (status === 429 || status === 409) return "rate_limit";
	if (status >= 500) return "transient_http";
	if (status >= 200 && status < 300) return "streaming";
	return "http_error";
}

export function isTransientPreStreamStatus(status: number): boolean {
	return status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529;
}

export function computePreStreamRetryDelayMs(options: {
	retryAfterMs: number | null;
	attempt: number;
}): number {
	if (options.retryAfterMs !== null) return Math.max(0, options.retryAfterMs);
	const exponential = PRE_STREAM_BASE_BACKOFF_MS * 2 ** Math.max(0, options.attempt - 1);
	return Math.min(exponential, PRE_STREAM_RETRY_DELAY_CAP_MS);
}

export function abortableRetrySleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, ms));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function observeDiagnosticChunk(state: StreamDiagnosticsState, chunk: unknown): void {
	if (!isPlainObject(chunk)) return;
	const record = state.current ?? startDiagnosticAttempt(state);
	if (record.streamPhase === "pre_stream") record.streamPhase = "streaming";
	if (typeof chunk.id === "string" && chunk.id.length > 0) {
		const id = sanitizeDiagnosticValue(chunk.id, 128);
		state.responseId = id;
		record.responseId = id;
	}
	state.shape.chunks += 1;
	const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
	const choice = choices[0];
	if (!isPlainObject(choice)) return;
	if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
		record.finishReason = sanitizeDiagnosticValue(choice.finish_reason, 80);
	}
	const delta = choice.delta;
	if (!isPlainObject(delta)) return;
	if (typeof delta.content === "string" && delta.content.length > 0) state.shape.text = true;
	if (
		(typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
		(typeof delta.reasoning === "string" && delta.reasoning.length > 0) ||
		(typeof delta.reasoning_text === "string" && delta.reasoning_text.length > 0)
	) {
		state.shape.reasoning = true;
	}
	if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) state.shape.toolCalls = true;
}

function isAbortFailure(error: unknown, signal?: AbortSignal | null): boolean {
	if (signal?.aborted) return true;
	if (error instanceof Error && error.name === "AbortError") return true;
	return typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError";
}

/**
 * Marks a response so pi-ai's retryProviderRequest layer does not retry it.
 * OpenAI reads `x-should-retry: false` and refuses to retry the response.
 */
function withoutClientRetry(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set("x-should-retry", "false");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function contentEstimateChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const part of content) {
		if (typeof part === "string") {
			chars += part.length;
			continue;
		}
		if (!isPlainObject(part)) continue;
		if (part.type === "text" && typeof part.text === "string") chars += part.text.length;
		// Images, files and any other non-text part count like pi-ai's image heuristic,
		// never by their base64 payload size.
		else chars += ESTIMATE_IMAGE_CHARS;
	}
	return chars;
}

function estimateRequestTokens(body: unknown): number | null {
	if (typeof body !== "string" || body.length === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return Math.ceil(body.length / ESTIMATE_CHARS_PER_TOKEN);
	}
	if (!isPlainObject(parsed) || !Array.isArray(parsed.messages)) {
		return Math.ceil(body.length / ESTIMATE_CHARS_PER_TOKEN);
	}
	let chars = 0;
	for (const message of parsed.messages) {
		if (!isPlainObject(message)) continue;
		chars += contentEstimateChars(message.content);
		if (Array.isArray(message.tool_calls)) {
			for (const call of message.tool_calls) {
				if (!isPlainObject(call) || !isPlainObject(call.function)) continue;
				const fn = call.function;
				if (typeof fn.name === "string") chars += fn.name.length;
				if (typeof fn.arguments === "string") chars += fn.arguments.length;
				else chars += JSON.stringify(fn.arguments ?? "").length;
			}
		}
	}
	return Math.ceil(chars / ESTIMATE_CHARS_PER_TOKEN);
}

function isLargeRequestForContextWindow(body: unknown, contextWindow: number | null): boolean {
	if (contextWindow === null || !Number.isFinite(contextWindow) || contextWindow <= 0) return false;
	const tokens = estimateRequestTokens(body);
	if (tokens === null) return false;
	return tokens >= contextWindow * LARGE_REQUEST_CONTEXT_RATIO;
}

/** The measured oversized-request response: HTTP 503 HTML page served by Valendra. */
function isValendraCapacityHtml(response: Response, bodyText: string): boolean {
	const contentType = readHeader(response.headers, "content-type")?.toLowerCase() ?? "";
	const looksHtml = contentType.includes("text/html") || /<!doctype html|<html[\s>]/i.test(bodyText);
	if (!looksHtml) return false;
	return /Valendra/i.test(bodyText) && /Service unavailable/i.test(bodyText);
}

/**
 * Builds the context-overflow error the plugin already emits for
 * `context_length_exceeded`, without retrying and without letting pi-ai retry.
 */
function oversizedRequestOverflowResponse(response: Response, state: StreamDiagnosticsState, body: unknown): Response {
	const estimated = estimateRequestTokens(body) ?? 0;
	const window = state.modelContextWindow ?? 0;
	const detail =
		`qdiv0 rejected a request of about ${estimated} tokens for a ${window}-token context window ` +
		"(HTML capacity page from Valendra)";
	return new Response(
		JSON.stringify({
			error: {
				message: `context_length_exceeded: ${detail}`,
				type: "invalid_request_error",
				code: "context_length_exceeded",
			},
		}),
		{
			status: 400,
			statusText: "Bad Request",
			headers: { "content-type": "application/json", "x-should-retry": "false" },
		},
	);
}

/** Wraps fetch with one bounded retry for pre-stream transient HTTP responses. */
export function createRecoveryFetch(
	baseFetch: typeof fetch,
	state: StreamDiagnosticsState,
	sleep: RetrySleep,
): typeof fetch {
	const run = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		if (init?.signal?.aborted) {
			throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		let record = startDiagnosticAttempt(state, { status: null });
		let response: Response;
		try {
			response = await baseFetch(input, init);
		} catch (error) {
			if (isAbortFailure(error, init?.signal)) {
				record.streamPhase = "aborted";
				record.termination = "aborted";
				record.category = "aborted";
				record.stopReason = "aborted";
				throw error;
			}
			record.streamPhase = "failed";
			record.termination = "network_error";
			record.category = "network_error";
			record.stopReason = "error";
			throw error;
		}
		record.status = response.status;
		record.requestId = extractRequestId(response.headers);
		const retryAfter = extractRetryAfter(response.headers);
		record.retryAfter = retryAfter.raw;
		record.retryAfterMs = retryAfter.ms;
		if (!response.ok) record.category = statusCategory(response.status);

		if (response.status === 503 && isLargeRequestForContextWindow(init?.body, state.modelContextWindow)) {
			let bodyText = "";
			try {
				bodyText = await response.clone().text();
			} catch {
				bodyText = "";
			}
			if (isValendraCapacityHtml(response, bodyText)) {
				try {
					await response.body?.cancel();
				} catch {
					// Cancelling the discarded HTML body is best effort.
				}
				record.streamPhase = "failed";
				record.termination = "context_overflow";
				record.category = "context_overflow";
				record.stopReason = "error";
				record.recovery = "overflow_classified_no_retry";
				return oversizedRequestOverflowResponse(response, state, init?.body);
			}
		}

		const transient = !response.ok && isTransientPreStreamStatus(response.status);
		const canRetry = transient && state.recoveryRetriesUsed < PRE_STREAM_MAX_RETRIES;
		if (!canRetry) {
			if (!response.ok && state.recoveryRetriesUsed >= PRE_STREAM_MAX_RETRIES) {
				// This wrapper's own bounded retry produced a final error response, or it
				// deliberately stopped retrying. Keep pi-ai's higher retry layer from adding
				// more HTTP requests for it; pi-ai retries before our recovery retry stay honored.
				record.streamPhase = "failed";
				record.termination = "http_error";
				record.stopReason = "error";
				return withoutClientRetry(response);
			}
			return response;
		}

		const requestReusable =
			(typeof input === "string" || input instanceof URL) &&
			(init?.body === undefined || typeof init?.body === "string");
		if (!requestReusable) {
			record.recovery = "retry_skipped_body";
			record.termination = "http_error";
			record.stopReason = "error";
			return withoutClientRetry(response);
		}
		const delayMs = computePreStreamRetryDelayMs({
			retryAfterMs: retryAfter.ms,
			attempt: state.recoveryRetriesUsed + 1,
		});
		if (delayMs > PRE_STREAM_RETRY_DELAY_CAP_MS) {
			record.recovery = "retry_skipped_cap";
			record.termination = "http_error";
			record.stopReason = "error";
			state.retrySkippedCapMs = retryAfter.ms ?? delayMs;
			return withoutClientRetry(response);
		}
		record.recovery = "retried_pre_stream";
		record.termination = "retried";
		record.retryDelayMs = delayMs;
		try {
			await response.body?.cancel();
		} catch {
			// Cancelling the discarded error body is best effort.
		}
		try {
			await sleep(delayMs, init?.signal ?? undefined);
		} catch (error) {
			record.termination = "aborted";
			record.category = "aborted";
			record.streamPhase = "aborted";
			throw error;
		}
		if (init?.signal?.aborted) {
			const abortError = new Error("Request aborted");
			abortError.name = "AbortError";
			throw abortError;
		}
		// The retry creates its own attempt record; the finished attempt keeps its metadata.
		state.recoveryRetriesUsed += 1;
		return run(input, init);
	};
	return run as typeof fetch;
}

const SILENT_TERMINATION_PATTERN =
	/stream ended without (?:a )?finish_reason|ended without finish_reason|stream ended before (?:a )?terminal/i;

export function isSilentTerminationMessage(message: string): boolean {
	return SILENT_TERMINATION_PATTERN.test(message);
}

const CONTEXT_OVERFLOW_PATTERNS = [
	/maximum context length/i,
	/context[_ ]length[_ ]exceeded/i,
	/exceeds (?:the )?context window/i,
	/prompt (?:is )?too long/i,
	/input .{0,40}too long/i,
	/too large for model with \d+ maximum context length/i,
	/prompt too long; exceeded (?:max )?context length/i,
	/token limit exceeded/i,
	/request_too_large/i,
	/decoded body exceeds \d+ bytes/i,
	/range of input length should be/i,
];
const NON_OVERFLOW_PATTERN = /rate limit|too many requests|concurrency/i;

export function isContextOverflowMessage(message: string): boolean {
	if (NON_OVERFLOW_PATTERN.test(message)) return false;
	if (/^4(?:00|13)\b/.test(message) && /too many tokens\b/i.test(message)) return true;
	return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message));
}

export function silentTerminationMessage(): string {
	return (
		"qdiv0 stream closed before a finish_reason arrived (silent termination), so the reply may be incomplete. " +
		"No automatic retry was attempted to avoid a duplicate billed request. " +
		"Check /qdiv0:diagnostics, then send the message again if you still want the answer."
	);
}

export function truncatedResponseMessage(): string {
	return (
		"qdiv0 response stopped at the model output token limit (finish_reason: length) before the answer was complete. " +
		"Ask for a smaller step or run /compact, then retry your request. Details: /qdiv0:diagnostics."
	);
}

export function reasoningOnlyMessage(): string {
	return (
		"qdiv0 returned only reasoning and no final answer. " +
		"Retry with a lower thinking level or another model, or check /qdiv0:diagnostics."
	);
}

export function emptyResponseMessage(): string {
	return (
		"qdiv0 produced an empty response with no answer text or tool call. " +
		"Retry once, or switch models; check /qdiv0:diagnostics for the recorded response shape."
	);
}

export function contextOverflowMessage(original: string): string {
	return (
		"qdiv0 context length exceeded: the conversation is too long for this model. " +
		"Run /compact or reduce the context before sending the message again. " +
		`Details: /qdiv0:diagnostics. (${original})`
	);
}

export function transientExhaustedMessage(attempts: number): string {
	return (
		`qdiv0 could not complete the request after ${attempts} attempts because the gateway was temporarily busy. ` +
		"Wait, then try again manually. Details: /qdiv0:diagnostics."
	);
}

export function retryAfterCapMessage(retryAfterMs: number, capMs: number): string {
	const seconds = Math.ceil(retryAfterMs / 1000);
	return (
		`qdiv0 received a temporary gateway failure and the server asked to wait ${seconds} seconds before retrying, ` +
		`which exceeds the ${Math.ceil(capMs / 1000)} second limit. ` +
		"Wait, then try again manually. Details: /qdiv0:diagnostics."
	);
}

/**
 * Rewrites failure messages with actionable guidance. Returns null when the
 * message is not one of the handled failure classes (for example concurrency
 * and insufficient-credit wording stay under their existing handlers).
 */
export function rewriteFailureErrorMessage(
	message: string,
	state: StreamDiagnosticsState,
): string | null {
	if (isSilentTerminationMessage(message)) {
		markDiagnosticAttempt(state, {
			streamPhase: "failed",
			termination: "silent_termination",
			category: "silent_termination",
			stopReason: "error",
		});
		return silentTerminationMessage();
	}
	if (isContextOverflowMessage(message)) {
		markDiagnosticAttempt(state, {
			streamPhase: "failed",
			termination: "context_overflow",
			category: "context_overflow",
			stopReason: "error",
		});
		return contextOverflowMessage(message);
	}
	const current = state.current;
	if (
		current &&
		current.status !== null &&
		isTransientPreStreamStatus(current.status) &&
		(current.recovery === "retry_skipped_cap" || state.recoveryRetriesUsed >= PRE_STREAM_MAX_RETRIES)
	) {
		if (state.retrySkippedCapMs !== null) {
			markDiagnosticAttempt(state, {
				streamPhase: "failed",
				termination: "http_error",
				category: "transient_http",
				stopReason: "error",
			});
			return retryAfterCapMessage(state.retrySkippedCapMs, PRE_STREAM_RETRY_DELAY_CAP_MS);
		}
		markDiagnosticAttempt(state, {
			streamPhase: "failed",
			termination: "http_error",
			category: "transient_http",
			stopReason: "error",
		});
		return transientExhaustedMessage(state.attempts);
	}
	return null;
}

export function markDiagnosticError(
	state: StreamDiagnosticsState,
	options: { category: string; termination?: string; stopReason?: string | null },
): void {
	const record = state.current ?? startDiagnosticAttempt(state);
	record.streamPhase = "failed";
	record.category = sanitizeDiagnosticValue(options.category, 80);
	if (options.termination !== undefined) {
		record.termination = sanitizeDiagnosticValue(options.termination, 80);
	} else if (record.termination === null) {
		record.termination = "http_error";
	}
	const stopReason =
		options.stopReason ??
		(typeof record.stopReason === "string" && record.stopReason.length > 0 ? record.stopReason : "error");
	record.stopReason = sanitizeDiagnosticValue(stopReason, 80);
}

function messageContentBlocks(message: Record<string, unknown>): Array<Record<string, unknown>> {
	if (!Array.isArray(message.content)) return [];
	return message.content.filter((block): block is Record<string, unknown> => isPlainObject(block));
}

function contentHasText(blocks: Array<Record<string, unknown>>): boolean {
	return blocks.some(
		(block) =>
			(block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) ||
			(typeof block.text === "string" && block.text.trim().length > 0 && block.type !== "thinking"),
	);
}

function contentHasToolCall(blocks: Array<Record<string, unknown>>): boolean {
	return blocks.some((block) => block.type === "toolCall" || block.type === "tool_call");
}

function contentHasReasoning(blocks: Array<Record<string, unknown>>): boolean {
	return blocks.some(
		(block) =>
			(block.type === "thinking" || block.type === "reasoning") &&
			(typeof block.thinking === "string"
				? block.thinking.trim().length > 0
				: typeof block.text === "string"
					? block.text.trim().length > 0
					: true),
	);
}

function responseCategory(message: Record<string, unknown>, state: StreamDiagnosticsState): string {
	const blocks = messageContentBlocks(message);
	const hasText = state.shape.text || contentHasText(blocks);
	const hasTool = state.shape.toolCalls || contentHasToolCall(blocks);
	const hasReasoning = state.shape.reasoning || contentHasReasoning(blocks);
	if (hasTool) return "tool_call";
	if (hasText && hasReasoning) return "reasoning_and_text";
	if (hasText) return "text";
	if (hasReasoning) return "reasoning_only";
	return "empty_response";
}

export interface AssistantMessageLike {
	stopReason?: string;
	errorMessage?: string;
	content?: unknown;
	usage?: unknown;
	rawStopReason?: unknown;
	responseId?: unknown;
	[key: string]: unknown;
}

/**
 * Normalizes a non-error final message: converts non-recoverable truncation,
 * reasoning-only and empty successes into actionable errors, and leaves a
 * recoverable length stop so Pi's bounded compact-and-retry can handle it.
 */
export function normalizeFinalSuccessMessage(
	message: AssistantMessageLike,
	state: StreamDiagnosticsState,
): AssistantMessageLike {
	const record = state.current ?? startDiagnosticAttempt(state);
	const blocks = messageContentBlocks(message as Record<string, unknown>);
	const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
	if (stopReason === "aborted") {
		markDiagnosticAttempt(state, {
			streamPhase: "aborted",
			termination: "aborted",
			category: "aborted",
			stopReason: "aborted",
		});
		return message;
	}
	if (record.finishReason === null && typeof message.rawStopReason === "string" && message.rawStopReason.length > 0) {
		record.finishReason = sanitizeDiagnosticValue(message.rawStopReason, 80);
	}
	if (record.responseId === null) {
		const responseId =
			typeof message.responseId === "string" && message.responseId.length > 0
				? message.responseId
				: state.responseId;
		if (responseId) record.responseId = sanitizeDiagnosticValue(responseId, 128);
	}

	if (stopReason === "length") {
		const usage = isPlainObject(message.usage) ? message.usage : undefined;
		const output = usage && typeof usage.output === "number" ? usage.output : null;
		const maxTokens = state.modelMaxTokens;
		const recoverable =
			maxTokens !== null && maxTokens > 0 && output !== null ? output < maxTokens : null;
		if (recoverable === false) {
			markDiagnosticAttempt(state, {
				streamPhase: "failed",
				termination: "truncated",
				category: "truncated",
				stopReason: stopReason,
			});
			return { ...message, stopReason: "error", errorMessage: truncatedResponseMessage() };
		}
		markDiagnosticAttempt(state, {
			streamPhase: "completed",
			termination: recoverable === true ? "length_delegated_to_pi" : "length_stop",
			category: "truncated",
			stopReason: stopReason,
		});
		return message;
	}

	const hasText = state.shape.text || contentHasText(blocks);
	const hasTool = state.shape.toolCalls || contentHasToolCall(blocks);
	const hasReasoning = state.shape.reasoning || contentHasReasoning(blocks);
	if (!hasText && !hasTool) {
		if (hasReasoning) {
			markDiagnosticAttempt(state, {
				streamPhase: "failed",
				termination: "reasoning_only",
				category: "reasoning_only",
				stopReason: stopReason,
			});
			return { ...message, stopReason: "error", errorMessage: reasoningOnlyMessage() };
		}
		markDiagnosticAttempt(state, {
			streamPhase: "failed",
			termination: "empty_response",
			category: "empty_response",
			stopReason: stopReason,
		});
		return { ...message, stopReason: "error", errorMessage: emptyResponseMessage() };
	}

	markDiagnosticAttempt(state, {
		streamPhase: "completed",
		termination: "done",
		category: responseCategory(message as Record<string, unknown>, state),
		stopReason: stopReason,
	});
	return message;
}

export function recordThrownStreamFailure(state: StreamDiagnosticsState, error: unknown): void {
	const record = state.current ?? startDiagnosticAttempt(state);
	record.streamPhase = "failed";
	record.termination = "error";
	record.category = "unknown";
	record.stopReason = "error";
	const message = error instanceof Error ? error.message : String(error);
	if (/abort/i.test(message)) {
		record.streamPhase = "aborted";
		record.termination = "aborted";
		record.category = "aborted";
		record.stopReason = "aborted";
	}
}

function displayValue(value: unknown): string {
	if (value === null || value === undefined) return "unavailable";
	if (typeof value === "number") return Number.isFinite(value) ? String(value) : "unavailable";
	if (typeof value === "string") return value.length > 0 ? value : "unavailable";
	return String(value);
}

export function formatDiagnosticsReport(entries: readonly Qdiv0DiagnosticAttempt[]): string {
	if (entries.length === 0) {
		return "qdiv0 recent chat diagnostics: no chat attempts recorded yet. Prompts, tool payloads and credentials are never stored.";
	}
	const lines = [
		`qdiv0 recent chat diagnostics (${entries.length} recent attempt${entries.length === 1 ? "" : "s"}; prompts, tool payloads, credentials and private headers are never stored)`,
	];
	for (const entry of entries) {
		lines.push(
			`attempt ${entry.attempt} · ${entry.timestamp} · model ${displayValue(entry.model)} · status ${displayValue(entry.status)} · ` +
				`request-id ${displayValue(entry.requestId)} · response-id ${displayValue(entry.responseId)} · ` +
				`retry-after ${displayValue(entry.retryAfter)} · retry-after-ms ${displayValue(entry.retryAfterMs)} · ` +
				`retry-delay-ms ${displayValue(entry.retryDelayMs)} · phase ${entry.streamPhase} · ` +
				`termination ${displayValue(entry.termination)} · finish reason ${displayValue(entry.finishReason)} · ` +
				`stop reason ${displayValue(entry.stopReason)} · category ${displayValue(entry.category)} · ` +
				`recovery ${displayValue(entry.recovery)}`,
		);
	}
	return lines.join("\n");
}

export interface DiagnosticsCommandHost {
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (
				args: string,
				ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
			) => Promise<void>;
		},
	): void;
}

export const DIAGNOSTICS_USAGE = "Usage: /qdiv0:diagnostics [--json]";

export function registerDiagnosticsCommand(pi: DiagnosticsCommandHost): void {
	pi.registerCommand("qdiv0:diagnostics", {
		description: "Show sanitized recent qdiv0 chat attempt diagnostics (metadata only)",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const entries = getRecentDiagnostics();
			if (trimmed === "--json") {
				ctx.ui.notify(JSON.stringify(entries, null, 2), "info");
				return;
			}
			if (trimmed.length > 0) {
				ctx.ui.notify(DIAGNOSTICS_USAGE, "warning");
				return;
			}
			ctx.ui.notify(formatDiagnosticsReport(entries), "info");
		},
	});
}
