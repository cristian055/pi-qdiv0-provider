import { QDIV0_BASE_URL } from "./catalog.ts";
import type { CreditsContext } from "./credits.ts";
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
const DEFAULT_RANGE = "24h";
const USAGE_RANGES = ["24h", "7d", "30d"] as const;
const MAX_JSON_CHARS = 8000;
const SECONDS_PER_HOUR = 3600;
const JSON_FLAG = "--json";
const RANGE_FLAG = "--range";
const REDACTED = "[redacted]";

const SHOW_FIELDS = [
	"id",
	"name",
	"state",
	"failure_reason",
	"public_gpu_id",
	"gpu_count",
	"capacity_tier",
	"public_price_per_hour_eur",
	"serving_name",
	"serverless_enabled",
	"idle_timeout_seconds",
	"scheduling_mode",
	"smart_region",
	"smart_max_price_per_hour_eur",
	"started_at",
	"stopped_at",
	"last_request_at",
	"huggingface_repo_id",
	"runtime_preset",
	"estimated_required_vram_gb",
	"replica_set_id",
	"created_at",
] as const;

const PRICE_FIELDS: ReadonlySet<string> = new Set([
	"public_price_per_hour_eur",
	"smart_max_price_per_hour_eur",
]);

export interface InstanceReadOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** The active account, sent as X-Account-Id when it returns a value. */
	accountId?: () => string | undefined;
}

export interface RegisterInstanceReadCommandsOptions extends InstanceReadOptions {}

/** What a command notifies and a tool returns as its text. */
export interface InstanceReadResult {
	text: string;
	level: "info" | "warning" | "error";
}

interface ParsedInstanceArgs {
	id?: string;
	json: boolean;
	range: string;
	error?: string;
}

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function formatValue(field: string, value: unknown): string {
	if (value === undefined || value === null || value === "") return "-";
	if (PRICE_FIELDS.has(field) && typeof value === "number" && Number.isFinite(value)) {
		return `${value.toFixed(4)} €/h`;
	}
	return String(value);
}

function parseArgs(args: string, allowRange: boolean): ParsedInstanceArgs {
	const tokens = args.split(/\s+/).filter((token) => token.length > 0);
	const parsed: ParsedInstanceArgs = { json: false, range: DEFAULT_RANGE };

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (token === JSON_FLAG) {
			parsed.json = true;
			continue;
		}
		if (allowRange && token === RANGE_FLAG) {
			const value = tokens[index + 1] ?? "";
			index += 1;
			parsed.range = value;
			continue;
		}
		if (token.startsWith("--")) {
			return { ...parsed, error: `Unknown option: ${token}` };
		}
		if (parsed.id !== undefined) {
			return { ...parsed, error: `Unexpected argument: ${token}` };
		}
		parsed.id = token;
	}

	if (allowRange && !(USAGE_RANGES as readonly string[]).includes(parsed.range)) {
		return { ...parsed, error: `Invalid range: ${parsed.range || "(empty)"}. Use one of: ${USAGE_RANGES.join(", ")}.` };
	}
	return parsed;
}

/** Caps the JSON output and replaces secrets, so no payload can leak a key. */
function jsonText(payload: unknown): string {
	const redacted = JSON.stringify(
		payload,
		(key, value: unknown) => (key === "plaintext_key" ? REDACTED : value),
		2,
	);
	const json = redacted ?? "null";
	return json.length > MAX_JSON_CHARS ? `${json.slice(0, MAX_JSON_CHARS)}…(truncated)` : json;
}

function formatInstance(instance: Record<string, unknown>): string {
	return SHOW_FIELDS.map((field) => `${field}: ${formatValue(field, instance[field])}`).join("\n");
}

function formatUsage(range: string, usage: Record<string, unknown>): string {
	const series = Array.isArray(usage.series) ? usage.series : undefined;
	const summary = (usage.summary ?? {}) as Record<string, unknown>;
	const seconds = typeof summary.month_billable_seconds === "number" ? summary.month_billable_seconds : undefined;
	const hours = seconds === undefined ? "-" : (seconds / SECONDS_PER_HOUR).toFixed(2);
	const cost = typeof summary.month_total_cost_eur === "number" ? summary.month_total_cost_eur.toFixed(4) : "-";
	const daily =
		typeof summary.month_daily_average_cost_eur === "number"
			? summary.month_daily_average_cost_eur.toFixed(4)
			: "-";
	return [
		`range: ${range} · bucket: ${text(usage.bucket_unit)} · series: ${series ? series.length : "-"} points`,
		`month_total_cost_eur: ${cost} €`,
		`month_daily_average_cost_eur: ${daily} €`,
		`month_billable_hours: ${hours}${seconds === undefined ? "" : ` (${seconds} s)`}`,
	].join("\n");
}

function notFound(id: string): InstanceReadResult {
	return { text: `Deployment not found: ${id}`, level: "error" };
}

function missingIdWarning(usage: boolean): InstanceReadResult {
	const usageLine = `/qdiv0:usage <id> [${RANGE_FLAG} ${USAGE_RANGES.join("|")}] [${JSON_FLAG}]`;
	const showLine = `/qdiv0:deployment <id> [${JSON_FLAG}]`;
	return { text: `Usage: ${usage ? usageLine : showLine}`, level: "warning" };
}

