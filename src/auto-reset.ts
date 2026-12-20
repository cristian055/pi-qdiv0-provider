import type { ConfirmContext } from "./confirm.ts";
import type { Qdiv0KeyContext } from "./http.ts";
import {
	ZERO_SPENT_LINE,
	activeResets,
	creditsConsumed,
	formatCredits,
	requiredCreditsFromError,
} from "./insufficient-credits.ts";
import { modelFilterPath } from "./model-filter.ts";
import { readQdiv0ConfigFile, writeQdiv0ConfigKeys } from "./qdiv0-config-file.ts";
import { creditsRestored, type ResetCoordination } from "./reset-coordination.ts";
import {
	qdiv0UseResetResult,
	type ResetGuardResult,
	type ResetsOptions,
	type SubscriptionsSummary,
} from "./resets.ts";

/** Top-level key of `qdiv0.json` owned by automatic resets. */
export const AUTO_RESET_CONFIG_KEY = "autoReset" as const;
/**
 * Loop guards only, never rationing. One reset restores the whole period allowance
 * (thousands of AI credits), so legitimate use cannot spend it again within two
 * minutes, nor need more than ten full allowances in one hour.
 */
export const DEFAULT_AUTO_RESET_COOLDOWN_SECONDS = 120;
export const DEFAULT_AUTO_RESET_MAX_PER_HOUR = 10;

const HOUR_MS = 3_600_000;

export interface AutoResetConfig {
	/** Off unless the file says exactly `true`. */
	enabled: boolean;
	/** Banked resets never spent automatically; 0 means use as many as needed. */
	keepResets: number;
	maxPerHour: number;
	cooldownSeconds: number;
}

function wholeNumber(value: unknown, minimum: number): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= minimum ? value : undefined;
}

/** Missing or invalid values fall back to their defaults; a missing keepResets is 0. */
export function parseAutoResetConfig(value: unknown): AutoResetConfig {
	const record =
		value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	return {
		enabled: record.enabled === true,
		keepResets: wholeNumber(record.keepResets, 0) ?? 0,
		maxPerHour: wholeNumber(record.maxPerHour, 1) ?? DEFAULT_AUTO_RESET_MAX_PER_HOUR,
		cooldownSeconds: wholeNumber(record.cooldownSeconds, 0) ?? DEFAULT_AUTO_RESET_COOLDOWN_SECONDS,
	};
}

export interface AutoResetRead {
	path: string;
	config: AutoResetConfig;
	/** `invalid` and `unreadable` files mean automatic resets are off and are never overwritten. */
	status: "ok" | "missing" | "invalid" | "unreadable";
}

export interface AutoResetStore {
	read(): AutoResetRead;
	/** Merges into the `autoReset` object; throws without writing when the file is broken. */
	save(patch: Partial<AutoResetConfig>): void;
}

function rawSection(data: Record<string, unknown>): Record<string, unknown> {
	const section = data[AUTO_RESET_CONFIG_KEY];
	return section && typeof section === "object" && !Array.isArray(section)
		? (section as Record<string, unknown>)
		: {};
}

/** The `autoReset` key of `qdiv0.json` in Pi's agent directory, read fresh on every call. */
export function fileAutoResetStore(path: () => string = () => modelFilterPath()): AutoResetStore {
	return {
		read() {
			const file = readQdiv0ConfigFile(path());
			return { path: file.path, config: parseAutoResetConfig(rawSection(file.data)), status: file.status };
		},
		save(patch) {
			const file = readQdiv0ConfigFile(path());
			writeQdiv0ConfigKeys(file.path, { [AUTO_RESET_CONFIG_KEY]: { ...rawSection(file.data), ...patch } });
		},
	};
}

/** An in-memory store, for hosts and tests that must not touch the user's file. */
export function memoryAutoResetStore(initial: Record<string, unknown> = {}): AutoResetStore {
	let raw: Record<string, unknown> = { ...initial };
	return {
		read: () => ({ path: "(memory)", config: parseAutoResetConfig(raw), status: "ok" }),
		save(patch) {
			raw = { ...raw, ...patch };
		},
	};
}

/** Per-process memory of automatic actions, for the loop guards. */
export interface AutoResetRunState {
	redeemedAt: number[];
	lastResumeAt?: number;
}

export function createAutoResetRunState(): AutoResetRunState {
	return { redeemedAt: [] };
}

export interface AutoResetRunInput {
	ctx: ConfirmContext & Qdiv0KeyContext;
	config: AutoResetConfig;
	state: AutoResetRunState;
	/** The reset read taken when the request failed; undefined when it was unavailable. */
	snapshot?: SubscriptionsSummary;
	errorText: string;
	options: ResetsOptions;
	/** The machine-wide redeem lock and signal shared with the modal; none means this session only. */
	coordination?: ResetCoordination;
}

export interface AutoResetRunResult {
	outcome: "redeemed" | "skipped" | "blocked" | "failed";
	text: string;
	level: "info" | "warning" | "error";
	/** Set only when the interrupted task should continue. */
	resumeMessage?: string;
	/** The redeem outcome is unknown: a reset may have been used, so nothing else may offer one now. */
	ambiguous?: boolean;
}

function activeTotal(summary: SubscriptionsSummary | undefined, nowMs: number): number | undefined {
	if (!summary) return undefined;
	return activeResets(summary, nowMs).reduce((sum, reset) => sum + reset.remaining, 0);
}

function leftText(left: number | undefined): string {
	return left === undefined ? "banked reset count unavailable" : `${left} left`;
}

