import { createHash, randomUUID } from "node:crypto";
import { QDIV0_BASE_URL } from "./catalog.ts";
import type { CreditsContext } from "./credits.ts";
import { confirmAction, type ConfirmContext } from "./confirm.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RUNTIME_PRESET = "balanced";
const USAGE = "Usage: /qdiv0:create <huggingface-repo-id> [--name <n>] [--gpu <public_gpu_id>[:count]] [--serving-name <n>] [--serverless] [--idle-timeout <seconds>] [--region <r>] [--max-price <eur/h>] [--min-tflops <n>] [--min-gpu-class <c>]";
const PAYMENT_REQUIRED_MESSAGE =
	"Not enough balance to create this deployment. Top up your qdiv0 balance and try again.";

const AMBIGUOUS_MESSAGE =
	"The create request may have reached qdiv0, so a deployment may already exist and be billing. Run /qdiv0:deployments to check before retrying.";
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const idempotencyKeys = new Map<string, { key: string; expiresAt: number }>();

function idempotencyKeyFor(
	body: unknown,
	account: string | undefined,
	now: number,
): { id: string; key: string } {
	for (const [id, entry] of idempotencyKeys) if (entry.expiresAt <= now) idempotencyKeys.delete(id);
	const id = createHash("sha256")
		.update(JSON.stringify([body, QDIV0_BASE_URL, account ?? ""]))
		.digest("hex");
	const existing = idempotencyKeys.get(id);
	if (existing) return { id, key: existing.key };
	const key = randomUUID();
	idempotencyKeys.set(id, { key, expiresAt: now + IDEMPOTENCY_TTL_MS });
	return { id, key };
}

export interface GpuPreference {
	public_gpu_id: string;
	count: number;
}

export interface ParsedCreateArgs {
	repoId?: string;
	name?: string;
	servingName?: string;
	gpus?: GpuPreference[];
	serverless?: boolean;
	idleTimeoutSeconds?: number;
	region?: string;
	maxPricePerHourEur?: number;
	minTflops?: number;
	minGpuClass?: string;
	error?: { flag: string; value: string; unknown?: boolean };
}

export interface CreateInstanceBody {
	huggingface_repo_id: string;
	runtime_preset: string;
	name?: string;
	serving_name?: string;
	gpu_preferences?: GpuPreference[];
	serverless_enabled?: boolean;
	idle_timeout_seconds?: number;
	smart_region?: string;
	smart_max_price_per_hour_eur?: number;
	smart_min_total_tflops?: number;
	smart_min_gpu_class?: string;
}

export interface Qdiv0CreateResult {
	text: string;
	level: "info" | "warning" | "error";
}

export interface InstanceCreateOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** The active account, sent as X-Account-Id when it returns a value. */
	accountId?: () => string | undefined;
	/** "command" is typed by a human; "tool" needs confirmed === true. Defaults to "tool". */
	source?: "command" | "tool";
	confirmed?: boolean;
	signal?: AbortSignal;
	/** Clock in epoch milliseconds, injectable for tests. */
	now?: () => number;
}

export type InstanceCreateContext = Qdiv0KeyContext & ConfirmContext;

function parseGpu(value: string): GpuPreference | undefined {
	const [id, rawCount, ...rest] = value.split(":");
	if (!id || rest.length > 0) return undefined;
	if (rawCount === undefined) return { public_gpu_id: id, count: 1 };
	const count = Number(rawCount);
	if (rawCount.length === 0 || !Number.isInteger(count) || count < 1) return undefined;
	return { public_gpu_id: id, count };
}

function parseNumber(value: string, integer: boolean, min: number): number | undefined {
	if (value.trim().length === 0) return undefined;
	const number = Number(value);
	if (!Number.isFinite(number) || number < min) return undefined;
	if (integer && !Number.isInteger(number)) return undefined;
	return number;
}

