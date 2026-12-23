import type { ConfirmContext } from "./confirm.ts";
import type { Qdiv0ListResult } from "./deployments.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { QDIV0_USER_API_KEY_ENV } from "./provider.ts";
import {
	REDEEM_HINT,
	activeResets,
	addResetsToJson,
	fetchSubscriptions,
	hasActiveResets,
	qdiv0UseResetResult,
	resetsLines,
	totalRemaining,
	type ResetsOptions,
	type SubscriptionsSummary,
} from "./resets.ts";
import { creditsConsumed } from "./insufficient-credits.ts";

const BALANCE_PATH = "/billing/balance";
const PUBLIC_PRICING_PATH = "/public/pricing";
const PUBLIC_MODEL_PRICES_PATH = "/public/model-prices";
const JSON_FLAG = "--json";
const MAX_JSON_CHARS = 8000;
const TRUNCATED_SUFFIX = "…(truncated)";
const MAX_ROWS = 15;
const PRICING_USAGE =
	"Usage: /qdiv0:pricing [gpus|models] [--json] · GPU deployment prices in €/hour, not chat prices; for chat model prices use /qdiv0:models";
const PRICING_KINDS = ["gpus", "models"] as const;
const REDACTED = "[redacted]";

export type BillingOptions = ResetsOptions;

export type RegisterBillingCommandsOptions = BillingOptions;

export type BillingCommandContext = Qdiv0KeyContext &
	ConfirmContext & {
		ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
	};

interface BillingToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	outputSchema?: Record<string, unknown>;
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string; enum?: readonly string[] }>;
		required?: readonly string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext & ConfirmContext,
	): Promise<{
		content: Array<{ type: "text"; text: string }>;
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}>;
}

interface ParsedFlags {
	json: boolean;
	positional: string[];
}

function parseFlags(args: string): ParsedFlags {
	const tokens = args.split(/\s+/).filter((token) => token.length > 0);
	return {
		json: tokens.includes(JSON_FLAG),
		positional: tokens.filter((token) => token !== JSON_FLAG),
	};
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asArray(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.map(asRecord) : [];
}

function numeric(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function display(value: unknown): string {
	const number = numeric(value);
	if (number !== undefined) return String(number);
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function formatPrice(value: unknown): string {
	const price = numeric(value);
	return price === undefined ? "-" : `${price.toFixed(4)} €/h`;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Replaces secret-bearing fields so no JSON output carries a credential. */
function redact(value: unknown): JsonValue {
	if (Array.isArray(value)) return value.map(redact);
	if (value !== null && typeof value === "object") {
		const out: { [key: string]: JsonValue } = {};
		for (const [key, inner] of Object.entries(value)) {
			out[key] = key === "plaintext_key" ? REDACTED : redact(inner);
		}
		return out;
	}
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
	return null;
}

function jsonText(payload: unknown): string {
	const text = JSON.stringify(redact(payload ?? null), null, 2) ?? "null";
	return text.length > MAX_JSON_CHARS ? `${text.slice(0, MAX_JSON_CHARS)}${TRUNCATED_SUFFIX}` : text;
}

function failure(noun: string, error: unknown): Qdiv0ListResult {
	if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
		return {
			text: `qdiv0 ${noun} needs a personal uk_ key. Run \`/login qdiv0\` and add it (create one in User settings → API Keys), or set ${QDIV0_USER_API_KEY_ENV}. (HTTP ${error.status})`,
			level: "error",
		};
	}
	return { text: `Could not fetch qdiv0 ${noun}: ${errorText(error)}`, level: "error" };
}

async function subscriptionsFor(
	apiKey: string,
	options: BillingOptions,
): Promise<SubscriptionsSummary | undefined> {
	try {
		return await fetchSubscriptions({
			apiKey,
			fetch: options.fetchImpl,
			accountId: options.accountId?.(),
			timeoutMs: options.timeoutMs,
		});
	} catch {
		// The extra read is optional: a failure keeps the balance output unchanged.
		return undefined;
	}
}

/** The text `/qdiv0:balance` notifies, shared with the `qdiv0_balance` tool. */
export async function qdiv0BalanceResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: BillingOptions = {},
): Promise<Qdiv0ListResult> {
	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	try {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: BALANCE_PATH,
			fetch: options.fetchImpl,
			noun: "balance",
			accountId: options.accountId?.(),
		});
		const summary = await subscriptionsFor(apiKey, options);
		const nowMs = (options.now ?? Date.now)();
		const record = asRecord(payload);
		const availableCredits =
			typeof record.ai_credits === "number" && Number.isFinite(record.ai_credits)
				? record.ai_credits
				: null;
		const remainingCredits =
			typeof record.ai_credits_remaining === "number" &&
			Number.isFinite(record.ai_credits_remaining)
				? record.ai_credits_remaining
				: null;
		// Unknown is not zero: a failed subscriptions read leaves resets and resetsTotal null.
		const active = summary ? activeResets(summary, nowMs) : undefined;
		const structured = {
			balance: typeof record.balance === "number" ? record.balance : null,
			accountId: typeof record.account_id === "string" ? record.account_id : null,
			credits: {
				available: availableCredits,
				remaining: remainingCredits,
				unit: "ai_credits",
				allowance: summary?.allowance ?? null,
				reserved: summary?.reserved ?? null,
				consumed: (summary ? creditsConsumed(summary) : undefined) ?? null,
				periodEnd: summary?.periodEnd ?? null,
			},
			resets: active
				? active.map((reset) => ({ remaining: reset.remaining, expiresAt: reset.expiresAt }))
				: null,
			resetsTotal: active ? totalRemaining(active) : null,
			resetsUnknown: summary === undefined,
		};
		if (parseFlags(args).json) {
			const merged =
				summary && Object.keys(record).length > 0
					? addResetsToJson(record, summary, nowMs)
					: payload;
			return { text: jsonText(merged), level: "info", structured };
		}
		const lines = [
			`qdiv0 balance: ${display(record.balance)} (euro balance) (account ${display(record.account_id)})`,
		];
		if (availableCredits !== null || remainingCredits !== null) {
			const parts: string[] = [];
			if (availableCredits !== null) parts.push(`${display(availableCredits)} available`);
			if (remainingCredits !== null) parts.push(`${display(remainingCredits)} remaining`);
			lines.push(`AI credits (separate from the euro balance): ${parts.join(" · ")}`);
		}
		if (summary) {
			lines.push(...resetsLines(summary, nowMs));
			if (hasActiveResets(summary, nowMs)) lines.push(REDEEM_HINT);
		} else {
			lines.push(
				"Banked resets: unknown (the subscriptions lookup failed; this does not mean zero)",
			);
		}
		return { text: lines.join("\n"), level: "info", structured };
	} catch (error) {
		return failure("balance", error);
	}
}

