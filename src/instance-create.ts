import { createHash, randomUUID } from "node:crypto";
import { QDIV0_BASE_URL } from "./catalog.ts";
import type { CreditsContext } from "./credits.ts";
import { confirmAction, type ConfirmContext } from "./confirm.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	pathSegment,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { patchInstance } from "./instance-update.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import { getActiveSpendTracker, type SpendTracker } from "./spend.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RUNTIME_PRESET = "balanced";
const USAGE = [
	"Usage: /qdiv0:create <huggingface-repo-id> [--gpu <public_gpu_id>[:count] | --max-price <eur/h>] [--name <n>] [--serving-name <n>] [--gguf-file <file>] [--context-size <tokens>] [--serverless] [--idle-timeout <seconds>] [--region <r>] [--min-tflops <n>] [--min-gpu-class <c>]",
	"Pass --gpu for a specific GPU or --max-price to let qdiv0 pick a compatible one; one of the two is required.",
	"GGUF repos need --gguf-file <file> (a .gguf filename from the repo).",
	"serving_name defaults to --name, else the last repo id segment; it is lowercased and characters outside [a-z0-9._/-] become -.",
].join("\n");
const PAYMENT_REQUIRED_MESSAGE =
	"Not enough balance to create this deployment. Top up your qdiv0 balance and try again.";
const NO_SCHEDULER_MESSAGE =
	"Choose a GPU with --gpu <public_gpu_id>[:count] (see /qdiv0:gpus) or cap the price with --max-price <eur/h> to let qdiv0 pick one.";
const GGUF_MODEL_PATH_REQUIRED = "GGUF model_path required";
const GGUF_HINT =
	"This is a GGUF repo: add --gguf-file <file> (for example a Q4_K_M .gguf from the repo).";
const INVALID_GPU_SELECTION = "invalid GPU selection";
const INVALID_GPU_HINT =
	"The chosen GPU or price cap is not compatible with this model. Raise max_price (--max-price) so qdiv0 can pick a compatible GPU, or choose a compatible GPU id from /qdiv0:gpus.";
const DEFAULT_VIDEO_IDLE_TIMEOUT_SECONDS = 3600;
const VIDEO_WORKLOAD_TOKENS = [
	"video",
	"i2v",
	"t2v",
	"v2v",
	"ltx",
	"cogvideo",
	"hunyuan",
	"animatediff",
	"mochi",
	"wan2",
	"wan-2",
	"seedance",
	"sora",
];

const AMBIGUOUS_MESSAGE =
	"The create request outcome is unknown: qdiv0 may not have received it, so a deployment may or may not exist; if it does, it may be billing. Run /qdiv0:deployments to confirm before retrying.";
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
	ggufFile?: string;
	contextSize?: number;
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
	serving_name: string;
	name?: string;
	scheduling_mode?: "manual" | "smart";
	gpu_preferences?: GpuPreference[];
	serverless_enabled?: boolean;
	idle_timeout_seconds?: number;
	smart_region?: string;
	smart_max_price_per_hour_eur?: number;
	smart_min_total_tflops?: number;
	smart_min_gpu_class?: string;
	gguf_model_path?: string;
	runtime_config?: { context_size: number };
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
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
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
		const isString = ["--name", "--serving-name", "--region", "--min-gpu-class", "--gguf-file"].includes(flag);
		const isNumber = ["--idle-timeout", "--max-price", "--min-tflops", "--context-size"].includes(flag);
		if (!isString && !isNumber && flag !== "--gpu") {
			return { ...parsed, error: { flag, value: "", unknown: true } };
		}
		if (value === undefined || value.startsWith("--")) return fail(flag, undefined);
		index += 1;

		if (flag === "--name") parsed.name = value;
		else if (flag === "--serving-name") parsed.servingName = value;
		else if (flag === "--gguf-file") parsed.ggufFile = value;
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
		} else if (flag === "--context-size") {
			const tokens = parseNumber(value, true, 1);
			if (tokens === undefined) return fail(flag, value);
			parsed.contextSize = tokens;
		}
	}
	return parsed;
}

/** The serving-name form the qdiv0 console accepts: [a-z0-9._/-], single dashes, no edges. */
export function normalizeServingName(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._/-]/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "");
}

function lastRepoSegment(repoId: string): string {
	const segments = repoId.split("/").filter((segment) => segment.length > 0);
	return segments[segments.length - 1] ?? repoId;
}

