/**
 * Plain-language handling for qdiv0's simultaneous-request limit.
 *
 * Unlimited Lite allows only a limited number of requests in flight at once (Lite: 2).
 * The exact gateway response shape for exceeding it is unverified (no Lite account was
 * available to observe it), so callers detect HTTP 429 or a concurrency-style message
 * generically and keep every other error path unchanged.
 */
export const LITE_SIMULTANEOUS_REQUEST_LIMIT = 2 as const;

const CONCURRENCY_LIMIT_EXPLANATION =
	`The plan allows only a limited number of simultaneous requests (Unlimited Lite: ${LITE_SIMULTANEOUS_REQUEST_LIMIT}). ` +
	"Another request from Pi (a subagent or a background task) may be using the slot. " +
	"Wait for it to finish or retry.";

export interface ConcurrencyLimitFailure {
	status?: number;
	message?: string;
}

const STATUS_429_PATTERN = /(?:^|\bHTTP\s*|\bstatus(?:\s*code)?\s*|\(\s*)429\b/i;
const CONCURRENCY_MESSAGE_PATTERN =
	/\b(?:concurren(?:cy|t(?:ly)?)|in[- ]flight|simultaneous(?:ly)?|parallel requests?|rate[- ]?limit(?:s|ed|ing)?|too many requests)\b/i;

/** True for an HTTP 429 or a message that names a concurrency or rate limit. */
export function isConcurrencyLimitFailure(failure: ConcurrencyLimitFailure): boolean {
	if (failure.status === 429) return true;
	const message = failure.message ?? "";
	return STATUS_429_PATTERN.test(message) || CONCURRENCY_MESSAGE_PATTERN.test(message);
}

export function concurrencyLimitMessage(options: { status?: number; detail?: string } = {}): string {
	let status = "";
	if (options.status !== undefined) status = ` (HTTP ${options.status})`;
	const rawDetail = options.detail?.trim() ?? "";
	let detail = "";
	if (rawDetail.length > 0) detail = rawDetail.startsWith(":") ? rawDetail : `: ${rawDetail}`;
	return `qdiv0 concurrency limit${status}${detail}. ${CONCURRENCY_LIMIT_EXPLANATION}`;
}

/** Rewrites a provider stream error message; any other message is returned unchanged. */
export function rewriteConcurrencyErrorMessage(message: string): string {
	if (message.startsWith("qdiv0 concurrency limit")) return message;
	if (!isConcurrencyLimitFailure({ message })) return message;
	const status = STATUS_429_PATTERN.test(message) ? 429 : undefined;
	return concurrencyLimitMessage({ status });
}
