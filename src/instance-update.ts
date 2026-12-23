import { QDIV0_BASE_URL } from "./catalog.ts";
import { confirmAction, type ConfirmContext } from "./confirm.ts";
import {
	Qdiv0HttpError,
	errorText,
	MISSING_KEY_MESSAGE,
	pathSegment,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import type { StoredCredentialReader } from "./provider.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_COMPATIBLE_GPUS = 5;
const GGUF_MODEL_PATH_REQUIRED = "GGUF model_path required";
const GGUF_HINT = "This is a GGUF repo: add --gguf-file <file>.";

export interface InstanceUpdateOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** The active account, sent as X-Account-Id when it returns a value. */
	accountId?: () => string | undefined;
}

/** What a command notifies and a tool returns as its text. */
export interface InstanceUpdateResult {
	text: string;
	level: "info" | "warning" | "error";
}

export interface UpdateSource {
	source?: "command" | "tool";
	confirmed?: boolean;
}

export type InstanceUpdateContext = Qdiv0KeyContext & ConfirmContext;

type Fields = Record<string, unknown>;

interface Parsed {
	id?: string;
	fields: Fields;
	error?: string;
}

interface FlagSpec {
	field: string;
	kind: "boolean" | "integer" | "price" | "string" | "gpu";
	preview: boolean;
}

const FLAGS: Record<string, FlagSpec> = {
	"--serverless": { field: "serverless_enabled", kind: "boolean", preview: false },
	"--idle-timeout": { field: "idle_timeout_seconds", kind: "integer", preview: false },
	"--max-price": { field: "smart_max_price_per_hour_eur", kind: "price", preview: true },
	"--region": { field: "smart_region", kind: "string", preview: true },
	"--spot": { field: "smart_allow_spot", kind: "boolean", preview: true },
	"--name": { field: "name", kind: "string", preview: false },
	"--serving-name": { field: "serving_name", kind: "string", preview: false },
	"--gguf-file": { field: "gguf_model_path", kind: "string", preview: true },
	"--gpu": { field: "gpu_preferences", kind: "gpu", preview: false },
};

const UPDATE_USAGE =
	"Usage: /qdiv0:update <id> [--serverless true|false] [--idle-timeout <seconds>] [--max-price <eur/h>] [--region <region>] [--spot true|false] [--gguf-file <file>] [--name <name>] [--serving-name <name>] [--gpu <gpu-id>[:count]]...";
const PREVIEW_USAGE =
	"Usage: /qdiv0:preview <id> [--max-price <eur/h>] [--region <region>] [--spot true|false] [--gguf-file <file>]";

function parseGpu(value: string): { public_gpu_id: string; count: number } | undefined {
	const separator = value.lastIndexOf(":");
	if (separator < 0) return value.length > 0 ? { public_gpu_id: value, count: 1 } : undefined;
	const id = value.slice(0, separator);
	const count = Number(value.slice(separator + 1));
	if (id.length === 0 || !Number.isInteger(count) || count < 1) return undefined;
	return { public_gpu_id: id, count };
}

function parseArgs(args: string, previewOnly: boolean): Parsed {
	const tokens = args.split(/\s+/).filter((token) => token.length > 0);
	const parsed: Parsed = { fields: {} };

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (!token.startsWith("--")) {
			if (parsed.id !== undefined) return { ...parsed, error: `Unexpected argument: ${token}` };
			parsed.id = token;
			continue;
		}
		const spec = FLAGS[token];
		if (!spec || (previewOnly && !spec.preview)) return { ...parsed, error: `Unknown option: ${token}` };
		const value = tokens[index + 1];
		if (value === undefined || value.startsWith("--")) return { ...parsed, error: `Missing value for ${token}` };
		index += 1;

		if (spec.kind === "boolean") {
			if (value !== "true" && value !== "false") {
				return { ...parsed, error: `${token} expects true or false, got: ${value}` };
			}
			parsed.fields[spec.field] = value === "true";
		} else if (spec.kind === "integer") {
			const number = Number(value);
			if (!Number.isInteger(number) || number < 0) {
				return { ...parsed, error: `${token} expects a whole number of seconds, got: ${value}` };
			}
			parsed.fields[spec.field] = number;
		} else if (spec.kind === "price") {
			const number = Number(value);
			if (!Number.isFinite(number) || number <= 0) {
				return { ...parsed, error: `${token} expects a positive price in EUR per hour, got: ${value}` };
			}
			parsed.fields[spec.field] = number;
		} else if (spec.kind === "gpu") {
			const gpu = parseGpu(value);
			if (!gpu) return { ...parsed, error: `${token} expects <gpu-id>[:count], got: ${value}` };
			const list = (parsed.fields[spec.field] as unknown[] | undefined) ?? [];
			list.push(gpu);
			parsed.fields[spec.field] = list;
		} else {
			parsed.fields[spec.field] = value;
		}
	}
	return parsed;
}

