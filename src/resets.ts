import { randomUUID } from "node:crypto";
import { confirmAction, type ConfirmContext } from "./confirm.ts";
import type { Qdiv0ListResult } from "./deployments.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import type { StoredCredentialReader } from "./provider.ts";
import type { ResetCoordination } from "./reset-coordination.ts";
import {
	creditsConsumed,
	formatLocalDateTime,
	formatNumber,
	isActiveReset,
	resetsAvailableLine,
	restoresLine,
} from "./insufficient-credits.ts";

export { creditsConsumed, formatLocalDateTime, formatNumber, isActiveReset };

export const SUBSCRIPTIONS_PATH = "/billing/subscriptions";
export const REDEEM_PATH = "/billing/subscriptions/credits/banked-resets/redeem";
const BALANCE_PATH = "/billing/balance";
const DEFAULT_UNIT = "ai_credits";
export const USE_RESET_USAGE = "Usage: /qdiv0:balance use-reset";
export const REDEEM_HINT = "Redeem one reset with /qdiv0:balance use-reset (asks for confirmation).";

export interface ResetsOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account from the in-memory store; sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Clock used for "expires in" and expiry checks; tests inject a fixed time. */
	now?: () => number;
	timeoutMs?: number;
	/**
	 * "command" is typed by a human; "tool" needs confirmed === true; "offer" was
	 * explicitly confirmed by the single reset-offer modal; "auto" is the automatic
	 * reset, allowed only with `autoResetEnabled`. Defaults to "command".
	 */
	source?: "command" | "tool" | "offer" | "auto";
	confirmed?: boolean;
	/**
	 * Set only by the automatic-reset policy when the user's `autoReset.enabled` is true:
	 * that saved setting is the user's consent, so "auto" needs no dialog and no UI.
	 */
	autoResetEnabled?: boolean;
	/** Machine-wide redeem signal; every redeem that may have applied is announced on it. */
	coordination?: Pick<ResetCoordination, "signalRedeem">;
	/**
	 * Checked against the fresh read right before redeeming. "skip": the shortage is
	 * already over, so nothing is spent; "block": a policy stops the redeem. Undefined
	 * lets the redeem proceed.
	 */
	guard?: (fresh: SubscriptionsSummary, nowMs: number) => ResetGuardResult | undefined;
}

/** "skip" resumes without redeeming (credits are already back); "block" stops without redeeming. */
export type ResetGuardResult = { action: "skip"; text: string } | { action: "block"; text: string };

export interface BankedReset {
	remaining: number;
	expiresAt: string;
}

export interface SubscriptionsSummary {
	resets: BankedReset[];
	allowance?: number;
	available?: number;
	reserved?: number;
	unit?: string;
	periodEnd?: string;
}

interface RequestCommon {
	apiKey: string;
	fetch?: typeof fetch;
	accountId?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function numeric(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function formatExpiresIn(iso: string, nowMs: number): string {
	const expires = Date.parse(iso);
	if (!Number.isFinite(expires)) return "expiry unknown";
	const diffMs = expires - nowMs;
	if (diffMs <= 0) return "expired";
	const totalMinutes = Math.floor(diffMs / 60_000);
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) {
		const hourPart = hours > 0 ? ` ${plural(hours, "hour")}` : "";
		return `expires in ${plural(days, "day")}${hourPart}`;
	}
	if (hours > 0) {
		const minutePart = minutes > 0 ? ` ${plural(minutes, "minute")}` : "";
		return `expires in ${plural(hours, "hour")}${minutePart}`;
	}
	if (minutes > 0) return `expires in ${plural(minutes, "minute")}`;
	return "expires in less than a minute";
}

function parseResets(value: unknown): BankedReset[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const resets: BankedReset[] = [];
	for (const item of value) {
		const record = asRecord(item);
		const remaining = numeric(record.remaining);
		const expiresAt = record.expires_at;
		if (
			remaining === undefined ||
			typeof expiresAt !== "string" ||
			!Number.isFinite(Date.parse(expiresAt))
		) {
			return undefined;
		}
		resets.push({ remaining, expiresAt });
	}
	resets.sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt));
	return resets;
}

export function parseSubscriptions(payload: unknown): SubscriptionsSummary | undefined {
	const record = asRecord(payload);
	const current = asRecord(record.current);
	const credit = asRecord(current.model_credit);
	if (Object.keys(credit).length === 0) return undefined;
	// The provider omits banked_resets when the account has none; only a present but
	// malformed value is unknown.
	const resets = Object.hasOwn(credit, "banked_resets") ? parseResets(credit.banked_resets) : [];
	if (resets === undefined) return undefined;
	const summary: SubscriptionsSummary = { resets };
	const allowance = numeric(credit.allowance);
	const available = numeric(credit.available);
	const reserved = numeric(credit.reserved);
	if (allowance !== undefined) summary.allowance = allowance;
	if (available !== undefined) summary.available = available;
	if (reserved !== undefined) summary.reserved = reserved;
	if (typeof credit.unit === "string" && credit.unit.length > 0) summary.unit = credit.unit;
	if (typeof credit.period_end === "string") summary.periodEnd = credit.period_end;
	return summary;
}