export function parseCreateArgs(args: string): ParsedCreateArgs {
	const tokens = args.split(/\s+/).filter((token) => token.length > 0);
	const parsed: ParsedCreateArgs = {};
	const fail = (flag: string, value: string | undefined): ParsedCreateArgs => ({
		...parsed,
		error: { flag, value: value ?? "" },
	});

	for (let index = 0; index < tokens.length; index += 1) {
		const flag = tokens[index]!;
		if (!flag.startsWith("--")) {
			if (parsed.repoId === undefined) {
				parsed.repoId = flag;
				continue;
			}
			return { ...parsed, error: { flag, value: "", unknown: true } };
		}
		if (flag === "--serverless") {
			parsed.serverless = true;
			continue;
		}
		const value = tokens[index + 1];
		const isString = ["--name", "--serving-name", "--region", "--min-gpu-class"].includes(flag);
		const isNumber = ["--idle-timeout", "--max-price", "--min-tflops"].includes(flag);
		if (!isString && !isNumber && flag !== "--gpu") {
			return { ...parsed, error: { flag, value: "", unknown: true } };
		}
		if (value === undefined || value.startsWith("--")) return fail(flag, undefined);
		index += 1;

		if (flag === "--name") parsed.name = value;
		else if (flag === "--serving-name") parsed.servingName = value;
		else if (flag === "--region") parsed.region = value;
		else if (flag === "--min-gpu-class") parsed.minGpuClass = value;
		else if (flag === "--gpu") {
			const gpu = parseGpu(value);
			if (!gpu) return fail(flag, value);
			parsed.gpus = [...(parsed.gpus ?? []), gpu];
		} else if (flag === "--idle-timeout") {
			const seconds = parseNumber(value, true, 0);
			if (seconds === undefined) return fail(flag, value);
			parsed.idleTimeoutSeconds = seconds;
		} else if (flag === "--max-price") {
			const price = parseNumber(value, false, 0);
			if (price === undefined) return fail(flag, value);
			parsed.maxPricePerHourEur = price;
		} else if (flag === "--min-tflops") {
			const tflops = parseNumber(value, false, 0);
			if (tflops === undefined) return fail(flag, value);
			parsed.minTflops = tflops;
		}
	}
	return parsed;
}

/** Only fields present in the API spec are sent; unset options are omitted. */
export function buildCreateBody(parsed: ParsedCreateArgs): CreateInstanceBody {
	const body: CreateInstanceBody = {
		huggingface_repo_id: parsed.repoId ?? "",
		runtime_preset: DEFAULT_RUNTIME_PRESET,
	};
	if (parsed.name !== undefined) body.name = parsed.name;
	if (parsed.servingName !== undefined) body.serving_name = parsed.servingName;
	if (parsed.gpus !== undefined && parsed.gpus.length > 0) body.gpu_preferences = parsed.gpus;
	if (parsed.serverless !== undefined) body.serverless_enabled = parsed.serverless;
	if (parsed.idleTimeoutSeconds !== undefined) body.idle_timeout_seconds = parsed.idleTimeoutSeconds;
	if (parsed.region !== undefined) body.smart_region = parsed.region;
	if (parsed.maxPricePerHourEur !== undefined) body.smart_max_price_per_hour_eur = parsed.maxPricePerHourEur;
	if (parsed.minTflops !== undefined) body.smart_min_total_tflops = parsed.minTflops;
	if (parsed.minGpuClass !== undefined) body.smart_min_gpu_class = parsed.minGpuClass;
	return body;
}

function describeGpus(parsed: ParsedCreateArgs): string {
	if (!parsed.gpus || parsed.gpus.length === 0) return "chosen automatically by qdiv0";
	return parsed.gpus.map((gpu) => `${gpu.public_gpu_id} x${gpu.count}`).join(", ");
}

