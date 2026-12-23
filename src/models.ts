import { QDIV0_BASE_URL } from "./catalog.ts";
import {
	errorText,
	MISSING_KEY_MESSAGE,
	personalKeyMessage,
	Qdiv0HttpError,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import {
	billingLaneLabel,
	classifyServingEndpoint,
	nameStatesBillingLane,
} from "./media-catalog.ts";
import { qdiv0ChatPricesResult } from "./model-prices.ts";

const MODELS_PATH = "/models";
const SERVING_PATH = "/serving-endpoints";
const DEFAULT_LIMIT = 15;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
const MAX_JSON_CHARS = 8000;
const TRUNCATED_SUFFIX = "…(truncated)";
const REDACTED = "[redacted]";
const SECRET_KEYS = new Set(["plaintext_key"]);
const LIMIT_FLAG = "--limit";
const JSON_FLAG = "--json";
const CATALOG_FLAG = "--catalog";
const PUBLIC_FLAG = "--public";

export interface Qdiv0ModelsResultText {
	text: string;
	level: "info" | "warning" | "error";
	structured?: Record<string, unknown>;
}

export interface Qdiv0ModelsOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Fixture or override payload for Pi's models-store.json offline fallback. */
	modelsStore?: unknown;
	/** Injectable clock for the live price view fetchedAt timestamp. */
	now?: () => number;
}

export interface RegisterModelsCommandsOptions extends Qdiv0ModelsOptions {}

export interface Qdiv0ModelsToolParams {
	query?: string;
	limit?: number;
	json?: boolean;
	public?: boolean;
	catalog?: boolean;
}

export interface Qdiv0ServingToolParams {
	json?: boolean;
}

interface Qdiv0FixedModel {
	repo_id?: unknown;
	id?: unknown;
	pipeline_tag?: unknown;
	capabilities?: unknown;
	downloads?: unknown;
	has_gguf?: unknown;
	[field: string]: unknown;
}

type JsonObject = Record<string, unknown>;

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function displayNumber(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) ? String(value) : "-";
}

function displayBoolean(value: unknown): string {
	return typeof value === "boolean" ? String(value) : "-";
}

function formatPrice(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) ? value.toFixed(4) : "-";
}

function displayGguf(value: unknown): string {
	if (typeof value !== "boolean") return "-";
	return value ? "yes" : "no";
}

type RedactedValue = string | number | boolean | null | RedactedValue[] | { [key: string]: RedactedValue };

/** Replaces secret fields with a placeholder, recursively, so no JSON output leaks a key. */
function redact(value: unknown): RedactedValue {
	if (Array.isArray(value)) return value.map(redact);
	if (value && typeof value === "object") {
		const out: { [key: string]: RedactedValue } = {};
		for (const [name, child] of Object.entries(value as JsonObject)) {
			out[name] = SECRET_KEYS.has(name) ? REDACTED : redact(child);
		}
		return out;
	}
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
	return null;
}

/** Pretty JSON capped at MAX_JSON_CHARS, with a visible suffix when cut. */
function jsonOutput(payload: unknown): string {
	const json = JSON.stringify(redact(payload), null, 2);
	return json.length > MAX_JSON_CHARS ? `${json.slice(0, MAX_JSON_CHARS)}${TRUNCATED_SUFFIX}` : json;
}

function clampLimit(limit: number): number {
	return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, limit));
}

interface ParsedModelsArgs {
	/** The previous raw `/v1/models` catalog view. */
	catalog: boolean;
	json: boolean;
	/** Undefined means every row for the price view and 15 for the catalog view. */
	limit: number | undefined;
	query: string;
	includePublic: boolean;
}

/**
 * Parses `--limit N`, `--json`, `--catalog`, `--public` and the optional query words.
 * Under `--catalog` unknown tokens are ignored, as the previous parser did, so its output is unchanged.
 */
