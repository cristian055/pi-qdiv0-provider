import {
	createAutoResetRunState,
	fileAutoResetStore,
	runAutoReset,
	type AutoResetConfig,
	type AutoResetStore,
} from "./auto-reset.ts";
import { enabledText, pickReserve } from "./auto-reset-command.ts";
import { QDIV0_PROVIDER_ID } from "./catalog.ts";
import type { ConfirmContext } from "./confirm.ts";
import {
	INSUFFICIENT_CREDITS_HINT_FOOTER,
	ZERO_SPENT_LINE,
	activeResets,
	buildResetOfferModal,
	creditsConsumed,
	insufficientCreditsHint,
	isInsufficientCreditsFailure,
} from "./insufficient-credits.ts";
import type { Qdiv0KeyContext } from "./http.ts";
import {
	QDIV0_USER_API_KEY_ENV,
	readQdiv0StoredCredential,
	storedPersonalApiKey,
	type StoredCredentialReader,
} from "./provider.ts";
import {
	fetchSubscriptions,
	qdiv0UseResetResult,
	type ResetsOptions,
	type SubscriptionsSummary,
} from "./resets.ts";

export const RESET_LOOKUP_TIMEOUT_MS = 3_000;
export const RESET_LOOKUP_CACHE_TTL_MS = 30_000;
export const RESET_OFFER_COOLDOWN_MS = 60_000;
/** After a confirmed reset, ignore new signals for two minutes so a slow refresh cannot re-prompt. */
export const RESET_SUPPRESSION_MS = 2 * 60_000;
export const USE_RESET_OPTION = "Use 1 reset";
/** Turns automatic resets on (after asking for the reserve) and resets now. */
export const ALWAYS_AUTO_OPTION = "Always reset automatically";
export const NOT_NOW_OPTION = "Not now";
export const RESET_MESSAGE_TYPE = "qdiv0-banked-reset";
export const RESET_RESUME_MESSAGE =
	"One qdiv0 banked reset was applied. Continuing the interrupted task.";

/**
 * Shared per-process state: the last known interactive-UI flag and one short-lived
 * reset lookup cache, so a failed request does at most one GET /billing/subscriptions
 * across the error rewrite and the modal.
 */
export interface ResetOfferState {
	interactive: boolean;
	cache: Map<string, { at: number; summary: Promise<SubscriptionsSummary | undefined> }>;
}

export function createResetOfferState(): ResetOfferState {
	return { interactive: false, cache: new Map() };
}

export interface ResetOfferOptions extends ResetsOptions {
	/** Time bound for the optional reset lookup in the error path (about 3 s max). */
	lookupTimeoutMs?: number;
	/** How long one reset lookup is reused for the same failed request. */
	lookupCacheTtlMs?: number;
	/** Shared state wired by the extension so the error rewrite and the modal share one lookup. */
	state?: ResetOfferState;
	/** Automatic resets: where `autoReset` is read and saved, and where the cross-session lock lives. */
	autoReset?: {
		store?: AutoResetStore;
		dir?: () => string;
		lockWaitMs?: number;
		lockPollMs?: number;
	};
}

export interface ResetOfferContext extends ConfirmContext, Qdiv0KeyContext {
	hasUI?: boolean;
	model?: { provider?: string; id?: string };
	ui: ConfirmContext["ui"] & {
		select?(title: string, options: string[]): Promise<string | undefined>;
		input?(title: string, placeholder?: string): Promise<string | undefined>;
		notify?(message: string, type?: "info" | "warning" | "error"): void;
	};
}

export interface ResetOfferHost {
	on?(event: string, handler: (event: any, ctx: ResetOfferContext) => unknown): void;
	sendMessage?(
		message: { customType: string; content: string; display?: boolean },
		options?: { triggerTurn?: boolean },
	): void;
}

const noStoredCredential: StoredCredentialReader = async () => undefined;

