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

const SHORT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZoneName: "short",
};

/** One plain command sentence appended to the 402 error text without an interactive UI. */
export const INSUFFICIENT_CREDITS_HINT_FOOTER =
	"Run /qdiv0:balance use-reset to restore spent credits.";

/** Shown instead of the modal when nothing was spent this period, so a reset cannot help. */
export const ZERO_SPENT_LINE = "A reset would not help: no credits were spent this period.";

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

/** Whole credits with thousands separators; two decimals only under 100. */
export function formatCredits(value: number): string {
	if (!Number.isFinite(value)) return String(value);
	const maximumFractionDigits = Math.abs(value) < 100 ? 2 : 0;
	return new Intl.NumberFormat("en-US", { maximumFractionDigits }).format(value);
}

export function formatLocalDateTime(iso: string | undefined): string | undefined {
	if (!iso) return undefined;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return undefined;
	return new Intl.DateTimeFormat("en-US", DATE_TIME_OPTIONS).format(date);
}

/** Local time with zone; the year is added only when it is not the current year. */
export function formatShortLocalDateTime(
	iso: string | undefined,
	nowMs: number,
): string | undefined {
	if (!iso) return undefined;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return undefined;
	const options: Intl.DateTimeFormatOptions =
		date.getFullYear() === new Date(nowMs).getFullYear()
			? SHORT_DATE_TIME_OPTIONS
			: { ...SHORT_DATE_TIME_OPTIONS, year: "numeric" };
	return new Intl.DateTimeFormat("en-US", options).format(date);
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

function activeTotal(active: BankedResetLike[]): number {
	return active.reduce((sum, reset) => sum + reset.remaining, 0);
}

function nextExpiryShort(active: BankedResetLike[], nowMs: number): string | undefined {
	let nearest: BankedResetLike | undefined;
	for (const reset of active) {
		if (!nearest || Date.parse(reset.expiresAt) < Date.parse(nearest.expiresAt)) nearest = reset;
	}
	if (!nearest) return undefined;
	return formatShortLocalDateTime(nearest.expiresAt, nowMs) ?? nearest.expiresAt;
}

/** Short reset line: `6 resets available · next expires Dec 20, 7:00 PM GMT-5`. */
export function resetsAvailableLine(
	summary: ResetSummaryLike,
	nowMs: number,
): string | undefined {
	const active = activeResets(summary, nowMs);
	if (active.length === 0) return undefined;
	const total = activeTotal(active);
	const when = nextExpiryShort(active, nowMs);
	const count = `${total} ${total === 1 ? "reset" : "resets"} available`;
	return when ? `${count} · next expires ${when}` : count;
}

/** Line 3, only when it helps: `Restores up to 7,234 spent credits.` */
export function restoresLine(summary: ResetSummaryLike): string | undefined {
	const consumed = creditsConsumed(summary);
	if (consumed === undefined || consumed <= 0) return undefined;
	const credits = consumed === 1 ? "spent credit" : "spent credits";
	return `Restores up to ${formatCredits(consumed)} ${credits}.`;
}

/** ONE line appended to the 402 error text when no interactive modal will be shown. */
export function insufficientCreditsHint(
	summary: ResetSummaryLike,
	nowMs: number,
): string | undefined {
	const active = activeResets(summary, nowMs);
	if (active.length === 0) return undefined;
	const total = activeTotal(active);
	const when = nextExpiryShort(active, nowMs);
	const resets = `${total} banked ${total === 1 ? "reset" : "resets"}`;
	const expiry = when ? ` (next expires ${when})` : "";
	return `You have ${resets}${expiry}. ${INSUFFICIENT_CREDITS_HINT_FOOTER}`;
}

/** The short confirmation modal, at most three lines; undefined when no modal should show. */
export function buildResetOfferModal(
	summary: ResetSummaryLike,
	nowMs: number,
): string | undefined {
	const resets = resetsAvailableLine(summary, nowMs);
	if (!resets) return undefined;
	if (creditsConsumed(summary) === 0) return undefined;
	const lines = ["Out of AI credits — use a banked reset?", resets];
	const restores = restoresLine(summary);
	if (restores) lines.push(restores);
	return lines.join("\n");
}