interface PricingRow {
	sortPrice: number;
	line: string;
}

function gpuRows(payload: Record<string, unknown>): { rows: PricingRow[]; services: string[] } {
	const rows: PricingRow[] = [];
	const services: string[] = [];
	for (const service of asArray(payload.services)) {
		for (const gpu of asArray(service.gpus)) {
			const price = numeric(gpu.price_eur_per_hour);
			rows.push({
				sortPrice: price ?? Number.POSITIVE_INFINITY,
				line: `${display(gpu.display_name)} x${display(gpu.gpu_count)} · ${display(gpu.vram_gb)} GB · ${formatPrice(price)} · ${display(gpu.capacity_tier)} · ${display(gpu.market_type)}`,
			});
		}
		const perGbHour = numeric(service.price_eur_per_gb_hour);
		if (perGbHour !== undefined) {
			services.push(
				`${display(service.name ?? service.id)} · ${perGbHour.toFixed(4)} €/GB·h · ${display(service.status)}`,
			);
		}
	}
	rows.sort((left, right) => left.sortPrice - right.sortPrice);
	return { rows, services };
}

function formatGpuPricing(payload: Record<string, unknown>): string {
	const { rows, services } = gpuRows(payload);
	const shown = rows.slice(0, MAX_ROWS);
	const lines = [
		`qdiv0 pricing: GPUs · showing ${shown.length} of ${rows.length} (cheapest first) · updated ${display(payload.updated_at)}`,
		...shown.map((row) => row.line),
	];
	if (services.length > 0) {
		lines.push("Services:", ...services.slice(0, MAX_ROWS));
	}
	return lines.join("\n");
}

function formatModelPricing(payload: Record<string, unknown>, query: string | undefined): string {
	const models = asArray(payload.models);
	const shown = models.slice(0, MAX_ROWS);
	const scope = query ? ` matching "${query}"` : "";
	const lines = [`qdiv0 pricing: models${scope} · showing ${shown.length} of ${models.length}`];
	for (const model of shown) {
		lines.push(
			`${display(model.display_name)} · ${display(model.repo_id)} · ${formatPrice(model.price_eur_per_hour)} · ${display(model.pricing_status)}`,
		);
	}
	return lines.join("\n");
}

