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
	formatLocalDateTime,
	insufficientCreditsHint,
	isInsufficientCreditsFailure,
	requiredCreditsFromError,
} from "./insufficient-credits.ts";
import type { Qdiv0KeyContext } from "./http.ts";
import {
	QDIV0_USER_API_KEY_ENV,
	readQdiv0StoredCredential,
	storedPersonalApiKey,
	type StoredCredentialReader,
} from "./provider.ts";
import { creditsRestored, type ResetCoordination } from "./reset-coordination.ts";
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
/** How often a waiting session checks the local redeem signal (one file stat). */
export const RESET_WAIT_SIGNAL_POLL_MS = 1_000;
/** First balance re-read while waiting; the interval doubles up to the maximum. */
export const RESET_WAIT_BALANCE_POLL_MS = 30_000;
export const RESET_WAIT_MAX_BALANCE_POLL_MS = 5 * 60_000;
/** A redeem signal whose balance check failed is checked again after this long. */
export const RESET_WAIT_SIGNAL_RETRY_MS = 5_000;
export const CREDITS_RESTORED_TEXT =
	"AI credits were restored in another session (or a new period started); continuing.";
export const RESTORED_RESUME_MESSAGE =
	"qdiv0 AI credits are available again (restored in another session or by a new period), so no reset was used here. Continuing the interrupted task.";
export const ALREADY_RESTORED_TEXT =
	"AI credits were already restored in another session, so no reset was used. Continuing.";
export const WAITING_TEXT =
	"No reset was used here. This session continues on its own when AI credits come back (a reset in any Pi session or a new period). Send a message to stop waiting.";
export const LOCK_BUSY_TEXT =
	"Another Pi session is redeeming a banked reset right now, so none was used here. This session continues on its own when AI credits come back.";
export const WAITING_STATUS_KEY = "qdiv0-credits";
export const WAITING_STATUS_TEXT = "qdiv0: waiting for AI credits";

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
	/** Machine-wide redeem signal and lock shared by every Pi session; none means this session only. */
	coordination?: ResetCoordination;
	waitSignalPollMs?: number;
	waitBalancePollMs?: number;
	waitMaxBalancePollMs?: number;
	/** After a balance check on a redeem signal fails, how long before it is tried again. */
	waitSignalRetryMs?: number;
	/** Automatic resets: where `autoReset` is read and saved. The lock and signal come from `coordination`. */
	autoReset?: {
		store?: AutoResetStore;
	};
}