function seconds(ms: number): number {
	return Math.max(0, Math.round(ms / 1000));
}

/** Decides from the fresh read right before the redeem, under the machine-wide lock. */
function guard(input: AutoResetRunInput) {
	const { config, snapshot, errorText } = input;
	return (fresh: SubscriptionsSummary, nowMs: number): ResetGuardResult | undefined => {
		const left = leftText(activeTotal(fresh, nowMs));
		const required = requiredCreditsFromError(errorText);
		if (required !== undefined && fresh.allowance !== undefined && required > fresh.allowance) {
			return {
				action: "block",
				text: `Automatic reset skipped: no reset used · ${left}. This request needs ${formatCredits(required)} AI credits, more than a full period allowance (${formatCredits(fresh.allowance)}), so a reset cannot cover it.`,
			};
		}
		// Another session (or the console, or a new period) already restored the credits.
		if (creditsRestored(snapshot, fresh, { required, strict: true })) {
			return {
				action: "skip",
				text: `Automatic reset: no reset used · ${left} (reserve ${config.keepResets}). Credits were already restored (another Pi session used a reset or a new period started). Continuing the interrupted task.`,
			};
		}
		if (creditsConsumed(fresh) === 0) {
			return { action: "block", text: `Automatic reset skipped: no reset used · ${left}. ${ZERO_SPENT_LINE}` };
		}
		const active = activeTotal(fresh, nowMs) ?? 0;
		if (active === 0) {
			return { action: "block", text: "Automatic reset paused: no reset used · 0 left. No banked resets are available." };
		}
		if (active <= config.keepResets) {
			return {
				action: "block",
				text: `Automatic reset paused: no reset used · ${left}, and your reserve is ${config.keepResets}. Change it with /qdiv0:auto-reset.`,
			};
		}
		return undefined;
	};
}

/** Loop guards checked before any network call. */
function capBlock(input: AutoResetRunInput, nowMs: number): string | undefined {
	const { config, state } = input;
	const left = leftText(activeTotal(input.snapshot, nowMs));
	const cooldownMs = config.cooldownSeconds * 1000;
	if (state.lastResumeAt !== undefined && cooldownMs > 0 && nowMs - state.lastResumeAt < cooldownMs) {
		return `Automatic reset paused: no reset used · ${left}. Another out-of-AI-credits error arrived ${seconds(nowMs - state.lastResumeAt)} s after the last automatic resume (safety cooldown ${config.cooldownSeconds} s), which can mean a loop, so nothing was spent automatically.`;
	}
	const recent = state.redeemedAt.filter((at) => nowMs - at < HOUR_MS);
	state.redeemedAt = recent;
	if (recent.length >= config.maxPerHour) {
		return `Automatic reset paused: no reset used · ${left}. ${recent.length} automatic resets already ran in the last hour (safety cap autoReset.maxPerHour), so nothing more is spent automatically.`;
	}
	return undefined;
}

/**
 * The automatic reset for one failed request: loop guards, then one redeem at a time
 * across sessions, with a fresh read right before the redeem. It never asks and never
 * needs a UI; the caller only runs it when the user's `autoReset.enabled` is true.
 */
export async function runAutoReset(input: AutoResetRunInput): Promise<AutoResetRunResult> {
	const now = input.options.now ?? Date.now;
	const blocked = capBlock(input, now());
	if (blocked) return { outcome: "blocked", text: blocked, level: "warning" };

	const run = () =>
		qdiv0UseResetResult("", input.ctx, {
			...input.options,
			source: "auto",
			autoResetEnabled: true,
			coordination: input.coordination,
			guard: guard(input),
		});
	const locked = input.coordination
		? await input.coordination.withLock(run)
		: { acquired: true as const, value: await run() };
	if (!locked.acquired) {
		return {
			outcome: "blocked",
			text: `Automatic reset paused: no reset used · ${leftText(activeTotal(input.snapshot, now()))}. Another Pi session is applying an automatic reset right now.`,
			level: "warning",
		};
	}
	const result = locked.value;
	const left = leftText(result.resetsLeft);
	const nowMs = now();
	switch (result.outcome) {
		case "confirmed":
			input.state.redeemedAt.push(nowMs);
			input.state.lastResumeAt = nowMs;
			return {
				outcome: "redeemed",
				text: `Automatic reset: used 1 banked reset · ${left} (reserve ${input.config.keepResets}). Continuing the interrupted task.`,
				level: "info",
				resumeMessage: `One qdiv0 banked reset was applied automatically (${left}). Continuing the interrupted task.`,
			};
		case "skipped":
			input.state.lastResumeAt = nowMs;
			return {
				outcome: "skipped",
				text: result.text,
				level: "info",
				resumeMessage: `qdiv0 AI credits were already restored, so no reset was used (${left}). Continuing the interrupted task.`,
			};
		case "blocked":
			return { outcome: "blocked", text: result.text, level: "warning" };
		case "ambiguous":
			input.state.redeemedAt.push(nowMs);
			input.state.lastResumeAt = nowMs;
			break;
		default:
			if (result.resetsLeft === 0) {
				return {
					outcome: "blocked",
					text: "Automatic reset paused: no reset used · 0 left. No banked resets are available.",
					level: "warning",
				};
			}
	}
	return {
		outcome: "failed",
		text: `Automatic reset did not complete · ${left}. ${result.text}`,
		level: result.outcome === "ambiguous" ? "warning" : "error",
		ambiguous: result.outcome === "ambiguous",
	};
}