/**
 * The text `/qdiv0:pricing [gpus|models] [--json]` notifies, shared with the `qdiv0_pricing` tool.
 * Public endpoints: no key is read or sent.
 */
export async function qdiv0PricingResult(
	args: string,
	_ctx: Qdiv0KeyContext,
	options: BillingOptions = {},
): Promise<Qdiv0ListResult> {
	const { json, positional } = parseFlags(args);
	const kind = positional[0] ?? "gpus";
	const isKind = (PRICING_KINDS as readonly string[]).includes(kind);
	if (!isKind || (kind === "gpus" && positional.length > 1)) {
		return { text: PRICING_USAGE, level: "warning" };
	}
	const query = kind === "models" && positional.length > 1 ? positional.slice(1).join(" ") : undefined;

	try {
		const payload = asRecord(
			await qdiv0Request({
				apiKey: "",
				auth: false,
				method: "GET",
				path: kind === "gpus" ? PUBLIC_PRICING_PATH : PUBLIC_MODEL_PRICES_PATH,
				query: kind === "models" ? { query } : undefined,
				fetch: options.fetchImpl,
				noun: "pricing",
			}),
		);
		if (json) return { text: jsonText(payload), level: "info" };
		return {
			text: kind === "gpus" ? formatGpuPricing(payload) : formatModelPricing(payload, query),
			level: "info",
		};
	} catch (error) {
		return { text: `Could not fetch qdiv0 pricing: ${errorText(error)}`, level: "error" };
	}
}