function confirmSummary(parsed: ParsedCreateArgs): string {
	const lines = [
		`Model: ${parsed.repoId}`,
		`GPU: ${describeGpus(parsed)}`,
	];
	if (parsed.maxPricePerHourEur !== undefined) {
		lines.push(`Max price: ${parsed.maxPricePerHourEur} €/h`);
	}
	if (parsed.region !== undefined) lines.push(`Region: ${parsed.region}`);
	if (parsed.serverless === true) lines.push("Serverless: enabled");
	if (parsed.idleTimeoutSeconds !== undefined) lines.push(`Idle timeout: ${parsed.idleTimeoutSeconds} s`);
	return lines.join("\n");
}

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function formatCreated(payload: unknown): string {
	const instance = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
	return `Created deployment ${text(instance.id)} · name=${text(instance.name)} · state=${text(instance.state)}`;
}

/** The text `/qdiv0:create` notifies, shared with the `qdiv0_create` tool. */
export async function qdiv0CreateResult(
	input: string | ParsedCreateArgs,
	ctx: InstanceCreateContext,
	options: InstanceCreateOptions = {},
): Promise<Qdiv0CreateResult> {
	const parsed = typeof input === "string" ? parseCreateArgs(input) : input;
	if (parsed.error) {
		const { flag, value, unknown } = parsed.error;
		const text = unknown ? `Unknown option or argument: ${flag}` : `Invalid value for ${flag}: ${value || "(missing)"}`;
		return { text: `${text}\n${USAGE}`, level: "warning" };
	}
	if (parsed.repoId === undefined || parsed.repoId.length === 0) {
		return { text: USAGE, level: "warning" };
	}

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	const outcome = await confirmAction(ctx, {
		title: "Create deployment",
		summary: confirmSummary(parsed),
		consequence:
			"The deployment is billed per second while active. Stop or delete it to stop charges.",
		signal: options.signal,
		source: options.source ?? "tool",
		confirmed: options.confirmed,
	});
	if (!outcome.ok) return { text: outcome.text, level: outcome.level };

	let sent = false;
	const baseFetch = options.fetchImpl ?? globalThis.fetch;
	const trackedFetch = ((...args: Parameters<typeof fetch>) => {
		sent = true;
		return baseFetch(...args);
	}) as typeof fetch;
	let keyId: string | undefined;
	try {
		const body = buildCreateBody(parsed);
		const accountId = options.accountId?.();
		const idempotency = idempotencyKeyFor(body, accountId, (options.now ?? Date.now)());
		keyId = idempotency.id;
		const payload = await qdiv0Request({
			apiKey,
			method: "POST",
			path: "/instances",
			body,
			idempotencyKey: idempotency.key,
			accountId,
			fetch: trackedFetch,
			signal: options.signal,
			timeoutMs: REQUEST_TIMEOUT_MS,
			noun: "deployments",
		});
		// A valid 2xx is a definite answer: a later identical create is a new request.
		idempotencyKeys.delete(keyId);
		return { text: formatCreated(payload), level: "info" };
	} catch (error) {
		if (error instanceof Qdiv0HttpError) {
			// Definite 4xx answers end the attempt; 408 and 429 stay ambiguous and keep the key.
			if (keyId !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
				idempotencyKeys.delete(keyId);
			}
			if (error.status === 402) return { text: PAYMENT_REQUIRED_MESSAGE, level: "error" };
			if (error.status === 401 || error.status === 403) {
				return { text: personalKeyMessage("deployments", error.status), level: "error" };
			}
			if (error.status >= 500 || error.status === 408 || error.status === 429) {
				return { text: AMBIGUOUS_MESSAGE, level: "warning" };
			}
		} else if (sent) {
			return { text: AMBIGUOUS_MESSAGE, level: "warning" };
		} else if (options.signal?.aborted) {
			return { text: "Creation cancelled.", level: "info" };
		}
		return { text: `Could not create the deployment: ${errorText(error)}`, level: "error" };
	}
}

export function registerInstanceCreateCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: CreditsContext & ConfirmContext) => Promise<void>;
			},
		): void;
	},
	options: InstanceCreateOptions = {},
): void {
	pi.registerCommand("qdiv0:create", {
		description: "Create a qdiv0 GPU deployment from a Hugging Face model (asks for confirmation)",
		handler: async (args, ctx) => {
			const result = await qdiv0CreateResult(args, ctx, { ...options, source: "command" });
			ctx.ui.notify(result.text, result.level);
		},
	});
}

