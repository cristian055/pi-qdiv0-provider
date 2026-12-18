import { QDIV0_PROVIDER_ID } from "./catalog.ts";
import type { ConfirmContext } from "./confirm.ts";
import {
	INSUFFICIENT_CREDITS_HINT_FOOTER,
	activeResets,
	buildResetOfferModal,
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
import {
	fetchSubscriptions,
	qdiv0UseResetResult,
	type ResetsOptions,
	type SubscriptionsSummary,
} from "./resets.ts";

export const RESET_LOOKUP_TIMEOUT_MS = 3_000;
export const RESET_OFFER_COOLDOWN_MS = 60_000;
/** After a confirmed reset, ignore new signals for two minutes so a slow refresh cannot re-prompt. */
export const RESET_SUPPRESSION_MS = 2 * 60_000;
export const USE_RESET_OPTION = "Use 1 reset";
export const NOT_NOW_OPTION = "Not now";
export const RESET_MESSAGE_TYPE = "qdiv0-banked-reset";
export const RESET_RESUME_MESSAGE =
	"One qdiv0 banked reset was applied. Continuing the interrupted task.";

export interface ResetOfferOptions extends ResetsOptions {
	/** Time bound for the optional reset lookup in the error path (about 3 s max). */
	lookupTimeoutMs?: number;
}

export interface ResetOfferContext extends ConfirmContext, Qdiv0KeyContext {
	hasUI?: boolean;
	model?: { provider?: string; id?: string };
	ui: ConfirmContext["ui"] & {
		select?(title: string, options: string[]): Promise<string | undefined>;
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

/**
 * Appends the fallback reset hint to a 402 insufficient-AI-credits error message.
 * Any other message, or a failed lookup, returns the message unchanged.
 */
export async function errorMessageWithResetHint(
	message: string,
	options: ResetOfferOptions = {},
): Promise<string> {
	if (!isInsufficientCreditsFailure({ message })) return message;
	if (message.includes(INSUFFICIENT_CREDITS_HINT_FOOTER)) return message;
	const summary = await lookupActiveResets(options);
	if (!summary) return message;
	const now = options.now ?? Date.now;
	const hint = insufficientCreditsHint(summary, now(), requiredCreditsFromError(message));
	if (!hint) return message;
	return `${message}\n\n${hint}`;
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
	let pending = false;
	let pendingError = "";
	let saw402 = false;
	let declined = false;
	let declinedAt = 0;
	let cooldownUntil = 0;
	let suppressUntil = 0;
	let prompting = false;

	function observe(ctx: ResetOfferContext, input: { status?: number; message?: string }): void {
		if (!isQdiv0Model(ctx)) return;
		if (!isInsufficientCreditsFailure(input)) return;
		pending = true;
		pendingError = input.message ?? "";
	}

	async function handleSettled(ctx: ResetOfferContext): Promise<void> {
		if (prompting || !pending) return;
		const errorText = pendingError;
		pending = false;
		pendingError = "";
		if (!isQdiv0Model(ctx) || declined || now() < suppressUntil || now() < cooldownUntil) return;
		// The text hint appended to the error message is the fallback without a UI.
		if (ctx.hasUI !== true || typeof ctx.ui?.select !== "function") return;
		prompting = true;
		try {
			const summary = await lookupActiveResets(options);
			if (!summary) return;
			const required = requiredCreditsFromError(errorText);
			const title = buildResetOfferModal(summary, now(), required);
			let choice: string | undefined;
			try {
				choice = await ctx.ui.select(title, [USE_RESET_OPTION, NOT_NOW_OPTION]);
			} catch {
				choice = undefined;
			}
			const notify = typeof ctx.ui.notify === "function" ? ctx.ui.notify.bind(ctx.ui) : () => {};
			if (choice !== USE_RESET_OPTION) {
				declined = true;
				declinedAt = now();
				cooldownUntil = declinedAt + RESET_OFFER_COOLDOWN_MS;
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
		if (!isQdiv0Model(ctx)) return;
		if (event?.status === 402) saw402 = true;
	});
	pi.on("agent_end", (event: { messages?: unknown[] }, ctx) => {
		if (!isQdiv0Model(ctx)) return;
		for (const message of event?.messages ?? []) {
			const errorMessage = readAssistantError(message);
			if (errorMessage) observe(ctx, { status: saw402 ? 402 : undefined, message: errorMessage });
		}
	});
	pi.on("turn_start", () => {
		pending = false;
		pendingError = "";
		saw402 = false;
		if (declined && now() - declinedAt >= RESET_OFFER_COOLDOWN_MS) declined = false;
	});
	pi.on("agent_settled", async (event: { aborted?: boolean }, ctx) => {
		if (event?.aborted) {
			pending = false;
			pendingError = "";
			return;
		}
		await handleSettled(ctx);
	});
}
