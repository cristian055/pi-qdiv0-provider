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

export const SUBSCRIPTIONS_PATH = "/billing/subscriptions";
export const REDEEM_PATH = "/billing/subscriptions/credits/banked-resets/redeem";
const BALANCE_PATH = "/billing/balance";
const DEFAULT_UNIT = "ai_credits";
export const USE_RESET_USAGE = "Usage: /qdiv0:balance use-reset";
export const REDEEM_HINT = "Redeem one reset with /qdiv0:balance use-reset (asks for confirmation).";

const DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZoneName: "short",
};

export interface ResetsOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account from the in-memory store; sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Clock used for "expires in" and expiry checks; tests inject a fixed time. */
	now?: () => number;
	timeoutMs?: number;
	/** "command" is typed by a human; "tool" needs confirmed === true. Defaults to "command". */
	source?: "command" | "tool";
	confirmed?: boolean;
}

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
	const resets = parseResets(credit.banked_resets);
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

export function creditsConsumed(summary: SubscriptionsSummary): number | undefined {
	if (
		summary.allowance === undefined ||
		summary.available === undefined ||
		summary.reserved === undefined
	) {
		return undefined;
	}
	return summary.allowance - summary.available - summary.reserved;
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

/** One definition of a usable banked reset: remaining > 0 and expiry strictly in the future. */
export function isActiveReset(reset: BankedReset, nowMs: number): boolean {
	return reset.remaining > 0 && Date.parse(reset.expiresAt) > nowMs;
}

function activeResets(summary: SubscriptionsSummary, nowMs: number): BankedReset[] {
	return summary.resets.filter((reset) => isActiveReset(reset, nowMs));
}

function expiredResets(summary: SubscriptionsSummary, nowMs: number): BankedReset[] {
	return summary.resets.filter(
		(reset) => reset.remaining > 0 && !isActiveReset(reset, nowMs),
	);
}

function totalRemaining(resets: BankedReset[]): number {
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

function warn(text: string): Qdiv0ListResult {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0ListResult {
	return { text, level: "error" };
}

function keyRefusedMessage(status: number): string {
	return `This key cannot redeem qdiv0 resets. Redeem from the QDivZero console with the "Use 1 reset" button instead. Nothing was changed. (HTTP ${status})`;
}

async function reportAmbiguous(
	error: unknown,
	beforeActiveTotal: number,
	common: RequestCommon,
	now: () => number,
): Promise<Qdiv0ListResult> {
	const lines = [
		`The redeem request outcome is unknown (${errorText(error)}). No automatic retry was sent.`,
	];
	let after: SubscriptionsSummary | undefined;
	try {
		after = await fetchSubscriptions(common);
	} catch {
		after = undefined;
	}
	if (after) {
		const afterActiveTotal = totalRemaining(activeResets(after, now()));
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
	return warn(lines.join("\n"));
}

async function reportRedeemed(common: RequestCommon, now: () => number): Promise<Qdiv0ListResult> {
	const lines = ["Banked reset redeemed."];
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
	return { text: lines.join("\n"), level: "info" };
}

/** Redeems one banked reset after an explicit confirmation; shared by the command and the tool. */
export async function qdiv0UseResetResult(
	args: string,
	ctx: ConfirmContext & Qdiv0KeyContext,
	options: ResetsOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0ListResult> {
	if (args.trim().length > 0) return warn(USE_RESET_USAGE);
	const title = "Redeem qdiv0 banked reset";
	const source = options.source ?? "command";
	if (ctx.hasUI !== true) {
		return warn(`${title} needs an interactive Pi session to confirm; nothing was changed.`);
	}
	if (source === "tool" && options.confirmed !== true) {
		return warn(
			`${title} requires explicit confirmation (confirmed=true) and the user's approval; nothing was changed.`,
		);
	}

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey || apiKey.startsWith("tk_")) return { text: MISSING_KEY_MESSAGE, level: "warning" };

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
			return fail(keyRefusedMessage(error.status));
		}
		return fail(`Could not read qdiv0 banked resets: ${errorText(error)}`);
	}

	const usable = activeResets(summary, nowMs);
	const nearest = nearestReset(usable, nowMs);
	if (usable.length === 0 || !nearest) {
		return warn("No banked resets available for this account; nothing was changed.");
	}
	const total = totalRemaining(usable);
	const unit = summary.unit ?? DEFAULT_UNIT;
	const consumed = creditsConsumed(summary);
	const summaryLines = [
		`Redeem 1 of ${plural(total, "banked reset")}? Each reset restores spent AI credits for this period.`,
		`Nearest expiry: ${expiryText(nearest, nowMs)}.`,
		consumed !== undefined && summary.allowance !== undefined
			? `Credits consumed this period: ${formatNumber(consumed)} of ${formatNumber(summary.allowance)} ${unit} (what could be restored).`
			: "Credits consumed this period: unknown.",
	];
	const periodEnd = formatLocalDateTime(summary.periodEnd);
	if (periodEnd) summaryLines.push(`Period ends: ${periodEnd}.`);
	const consequence: string[] = [];
	if (consumed === 0) consequence.push("Your allowance is full. Using a reset will still spend it.");
	consequence.push("Redeeming uses one banked reset now and cannot be undone.");

	const decision = await confirmAction(ctx, {
		title,
		summary: summaryLines.join("\n"),
		consequence: consequence.join("\n"),
		signal,
		source,
		confirmed: options.confirmed,
	});
	if (!decision.ok) return { text: decision.text, level: decision.level };

	const activeBeforePost = activeResets(summary, now());
	if (activeBeforePost.length === 0) {
		return warn("The banked resets expired while confirming; nothing was changed.");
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
				return warn("No banked resets available for this account (HTTP 409); nothing was changed.");
			}
			if (error.status === 401 || error.status === 403) return fail(keyRefusedMessage(error.status));
			if (error.status >= 500) return reportAmbiguous(error, beforeActiveTotal, common, now);
			return fail(`Could not redeem qdiv0 banked reset: ${errorText(error)}`);
		}
		return reportAmbiguous(error, beforeActiveTotal, common, now);
	}
	return reportRedeemed(common, now);
}
