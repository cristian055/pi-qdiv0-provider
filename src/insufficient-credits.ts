/**
 * Plain-language handling for a 402 "insufficient AI Credits" chat failure.
 *
 * The exact 402 body beyond the message is unverified, so detection accepts JSON or
 * plain text, the required amount is read only when a known field exposes it, and any
 * other 402 reason (for example insufficient euro balance) is left unchanged.
 */
const DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZoneName: "short",
};

export const INSUFFICIENT_CREDITS_HINT_FOOTER =
	"Run /qdiv0:balance use-reset to restore spent credits, or pick an included unlimited: model.";

export interface BankedResetLike {
	remaining: number;
	expiresAt: string;
}

export interface ResetSummaryLike {
	resets: BankedResetLike[];
	allowance?: number;
	available?: number;
	reserved?: number;
	unit?: string;
	periodEnd?: string;
}

export interface InsufficientCreditsFailure {
	status?: number;
	message?: string;
}

const STATUS_402_PATTERN = /(?:^|\bHTTP\s*|\bstatus(?:\s*code)?\s*|\(\s*)402\b/i;
const INSUFFICIENT_CREDITS_PATTERN = /\binsufficient[\s_-]+(?:ai[\s_-]+)?credits?\b/i;
const REQUIRED_KEYS = [
	"required",
	"required_credits",
	"credits_required",
	"required_ai_credits",
	"shortfall",
	"deficit",
	"needed",
];

export function formatNumber(value: number): string {
	return Number.isFinite(value) ? value.toFixed(2) : String(value);
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function formatLocalDateTime(iso: string | undefined): string | undefined {
	if (!iso) return undefined;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return undefined;
	return new Intl.DateTimeFormat("en-US", DATE_TIME_OPTIONS).format(date);
}

/** One definition of a usable banked reset: remaining > 0 and expiry strictly in the future. */
export function isActiveReset(reset: BankedResetLike, nowMs: number): boolean {
	return reset.remaining > 0 && Date.parse(reset.expiresAt) > nowMs;
}

export function activeResets(summary: ResetSummaryLike, nowMs: number): BankedResetLike[] {
	return summary.resets.filter((reset) => isActiveReset(reset, nowMs));
}

export function creditsConsumed(summary: ResetSummaryLike): number | undefined {
	if (
		summary.allowance === undefined ||
		summary.available === undefined ||
		summary.reserved === undefined
	) {
		return undefined;
	}
	return summary.allowance - summary.available - summary.reserved;
}

/** True for an HTTP 402 whose message says insufficient (AI) credits; other 402s stay unchanged. */
export function isInsufficientCreditsFailure(failure: InsufficientCreditsFailure): boolean {
	if (failure.status !== undefined && failure.status !== 402) return false;
	const message = failure.message ?? "";
	const says402 = failure.status === 402 || STATUS_402_PATTERN.test(message);
	if (!says402) return false;
	return INSUFFICIENT_CREDITS_PATTERN.test(message);
}

function requiredFromRecord(record: Record<string, unknown>): number | undefined {
	for (const [key, value] of Object.entries(record)) {
		if (!REQUIRED_KEYS.includes(key.toLowerCase())) continue;
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
		if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
	}
	for (const nestedKey of ["error", "details", "data", "meta"]) {
		const nested = record[nestedKey];
		if (nested && typeof nested === "object" && !Array.isArray(nested)) {
			const found = requiredFromRecord(nested as Record<string, unknown>);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

/** Best-effort read of the credits a 402 body says are required; undefined when not exposed. */
export function requiredCreditsFromError(message: string): number | undefined {
	const start = message.indexOf("{");
	const end = message.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			const parsed = JSON.parse(message.slice(start, end + 1)) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const found = requiredFromRecord(parsed as Record<string, unknown>);
				if (found !== undefined) return found;
			}
		} catch {
			// Plain text, not JSON.
		}
	}
	const match = message.match(/\b(?:required|needs?|shortfall)\b[^0-9]{0,20}(\d+(?:\.\d+)?)/i);
	if (match?.[1]) {
		const value = Number(match[1]);
		if (Number.isFinite(value) && value > 0) return value;
	}
	return undefined;
}

function nearestExpiry(active: BankedResetLike[]): string | undefined {
	let nearest: BankedResetLike | undefined;
	for (const reset of active) {
		if (!nearest || Date.parse(reset.expiresAt) < Date.parse(nearest.expiresAt)) nearest = reset;
	}
	if (!nearest) return undefined;
	return formatLocalDateTime(nearest.expiresAt) ?? nearest.expiresAt;
}

function resetsSentence(summary: ResetSummaryLike, nowMs: number): string {
	const active = activeResets(summary, nowMs);
	const total = active.reduce((sum, reset) => sum + reset.remaining, 0);
	const when = nearestExpiry(active) ?? "unknown";
	return `You have ${plural(total, "banked reset")}, the nearest expires ${when}.`;
}

/** Honest statement of whether one reset can help this failure. */
export function resetHelpLine(
	summary: ResetSummaryLike,
	required: number | undefined,
): string {
	const unit = summary.unit ?? "ai_credits";
	const consumed = creditsConsumed(summary);
	if (consumed === 0) {
		return "A reset will not help: credits consumed this period is 0, so this request needs more than your plan allowance. Pick another model.";
	}
	if (consumed !== undefined && summary.allowance !== undefined && summary.available !== undefined) {
		const spent = `${formatNumber(consumed)} of ${formatNumber(summary.allowance)} ${unit}`;
		if (required !== undefined) {
			const afterReset = formatNumber(summary.available + consumed);
			if (summary.available + consumed >= required) {
				return `Using one restores the credits spent this period (${spent}); available plus spent (${afterReset}) may cover the required ${formatNumber(required)}, but this is not a promise that the request will succeed.`;
			}
			return `Using one restores at most the credits spent this period (${formatNumber(consumed)}); available plus spent (${afterReset}) is less than the required ${formatNumber(required)}, so a reset would not be enough. Pick another model.`;
		}
		return `Using one restores the credits spent this period (${spent}); the error does not say how many credits are required, so I cannot tell whether one would cover it.`;
	}
	if (consumed !== undefined) {
		return `Using one restores the credits spent this period (${formatNumber(consumed)} ${unit}); the error does not say how many credits are required, so I cannot tell whether one would cover it.`;
	}
	return "A reset restores credits already spent this period; the reset state did not report the amounts, so I cannot tell whether one would help.";
}

/** Lines appended to the 402 error text; undefined when no active reset exists. */
export function insufficientCreditsHint(
	summary: ResetSummaryLike,
	nowMs: number,
	required: number | undefined,
): string | undefined {
	if (activeResets(summary, nowMs).length === 0) return undefined;
	return [
		`Insufficient AI credits. ${resetsSentence(summary, nowMs)}`,
		resetHelpLine(summary, required),
		INSUFFICIENT_CREDITS_HINT_FOOTER,
	].join("\n");
}

/** The single confirmation modal title: headline, fresh numbers and the honest line. */
export function buildResetOfferModal(
	summary: ResetSummaryLike,
	nowMs: number,
	required: number | undefined,
): string {
	const active = activeResets(summary, nowMs);
	const total = active.reduce((sum, reset) => sum + reset.remaining, 0);
	const nearest = nearestExpiry(active) ?? "unknown";
	const unit = summary.unit ?? "ai_credits";
	const consumed = creditsConsumed(summary);
	let consumedText = "unknown";
	if (consumed !== undefined && summary.allowance !== undefined) {
		consumedText = `${formatNumber(consumed)} of ${formatNumber(summary.allowance)} ${unit} (what a reset restores)`;
	} else if (consumed !== undefined) {
		consumedText = `${formatNumber(consumed)} ${unit} (what a reset restores)`;
	}
	const lines = [
		"Insufficient AI credits — use a banked reset now?",
		`Active banked resets: ${total} (nearest expires ${nearest})`,
		`Credits consumed this period: ${consumedText}`,
	];
	const periodEnd = formatLocalDateTime(summary.periodEnd);
	if (periodEnd) lines.push(`Period ends: ${periodEnd}`);
	lines.push(resetHelpLine(summary, required));
	return lines.join("\n");
}
