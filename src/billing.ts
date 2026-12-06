import type { Qdiv0ListResult } from "./deployments.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { QDIV0_USER_API_KEY_ENV, type StoredCredentialReader } from "./provider.ts";

const BALANCE_PATH = "/billing/balance";
const PUBLIC_PRICING_PATH = "/public/pricing";
const PUBLIC_MODEL_PRICES_PATH = "/public/model-prices";
const JSON_FLAG = "--json";
const MAX_JSON_CHARS = 8000;
const TRUNCATED_SUFFIX = "…(truncated)";
const MAX_ROWS = 15;
const PRICING_USAGE = "Usage: /qdiv0:pricing [gpus|models] [--json]";
const PRICING_KINDS = ["gpus", "models"] as const;
const REDACTED = "[redacted]";

export interface BillingOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account from the in-memory store; sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
}

export interface RegisterBillingCommandsOptions extends BillingOptions {}

export type BillingCommandContext = Qdiv0KeyContext & {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
};

interface BillingToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string; enum?: readonly string[] }>;
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }>;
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

/** Replaces secret-bearing fields so no JSON output carries a credential. */
function redact(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redact);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) {
			out[key] = key === "plaintext_key" ? REDACTED : redact(inner);
		}
		return out;
	}
	return value;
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
		if (parseFlags(args).json) return { text: jsonText(payload), level: "info" };
		const record = asRecord(payload);
		return {
			text: `qdiv0 balance: ${display(record.balance)} (account ${display(record.account_id)})`,
			level: "info",
		};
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
		description: "Show your qdiv0 account balance (needs a personal uk_ key)",
		handler: async (args, ctx) => {
			const result = await qdiv0BalanceResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:pricing", {
		description: "Show public qdiv0 GPU and model prices",
		handler: async (args, ctx) => {
			const result = await qdiv0PricingResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

const BALANCE_PARAMETERS = {
	type: "object",
	properties: {
		json: { type: "boolean", description: "Return the raw balance JSON instead of one line." },
	},
	additionalProperties: false,
} as const;

const PRICING_PARAMETERS = {
	type: "object",
	properties: {
		kind: {
			type: "string",
			description: 'Which catalog to show: "gpus" (default) or "models".',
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

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

export function registerBillingTools(
	pi: { registerTool(tool: BillingToolDefinition): void },
	options: BillingOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_balance",
		label: "qdiv0 Balance",
		description:
			"Read the qdiv0 account balance (read-only). Needs a personal uk_ key; the tool returns the setup message when none is configured.",
		parameters: BALANCE_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0BalanceResult(params.json === true ? JSON_FLAG : "", ctx, options);
			return textResult(result.text);
		},
	});

	pi.registerTool({
		name: "qdiv0_pricing",
		label: "qdiv0 Pricing",
		description:
			"Read the public qdiv0 GPU or model price catalog (read-only). No key needed. Shows at most 15 rows.",
		parameters: PRICING_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const kind = typeof params.kind === "string" ? params.kind : "gpus";
			const query = typeof params.query === "string" ? params.query.trim() : "";
			const parts = [kind, query, params.json === true ? JSON_FLAG : ""].filter(
				(part) => part.length > 0,
			);
			const result = await qdiv0PricingResult(parts.join(" "), ctx, options);
			return textResult(result.text);
		},
	});
}