export interface ResetOfferContext extends ConfirmContext, Qdiv0KeyContext {
	hasUI?: boolean;
	model?: { provider?: string; id?: string };
	ui: ConfirmContext["ui"] & {
		select?(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
		input?(title: string, placeholder?: string): Promise<string | undefined>;
		notify?(message: string, type?: "info" | "warning" | "error"): void;
		setStatus?(key: string, text: string | undefined): void;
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
const APPENDED_RENEWAL_PATTERN = /\nAI credits renew on [^\n]*\.$/;

/** The gateway message without any reset line this module appended to it. */
function baseErrorMessage(message: string): string {
	if (message.endsWith(`\n${ZERO_SPENT_LINE}`)) {
		return message.slice(0, message.length - ZERO_SPENT_LINE.length - 1);
	}
	return message.replace(APPENDED_HINT_PATTERN, "").replace(APPENDED_RENEWAL_PATTERN, "");
}

function alreadyRewritten(message: string): boolean {
	return (
		message.includes(INSUFFICIENT_CREDITS_HINT_FOOTER) ||
		message.endsWith(ZERO_SPENT_LINE) ||
		APPENDED_RENEWAL_PATTERN.test(message)
	);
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
 * Best-effort balance and reset read that always settles within the timeout, credential
 * read included. Returns undefined when there is no personal uk_ key or the read fails
 * or times out.
 */
export async function lookupSubscriptions(
	options: ResetOfferOptions = {},
): Promise<SubscriptionsSummary | undefined> {
	const timeoutMs = options.lookupTimeoutMs ?? RESET_LOOKUP_TIMEOUT_MS;
	const controller = new AbortController();
	const abortTimer = setTimeout(() => controller.abort(), timeoutMs);
	let raceTimer: ReturnType<typeof setTimeout> | undefined;
	const read = async (): Promise<SubscriptionsSummary | undefined> => {
		const apiKey = await resolveLookupKey(options.readStoredCredential);
		if (!apiKey) return undefined;
		return fetchSubscriptions({
			apiKey,
			fetch: options.fetchImpl,
			accountId: options.accountId?.(),
			signal: controller.signal,
			timeoutMs,
		});
	};
	try {
		const result = await Promise.race([
			read(),
			new Promise<undefined>((resolve) => {
				raceTimer = setTimeout(() => resolve(undefined), timeoutMs);
			}),
		]);
		return result ?? undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(abortTimer);
		if (raceTimer) clearTimeout(raceTimer);
	}
}

/** Like lookupSubscriptions, but undefined when zero resets are active. */
export async function lookupActiveResets(
	options: ResetOfferOptions = {},
): Promise<SubscriptionsSummary | undefined> {
	const result = await lookupSubscriptions(options);
	if (!result) return undefined;
	return activeResets(result, (options.now ?? Date.now)()).length > 0 ? result : undefined;
}

/** One shared, short-lived balance read keyed to the failed request text; resets may be zero. */
async function cachedResetLookup(
	state: ResetOfferState | undefined,
	message: string,
	options: ResetOfferOptions,
): Promise<SubscriptionsSummary | undefined> {
	if (!state) return lookupSubscriptions(options);
	const nowMs = (options.now ?? Date.now)();
	const ttl = options.lookupCacheTtlMs ?? RESET_LOOKUP_CACHE_TTL_MS;
	const key = baseErrorMessage(message);
	const hit = state.cache.get(key);
	if (hit && nowMs - hit.at < ttl) return hit.summary;
	for (const [existingKey, entry] of state.cache) {
		if (nowMs - entry.at >= ttl) state.cache.delete(existingKey);
	}
	const summary = lookupSubscriptions(options);
	state.cache.set(key, { at: nowMs, summary });
	return summary;
}

/**
 * Rewrites a 402 insufficient-AI-credits error message.
 *
 * With an interactive modal expected, the gateway message stays unchanged; with no UI
 * one short sentence is appended. Zero active resets with a period end append the renewal
 * date; a failed lookup or a non-matching message leaves the message unchanged.
 */
export async function errorMessageWithResetHint(
	message: string,
	options: ResetOfferOptions = {},
): Promise<string> {
	if (!isInsufficientCreditsFailure({ message })) return message;
	if (alreadyRewritten(message)) return message;
	const summary = await cachedResetLookup(options.state, message, options);
	const now = options.now ?? Date.now;
	if (!summary) return message;
	if (activeResets(summary, now()).length === 0) {
		const renewal = formatLocalDateTime(summary.periodEnd);
		return renewal ? `${message}\nAI credits renew on ${renewal}.` : message;
	}
	if (creditsConsumed(summary) === 0) return `${message}\n${ZERO_SPENT_LINE}`;
	if (options.state?.interactive === true) return message;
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


/** One account shortage: the balance read when the request failed and what it needed. */
interface Shortage {
	snapshot?: SubscriptionsSummary;
	failedAt: number;
	required?: number;
}

interface Waiter {
	stop(): void;
}

let runningWaiters = 0;

/** Sessions in this process currently waiting for AI credits (each holds one poll timer). */
export function activeResetWaiters(): number {
	return runningWaiters;
}

/**
 * Mirrors pi-zai-reset's hook pattern: after_provider_response records a 402 status,
 * agent_end reads the failed assistant message text, turn_start clears per-turn state,
 * and agent_settled handles the shortage once Pi is idle.
 *
 * A banked reset restores credits for the whole account, so a session that ran out
 * never stays paused on its own: it re-reads the balance first and resumes when the
 * credits are already back; otherwise it waits (modal answered or not, with or without
 * a UI) and resumes by itself as soon as a reset lands in any Pi session or a new
 * period starts. Only a new turn (the user typing) or a session shutdown ends the wait.
 */
export function registerResetOffer(pi: ResetOfferHost, options: ResetOfferOptions = {}): void {
	if (typeof pi.on !== "function") return;
	const now = options.now ?? Date.now;
	const state = options.state ?? createResetOfferState();
	const coordination = options.coordination;
	const signalPollMs = options.waitSignalPollMs ?? RESET_WAIT_SIGNAL_POLL_MS;
	const firstBalancePollMs = options.waitBalancePollMs ?? RESET_WAIT_BALANCE_POLL_MS;
	const maxBalancePollMs = options.waitMaxBalancePollMs ?? RESET_WAIT_MAX_BALANCE_POLL_MS;
	const signalRetryMs = options.waitSignalRetryMs ?? RESET_WAIT_SIGNAL_RETRY_MS;
	let pending = false;
	let pendingError = "";
	let saw402 = false;
	let declined = false;
	let declinedAt = 0;
	let cooldownUntil = 0;
	let suppressUntil = 0;
	let restoredResumeAt = Number.NEGATIVE_INFINITY;
	let prompting = false;
	let waiter: Waiter | undefined;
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

	function notify(ctx: ResetOfferContext, text: string, level: "info" | "warning" | "error"): void {
		try {
			ctx.ui?.notify?.(text, level);
		} catch {
			// A notification is never worth failing the resume for.
		}
	}

	function setWaitingStatus(ctx: ResetOfferContext, text: string | undefined): void {
		try {
			ctx.ui?.setStatus?.(WAITING_STATUS_KEY, text);
		} catch {
			// The footer status is informational only.
		}
	}

	/** Right after a resume on restored credits, only hard balance evidence counts, so a 402 cannot loop. */
	function strictNow(): boolean {
		return now() - restoredResumeAt < RESET_SUPPRESSION_MS;
	}

	function restored(shortage: Shortage, fresh: SubscriptionsSummary, strict = strictNow()): boolean {
		return creditsRestored(shortage.snapshot, fresh, {
			required: shortage.required,
			signalAt: coordination?.lastRedeemAt(),
			failedAt: shortage.failedAt,
			strict,
		});
	}

	/**
	 * After credits come back, a cached read from before would make the next failure look
	 * restored again, so the next failure always reads its own balance.
	 */
	function forgetBalance(): void {
		state.cache.clear();
	}

	function resumeRestored(ctx: ResetOfferContext): void {
		forgetBalance();
		restoredResumeAt = now();
		notify(ctx, CREDITS_RESTORED_TEXT, "info");
		pi.sendMessage?.(
			{ customType: RESET_MESSAGE_TYPE, content: RESTORED_RESUME_MESSAGE, display: true },
			{ triggerTurn: true },
		);
	}

	function stopWaiting(): void {
		waiter?.stop();
		waiter = undefined;
	}

	/**
	 * Waits for credits to come back to the account: a cheap check of the local redeem
	 * signal every second, plus a balance re-read that starts at 30 s and backs off to
	 * 5 min for credits restored elsewhere (the QDivZero console, another machine, a new
	 * period). Timers never keep a print-mode process alive.
	 */
	function startWaiting(ctx: ResetOfferContext, shortage: Shortage, onRestored: () => void): Waiter {
		stopWaiting();
		let stopped = false;
		let checking = false;
		let lastSignal = coordination?.lastRedeemAt();
		// A signal stays pending until a balance check actually completes for it.
		let signalPending = false;
		let signalRetryAt = 0;
		let balancePollMs = firstBalancePollMs;
		let nextBalanceAt = Date.now() + balancePollMs;
		const timer = setInterval(() => {
			if (stopped || checking) return;
			const signal = coordination?.lastRedeemAt();
			if (signal !== undefined && signal !== lastSignal) {
				lastSignal = signal;
				signalPending = true;
				signalRetryAt = 0;
			}
			const signalled = signalPending && Date.now() >= signalRetryAt;
			const due = Date.now() >= nextBalanceAt;
			if (!signalled && !due) return;
			if (due) {
				balancePollMs = Math.min(balancePollMs * 2, maxBalancePollMs);
				nextBalanceAt = Date.now() + balancePollMs;
			}
			checking = true;
			// lookupSubscriptions always settles within its timeout, so the loop never stalls.
			void lookupSubscriptions(options)
				.then((fresh) => {
					if (!fresh) {
						signalRetryAt = Date.now() + signalRetryMs;
						return;
					}
					signalPending = false;
					if (stopped || !restored(shortage, fresh)) return;
					handle.stop();
					onRestored();
				})
				.catch(() => undefined)
				.finally(() => {
					checking = false;
				});
		}, signalPollMs);
		timer.unref?.();
		runningWaiters += 1;
		const handle: Waiter = {
			stop() {
				if (stopped) return;
				stopped = true;
				runningWaiters -= 1;
				clearInterval(timer);
				setWaitingStatus(ctx, undefined);
				if (waiter === handle) waiter = undefined;
			},
		};
		waiter = handle;
		setWaitingStatus(ctx, WAITING_STATUS_TEXT);
		return handle;
	}

	/** The modal's "Always reset automatically": ask for the reserve, save it, then reset now. */
	async function turnOnAndReset(
		ctx: ResetOfferContext,
		errorText: string,
		shortage: Shortage,
		shown: SubscriptionsSummary,
	): Promise<void> {
		const waiting = waiter;
		const count = activeResets(shown, now()).reduce((sum, reset) => sum + reset.remaining, 0);
		const keepResets = await pickReserve(ctx, count);
		if (keepResets === undefined) {
			decline();
			notify(ctx, `Automatic resets stay off. ${WAITING_TEXT}`, "info");
			return;
		}
		try {
			autoStore.save({ enabled: true, keepResets });
		} catch (error) {
			notify(ctx, error instanceof Error ? error.message : String(error), "warning");
			return;
		}
		notify(ctx, enabledText(keepResets, count), "info");
		// Credits came back (and the task resumed) while the reserve question was open.
		if (!waiting || waiter !== waiting) return;
		stopWaiting();
		const outcome = await autoReset(ctx, errorText, shortage, autoStore.read().config);
		if (outcome !== "resumed") startWaiting(ctx, shortage, () => resumeRestored(ctx));
	}

	/** The modal's "Use 1 reset": one redeem at a time machine-wide, skipped when credits already rose. */
	async function redeemFromOffer(
		ctx: ResetOfferContext,
		shown: SubscriptionsSummary,
		shortage: Shortage,
	): Promise<void> {
		const run = () =>
			qdiv0UseResetResult("", ctx, {
				...options,
				readStoredCredential: options.readStoredCredential ?? noStoredCredential,
				source: "offer",
				guard: (fresh) =>
					creditsRestored(shown, fresh, { required: shortage.required, strict: true })
						? { action: "skip", text: ALREADY_RESTORED_TEXT }
						: undefined,
			});
		const locked = coordination ? await coordination.withLock(run) : { acquired: true as const, value: await run() };
		if (!locked.acquired) {
			notify(ctx, LOCK_BUSY_TEXT, "warning");
			startWaiting(ctx, shortage, () => resumeRestored(ctx));
			return;
		}
		const result = locked.value;
		if (result.outcome === "confirmed" || result.outcome === "skipped") forgetBalance();
		if (result.outcome === "skipped") {
			restoredResumeAt = now();
			notify(ctx, result.text, "info");
			pi.sendMessage?.(
				{ customType: RESET_MESSAGE_TYPE, content: RESTORED_RESUME_MESSAGE, display: true },
				{ triggerTurn: true },
			);
			return;
		}
		notify(ctx, result.text, result.level);
		if (result.outcome === "confirmed") {
			suppressUntil = now() + RESET_SUPPRESSION_MS;
			pi.sendMessage?.(
				{ customType: RESET_MESSAGE_TYPE, content: RESET_RESUME_MESSAGE, display: true },
				{ triggerTurn: true },
			);
			return;
		}
		// Failed, refused or unknown: credits may still come back from elsewhere (or from
		// this very redeem, when its outcome was unknown), so keep waiting.
		startWaiting(ctx, shortage, () => resumeRestored(ctx));
	}

	/**
	 * The automatic reset, under the same machine-wide lock and pre-redeem balance check
	 * as the modal. "resumed": the task continues; "fallback": nothing was spent, so the
	 * modal or hint may follow; "wait": the redeem outcome is unknown, so no manual reset
	 * is offered right away and the session waits for the balance to show it.
	 */
	async function autoReset(
		ctx: ResetOfferContext,
		errorText: string,
		shortage: Shortage,
		config: AutoResetConfig,
	): Promise<"resumed" | "fallback" | "wait"> {
		try {
			const result = await runAutoReset({
				ctx,
				config,
				state: autoState,
				snapshot: shortage.snapshot,
				errorText,
				options: { ...options, readStoredCredential: options.readStoredCredential ?? noStoredCredential },
				coordination,
			});
			notify(ctx, result.text, result.level);
			if (result.ambiguous) {
				suppressUntil = now() + RESET_SUPPRESSION_MS;
				return "wait";
			}
			if (!result.resumeMessage) return "fallback";
			forgetBalance();
			if (result.outcome === "skipped") restoredResumeAt = now();
			pi.sendMessage?.(
				{ customType: RESET_MESSAGE_TYPE, content: result.resumeMessage, display: true },
				{ triggerTurn: true },
			);
			return "resumed";
		} catch {
			notify(ctx, "Could not run the automatic qdiv0 reset.", "warning");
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
		prompting = true;
		try {
			const shortage: Shortage = {
				snapshot: await cachedResetLookup(state, errorText, options),
				failedAt: now(),
				required: requiredCreditsFromError(errorText),
			};
			const fresh = await lookupSubscriptions(options);
			if (fresh && restored(shortage, fresh)) {
				resumeRestored(ctx);
				return;
			}
			const baseline = fresh ?? shortage.snapshot;
			// Without a balance read (no personal uk_ key) there is nothing to redeem or watch.
			if (!baseline) return;
			shortage.snapshot ??= baseline;

			const auto = autoStore.read().config;
			if (auto.enabled) {
				// A blocked or failed automatic reset says why, then falls back to the modal or
				// hint and the wait.
				const outcome = await autoReset(ctx, errorText, shortage, auto);
				if (outcome === "resumed") return;
				if (outcome === "wait") {
					startWaiting(ctx, shortage, () => resumeRestored(ctx));
					return;
				}
			}
			// With no resets left there is nothing to redeem, watch or offer.
			if (activeResets(baseline, now()).length === 0) return;
			// With nothing spent this period a reset cannot help and nothing can come back.
			if (creditsConsumed(baseline) === 0) return;

			const modal = new AbortController();
			let modalOpen = false;
			let restoredWhileOpen = false;
			startWaiting(ctx, shortage, () => {
				if (modalOpen) {
					restoredWhileOpen = true;
					modal.abort();
				} else {
					resumeRestored(ctx);
				}
			});

			// Right after a confirmed reset here, a slow refresh must not re-prompt; the wait still runs.
			const canAsk =
				ctx.hasUI === true &&
				typeof ctx.ui?.select === "function" &&
				!declined &&
				now() >= cooldownUntil &&
				now() >= suppressUntil;
			const title = canAsk ? buildResetOfferModal(baseline, now()) : undefined;
			if (!title) {
				if (ctx.hasUI === true) notify(ctx, WAITING_TEXT, "info");
				return;
			}
			let choice: string | undefined;
			modalOpen = true;
			try {
				const choices = auto.enabled
					? [USE_RESET_OPTION, NOT_NOW_OPTION]
					: [USE_RESET_OPTION, ALWAYS_AUTO_OPTION, NOT_NOW_OPTION];
				choice = await ctx.ui.select!(title, choices, { signal: modal.signal });
			} catch {
				choice = undefined;
			} finally {
				modalOpen = false;
			}
			if (restoredWhileOpen) {
				resumeRestored(ctx);
				return;
			}
			if (choice === ALWAYS_AUTO_OPTION) {
				await turnOnAndReset(ctx, errorText, shortage, baseline);
				return;
			}
			if (choice !== USE_RESET_OPTION) {
				// "Not now" means "do not spend a reset from here", never "stop working".
				decline();
				notify(ctx, WAITING_TEXT, "info");
				return;
			}
			stopWaiting();
			await redeemFromOffer(ctx, baseline, shortage);
		} catch {
			notify(ctx, "Could not offer a qdiv0 banked reset.", "warning");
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
		// Any new turn (the user typed, or a resume) ends the wait.
		stopWaiting();
		pending = false;
		pendingError = "";
		saw402 = false;
		if (declined && now() - declinedAt >= RESET_OFFER_COOLDOWN_MS) declined = false;
	});
	pi.on("session_shutdown", () => {
		stopWaiting();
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
