/**
 * Plain-language handling for qdiv0 HTTP 429 and limit-style failures.
 *
 * Evidence (2026-12-23): all 29 recorded 429s in local sessions were provider
 * capacity, not the account's simultaneous-request limit:
 *   429: {"message":"GPU selection or capacity is unavailable."}   (chat)
 *   video generation capacity exhausted                            (video)
 * Official plan figures (qdiv0.com pricing, read 2026-12-23): requests in
 * progress per account are 2 on Lite and up to 5 on Basic and Pro. The plugin
 * never assumes the account's plan; it explains the figures and the cause the
 * provider named.
 */
export type LimitFailureKind = "capacity" | "concurrency" | "other";

export interface LimitFailure {
	status?: number;
	message?: string;
}

const STATUS_429_PATTERN = /(?:^|\bHTTP\s*|\bstatus(?:\s*code)?\s*|\(\s*)429\b/i;
const LEADING_429_PATTERN = /^\s*(?:\bHTTP\s*)?429\s*:\s*/i;
const LIMIT_WORDING_PATTERN =
	/\b(?:concurren(?:cy|t(?:ly)?)|in[- ]flight|simultaneous(?:ly)?|parallel requests?|rate[- ]?limit(?:s|ed|ing)?|too many requests)\b/i;
const CONCURRENCY_WORDING_PATTERN =
	/\b(?:concurren(?:cy|t(?:ly)?)|in[- ]flight|simultaneous(?:ly)?|parallel requests?)\b/i;
const CAPACITY_WORDING_PATTERN = /\bcapacity\b/i;

const CAPACITY_EXPLANATION =
	"QDivZero has no capacity for this model right now; this is not your plan's simultaneous-request limit. " +
	"Retry later or use another model.";
const CONCURRENCY_EXPLANATION =
	"The plan's limit on simultaneous requests counts per account: Lite 2, Basic and Pro 5. " +
	"Another request from Pi (a subagent or a background task) may be using a slot. " +
	"Wait for it to finish or retry.";
const OTHER_EXPLANATION = "Retry later.";

const REWRITTEN_PREFIX_PATTERN = /^qdiv0 (?:capacity limit|concurrency limit|rate limit)\b/;

/** True for an HTTP 429 or a message that names a concurrency or rate limit. */
export function isLimitFailure(failure: LimitFailure): boolean {
	if (failure.status === 429) return true;
	const message = failure.message ?? "";
	return STATUS_429_PATTERN.test(message) || LIMIT_WORDING_PATTERN.test(message);
}

/** Reads the cause the provider named without guessing when it names none. */
export function classifyLimitFailure(failure: LimitFailure): LimitFailureKind {
	const message = failure.message ?? "";
	if (CAPACITY_WORDING_PATTERN.test(message)) return "capacity";
	if (CONCURRENCY_WORDING_PATTERN.test(message)) return "concurrency";
	return "other";
}

function statusAndDetail(options: { status?: number; detail?: string }): string {
	const status = options.status !== undefined ? ` (HTTP ${options.status})` : "";
	const rawDetail = options.detail?.trim() ?? "";
	let detail = "";
	if (rawDetail.length > 0) detail = rawDetail.startsWith(":") ? rawDetail : `: ${rawDetail}`;
	return `${status}${detail}`;
}

function joinExplanation(prefix: string, explanation: string): string {
	const separator = prefix.endsWith(".") ? " " : ". ";
	return `${prefix}${separator}${explanation}`;
}

/** Builds the honest message for a limit failure from the provider's own reason. */
export function limitFailureMessage(options: { status?: number; detail?: string } = {}): string {
	const kind = classifyLimitFailure({ message: options.detail ?? "" });
	const head = statusAndDetail(options);
	if (kind === "capacity") return joinExplanation(`qdiv0 capacity limit${head}`, CAPACITY_EXPLANATION);
	if (kind === "concurrency") return joinExplanation(`qdiv0 concurrency limit${head}`, CONCURRENCY_EXPLANATION);
	return joinExplanation(`qdiv0 rate limit${head}`, OTHER_EXPLANATION);
}

/**
 * Rewrites a provider error message from the chat stream; any other message is
 * returned unchanged. The rewritten text always keeps "429" when the original
 * named it, so Pi keeps its automatic retry.
 */
export function rewriteLimitErrorMessage(message: string): string {
	if (REWRITTEN_PREFIX_PATTERN.test(message)) return message;
	if (!isLimitFailure({ message })) return message;
	const has429 = STATUS_429_PATTERN.test(message);
	const leading = LEADING_429_PATTERN.exec(message);
	const reason = leading ? message.slice(leading[0].length).trim() : message.trim();
	return limitFailureMessage({
		status: has429 ? 429 : undefined,
		detail: reason.length > 0 ? `: ${reason}` : "",
	});
}