function parseModelsArgs(
	args: string,
): ParsedModelsArgs | { error: { flag: string; value: string } } {
	const rawTokens = args.split(/\s+/).filter((token) => token.length > 0);
	const catalog = rawTokens.includes(CATALOG_FLAG);
	const tokens = rawTokens.filter((token) => token !== CATALOG_FLAG);
	let limit: number | undefined;
	let json = false;
	let includePublic = false;
	const queryWords: string[] = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const flag = tokens[index];
		if (flag === undefined) continue;
		if (flag === JSON_FLAG) {
			json = true;
			continue;
		}
		if (flag === PUBLIC_FLAG) {
			includePublic = true;
			continue;
		}
		if (flag === LIMIT_FLAG) {
			const value = tokens[index + 1];
			if (value === undefined) continue;
			const parsed = Number(value);
			if (!Number.isInteger(parsed)) return { error: { flag: LIMIT_FLAG, value } };
			limit = clampLimit(parsed);
			index += 1;
			continue;
		}
		if (!catalog) queryWords.push(flag);
	}

	return {
		catalog,
		json,
		limit,
		query: queryWords.join(" "),
		includePublic,
	};
}

function parseServingArgs(args: string): { json: boolean } {
	return { json: args.split(/\s+/).includes(JSON_FLAG) };
}

/** Thrown before any request when no personal key can be resolved. */
class MissingKeyError extends Error {}

async function requestModelsPayload(
	ctx: Qdiv0KeyContext,
	path: string,
	noun: "models" | "serving endpoints",
	options: Qdiv0ModelsOptions,
): Promise<unknown> {
	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) throw new MissingKeyError();
	return qdiv0Request({
		apiKey,
		method: "GET",
		path,
		baseUrl: QDIV0_BASE_URL,
		fetch: options.fetchImpl,
		noun,
		accountId: options.accountId?.(),
	});
}

async function runModelsRequest(
	noun: "models" | "serving endpoints",
	load: () => Promise<Qdiv0ModelsResultText>,
): Promise<Qdiv0ModelsResultText> {
	try {
		return await load();
	} catch (error) {
		if (error instanceof MissingKeyError) return { text: MISSING_KEY_MESSAGE, level: "warning" };
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyMessage(noun, error.status), level: "error" };
		}
		return { text: `Could not fetch qdiv0 ${noun}: ${errorText(error)}`, level: "error" };
	}
}

function modelsList(payload: unknown): Qdiv0FixedModel[] {
	const record = payload && typeof payload === "object" ? (payload as { models?: unknown; data?: unknown }) : undefined;
	const models = Array.isArray(record?.models)
		? record.models
		: Array.isArray(record?.data)
			? record.data
			: undefined;
	if (!Array.isArray(models)) {
		throw new Error("qdiv0 models request returned an invalid payload");
	}
	return models.filter((model): model is Qdiv0FixedModel => !!model && typeof model === "object");
}

function modelLabel(model: Qdiv0FixedModel): string {
	return text(model.repo_id ?? model.id);
}

function modelKind(model: Qdiv0FixedModel): string {
	if (typeof model.pipeline_tag === "string" && model.pipeline_tag.length > 0) return model.pipeline_tag;
	if (Array.isArray(model.capabilities)) {
		const capabilities = model.capabilities.filter((entry): entry is string => typeof entry === "string");
		if (capabilities.length > 0) return capabilities.join(",");
	}
	return "-";
}

/** Flattens every array-valued field of the serving payload, in order. */
function servingList(payload: unknown): JsonObject[] {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("qdiv0 serving endpoints request returned an invalid payload");
	}
	const endpoints: JsonObject[] = [];
	for (const value of Object.values(payload as JsonObject)) {
		if (!Array.isArray(value)) continue;
		for (const endpoint of value) {
			if (endpoint && typeof endpoint === "object") endpoints.push(endpoint as JsonObject);
		}
	}
	return endpoints;
}