/** The serving name sent and shown for a create: explicit, else --name, else the repo id. */
function resolvedServingName(parsed: ParsedCreateArgs): string {
	return normalizeServingName(
		parsed.servingName ?? parsed.name ?? lastRepoSegment(parsed.repoId ?? ""),
	);
}

/** A GPU list means manual scheduling; a price cap alone means qdiv0 picks the GPU. */
function schedulingMode(parsed: ParsedCreateArgs): "manual" | "smart" | undefined {
	if (parsed.gpus !== undefined && parsed.gpus.length > 0) return "manual";
	if (parsed.maxPricePerHourEur !== undefined) return "smart";
	return undefined;
}

/** True when the Hugging Face repo id names a video-generation model. */
export function isVideoGenerationWorkload(repoId: string): boolean {
	const lower = repoId.toLowerCase();
	return VIDEO_WORKLOAD_TOKENS.some((token) => lower.includes(token));
}

/** Only fields present in the API spec are sent; unset options are omitted. */
export function buildCreateBody(parsed: ParsedCreateArgs): CreateInstanceBody {
	const mode = schedulingMode(parsed);
	const body: CreateInstanceBody = {
		huggingface_repo_id: parsed.repoId ?? "",
		runtime_preset: DEFAULT_RUNTIME_PRESET,
		serving_name: resolvedServingName(parsed),
	};
	if (parsed.name !== undefined) body.name = parsed.name;
	if (mode === "manual") body.gpu_preferences = parsed.gpus;
	else if (mode === "smart") body.gpu_preferences = [];
	if (mode !== undefined) body.scheduling_mode = mode;
	if (parsed.serverless !== undefined) body.serverless_enabled = parsed.serverless;
	if (parsed.idleTimeoutSeconds !== undefined) body.idle_timeout_seconds = parsed.idleTimeoutSeconds;
	if (parsed.region !== undefined) body.smart_region = parsed.region;
	if (parsed.maxPricePerHourEur !== undefined) body.smart_max_price_per_hour_eur = parsed.maxPricePerHourEur;
	if (parsed.minTflops !== undefined) body.smart_min_total_tflops = parsed.minTflops;
	if (parsed.minGpuClass !== undefined) body.smart_min_gpu_class = parsed.minGpuClass;
	if (parsed.ggufFile !== undefined) body.gguf_model_path = parsed.ggufFile;
	if (parsed.contextSize !== undefined) body.runtime_config = { context_size: parsed.contextSize };
	return body;
}

function describeGpus(parsed: ParsedCreateArgs): string {
	if (parsed.gpus !== undefined && parsed.gpus.length > 0) {
		return parsed.gpus.map((gpu) => `${gpu.public_gpu_id} x${gpu.count}`).join(", ");
	}
	if (parsed.maxPricePerHourEur !== undefined) {
		return `chosen by qdiv0 (max ${parsed.maxPricePerHourEur} €/h)`;
	}
	return "chosen automatically by qdiv0";
}

function confirmSummary(parsed: ParsedCreateArgs): string {
	const manual = parsed.gpus !== undefined && parsed.gpus.length > 0;
	const lines = [
		`Model: ${parsed.repoId}`,
		`Serving name: ${resolvedServingName(parsed)}`,
	];
	if (parsed.ggufFile !== undefined) lines.push(`GGUF file: ${parsed.ggufFile}`);
	lines.push(`GPU: ${describeGpus(parsed)}`);
	if (manual && parsed.maxPricePerHourEur !== undefined) {
		lines.push(`Max price: ${parsed.maxPricePerHourEur} €/h`);
	}
	if (parsed.contextSize !== undefined) lines.push(`Context size: ${parsed.contextSize}`);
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
	let line = `Created deployment ${text(instance.id)} · name=${text(instance.name)} · state=${text(instance.state)}`;
	const vram = instance.estimated_required_vram_gb;
	if (typeof vram === "number" && Number.isFinite(vram)) line += ` · est_vram=${vram} GB`;
	return line;
}

/**
 * The fields qdiv0 did not apply during create, limited to serverless and the idle timeout.
 * Undefined when there is nothing to re-apply.
 */
function serverlessFollowUpFields(
	parsed: ParsedCreateArgs,
	instance: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const fields: Record<string, unknown> = {};
	if (parsed.serverless === true && instance.serverless_enabled !== true) {
		fields.serverless_enabled = true;
	}
	if (
		parsed.idleTimeoutSeconds !== undefined &&
		instance.idle_timeout_seconds !== parsed.idleTimeoutSeconds
	) {
		fields.idle_timeout_seconds = parsed.idleTimeoutSeconds;
	}
	return Object.keys(fields).length > 0 ? fields : undefined;
}

