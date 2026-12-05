import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "./catalog.ts";
import { QDIV0_API_KEY_ENV, selectQdiv0ApiKey, type AuthResult } from "./provider.ts";

const CREDITS_PATH = "/billing/subscriptions/credits";
const DEFAULT_TIMEOUT_MS = 10_000;

export interface Qdiv0Credits {
	allowance: number;
	unit: string;
	available?: number;
	reserved?: number;
	period_start?: string;
	period_end?: string;
	active?: boolean;
}

export interface CreditsContext {
	modelRegistry: {
		getApiKeyForProvider(provider: string): Promise<string | undefined>;
		/** Absent on older Pi builds. */
		getProviderAuth?(provider: string): Promise<AuthResult | undefined>;
	};
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
}

export interface FetchQdiv0CreditsOptions {
	apiKey: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
}

function formatNumber(value: number): string {
	return Number.isFinite(value) ? value.toFixed(2) : String(value);
}

export function formatCreditsSummary(credits: Qdiv0Credits): string {
	const unit = credits.unit || "ai_credits";
	const lines = [
		typeof credits.available === "number"
			? `qdiv0 AI credits: ${formatNumber(credits.available)} / ${formatNumber(credits.allowance)} ${unit} available`
			: `qdiv0 AI credits: ${formatNumber(credits.allowance)} ${unit} allowance (endpoint did not report available balance)`,
	];
	if (typeof credits.reserved === "number") {
		lines.push(`Reserved: ${formatNumber(credits.reserved)} ${unit}`);
	}
	if (typeof credits.active === "boolean") {
		lines.push(`Status: ${credits.active ? "active" : "inactive"}`);
	}
	if (credits.period_end) {
		lines.push(`Period ends: ${credits.period_end}`);
	}
	return lines.join("\n");
}

export async function fetchQdiv0Credits(
	options: FetchQdiv0CreditsOptions,
): Promise<Qdiv0Credits> {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onOuterAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onOuterAbort, { once: true });

	try {
		const response = await fetchFn(`${baseUrl}${CREDITS_PATH}`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${options.apiKey}`,
				Accept: "application/json",
			},
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`qdiv0 credits request returned HTTP ${response.status}`);
		}
		const payload = (await response.json()) as Partial<Qdiv0Credits>;
		if (!payload || typeof payload.allowance !== "number") {
			throw new Error("qdiv0 credits request returned an invalid payload");
		}
		const credits: Qdiv0Credits = {
			allowance: payload.allowance,
			unit: typeof payload.unit === "string" ? payload.unit : "ai_credits",
		};
		if (typeof payload.available === "number") credits.available = payload.available;
		if (typeof payload.reserved === "number") credits.reserved = payload.reserved;
		if (typeof payload.period_start === "string") credits.period_start = payload.period_start;
		if (typeof payload.period_end === "string") credits.period_end = payload.period_end;
		if (typeof payload.active === "boolean") credits.active = payload.active;
		return credits;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onOuterAbort);
	}
}

export function registerCreditsCommand(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: CreditsContext) => Promise<void>;
			},
		): void;
	},
	options: { fetchImpl?: typeof fetch } = {},
): void {
	pi.registerCommand("qdiv0:credits", {
		description: "Show your qdiv0 AI-credit balance",
		handler: async (_args, ctx) => {
			const stored = await ctx.modelRegistry.getApiKeyForProvider(QDIV0_PROVIDER_ID);
			const selected = selectQdiv0ApiKey({
				credential: stored ? { type: "api_key", key: stored } : undefined,
				envKey: process.env[QDIV0_API_KEY_ENV],
			});
			if (!selected) {
				ctx.ui.notify(
					`No qdiv0 API key configured. Run \`/login qdiv0\` or set ${QDIV0_API_KEY_ENV}.`,
					"warning",
				);
				return;
			}

			try {
				const credits = await fetchQdiv0Credits({
					apiKey: selected.apiKey,
					fetch: options.fetchImpl,
				});
				ctx.ui.notify(formatCreditsSummary(credits), "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Could not fetch qdiv0 credits: ${message}`, "error");
			}
		},
	});
}