export async function fetchSubscriptions(input: RequestCommon): Promise<SubscriptionsSummary> {
	const payload = await qdiv0Request({
		apiKey: input.apiKey,
		method: "GET",
		path: SUBSCRIPTIONS_PATH,
		fetch: input.fetch,
		accountId: input.accountId,
		signal: input.signal,
		timeoutMs: input.timeoutMs,
		noun: "subscriptions",
	});
	const summary = parseSubscriptions(payload);
	if (!summary) throw new Error("qdiv0 subscriptions request returned an invalid payload");
	return summary;
}

export function activeResets(summary: SubscriptionsSummary, nowMs: number): BankedReset[] {
	return summary.resets.filter((reset) => isActiveReset(reset, nowMs));
}

function expiredResets(summary: SubscriptionsSummary, nowMs: number): BankedReset[] {
	return summary.resets.filter(
		(reset) => reset.remaining > 0 && !isActiveReset(reset, nowMs),
	);
}

export function totalRemaining(resets: BankedReset[]): number {
	return resets.reduce((sum, reset) => sum + reset.remaining, 0);
}

function nearestReset(resets: BankedReset[], nowMs: number): BankedReset | undefined {
	return resets.find((reset) => isActiveReset(reset, nowMs));
}

function expiryText(reset: BankedReset, nowMs: number): string {
	const when = formatLocalDateTime(reset.expiresAt);
	const expiresIn = formatExpiresIn(reset.expiresAt, nowMs);
	return when ? `${when} (${expiresIn})` : expiresIn;
}

export function hasActiveResets(summary: SubscriptionsSummary, nowMs: number): boolean {
	return activeResets(summary, nowMs).length > 0;
}

/** Lines appended to the balance text when `/billing/subscriptions` answered. */
export function resetsLines(summary: SubscriptionsSummary, nowMs: number): string[] {
	const lines: string[] = [];
	const active = activeResets(summary, nowMs);
	const total = totalRemaining(active);
	if (total === 0) {
		lines.push("Banked resets: 0");
	} else {
		lines.push(`Banked resets: ${total}`);
		for (const reset of active) {
			const when = formatLocalDateTime(reset.expiresAt) ?? reset.expiresAt;
			const expiresIn = formatExpiresIn(reset.expiresAt, nowMs);
			lines.push(`- ${plural(reset.remaining, "reset")} expiring ${when} (${expiresIn})`);
		}
	}
	const expired = expiredResets(summary, nowMs);
	if (expired.length > 0) {
		lines.push(`Expired resets: ${totalRemaining(expired)} (no longer usable)`);
	}
	const consumed = creditsConsumed(summary);
	const unit = summary.unit ?? DEFAULT_UNIT;
	const periodEnd = formatLocalDateTime(summary.periodEnd);
	if (consumed !== undefined && summary.allowance !== undefined) {
		const suffix = periodEnd ? ` (period ends ${periodEnd})` : "";
		lines.push(
			`Credits consumed this period: ${formatNumber(consumed)} of ${formatNumber(summary.allowance)} ${unit}${suffix}`,
		);
	} else if (periodEnd) {
		lines.push(`Period ends: ${periodEnd}`);
	}
	return lines;
}

/** Adds the new reset fields to the balance JSON payload, without any account id. */
export function addResetsToJson(
	payload: Record<string, unknown>,
	summary: SubscriptionsSummary,
	nowMs: number,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...payload };
	out.banked_resets = activeResets(summary, nowMs).map((reset) => ({
		remaining: reset.remaining,
		expires_at: reset.expiresAt,
	}));
	if (summary.allowance !== undefined) out.allowance = summary.allowance;
	if (summary.available !== undefined) out.available = summary.available;
	if (summary.reserved !== undefined) out.reserved = summary.reserved;
	if (summary.unit !== undefined) out.unit = summary.unit;
	const consumed = creditsConsumed(summary);
	if (consumed !== undefined) out.credits_consumed = consumed;
	if (summary.periodEnd !== undefined) out.period_end = summary.periodEnd;
	return out;
}

export type UseResetOutcome = "confirmed" | "ambiguous" | "failed" | "cancelled" | "skipped" | "blocked";