function serverlessAppliedText(parsed: ParsedCreateArgs): string {
	const idle = parsed.idleTimeoutSeconds;
	if (parsed.serverless === true && idle !== undefined) {
		return `Serverless applied (idle timeout ${idle} s).`;
	}
	if (parsed.serverless === true) return "Serverless applied.";
	return `Idle timeout applied (${idle} s).`;
}

function serverlessFailureText(parsed: ParsedCreateArgs, id: string): string {
	const idle = parsed.idleTimeoutSeconds;
	if (parsed.serverless === true && idle !== undefined) {
		return `Warning: qdiv0 did not apply serverless; run /qdiv0:update ${id} --serverless true --idle-timeout ${idle}.`;
	}
	if (parsed.serverless === true) {
		return `Warning: qdiv0 did not apply serverless; run /qdiv0:update ${id} --serverless true.`;
	}
	return `Warning: qdiv0 did not apply the idle timeout; run /qdiv0:update ${id} --idle-timeout ${idle}.`;
}

/** The text `/qdiv0:create` notifies, shared with the `qdiv0_create` tool. */
export async function qdiv0CreateResult(
	input: string | ParsedCreateArgs,
	ctx: InstanceCreateContext,
	options: InstanceCreateOptions = {},
): Promise<Qdiv0CreateResult> {
	const parsed = typeof input === "string" ? parseCreateArgs(input) : { ...input };
	if (parsed.error) {
		const { flag, value, unknown } = parsed.error;
		const text = unknown ? `Unknown option or argument: ${flag}` : `Invalid value for ${flag}: ${value || "(missing)"}`;
		return { text: `${text}\n${USAGE}`, level: "warning" };
	}
	if (parsed.repoId === undefined || parsed.repoId.length === 0) {
		return { text: USAGE, level: "warning" };
	}
	if (parsed.servingName !== undefined && normalizeServingName(parsed.servingName).length === 0) {
		return { text: `Invalid value for --serving-name: ${parsed.servingName}`, level: "warning" };
	}
	if (schedulingMode(parsed) === undefined) {
		return { text: NO_SCHEDULER_MESSAGE, level: "warning" };
	}
	if (parsed.idleTimeoutSeconds === undefined && isVideoGenerationWorkload(parsed.repoId ?? "")) {
		parsed.idleTimeoutSeconds = DEFAULT_VIDEO_IDLE_TIMEOUT_SECONDS;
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
	let payload: unknown;
	try {
		const body = buildCreateBody(parsed);
		(options.spend ?? getActiveSpendTracker()).recordDeploymentAction({
			kind: "qdiv0_create",
			model: parsed.repoId ?? "deployment",
			...(parsed.maxPricePerHourEur !== undefined
				? { priceInfo: `max ${parsed.maxPricePerHourEur} €/h` }
				: {}),
		});
		const accountId = options.accountId?.();
		const idempotency = idempotencyKeyFor(body, accountId, (options.now ?? Date.now)());
		keyId = idempotency.id;
		payload = await qdiv0Request({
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
			const detail = errorText(error);
			if (error.status === 400 && detail.includes(GGUF_MODEL_PATH_REQUIRED)) {
				return { text: `Could not create the deployment: ${detail}\n${GGUF_HINT}`, level: "error" };
			}
			if (error.status === 400 && detail.includes(INVALID_GPU_SELECTION)) {
				return { text: `Could not create the deployment: ${detail}\n${INVALID_GPU_HINT}`, level: "error" };
			}
		} else if (sent) {
			return { text: AMBIGUOUS_MESSAGE, level: "warning" };
		} else if (options.signal?.aborted) {
			return { text: "Creation cancelled.", level: "warning" };
		}
		return { text: `Could not create the deployment: ${errorText(error)}`, level: "error" };
	}

	const instance = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
	const created = formatCreated(payload);
	const id = typeof instance.id === "string" && instance.id.length > 0 ? instance.id : undefined;
	const lines = [created];
	let level: "info" | "warning" = "info";
	const followUp = id === undefined ? undefined : serverlessFollowUpFields(parsed, instance);
	if (id !== undefined && followUp !== undefined) {
		try {
			await patchInstance(id, followUp, {
				apiKey,
				accountId: options.accountId?.(),
				fetch: baseFetch,
				signal: options.signal,
			});
			lines.push(serverlessAppliedText(parsed));
		} catch {
			// The deployment exists: a failed follow-up never hides it or turns it ambiguous.
			lines.push(serverlessFailureText(parsed, id));
			level = "warning";
		}
	}
	const createdState = typeof instance.state === "string" ? instance.state.toLowerCase() : undefined;
	const needsStart = createdState !== undefined && createdState !== "starting" && createdState !== "running";
	if (id !== undefined && needsStart) {
		try {
			const started = await qdiv0Request({
				apiKey,
				method: "POST",
				path: `/instances/${pathSegment(id)}/start`,
				accountId: options.accountId?.(),
				fetch: baseFetch,
				signal: options.signal,
				timeoutMs: REQUEST_TIMEOUT_MS,
				noun: "deployments",
			});
			const startedState =
				started && typeof started === "object" && typeof (started as Record<string, unknown>).state === "string"
					? ((started as Record<string, unknown>).state as string)
					: undefined;
			lines.push(`Started deployment ${id}${startedState ? ` (state ${startedState})` : ""}.`);
		} catch (error) {
			lines.push(
				`Warning: could not start deployment ${id} automatically: ${errorText(error)}. Run /qdiv0:start ${id}.`,
			);
			level = "warning";
		}
	}
	return { text: lines.join("\n"), level };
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
		serving_name: {
			type: "string",
			description:
				"Model id used on the chat gateway. Defaults to name, else the repo id's last segment; it is lowercased and characters outside [a-z0-9._/-] become -.",
		},
		gpu: {
			type: "string",
			description:
				"GPU preference as <public_gpu_id>[:count], for example gpu-v2-abc:2 (see qdiv0_gpus). Required unless max_price_per_hour_eur is set.",
		},
		gguf_file: {
			type: "string",
			description:
				"GGUF filename from the repo, for example Qwen3.6-27B-abliterated-v2-Q4_K_M.gguf. Required for GGUF repos.",
		},
		serverless: { type: "boolean", description: "Enable serverless mode." },
		idle_timeout_seconds: { type: "integer", description: "Idle timeout in seconds." },
		context_size: {
			type: "integer",
			description: "Model context size in tokens (positive integer), sent as runtime_config.context_size.",
		},
		region: { type: "string", description: "Preferred region." },
		max_price_per_hour_eur: {
			type: "number",
			description:
				"Maximum price in EUR per hour. Without gpu, qdiv0 picks a compatible GPU under it. Required unless gpu is set.",
		},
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
	parsed.ggufFile = str(params.gguf_file);
	parsed.region = str(params.region);
	parsed.minGpuClass = str(params.min_gpu_class);
	if (params.serverless === true) parsed.serverless = true;
	if (params.gpu !== undefined) {
		const gpu = typeof params.gpu === "string" ? parseGpu(params.gpu.trim()) : undefined;
		if (!gpu) return invalid("--gpu", params.gpu);
		parsed.gpus = [gpu];
	}
	const numbers: Array<[string, string, boolean, number, (n: number) => void]> = [
		["idle_timeout_seconds", "--idle-timeout", true, 0, (n) => (parsed.idleTimeoutSeconds = n)],
		["max_price_per_hour_eur", "--max-price", false, 0, (n) => (parsed.maxPricePerHourEur = n)],
		["min_tflops", "--min-tflops", false, 0, (n) => (parsed.minTflops = n)],
		["context_size", "--context-size", true, 1, (n) => (parsed.contextSize = n)],
	];
	for (const [key, flag, integer, min, assign] of numbers) {
		if (params[key] === undefined) continue;
		const number = typeof params[key] === "number" ? parseNumber(String(params[key]), integer, min) : undefined;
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
			"Create a qdiv0 GPU deployment from a Hugging Face model and start it when it is not already starting or running. Costs money (billed per second while active). Pass gpu or max_price_per_hour_eur (one is required), gguf_file for a GGUF repo and context_size to cap the runtime context. Video-generation models default to a 3600 s idle timeout unless idle_timeout_seconds is set. Requires confirmed=true after the user agreed, and the user must also accept a confirmation in the Pi UI; refuses without an interactive UI.",
		parameters: CREATE_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await qdiv0CreateResult(paramsToParsed(params), ctx, {
				...options,
				source: "tool",
				confirmed: params.confirmed === true,
				signal,
			});
			return {
				content: [{ type: "text", text: result.text }],
				details: undefined,
				...(result.level !== "info" ? { isError: true } : {}),
			};
		},
	});
}
