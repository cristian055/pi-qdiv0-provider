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

export interface Qdiv0ModelsResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0ModelsOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
}

export interface RegisterModelsCommandsOptions extends Qdiv0ModelsOptions {}

export interface Qdiv0ModelsToolParams {
	limit?: number;
	json?: boolean;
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

/** Parses `--limit N` and `--json`; a non-integer limit is returned as an error. */
function parseModelsArgs(
	args: string,
): { limit: number; json: boolean } | { error: { flag: string; value: string } } {
	const tokens = args.split(/\s+/).filter((token) => token.length > 0);
	let limit = DEFAULT_LIMIT;
	let json = false;

	for (let index = 0; index < tokens.length; index += 1) {
		const flag = tokens[index];
		if (flag === JSON_FLAG) {
			json = true;
			continue;
		}
		if (flag !== LIMIT_FLAG) continue;
		const value = tokens[index + 1];
		if (value === undefined) continue;
		const parsed = Number(value);
		if (!Number.isInteger(parsed)) return { error: { flag: LIMIT_FLAG, value } };
		limit = clampLimit(parsed);
		index += 1;
	}

	return { limit, json };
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

	return runModelsRequest("models", async () => {
		const models = modelsList(await requestModelsPayload(ctx, MODELS_PATH, "models", options));
		const shown = models.slice(0, parsed.limit);
		if (parsed.json) {
			return { text: jsonOutput({ total: models.length, models: shown }), level: "info" };
		}
		const lines = [`qdiv0 models: showing ${shown.length} of ${models.length}`];
		for (const model of shown) {
			lines.push(
				`${modelLabel(model)} · ${modelKind(model)} · ${displayNumber(model.downloads)} dl · gguf=${displayGguf(model.has_gguf)}`,
			);
		}
		return { text: lines.join("\n"), level: "info" };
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
		if (parsed.json) {
			const enriched = classified.map(({ endpoint, classification }) => {
				const entry: JsonObject = { ...endpoint, kind: classification.kind };
				if (classification.mediaKind) entry.media_kind = classification.mediaKind;
				if (classification.billingLane) entry.billing_lane = classification.billingLane;
				if (classification.command) entry.command = classification.command;
				if (classification.tool) entry.tool = classification.tool;
				return entry;
			});
			return { text: jsonOutput({ total: endpoints.length, endpoints: enriched }), level: "info" };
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
		return { text: lines.join("\n"), level: "info" };
	});
}

/** Converts the tool parameters into the command's argument string, so both share one parser. */
function modelsArgs(params: Qdiv0ModelsToolParams): string {
	const args: string[] = [];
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
		description: "List the qdiv0 model catalog (use --limit N, --json)",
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
	): Promise<{ content: { type: "text"; text: string }[]; details: undefined }>;
}

function textResult(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: undefined };
}

export function registerModelsTools(
	pi: { registerTool(tool: Qdiv0ModelsToolDefinition): void },
	options: Qdiv0ModelsOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_models",
		label: "qdiv0 Models",
		description:
			"List the qdiv0 model catalog (read-only): model id, pipeline tag or capabilities, downloads and GGUF availability. Use limit (1-50, default 15) or json: true for the raw data.",
		parameters: {
			type: "object",
			properties: {
				limit: { type: "integer", description: "How many models to show, 1 to 50 (default 15)." },
				json: { type: "boolean", description: "Return the models as JSON instead of text lines." },
			},
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0ModelsResult(modelsArgs(params as Qdiv0ModelsToolParams), ctx, options);
			return textResult(result.text);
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
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0ServingResult(servingArgs(params as Qdiv0ServingToolParams), ctx, options);
			return textResult(result.text);
		},
	});
}