/** Runs a GET on one deployment and maps failures to notification text. */
async function readInstance(
	ctx: Qdiv0KeyContext,
	id: string,
	path: string,
	query: Record<string, string> | undefined,
	options: InstanceReadOptions,
	label: string,
	format: (payload: Record<string, unknown>) => string,
): Promise<InstanceReadResult> {
	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	try {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: `/instances/${pathSegment(id)}${path}`,
			query,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			timeoutMs: REQUEST_TIMEOUT_MS,
			baseUrl: QDIV0_BASE_URL,
			noun: "deployment",
		});
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			return { text: `Could not fetch ${label}: invalid payload`, level: "error" };
		}
		return { text: format(payload as Record<string, unknown>), level: "info" };
	} catch (error) {
		if (error instanceof Qdiv0HttpError && error.status === 404) return notFound(id);
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyMessage(label, error.status), level: "error" };
		}
		return { text: `Could not fetch ${label}: ${errorText(error)}`, level: "error" };
	}
}

/** The text `/qdiv0:deployment` notifies, shared with the `qdiv0_deployment` tool. */
export async function qdiv0DeploymentResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: InstanceReadOptions = {},
): Promise<InstanceReadResult> {
	const parsed = parseArgs(args, false);
	if (parsed.error) return { text: parsed.error, level: "warning" };
	if (parsed.id === undefined) return missingIdWarning(false);
	const id = parsed.id;

	return readInstance(ctx, id, "", undefined, options, "deployment details", (instance) =>
		parsed.json ? jsonText(instance) : formatInstance(instance),
	);
}

/** The text `/qdiv0:usage` notifies, shared with the `qdiv0_usage` tool. */
export async function qdiv0UsageResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: InstanceReadOptions = {},
): Promise<InstanceReadResult> {
	const parsed = parseArgs(args, true);
	if (parsed.error) return { text: parsed.error, level: "warning" };
	if (parsed.id === undefined) return missingIdWarning(true);
	const id = parsed.id;
	const range = parsed.range;

	return readInstance(
		ctx,
		id,
		"/usage",
		{ range },
		options,
		"deployment usage",
		(usage) => (parsed.json ? jsonText(usage) : formatUsage(range, usage)),
	);
}

export function registerInstanceReadCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: CreditsContext) => Promise<void>;
			},
		): void;
	},
	options: RegisterInstanceReadCommandsOptions = {},
): void {
	pi.registerCommand("qdiv0:deployment", {
		description: "Show one qdiv0 deployment: state, GPU, price, serving name",
		handler: async (args, ctx) => {
			const result = await qdiv0DeploymentResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:usage", {
		description: "Show cost and billable time for one qdiv0 deployment",
		handler: async (args, ctx) => {
			const result = await qdiv0UsageResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

/** Pi validates tool parameters as JSON Schema; typebox is not a dependency of this package. */
interface ToolParameters {
	type: "object";
	properties: Record<string, { type: string; description: string; enum?: readonly string[] }>;
	required?: readonly string[];
	additionalProperties: false;
}

export interface InstanceReadToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: undefined;
	isError?: boolean;
}

export interface InstanceReadToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: ToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<InstanceReadToolResult>;
}

const ID_PARAMETER = {
	type: "string",
	description: "Deployment id, as listed by qdiv0_deployments.",
};

const DEPLOYMENT_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {
		id: ID_PARAMETER,
		json: { type: "boolean", description: "Return the raw payload as JSON instead of field lines." },
	},
	required: ["id"],
	additionalProperties: false,
};

const USAGE_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {
		id: ID_PARAMETER,
		range: {
			type: "string",
			description: "Usage window: 24h (default), 7d or 30d.",
			enum: USAGE_RANGES,
		},
		json: { type: "boolean", description: "Return the raw payload as JSON instead of a summary." },
	},
	required: ["id"],
	additionalProperties: false,
};

function toolText(text: string, isError = false): InstanceReadToolResult {
	const result: InstanceReadToolResult = { content: [{ type: "text", text }], details: undefined };
	if (isError) result.isError = true;
	return result;
}

/** Tool ids reach the command parser as one token, so an id with whitespace is refused here. */
function toolIdArgs(params: Record<string, unknown>, extra: string[]): string | InstanceReadResult {
	const id = typeof params.id === "string" ? params.id.trim() : "";
	if (id.length === 0 || /\s/.test(id)) {
		return { text: "A single deployment id is required.", level: "warning" };
	}
	const args = [id];
	if (params.json === true) args.push(JSON_FLAG);
	args.push(...extra);
	return args.join(" ");
}

export function registerInstanceReadTools(
	pi: { registerTool(tool: InstanceReadToolDefinition): void },
	options: InstanceReadOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_deployment",
		label: "qdiv0 Deployment",
		description:
			"Show one qdiv0 GPU deployment by id (read-only): state, GPU, price, serving name and timing fields.",
		parameters: DEPLOYMENT_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = toolIdArgs(params, []);
			if (typeof args !== "string") return toolText(args.text, args.level !== "info");
			const result = await qdiv0DeploymentResult(args, ctx, options);
			return toolText(result.text, result.level !== "info");
		},
	});

	pi.registerTool({
		name: "qdiv0_usage",
		label: "qdiv0 Usage",
		description:
			"Show cost and billable time for one qdiv0 GPU deployment over 24h, 7d or 30d (read-only).",
		parameters: USAGE_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const range = typeof params.range === "string" ? params.range : undefined;
			const args = toolIdArgs(params, range === undefined ? [] : [RANGE_FLAG, range]);
			if (typeof args !== "string") return toolText(args.text, args.level !== "info");
			const result = await qdiv0UsageResult(args, ctx, options);
			return toolText(result.text, result.level !== "info");
		},
	});
}