export interface UseResetResult extends Qdiv0ListResult {
	/** "confirmed" only when the post-redeem re-read shows the reset applied. */
	outcome: UseResetOutcome;
	/** Active banked resets after the action, when a read reported them. */
	resetsLeft?: number;
}

function warn(text: string): Qdiv0ListResult {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0ListResult {
	return { text, level: "error" };
}

function withOutcome(result: Qdiv0ListResult, outcome: UseResetOutcome): UseResetResult {
	return { ...result, outcome };
}

function keyRefusedMessage(status: number): string {
	return `This key cannot redeem qdiv0 resets. Redeem from the QDivZero console with the "Use 1 reset" button instead. Nothing was changed. (HTTP ${status})`;
}

async function reportAmbiguous(
	error: unknown,
	beforeActiveTotal: number,
	common: RequestCommon,
	now: () => number,
): Promise<UseResetResult> {
	const lines = [
		`The redeem request outcome is unknown (${errorText(error)}). No automatic retry was sent.`,
	];
	let after: SubscriptionsSummary | undefined;
	try {
		after = await fetchSubscriptions(common);
	} catch {
		after = undefined;
	}
	let resetsLeft: number | undefined;
	if (after) {
		const afterActiveTotal = totalRemaining(activeResets(after, now()));
		resetsLeft = afterActiveTotal;
		lines.push(`Active banked resets now: ${afterActiveTotal} (before: ${beforeActiveTotal}).`);
		if (after.available !== undefined && after.allowance !== undefined) {
			lines.push(
				`Available AI credits: ${formatNumber(after.available)} of ${formatNumber(after.allowance)} ${after.unit ?? DEFAULT_UNIT}.`,
			);
		}
		if (afterActiveTotal === beforeActiveTotal) {
			lines.push(
				"The active reset count is unchanged; check the QDivZero console before trying again.",
			);
		} else if (afterActiveTotal === beforeActiveTotal - 1) {
			lines.push(
				"The active reset count decreased by exactly one. This is consistent with this request being applied, but it is not proof; check the QDivZero console to confirm.",
			);
		} else {
			lines.push(
				"The active reset count changed in a way that cannot be attributed to this request; check the QDivZero console before trying again.",
			);
		}
	} else {
		lines.push("Could not re-read the reset state; check the QDivZero console before trying again.");
	}
	return { ...withOutcome(warn(lines.join("\n")), "ambiguous"), resetsLeft };
}

async function reportRedeemed(
	common: RequestCommon,
	now: () => number,
	before: { activeTotal: number; available?: number },
): Promise<UseResetResult> {
	const lines = ["Banked reset redeemed."];
	let outcome: UseResetOutcome = "ambiguous";
	let resetsLeft: number | undefined;
	let after: SubscriptionsSummary | undefined;
	try {
		after = await fetchSubscriptions(common);
	} catch {
		after = undefined;
	}
	if (after) {
		const nowMs = now();
		const active = activeResets(after, nowMs);
		const remaining = totalRemaining(active);
		resetsLeft = remaining;
		const availableIncreased =
			after.available !== undefined &&
			before.available !== undefined &&
			after.available > before.available;
		if (remaining === before.activeTotal - 1 || availableIncreased) outcome = "confirmed";
		const nearest = nearestReset(after.resets, nowMs);
		const expiry = nearest ? ` (nearest expiry ${expiryText(nearest, nowMs)})` : "";
		lines.push(`Banked resets remaining: ${remaining}${expiry}.`);
		if (after.available !== undefined && after.allowance !== undefined) {
			lines.push(
				`Available AI credits: ${formatNumber(after.available)} of ${formatNumber(after.allowance)} ${after.unit ?? DEFAULT_UNIT}.`,
			);
		}
	} else {
		lines.push("Could not re-read the reset state after redeeming.");
	}
	try {
		const payload = asRecord(
			await qdiv0Request({ ...common, method: "GET", path: BALANCE_PATH, noun: "balance" }),
		);
		const balance = numeric(payload.balance) ?? (typeof payload.balance === "string" ? payload.balance : undefined);
		if (balance !== undefined && String(balance).length > 0) {
			lines.push(`Account balance: ${balance}.`);
		}
	} catch {
		lines.push("Could not re-read the account balance.");
	}
	return { text: lines.join("\n"), level: "info", outcome, resetsLeft };
}

/** Redeems one banked reset after an explicit confirmation; shared by command, tool and the 402 offer. */
export async function qdiv0UseResetResult(
	args: string,
	ctx: ConfirmContext & Qdiv0KeyContext,
	options: ResetsOptions = {},
	signal?: AbortSignal,
): Promise<UseResetResult> {
	if (args.trim().length > 0) return withOutcome(warn(USE_RESET_USAGE), "cancelled");
	const title = "Use 1 banked reset?";
	const source = options.source ?? "command";
	if (source === "auto") {
		// The automatic reset never asks; the saved autoReset setting is the consent.
		if (options.autoResetEnabled !== true) {
			return withOutcome(warn("Automatic resets are off; nothing was changed."), "cancelled");
		}
	} else if (ctx.hasUI !== true) {
		return withOutcome(
			warn(`${title} needs an interactive Pi session to confirm; nothing was changed.`),
			"cancelled",
		);
	}
	if (source === "tool" && options.confirmed !== true) {
		return withOutcome(
			warn(
				`${title} requires explicit confirmation (confirmed=true) and the user's approval; nothing was changed.`,
			),
			"cancelled",
		);
	}

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey || apiKey.startsWith("tk_")) {
		return withOutcome({ text: MISSING_KEY_MESSAGE, level: "warning" }, "failed");
	}

	const now = options.now ?? Date.now;
	const nowMs = now();
	const common: RequestCommon = {
		apiKey,
		fetch: options.fetchImpl,
		accountId: options.accountId?.(),
		signal,
		timeoutMs: options.timeoutMs,
	};

	let summary: SubscriptionsSummary;
	try {
		summary = await fetchSubscriptions(common);
	} catch (error) {
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return withOutcome(fail(keyRefusedMessage(error.status)), "failed");
		}
		return withOutcome(fail(`Could not read qdiv0 banked resets: ${errorText(error)}`), "failed");
	}

	const decision = options.guard?.(summary, nowMs);
	if (decision) {
		const skip = decision.action === "skip";
		return {
			text: decision.text,
			level: skip ? "info" : "warning",
			outcome: skip ? "skipped" : "blocked",
			resetsLeft: totalRemaining(activeResets(summary, nowMs)),
		};
	}

	const usable = activeResets(summary, nowMs);
	const nearest = nearestReset(usable, nowMs);
	if (usable.length === 0 || !nearest) {
		return {
			...withOutcome(warn("No banked resets available for this account; nothing was changed."), "cancelled"),
			resetsLeft: 0,
		};
	}
	const consumed = creditsConsumed(summary);
	const summaryLines: string[] = [];
	const resetsLine = resetsAvailableLine(summary, nowMs);
	if (resetsLine) summaryLines.push(resetsLine);
	const restores = restoresLine(summary);
	if (restores) summaryLines.push(restores);
	const consequence: string[] = [];
	if (consumed === 0) consequence.push("Nothing was spent this period; a reset would be wasted.");
	consequence.push("Redeeming uses one banked reset now and cannot be undone.");

	// The offer modal is the explicit confirmation and "auto" runs on the saved consent;
	// commands and tools still confirm here.
	if (source !== "offer" && source !== "auto") {
		const decision = await confirmAction(ctx, {
			title,
			summary: summaryLines.join("\n"),
			consequence: consequence.join("\n"),
			signal,
			source,
			confirmed: options.confirmed,
		});
		if (!decision.ok) return withOutcome({ text: decision.text, level: decision.level }, "cancelled");
	}

	const activeBeforePost = activeResets(summary, now());
	if (activeBeforePost.length === 0) {
		return withOutcome(
			warn("The banked resets expired while confirming; nothing was changed."),
			"cancelled",
		);
	}
	const beforeActiveTotal = totalRemaining(activeBeforePost);

	const idempotencyKey = randomUUID();
	try {
		await qdiv0Request({
			...common,
			method: "POST",
			path: REDEEM_PATH,
			body: {},
			idempotencyKey,
			noun: "banked reset redeem",
			ignoreBody: true,
		});
	} catch (error) {
		if (error instanceof Qdiv0HttpError) {
			if (error.status === 409) {
				return withOutcome(
					warn("No banked resets available for this account (HTTP 409); nothing was changed."),
					"failed",
				);
			}
			if (error.status === 401 || error.status === 403) {
				return withOutcome(fail(keyRefusedMessage(error.status)), "failed");
			}
			if (error.status >= 500) return announced(await reportAmbiguous(error, beforeActiveTotal, common, now));
			return withOutcome(fail(`Could not redeem qdiv0 banked reset: ${errorText(error)}`), "failed");
		}
		return announced(await reportAmbiguous(error, beforeActiveTotal, common, now));
	}
	return announced(
		await reportRedeemed(common, now, {
			activeTotal: beforeActiveTotal,
			available: summary.available,
		}),
	);

	/** A redeem that may have applied wakes every waiting Pi session; each re-checks its balance. */
	function announced(result: UseResetResult): UseResetResult {
		if (result.outcome === "confirmed" || result.outcome === "ambiguous") {
			options.coordination?.signalRedeem(now());
		}
		return result;
	}
}