/** The text `/qdiv0:models` notifies for `args`, shared with the `qdiv0_models` tool. */
export async function qdiv0ModelsResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0ModelsOptions = {},
): Promise<Qdiv0ModelsResultText> {
	const parsed = parseModelsArgs(args);
	if ("error" in parsed) {
		return { text: `Invalid value for ${parsed.error.flag}: ${parsed.error.value}`, level: "warning" };
	}
	if (parsed.catalog && parsed.includePublic) {
		return {
			text: "--public cannot be combined with --catalog: the raw catalog has no prices",
			level: "warning",
		};
	}

	if (!parsed.catalog) {
		return qdiv0ChatPricesResult(
			{
				json: parsed.json,
				limit: parsed.limit,
				query: parsed.query,
				includePublic: parsed.includePublic,
			},
			ctx,
			options,
		);
	}

	const catalogLimit = parsed.limit ?? DEFAULT_LIMIT;
	return runModelsRequest("models", async () => {
		const models = modelsList(await requestModelsPayload(ctx, MODELS_PATH, "models", options));
		const shown = models.slice(0, catalogLimit);
		const structured = {
			source: "catalog",
			total: models.length,
			truncated: shown.length < models.length,
			models: shown.map((model) => {
				const entry: Record<string, unknown> = { ...model };
				entry.id =
					typeof model.id === "string" && model.id.length > 0 ? model.id : modelLabel(model);
				entry.name = modelLabel(model);
				entry.kind = modelKind(model);
				if (typeof model.downloads === "number") entry.downloads = model.downloads;
				if (typeof model.has_gguf === "boolean") entry.hasGguf = model.has_gguf;
				return entry;
			}),
		};
		if (parsed.json) {
			return { text: jsonOutput({ total: models.length, models: shown }), level: "info", structured };
		}
		const lines = [`qdiv0 models: showing ${shown.length} of ${models.length}`];
		for (const model of shown) {
			lines.push(
				`${modelLabel(model)} · ${modelKind(model)} · ${displayNumber(model.downloads)} dl · gguf=${displayGguf(model.has_gguf)}`,
			);
		}
		return { text: lines.join("\n"), level: "info", structured };
	});
}

/** The text `/qdiv0:serving` notifies for `args`, shared with the `qdiv0_serving` tool. */
export async function qdiv0ServingResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0ModelsOptions = {},
): Promise<Qdiv0ModelsResultText> {
	const parsed = parseServingArgs(args);

	return runModelsRequest("serving endpoints", async () => {
		const endpoints = servingList(await requestModelsPayload(ctx, SERVING_PATH, "serving endpoints", options));
		const classified = endpoints.map((endpoint) => ({
			endpoint,
			classification: classifyServingEndpoint(endpoint),
		}));
		// The enriched endpoint objects are the --json view; structuredContent carries the same
		// fields so every field a script could read from json: true stays reachable.
		const enriched = classified.map(({ endpoint, classification }) => {
			const entry: JsonObject = { ...endpoint, kind: classification.kind };
			if (classification.mediaKind) entry.media_kind = classification.mediaKind;
			if (classification.billingLane) entry.billing_lane = classification.billingLane;
			if (classification.command) entry.command = classification.command;
			if (classification.tool) entry.tool = classification.tool;
			return entry;
		});
		// Keep the earlier camel-case structured aliases alongside the raw --json fields so
		// existing codemode scripts keep working.
		const structuredEndpoints = classified.map(({ endpoint, classification }, index) => {
			const item: JsonObject = { ...enriched[index] };
			if (classification.mediaKind) item.mediaKind = classification.mediaKind;
			if (classification.billingLane) item.billingLane = classification.billingLane;
			if (typeof endpoint.public_input_per_million_eur === "number") {
				item.publicInputPerMillionEur = endpoint.public_input_per_million_eur;
			}
			if (typeof endpoint.public_output_per_million_eur === "number") {
				item.publicOutputPerMillionEur = endpoint.public_output_per_million_eur;
			}
			return item;
		});
		const structured: Record<string, unknown> = { total: endpoints.length, endpoints: structuredEndpoints };
		if (parsed.json) {
			return {
				text: jsonOutput({ total: endpoints.length, endpoints: enriched }),
				level: "info",
				structured,
			};
		}
		const lines = [`qdiv0 serving endpoints: ${endpoints.length}`];
		for (const { endpoint, classification } of classified) {
			const parts = [
				text(endpoint.name),
				text(endpoint.state),
				`enabled=${displayBoolean(endpoint.enabled)}`,
				`in=${formatPrice(endpoint.public_input_per_million_eur)} out=${formatPrice(endpoint.public_output_per_million_eur)} €/M`,
				`kind=${classification.kind}`,
			];
			if (classification.mediaKind) {
				if (classification.billingLane && !nameStatesBillingLane(endpoint.name)) {
					parts.push(`lane=${billingLaneLabel(classification.billingLane)}`);
				}
				if (classification.command && classification.tool) {
					parts.push(`use ${classification.command} (${classification.tool})`);
				}
			}
			lines.push(parts.join(" · "));
		}
		return { text: lines.join("\n"), level: "info", structured };
	});
}