export function registerBillingCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: BillingCommandContext) => Promise<void>;
			},
		): void;
	},
	options: RegisterBillingCommandsOptions = {},
): void {
	pi.registerCommand("qdiv0:balance", {
		description:
			"Show your qdiv0 account balance and banked resets (needs a personal uk_ key); `use-reset` redeems one after confirmation",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
			if (tokens[0] === "use-reset") {
				const result = await qdiv0UseResetResult(
					tokens.slice(1).join(" "),
					ctx,
					{ ...options, source: "command" },
				);
				ctx.ui.notify(result.text, result.level);
				return;
			}
			const result = await qdiv0BalanceResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:pricing", {
		description:
			"Show public qdiv0 GPU deployment prices in €/hour (not chat prices; for chat model prices use /qdiv0:models)",
		handler: async (args, ctx) => {
			const result = await qdiv0PricingResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

const BALANCE_PARAMETERS = {
	type: "object",
	properties: {
		json: {
			type: "boolean",
			description: "Return the balance JSON, including banked resets, instead of the text summary.",
		},
	},
	additionalProperties: false,
} as const;

const USE_RESET_PARAMETERS = {
	type: "object",
	properties: {
		confirmed: {
			type: "boolean",
			description: "Set true only after the user agreed in chat. Pi still asks the user to confirm.",
		},
	},
	required: ["confirmed"],
	additionalProperties: false,
} as const;

const PRICING_PARAMETERS = {
	type: "object",
	properties: {
		kind: {
			type: "string",
			description: 'Which catalog to show: "gpus" (default) or "models"; both are GPU deployment prices in €/hour.',
			enum: PRICING_KINDS,
		},
		query: {
			type: "string",
			description: 'Search text for "models" (for example "llama").',
		},
		json: { type: "boolean", description: "Return the raw catalog JSON, capped at 8000 characters." },
	},
	additionalProperties: false,
} as const;

function textResult(text: string, isError = false, structuredContent?: Record<string, unknown>) {
	const result: {
		content: { type: "text"; text: string }[];
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	} = {
		content: [{ type: "text" as const, text }],
		details: undefined,
	};
	if (isError) result.isError = true;
	if (structuredContent !== undefined) result.structuredContent = structuredContent;
	return result;
}

const BALANCE_OUTPUT_SCHEMA = {
	type: "object",
	required: ["balance", "accountId", "credits", "resets", "resetsTotal", "resetsUnknown"],
	properties: {
		balance: {
			type: ["number", "null"],
			description: "Euro balance in EUR (balance in /billing/balance). AI credits are separate and reported in credits.",
		},
		accountId: { type: ["string", "null"] },
		credits: {
			type: "object",
			required: ["available", "remaining", "unit", "allowance", "reserved", "consumed", "periodEnd"],
			description:
				"AI credits, separate from the euro balance. available is spendable now (ai_credits; same meaning as available from /billing/subscriptions/credits). remaining is the period total before reserved credits are deducted (ai_credits_remaining = available + reserved). allowance, reserved, consumed and periodEnd come from /billing/subscriptions. null means unknown: the payload did not report that figure or the lookup failed.",
			properties: {
				available: {
					type: ["number", "null"],
					description: "AI credits available to spend now (ai_credits); null when not reported.",
				},
				remaining: {
					type: ["number", "null"],
					description: "AI credits remaining this period including reserved credits (ai_credits_remaining); null when not reported.",
				},
				unit: { type: "string", description: "Credit unit, normally ai_credits." },
				allowance: { type: ["number", "null"], description: "AI credits granted for this period." },
				reserved: { type: ["number", "null"], description: "AI credits reserved by requests in flight." },
				consumed: { type: ["number", "null"], description: "AI credits spent this period (allowance - available - reserved)." },
				periodEnd: { type: ["string", "null"], description: "When the period ends and AI credits renew." },
			},
		},
		resets: {
			type: ["array", "null"],
			description:
				"Active banked resets. A missing banked_resets field in the subscriptions payload means zero. null means the subscriptions lookup failed (HTTP or network error) or banked_resets was present but malformed: the count is unknown, NOT zero. Check resetsUnknown.",
			items: {
				type: "object",
				required: ["remaining", "expiresAt"],
				properties: { remaining: { type: "number" }, expiresAt: { type: "string" } },
			},
		},
		resetsTotal: {
			type: ["number", "null"],
			description:
				"Total active banked resets. A missing banked_resets field means zero. null means unknown because the subscriptions lookup failed or banked_resets was malformed, NOT zero.",
		},
		resetsUnknown: {
			type: "boolean",
			description:
				"True when the subscriptions lookup failed or banked_resets was malformed, so resets and resetsTotal are null (unknown, not zero). False when the count was read, including when a missing field meant zero resets.",
		},
	},
};

export function registerBillingTools(
	pi: { registerTool(tool: BillingToolDefinition): void },
	options: BillingOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_balance",
		label: "qdiv0 Balance",
		description:
			"Read the qdiv0 account balance and banked resets (read-only). Needs a personal uk_ key; the tool returns the setup message when none is configured.",
		outputSchema: BALANCE_OUTPUT_SCHEMA,
		parameters: BALANCE_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0BalanceResult(params.json === true ? JSON_FLAG : "", ctx, options);
			return textResult(result.text, result.level !== "info", result.structured);
		},
	});

	pi.registerTool({
		name: "qdiv0_use_reset",
		label: "qdiv0 Use Reset",
		description:
			"Redeem one banked qdiv0 reset (irreversible; needs a personal uk_ key). Never call unless the user explicitly asks to redeem a reset, and set confirmed=true only after the user agreed in chat; Pi still asks the user to confirm. Re-reads the fresh state first and refuses when zero resets exist.",
		promptSnippet: "Redeem one banked qdiv0 reset (only when the user explicitly asks)",
		promptGuidelines: [
			"Never call qdiv0_use_reset unless the user explicitly asks to redeem a banked reset.",
			"Set confirmed: true only after the user agreed in chat; Pi still asks the user to confirm the exact action.",
		],
		parameters: USE_RESET_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await qdiv0UseResetResult(
				"",
				ctx,
				{ ...options, source: "tool", confirmed: params.confirmed === true },
				signal,
			);
			return textResult(result.text, result.outcome !== "confirmed");
		},
	});

	pi.registerTool({
		name: "qdiv0_pricing",
		label: "qdiv0 Pricing",
		description:
			"Read the public qdiv0 GPU deployment price catalog in €/hour (read-only; not chat prices). No key needed. Shows at most 15 rows. For chat model prices and costs in AI credits per 1M tokens use qdiv0_models.",
		parameters: PRICING_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const kind = typeof params.kind === "string" ? params.kind : "gpus";
			const query = typeof params.query === "string" ? params.query.trim() : "";
			const parts = [kind, query, params.json === true ? JSON_FLAG : ""].filter(
				(part) => part.length > 0,
			);
			const result = await qdiv0PricingResult(parts.join(" "), ctx, options);
			return textResult(result.text, result.level !== "info");
		},
	});
}