const APPENDED_HINT_PATTERN =
	/\nYou have \d+ banked resets? \(next expires [^)]*\)\. Run \/qdiv0:balance use-reset to restore spent credits\.$/;

/** The gateway message without any reset line this module appended to it. */
function baseErrorMessage(message: string): string {
	if (message.endsWith(`\n${ZERO_SPENT_LINE}`)) {
		return message.slice(0, message.length - ZERO_SPENT_LINE.length - 1);
	}
	return message.replace(APPENDED_HINT_PATTERN, "");
}

function alreadyRewritten(message: string): boolean {
	return message.includes(INSUFFICIENT_CREDITS_HINT_FOOTER) || message.endsWith(ZERO_SPENT_LINE);
}

async function resolveLookupKey(read?: StoredCredentialReader): Promise<string | undefined> {
	const envKey = process.env[QDIV0_USER_API_KEY_ENV]?.trim();
	if (envKey) return envKey.startsWith("tk_") ? undefined : envKey;
	try {
		const stored = storedPersonalApiKey(await (read ?? readQdiv0StoredCredential)());
		return stored && !stored.startsWith("tk_") ? stored : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Best-effort, time-bounded reset lookup for the error path. Returns undefined when
 * there is no personal uk_ key, the read fails or times out, or zero resets are active.
 */
export async function lookupActiveResets(
	options: ResetOfferOptions = {},
): Promise<SubscriptionsSummary | undefined> {
	const apiKey = await resolveLookupKey(options.readStoredCredential);
	if (!apiKey) return undefined;
	const now = options.now ?? Date.now;
	const timeoutMs = options.lookupTimeoutMs ?? RESET_LOOKUP_TIMEOUT_MS;
	const controller = new AbortController();
	const abortTimer = setTimeout(() => controller.abort(), timeoutMs);
	let raceTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		const result = await Promise.race([
			fetchSubscriptions({
				apiKey,
				fetch: options.fetchImpl,
				accountId: options.accountId?.(),
				signal: controller.signal,
				timeoutMs,
			}),
			new Promise<undefined>((resolve) => {
				raceTimer = setTimeout(() => resolve(undefined), timeoutMs);
			}),
		]);
		if (!result) return undefined;
		return activeResets(result, now()).length > 0 ? result : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(abortTimer);
		if (raceTimer) clearTimeout(raceTimer);
	}
}

/** One shared, short-lived lookup keyed to the failed request text. */
async function cachedResetLookup(
	state: ResetOfferState | undefined,
	message: string,
	options: ResetOfferOptions,
): Promise<SubscriptionsSummary | undefined> {
	if (!state) return lookupActiveResets(options);
	const nowMs = (options.now ?? Date.now)();
	const ttl = options.lookupCacheTtlMs ?? RESET_LOOKUP_CACHE_TTL_MS;
	const key = baseErrorMessage(message);
	const hit = state.cache.get(key);
	if (hit && nowMs - hit.at < ttl) return hit.summary;
	for (const [existingKey, entry] of state.cache) {
		if (nowMs - entry.at >= ttl) state.cache.delete(existingKey);
	}
	const summary = lookupActiveResets(options);
	state.cache.set(key, { at: nowMs, summary });
	return summary;
}

/**
 * Rewrites a 402 insufficient-AI-credits error message.
 *
 * With an interactive modal expected, the gateway message stays unchanged; with no UI
 * one short sentence is appended. Zero active resets, a failed lookup or a non-matching
 * message leave the message unchanged.
 */
export async function errorMessageWithResetHint(
	message: string,
	options: ResetOfferOptions = {},
): Promise<string> {
	if (!isInsufficientCreditsFailure({ message })) return message;
	if (alreadyRewritten(message)) return message;
	const summary = await cachedResetLookup(options.state, message, options);
	if (!summary) return message;
	if (creditsConsumed(summary) === 0) return `${message}\n${ZERO_SPENT_LINE}`;
	if (options.state?.interactive === true) return message;
	const now = options.now ?? Date.now;
	const hint = insufficientCreditsHint(summary, now());
	if (!hint) return message;
	return `${message}\n${hint}`;
}

function isQdiv0Model(ctx: ResetOfferContext | undefined): boolean {
	return ctx?.model?.provider === QDIV0_PROVIDER_ID;
}

function readAssistantError(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	const candidate = message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
	if (candidate.role !== "assistant" || candidate.stopReason !== "error") return undefined;
	return typeof candidate.errorMessage === "string" && candidate.errorMessage.length > 0
		? candidate.errorMessage
		: undefined;
}

/**
 * Mirrors pi-zai-reset's hook pattern: after_provider_response records a 402 status,
 * agent_end reads the failed assistant message text, turn_start clears per-turn state,
 * and agent_settled shows at most one modal once Pi is idle.
 */
export function registerResetOffer(pi: ResetOfferHost, options: ResetOfferOptions = {}): void {
	if (typeof pi.on !== "function") return;
	const now = options.now ?? Date.now;
	const state = options.state ?? createResetOfferState();
	let pending = false;
	let pendingError = "";
	let saw402 = false;
	let declined = false;
	let declinedAt = 0;
	let cooldownUntil = 0;
	let suppressUntil = 0;
	let prompting = false;
	const autoStore = options.autoReset?.store ?? fileAutoResetStore();
	const autoState = createAutoResetRunState();

	function noteContext(ctx: ResetOfferContext | undefined): void {
		if (!isQdiv0Model(ctx)) return;
		state.interactive = ctx?.hasUI === true && typeof ctx.ui?.select === "function";
	}

	function observe(ctx: ResetOfferContext, input: { status?: number; message?: string }): void {
		if (!isQdiv0Model(ctx)) return;
		if (!isInsufficientCreditsFailure(input)) return;
		pending = true;
		pendingError = input.message ?? "";
	}

	function notifier(ctx: ResetOfferContext): (text: string, level: "info" | "warning" | "error") => void {
		return typeof ctx.ui?.notify === "function" ? ctx.ui.notify.bind(ctx.ui) : () => {};
	}

	/**
	 * Runs the automatic reset. "resumed": the task continues; "fallback": nothing was
	 * spent, so the modal or hint may follow; "stop": the redeem outcome is unknown, so no
	 * manual reset is offered right away.
	 */
	async function autoReset(
		ctx: ResetOfferContext,
		errorText: string,
		config: AutoResetConfig,
	): Promise<"resumed" | "fallback" | "stop"> {
		const notify = notifier(ctx);
		try {
			const snapshot = await cachedResetLookup(state, errorText, options);
			const result = await runAutoReset({
				ctx,
				config,
				state: autoState,
				snapshot,
				errorText,
				options: { ...options, readStoredCredential: options.readStoredCredential ?? noStoredCredential },
				dir: options.autoReset?.dir,
				lockWaitMs: options.autoReset?.lockWaitMs,
				lockPollMs: options.autoReset?.lockPollMs,
			});
			notify(result.text, result.level);
			if (result.ambiguous) {
				suppressUntil = now() + RESET_SUPPRESSION_MS;
				return "stop";
			}
			if (!result.resumeMessage) return "fallback";
			pi.sendMessage?.(
				{ customType: RESET_MESSAGE_TYPE, content: result.resumeMessage, display: true },
				{ triggerTurn: true },
			);
			return "resumed";
		} catch {
			notify("Could not run the automatic qdiv0 reset.", "warning");
			return "fallback";
		}
	}

	function decline(): void {
		declined = true;
		declinedAt = now();
		cooldownUntil = declinedAt + RESET_OFFER_COOLDOWN_MS;
	}

	async function handleSettled(ctx: ResetOfferContext): Promise<void> {
		if (prompting || !pending) return;
		const errorText = pendingError;
		pending = false;
		pendingError = "";
		if (!isQdiv0Model(ctx)) return;
		const auto = autoStore.read().config;
		if (auto.enabled) {
			prompting = true;
			try {
				// With automatic resets on, a blocked or failed attempt falls back to the modal or hint below.
				if ((await autoReset(ctx, errorText, auto)) !== "fallback") return;
			} finally {
				prompting = false;
			}
		}
		await offerModal(ctx, errorText, auto.enabled);
	}

	async function offerModal(ctx: ResetOfferContext, errorText: string, autoEnabled: boolean): Promise<void> {
		if (declined || now() < suppressUntil || now() < cooldownUntil) return;
		// The text line appended to the error message is the fallback without a UI.
		if (ctx.hasUI !== true || typeof ctx.ui?.select !== "function") return;
		prompting = true;
		try {
			const summary = await cachedResetLookup(state, errorText, options);
			if (!summary) return;
			const title = buildResetOfferModal(summary, now());
			if (!title) return;
			const choices = autoEnabled
				? [USE_RESET_OPTION, NOT_NOW_OPTION]
				: [USE_RESET_OPTION, ALWAYS_AUTO_OPTION, NOT_NOW_OPTION];
			let choice: string | undefined;
			try {
				choice = await ctx.ui.select(title, choices);
			} catch {
				choice = undefined;
			}
			const notify = notifier(ctx);
			if (choice === ALWAYS_AUTO_OPTION) {
				const count = activeResets(summary, now()).reduce((sum, reset) => sum + reset.remaining, 0);
				const keepResets = await pickReserve(ctx, count);
				if (keepResets === undefined) {
					decline();
					notify("Automatic resets stay off; no reset was used.", "info");
					return;
				}
				try {
					autoStore.save({ enabled: true, keepResets });
				} catch (error) {
					notify(error instanceof Error ? error.message : String(error), "warning");
					return;
				}
				notify(enabledText(keepResets, count), "info");
				await autoReset(ctx, errorText, autoStore.read().config);
				return;
			}
			if (choice !== USE_RESET_OPTION) {
				decline();
				notify("No reset was used. Run /qdiv0:balance use-reset whenever you want to spend one.", "info");
				return;
			}
			const result = await qdiv0UseResetResult("", ctx, {
				...options,
				readStoredCredential: options.readStoredCredential ?? noStoredCredential,
				source: "offer",
			});
			notify(result.text, result.level);
			if (result.outcome === "confirmed") {
				suppressUntil = now() + RESET_SUPPRESSION_MS;
				pi.sendMessage?.(
					{ customType: RESET_MESSAGE_TYPE, content: RESET_RESUME_MESSAGE, display: true },
					{ triggerTurn: true },
				);
			}
		} catch {
			ctx.ui.notify?.("Could not offer a qdiv0 banked reset.", "warning");
		} finally {
			prompting = false;
		}
	}

	pi.on("after_provider_response", (event: { status?: number }, ctx) => {
		noteContext(ctx);
		if (!isQdiv0Model(ctx)) return;
		if (event?.status === 402) saw402 = true;
	});
	pi.on("agent_end", (event: { messages?: unknown[] }, ctx) => {
		noteContext(ctx);
		if (!isQdiv0Model(ctx)) return;
		for (const message of event?.messages ?? []) {
			const errorMessage = readAssistantError(message);
			if (errorMessage) observe(ctx, { status: saw402 ? 402 : undefined, message: errorMessage });
		}
	});
	pi.on("turn_start", (_event: unknown, ctx: ResetOfferContext) => {
		noteContext(ctx);
		pending = false;
		pendingError = "";
		saw402 = false;
		if (declined && now() - declinedAt >= RESET_OFFER_COOLDOWN_MS) declined = false;
	});
	pi.on("agent_settled", async (event: { aborted?: boolean }, ctx) => {
		noteContext(ctx);
		if (event?.aborted) {
			pending = false;
			pendingError = "";
			return;
		}
		await handleSettled(ctx);
	});
}