function eur(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(4)} €/h` : "-";
}

function describeChange(field: string, value: unknown): string {
	if (field === "gpu_preferences") {
		const list = (value as Array<{ public_gpu_id: string; count: number }>)
			.map((gpu) => `${gpu.public_gpu_id} x${gpu.count}`)
			.join(", ");
		return `- ${field}: ${list}`;
	}
	if (field === "smart_max_price_per_hour_eur") return `- ${field}: ${eur(value)}`;
	return `- ${field}: ${String(value)}`;
}

function notFound(id: string): InstanceUpdateResult {
	return { text: `Deployment not found: ${id}`, level: "error" };
}

function failure(error: unknown, id: string, label: string): InstanceUpdateResult {
	if (error instanceof Qdiv0HttpError && error.status === 404) return notFound(id);
	if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
		return { text: personalKeyMessage("deployments", error.status), level: "error" };
	}
	const detail = errorText(error);
	const hint =
		error instanceof Qdiv0HttpError &&
		error.status === 400 &&
		detail.includes(GGUF_MODEL_PATH_REQUIRED);
	return { text: `Could not ${label}: ${detail}${hint ? `\n${GGUF_HINT}` : ""}`, level: "error" };
}

export interface InstancePatchOptions {
	apiKey: string;
	accountId?: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
}

/** The update request `/qdiv0:update` sends, shared with the create follow-up. No confirmation. */
export async function patchInstance(
	id: string,
	fields: Record<string, unknown>,
	patch: InstancePatchOptions,
): Promise<void> {
	await qdiv0Request({
		apiKey: patch.apiKey,
		method: "PATCH",
		path: `/instances/${pathSegment(id)}`,
		body: fields,
		accountId: patch.accountId,
		fetch: patch.fetch,
		signal: patch.signal,
		timeoutMs: REQUEST_TIMEOUT_MS,
		baseUrl: QDIV0_BASE_URL,
		noun: "deployment",
	});
}

/** The text `/qdiv0:update` notifies, shared with the `qdiv0_update` tool. */
export async function qdiv0UpdateResult(
	args: string,
	ctx: InstanceUpdateContext,
	options: InstanceUpdateOptions = {},
	mode: UpdateSource = {},
	signal?: AbortSignal,
): Promise<InstanceUpdateResult> {
	const parsed = parseArgs(args, false);
	if (parsed.error) return { text: parsed.error, level: "warning" };
	if (parsed.id === undefined) return { text: UPDATE_USAGE, level: "warning" };
	const id = parsed.id;
	const entries = Object.entries(parsed.fields);
	if (entries.length === 0) {
		return { text: `Nothing to update for ${id}. ${UPDATE_USAGE}`, level: "warning" };
	}

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	const priceChanging = "smart_max_price_per_hour_eur" in parsed.fields || "gpu_preferences" in parsed.fields;
	const summary = [`Update deployment ${id}:`, ...entries.map(([field, value]) => describeChange(field, value))].join("\n");
	const consequence = priceChanging
		? "Changing the GPU or the price limit may change the hourly bill; instances are billed per second while active. The current price is not re-checked here."
		: "Some settings (such as serverless or idle timeout) affect when the instance runs and is billed per second.";
	const outcome = await confirmAction(ctx, {
		title: "Update qdiv0 deployment",
		summary,
		consequence,
		signal,
		source: mode.source ?? "command",
		confirmed: mode.confirmed,
	});
	if (!outcome.ok) return { text: outcome.text, level: outcome.level };

	try {
		await patchInstance(id, parsed.fields, {
			apiKey,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			signal,
		});
		return {
			text: `Updated deployment ${id}: ${entries.map(([field]) => field).join(", ")}.`,
			level: "info",
		};
	} catch (error) {
		return failure(error, id, "update the deployment");
	}
}

function gpuLine(gpu: unknown): string {
	const record = (gpu && typeof gpu === "object" ? gpu : {}) as Record<string, unknown>;
	const id = typeof record.public_gpu_id === "string" ? record.public_gpu_id : "-";
	const name = typeof record.display_name === "string" ? record.display_name : "-";
	return `${id} · ${name} · ${eur(record.price_per_hour_eur)}`;
}

/** The text `/qdiv0:preview` notifies, shared with the `qdiv0_preview` tool. Read-like: no confirmation. */
export async function qdiv0PreviewResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: InstanceUpdateOptions = {},
	signal?: AbortSignal,
): Promise<InstanceUpdateResult> {
	const parsed = parseArgs(args, true);
	if (parsed.error) return { text: parsed.error, level: "warning" };
	if (parsed.id === undefined) return { text: PREVIEW_USAGE, level: "warning" };
	const id = parsed.id;

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	try {
		const payload = await qdiv0Request({
			apiKey,
			method: "POST",
			path: `/instances/${pathSegment(id)}/preview`,
			body: parsed.fields,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			signal,
			timeoutMs: REQUEST_TIMEOUT_MS,
			baseUrl: QDIV0_BASE_URL,
			noun: "deployment",
		});
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			return { text: "Could not preview the update: invalid payload", level: "error" };
		}
		const preview = payload as Record<string, unknown>;
		const compatible = Array.isArray(preview.compatible_gpus) ? preview.compatible_gpus : [];
		const warnings = Array.isArray(preview.warnings) ? preview.warnings.length : 0;
		const lines = [
			`Preview for ${id} (dry run, no cost):`,
			`recommended: ${gpuLine(preview.recommended_gpu)}`,
			`current_price=${eur(preview.smart_current_price_per_hour_eur)} · recommended_max_price=${eur(preview.smart_recommended_max_price_per_hour_eur)} · warnings=${warnings}`,
			`compatible_gpus: ${compatible.length}`,
			...compatible.slice(0, MAX_COMPATIBLE_GPUS).map((gpu) => `- ${gpuLine(gpu)}`),
		];
		return { text: lines.join("\n"), level: "info" };
	} catch (error) {
		return failure(error, id, "preview the update");
	}
}

export function registerInstanceUpdateCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: InstanceUpdateContext & { ui: { notify(text: string, level: "info" | "warning" | "error"): void } }) => Promise<void>;
			},
		): void;
	},
	options: InstanceUpdateOptions = {},
): void {
	pi.registerCommand("qdiv0:update", {
		description: "Change settings of a qdiv0 deployment (asks for confirmation)",
		handler: async (args, ctx) => {
			const result = await qdiv0UpdateResult(args, ctx, options, { source: "command" });
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:preview", {
		description: "Dry-run a qdiv0 deployment update: recommended GPU and price (no cost)",
		handler: async (args, ctx) => {
			const result = await qdiv0PreviewResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

interface ToolProperty {
	type: string;
	description: string;
	items?: { type: string };
}

/** Pi validates tool parameters as JSON Schema; typebox is not a dependency of this package. */
interface ToolParameters {
	type: "object";
	properties: Record<string, ToolProperty>;
	required?: readonly string[];
	additionalProperties: false;
}

export interface InstanceUpdateToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: undefined;
	isError?: boolean;
}

export interface InstanceUpdateToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: ToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: InstanceUpdateContext,
	): Promise<InstanceUpdateToolResult>;
}

const PREVIEW_PROPERTIES: Record<string, ToolProperty> = {
	id: { type: "string", description: "Deployment id, as listed by qdiv0_deployments." },
	max_price: { type: "number", description: "Maximum price per hour in EUR (smart scheduling)." },
	region: { type: "string", description: "Preferred region (smart scheduling)." },
	spot: { type: "boolean", description: "Allow spot capacity." },
	gguf_file: {
		type: "string",
		description: "GGUF filename from the repo, for example Model-Q4_K_M.gguf. Required for a GGUF repo.",
	},
};

const PREVIEW_PARAMETERS: ToolParameters = {
	type: "object",
	properties: PREVIEW_PROPERTIES,
	required: ["id"],
	additionalProperties: false,
};

const UPDATE_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {
		...PREVIEW_PROPERTIES,
		serverless: { type: "boolean", description: "Enable or disable serverless (start on demand, stop when idle)." },
		idle_timeout_seconds: { type: "number", description: "Seconds of inactivity before an idle stop." },
		name: { type: "string", description: "New deployment name." },
		serving_name: { type: "string", description: "New serving name." },
		gpu: {
			type: "array",
			items: { type: "string" },
			description: "GPU preferences as <public_gpu_id>[:count], e.g. RTX-PRO-6000:2.",
		},
		confirmed: {
			type: "boolean",
			description: "Set true only after the user agreed in chat. A confirmation dialog is still shown.",
		},
	},
	required: ["id"],
	additionalProperties: false,
};

function toolText(text: string, isError = false): InstanceUpdateToolResult {
	const result: InstanceUpdateToolResult = { content: [{ type: "text", text }], details: undefined };
	if (isError) result.isError = true;
	return result;
}

function toolArgs(params: Record<string, unknown>, includeUpdateFields: boolean): string | InstanceUpdateResult {
	const id = typeof params.id === "string" ? params.id.trim() : "";
	if (id.length === 0 || /\s/.test(id)) return { text: "A single deployment id is required.", level: "warning" };
	const args = [id];
	const add = (flag: string, value: unknown) => {
		if (value === undefined || value === null) return;
		const text = String(value);
		if (/\s/.test(text) || text.length === 0) return;
		args.push(flag, text);
	};
	add("--max-price", params.max_price);
	add("--region", params.region);
	add("--spot", params.spot);
	add("--gguf-file", params.gguf_file);
	if (includeUpdateFields) {
		add("--serverless", params.serverless);
		add("--idle-timeout", params.idle_timeout_seconds);
		add("--name", params.name);
		add("--serving-name", params.serving_name);
		if (Array.isArray(params.gpu)) for (const gpu of params.gpu) add("--gpu", gpu);
	}
	return args.join(" ");
}

export function registerInstanceUpdateTools(
	pi: { registerTool(tool: InstanceUpdateToolDefinition): void },
	options: InstanceUpdateOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_update",
		label: "qdiv0 Update",
		description:
			"Change settings of a qdiv0 GPU deployment (serverless, idle timeout, price limit, region, GPU, GGUF file). May change the hourly bill. Requires confirmed=true after the user agreed, and the user must approve a dialog.",
		parameters: UPDATE_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const args = toolArgs(params, true);
			if (typeof args !== "string") return toolText(args.text, args.level !== "info");
			const result = await qdiv0UpdateResult(
				args,
				ctx,
				options,
				{ source: "tool", confirmed: params.confirmed === true },
				signal,
			);
			return toolText(result.text, result.level !== "info");
		},
	});

	pi.registerTool({
		name: "qdiv0_preview",
		label: "qdiv0 Preview",
		description:
			"Dry-run a qdiv0 deployment update: recommended GPU, price and warnings. Pass gguf_file for a GGUF repo. No cost, nothing is changed.",
		parameters: PREVIEW_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const args = toolArgs(params, false);
			if (typeof args !== "string") return toolText(args.text, args.level !== "info");
			const result = await qdiv0PreviewResult(args, ctx, options, signal);
			return toolText(result.text, result.level !== "info");
		},
	});
}
