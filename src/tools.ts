import {
	qdiv0DeploymentsResult,
	qdiv0GpusResult,
	type Qdiv0KeyContext,
	type Qdiv0ListOptions,
} from "./deployments.ts";

const DEPLOYMENTS_DESCRIPTION =
	"List your qdiv0 GPU deployments (read-only): one line per deployment with its state, GPU and hourly price. Calls the qdiv0 API every time.";

const GPUS_DESCRIPTION =
	"List the qdiv0 GPU catalog with prices, cheapest first (read-only). The catalog may be served from a cache kept for up to 10 minutes; pass refresh: true to download it again.";

/** Pi validates tool parameters as JSON Schema; typebox is not a dependency of this package. */
export interface Qdiv0ToolProperty {
	type: string;
	description: string;
	items?: { type: string };
	minItems?: number;
	maxItems?: number;
}

interface ToolParameters {
	type: "object";
	properties: Record<string, Qdiv0ToolProperty>;
	additionalProperties: false;
}

const DEPLOYMENTS_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {},
	additionalProperties: false,
};

const GPUS_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {
		tier: {
			type: "string",
			description: 'Keep only offers whose capacity_tier equals this value (for example "secure").',
		},
		minVram: {
			type: "number",
			description: "Keep only offers whose total VRAM (vram_gb * gpu_count) is at least this number of GB.",
		},
		limit: {
			type: "integer",
			description: "Show at most this many offers (default 15, clamped to 1-50).",
		},
		refresh: {
			type: "boolean",
			description: "Ignore the cached catalog and download it again.",
		},
	},
	additionalProperties: false,
};

interface GpusToolParams {
	tier?: unknown;
	minVram?: unknown;
	limit?: unknown;
	refresh?: unknown;
}

export interface Qdiv0ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: undefined;
	/** True when the call did not do what was asked, so codemode scripts reject. */
	isError?: boolean;
}

export interface Qdiv0ToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	executionMode?: "parallel" | "sequential";
	/** Pi tool exposure; see src/tool-exposure.ts. Undefined means Pi's default `direct`. */
	exposure?: "direct" | "deferred";
	/** Pi registers a `direct` tool active unless this is false; deferred tools never start active. */
	defaultActive?: boolean;
	/** Pi codemode namespace grouping for a deferred tool (docs/extensions.md, "Tool Exposure"). */
	namespace?: { name: string; aliases?: string[]; description?: string; instructions?: string };
	parameters: ToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<Qdiv0ToolResult>;
}

/**
 * Tool parameters mean exactly what the matching `/qdiv0:gpus` flags mean, so the tool feeds
 * them to the command's parser instead of restating its rules and messages.
 */
function gpusArgs(params: GpusToolParams): string {
	const args: string[] = [];
	const put = (flag: string, value: unknown) => {
		if (value !== undefined && value !== null) args.push(`${flag} ${String(value)}`);
	};
	put("--tier", params.tier);
	put("--min-vram", params.minVram);
	put("--limit", params.limit);
	if (params.refresh === true) args.push("--refresh");
	return args.join(" ");
}

function textResult(text: string, isError = false): Qdiv0ToolResult {
	const result: Qdiv0ToolResult = { content: [{ type: "text", text }], details: undefined };
	if (isError) result.isError = true;
	return result;
}

/**
 * The read-only agent tools, registered from `src/index.ts` only when `pi.registerTool` is a
 * function. Each returns the text its command would notify, warnings and errors included.
 */
export function registerDeploymentsTools(
	pi: { registerTool(tool: Qdiv0ToolDefinition): void },
	options: Qdiv0ListOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_deployments",
		label: "qdiv0 Deployments",
		description: DEPLOYMENTS_DESCRIPTION,
		parameters: DEPLOYMENTS_PARAMETERS,
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const result = await qdiv0DeploymentsResult(ctx, options);
			return textResult(result.text, result.level !== "info");
		},
	});

	pi.registerTool({
		name: "qdiv0_gpus",
		label: "qdiv0 GPUs",
		description: GPUS_DESCRIPTION,
		parameters: GPUS_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0GpusResult(gpusArgs(params), ctx, options);
			return textResult(result.text, result.level !== "info");
		},
	});
}