/** Converts the tool parameters into the command's argument string, so both share one parser. */
function modelsArgs(params: Qdiv0ModelsToolParams): string {
	const args: string[] = [];
	if (typeof params.query === "string" && params.query.trim().length > 0) {
		args.push(params.query.trim());
	}
	if (params.public === true) args.push(PUBLIC_FLAG);
	if (params.catalog === true) args.push(CATALOG_FLAG);
	if (params.limit !== undefined && params.limit !== null) {
		args.push(`${LIMIT_FLAG} ${String(params.limit)}`);
	}
	if (params.json === true) args.push(JSON_FLAG);
	return args.join(" ");
}

function servingArgs(params: Qdiv0ServingToolParams): string {
	return params.json === true ? JSON_FLAG : "";
}

export function registerModelsCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (
					args: string,
					ctx: Qdiv0KeyContext & { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
				) => Promise<void>;
			},
		): void;
	},
	options: RegisterModelsCommandsOptions = {},
): void {
	pi.registerCommand("qdiv0:models", {
		description:
			"Show qdiv0 chat model prices in AI credits per 1M tokens, cheapest first (query, --limit N, --json, --public, --catalog)",
		handler: async (args, ctx) => {
			const result = await qdiv0ModelsResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:serving", {
		description: "List your qdiv0 serving endpoints (use --json)",
		handler: async (args, ctx) => {
			const result = await qdiv0ServingResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

interface Qdiv0ModelsToolDefinition {
	name: string;
	label: string;
	description: string;
	outputSchema?: Record<string, unknown>;
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string }>;
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<{
		content: { type: "text"; text: string }[];
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}>;
}

function textResult(value: string, isError = false, structuredContent?: Record<string, unknown>) {
	const result: {
		content: { type: "text"; text: string }[];
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	} = {
		content: [{ type: "text" as const, text: value }],
		details: undefined,
	};
	if (isError) result.isError = true;
	if (structuredContent !== undefined) result.structuredContent = structuredContent;
	return result;
}

const MODEL_ROW_SCHEMA = {
	type: "object",
	required: ["id", "name"],
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		kind: { type: "string" },
		lane: { type: "string" },
		unit: { type: "string" },
		input: { type: ["number", "null"] },
		cachedInput: { type: ["number", "null"] },
		output: { type: ["number", "null"] },
		hidden: { type: "boolean" },
		hiddenInModelPicker: { type: "boolean" },
		repo_id: { type: "string" },
		pipeline_tag: { type: "string" },
		downloads: { type: "number" },
		has_gguf: { type: "boolean" },
		hasGguf: { type: "boolean" },
		object: { type: "string" },
		created: { type: "number" },
		owned_by: { type: "string" },
		context_length: { type: "number" },
		capabilities: { type: "array", items: { type: "string" } },
	},
};

const MODEL_SECTION_SCHEMA = {
	type: "object",
	required: ["source", "total", "truncated", "models"],
	properties: {
		source: { type: "string" },
		unit: { type: "string" },
		fetchedAt: { type: ["string", "null"] },
		total: { type: "number" },
		truncated: { type: "boolean" },
		models: { type: "array", items: MODEL_ROW_SCHEMA },
	},
};

const MODELS_OUTPUT_SCHEMA = {
	type: "object",
	required: ["source", "total", "truncated", "models"],
	properties: {
		source: { type: "string" },
		unit: { type: "string" },
		fetchedAt: { type: ["string", "null"] },
		query: { type: "string" },
		total: { type: "number" },
		truncated: { type: "boolean" },
		models: { type: "array", items: MODEL_ROW_SCHEMA },
		public: MODEL_SECTION_SCHEMA,
	},
};

const SERVING_OUTPUT_SCHEMA = {
	type: "object",
	required: ["total", "endpoints"],
	properties: {
		total: { type: "number" },
		endpoints: {
			type: "array",
			items: {
				type: "object",
				required: ["kind"],
				properties: {
					id: { type: "string" },
					name: { type: "string" },
					display_name: { type: "string" },
					workload_kind: { type: "string" },
					endpoint_type: { type: "string" },
					state: { type: ["string", "null"] },
					enabled: { type: "boolean" },
					public_cached_input_per_million_eur: { type: ["number", "null"] },
					public_region: { type: "string" },
					public_input_per_million_eur: { type: ["number", "null"] },
					public_output_per_million_eur: { type: ["number", "null"] },
					providers: { type: "array" },
					model_ids: { type: "array" },
					supported_protocols: { type: "array" },
					supports_thinking: { type: "boolean" },
					supports_duplex: { type: "boolean" },
					supports_realtime: { type: "boolean" },
					supports_server_vad: { type: "boolean" },
					targets: { type: "array" },
					reasoning_efforts: { type: "array" },
					public_image_price_tiers_eur: { type: "array" },
					public_video_480p_per_second_eur: { type: ["number", "null"] },
					public_video_768p_per_second_eur: { type: ["number", "null"] },
					public_audio_per_hour_eur: { type: ["number", "null"] },
					public_execution_per_second_usd: { type: ["number", "null"] },
					kind: { type: "string" },
					media_kind: { type: "string" },
					billing_lane: { type: "string" },
					command: { type: "string" },
					tool: { type: "string" },
					mediaKind: { type: "string" },
					billingLane: { type: "string" },
					publicInputPerMillionEur: { type: "number" },
					publicOutputPerMillionEur: { type: "number" },
				},
			},
		},
	},
};

export function registerModelsTools(
	pi: { registerTool(tool: Qdiv0ModelsToolDefinition): void },
	options: Qdiv0ModelsOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_models",
		label: "qdiv0 Models",
		description:
			"Show qdiv0 chat model prices and costs (read-only): display name, full id, billing lane, input, cached input and output price per million tokens in AI credits, cheapest first. Covers the chat models usable in Pi (unlimited: are free/included; subscription: cost AI credits) and marks models hidden in /model. Pass query to filter rows by name or id, for example \"deepseek 1214\", public: true for euro-balance public models in their own EUR section, or catalog: true for the raw /v1/models catalog. Uses the account tk_ key and falls back to the saved catalog offline; it is not GPU deployment prices.",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: 'Filter rows by model name or id, for example "deepseek 1214" or "glm".',
				},
				limit: {
					type: "integer",
					description: "Show at most this many rows, 1 to 50 (default: all).",
				},
				public: {
					type: "boolean",
					description: "Add the public euro-balance pay-per-use models in their own EUR section.",
				},
				catalog: {
					type: "boolean",
					description: "Show the previous raw /v1/models catalog instead of prices.",
				},
				json: { type: "boolean", description: "Return the price rows as JSON." },
			},
			additionalProperties: false,
		},
		outputSchema: MODELS_OUTPUT_SCHEMA,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0ModelsResult(modelsArgs(params as Qdiv0ModelsToolParams), ctx, options);
			return textResult(result.text, result.level !== "info", result.structured);
		},
	});

	pi.registerTool({
		name: "qdiv0_serving",
		label: "qdiv0 Serving",
		description:
			"List your qdiv0 serving endpoints (read-only): name, state, enabled flag, public prices per million tokens and kind, classified from API fields or model family as chat, embedding, image, video, audio or other. Media endpoints also show their billing lane when the serving name does not state it, and the command and tool that use them. Use json: true for JSON: every raw endpoint field is kept and kind is added, plus media_kind, billing_lane, command and tool for media endpoints.",
		parameters: {
			type: "object",
			properties: {
				json: { type: "boolean", description: "Return the endpoints as JSON instead of text lines." },
			},
			additionalProperties: false,
		},
		outputSchema: SERVING_OUTPUT_SCHEMA,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0ServingResult(servingArgs(params as Qdiv0ServingToolParams), ctx, options);
			return textResult(result.text, result.level !== "info", result.structured);
		},
	});
}