/** Pi validates tool parameters as JSON Schema; typebox is not a dependency of this package. */
interface ToolParameters {
	type: "object";
	properties: Record<string, { type: string; description: string }>;
	required: readonly string[];
	additionalProperties: false;
}

export interface InstanceCreateToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: undefined;
}

export interface InstanceCreateToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: ToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: InstanceCreateContext,
	): Promise<InstanceCreateToolResult>;
}

const CREATE_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {
		huggingface_repo_id: { type: "string", description: "Hugging Face model repo id, for example Qwen/Qwen3-8B." },
		name: { type: "string", description: "Deployment name." },
		serving_name: { type: "string", description: "Model id used on the chat gateway." },
		gpu: {
			type: "string",
			description: "GPU preference as <public_gpu_id>[:count], for example a100:2. See qdiv0_gpus.",
		},
		serverless: { type: "boolean", description: "Enable serverless mode." },
		idle_timeout_seconds: { type: "integer", description: "Idle timeout in seconds." },
		region: { type: "string", description: "Preferred region." },
		max_price_per_hour_eur: { type: "number", description: "Maximum price in EUR per hour." },
		min_tflops: { type: "number", description: "Minimum total TFLOPS." },
		min_gpu_class: { type: "string", description: "Minimum GPU class." },
		confirmed: {
			type: "boolean",
			description:
				"Set true only after the user agreed in chat. The user is still asked to confirm in the Pi UI. Creating bills per second while the deployment is active.",
		},
	},
	required: ["huggingface_repo_id"],
	additionalProperties: false,
};

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function paramsToParsed(params: Record<string, unknown>): ParsedCreateArgs {
	const parsed: ParsedCreateArgs = { repoId: str(params.huggingface_repo_id) };
	const invalid = (flag: string, value: unknown): ParsedCreateArgs => ({
		...parsed,
		error: { flag, value: String(value) },
	});
	parsed.name = str(params.name);
	parsed.servingName = str(params.serving_name);
	parsed.region = str(params.region);
	parsed.minGpuClass = str(params.min_gpu_class);
	if (params.serverless === true) parsed.serverless = true;
	if (params.gpu !== undefined) {
		const gpu = typeof params.gpu === "string" ? parseGpu(params.gpu.trim()) : undefined;
		if (!gpu) return invalid("--gpu", params.gpu);
		parsed.gpus = [gpu];
	}
	const numbers: Array<[string, string, boolean, (n: number) => void]> = [
		["idle_timeout_seconds", "--idle-timeout", true, (n) => (parsed.idleTimeoutSeconds = n)],
		["max_price_per_hour_eur", "--max-price", false, (n) => (parsed.maxPricePerHourEur = n)],
		["min_tflops", "--min-tflops", false, (n) => (parsed.minTflops = n)],
	];
	for (const [key, flag, integer, assign] of numbers) {
		if (params[key] === undefined) continue;
		const number = typeof params[key] === "number" ? parseNumber(String(params[key]), integer, 0) : undefined;
		if (number === undefined) return invalid(flag, params[key]);
		assign(number);
	}
	return parsed;
}

export function registerInstanceCreateTools(
	pi: { registerTool(tool: InstanceCreateToolDefinition): void },
	options: InstanceCreateOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_create",
		label: "qdiv0 Create",
		description:
			"Create a qdiv0 GPU deployment from a Hugging Face model. Costs money (billed per second while active). Requires confirmed=true after the user agreed, and the user must also accept a confirmation in the Pi UI; refuses without an interactive UI.",
		parameters: CREATE_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await qdiv0CreateResult(paramsToParsed(params), ctx, {
				...options,
				source: "tool",
				confirmed: params.confirmed === true,
				signal,
			});
			return { content: [{ type: "text", text: result.text }], details: undefined };
		},
	});
}
