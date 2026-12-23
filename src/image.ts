import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
	errorText,
	MISSING_KEY_MESSAGE,
	personalKeyMessage,
	Qdiv0HttpError,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { imageOutputArea, imagePriceReportLines } from "./image-price.ts";
import { mediaBillingHint } from "./media-catalog.ts";
import { resolveMediaModelAlias, type ServingEndpointRecord } from "./model-alias.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import { checkAndConfirmSpend, getActiveSpendTracker, type SpendTracker } from "./spend.ts";
import type { Qdiv0ToolResult } from "./tools.ts";

const IMAGES_PATH = "/images/generations";
const NOUN = "image generations";
const IMAGE_TIMEOUT_MS = 180_000;

export const IMAGE_USAGE =
	"Usage: /qdiv0:image <model> <prompt> [--n <count>] [--size <WxH>] [--quality <text>] [--style <text>] [--seed <int>] [--width <int>] [--height <int>] [--steps <int>] [--guidance-scale <number>] [--output <path>]";

export interface Qdiv0ImageResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0ImageFsOps {
	writeFile(path: string, data: Uint8Array): Promise<void>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
}

const defaultFsOps: Qdiv0ImageFsOps = {
	writeFile: (filePath, data) => writeFile(filePath, data),
	mkdir: (dirPath, options) => mkdir(dirPath, options),
};

export interface Qdiv0ImageOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Folder where images are saved when outputPath is omitted; defaults to the OS temp directory. */
	tempDir?: string;
	/** Base directory for relative output paths; defaults to ctx.cwd, then process.cwd(). */
	cwd?: string;
	fsOps?: Partial<Qdiv0ImageFsOps>;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export interface Qdiv0ImageContext extends Qdiv0KeyContext {
	cwd?: string;
	hasUI?: boolean;
	ui?: {
		notify?(message: string, type?: "info" | "warning" | "error"): void;
		confirm?(
			title: string,
			message: string,
			opts?: { signal?: AbortSignal; timeout?: number },
		): Promise<boolean>;
	};
}

export interface Qdiv0ImageCommandContext extends Qdiv0ImageContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export interface Qdiv0ImageParams {
	model?: unknown;
	prompt?: unknown;
	n?: unknown;
	size?: unknown;
	response_format?: unknown;
	quality?: unknown;
	style?: unknown;
	seed?: unknown;
	width?: unknown;
	height?: unknown;
	guidance_scale?: unknown;
	num_inference_steps?: unknown;
	outputPath?: unknown;
}

interface PreparedImageRequest {
	model: string;
	body: Record<string, unknown>;
	outputPath?: string;
}

type PrepareResult = { ok: true; value: PreparedImageRequest } | { ok: false; result: Qdiv0ImageResultText };

function warn(text: string): Qdiv0ImageResultText {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0ImageResultText {
	return { text, level: "error" };
}

function info(text: string): Qdiv0ImageResultText {
	return { text, level: "info" };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function baseDirectory(ctx: Qdiv0ImageContext, options: Qdiv0ImageOptions): string {
	return options.cwd ?? ctx.cwd ?? process.cwd();
}

function imageFs(options: Qdiv0ImageOptions): Qdiv0ImageFsOps {
	return { ...defaultFsOps, ...(options.fsOps ?? {}) };
}

function invalid(message: string): PrepareResult {
	return { ok: false, result: warn(`${message} Nothing was sent.`) };
}

function integerOption(
	params: Qdiv0ImageParams,
	key: keyof Qdiv0ImageParams,
	accept: (value: number) => boolean,
	message: string,
): { ok: true; value?: number } | { ok: false; result: Qdiv0ImageResultText } {
	const raw = params[key];
	if (raw === undefined || raw === null) return { ok: true };
	if (typeof raw !== "number" || !Number.isInteger(raw) || !accept(raw)) {
		return { ok: false, result: warn(`${message} Nothing was sent.`) };
	}
	return { ok: true, value: raw };
}

function stringOption(
	params: Qdiv0ImageParams,
	key: keyof Qdiv0ImageParams,
	message: string,
): { ok: true; value?: string } | { ok: false; result: Qdiv0ImageResultText } {
	const raw = params[key];
	if (raw === undefined || raw === null) return { ok: true };
	if (typeof raw !== "string" || raw.trim().length === 0) {
		return { ok: false, result: warn(`${message} Nothing was sent.`) };
	}
	return { ok: true, value: raw.trim() };
}

function prepareImageRequest(
	params: Qdiv0ImageParams,
	ctx: Qdiv0ImageContext,
	options: Qdiv0ImageOptions,
): PrepareResult {
	const model = optionalString(params.model);
	const prompt = typeof params.prompt === "string" && params.prompt.trim().length > 0 ? params.prompt : undefined;
	if (!model || !prompt) {
		return { ok: false, result: warn(`${IMAGE_USAGE} Nothing was sent.`) };
	}
	const body: Record<string, unknown> = { model, prompt };

	const n = integerOption(params, "n", (value) => value >= 1, "n must be an integer of 1 or more.");
	if (!n.ok) return n;
	if (n.value !== undefined) body.n = n.value;

	const seed = integerOption(params, "seed", () => true, "seed must be an integer.");
	if (!seed.ok) return seed;
	if (seed.value !== undefined) body.seed = seed.value;

	const width = integerOption(params, "width", (value) => value >= 1, "width must be a positive integer.");
	if (!width.ok) return width;
	if (width.value !== undefined) body.width = width.value;

	const height = integerOption(params, "height", (value) => value >= 1, "height must be a positive integer.");
	if (!height.ok) return height;
	if (height.value !== undefined) body.height = height.value;

	const steps = integerOption(
		params,
		"num_inference_steps",
		(value) => value >= 1,
		"num_inference_steps must be a positive integer.",
	);
	if (!steps.ok) return steps;
	if (steps.value !== undefined) body.num_inference_steps = steps.value;

	const size = stringOption(params, "size", "size must be a non-empty string such as 1024x1024.");
	if (!size.ok) return size;
	if (size.value !== undefined) {
		if (!/^\d+x\d+$/i.test(size.value)) {
			return invalid(`Invalid size "${size.value}". size must look like 1024x1024.`);
		}
		body.size = size.value;
	}

	const responseFormat = stringOption(
		params,
		"response_format",
		"response_format must be b64_json.",
	);
	if (!responseFormat.ok) return responseFormat;
	if (responseFormat.value !== undefined) {
		if (responseFormat.value !== "b64_json") {
			return invalid(
				`Invalid response_format "${responseFormat.value}". response_format must be b64_json.`,
			);
		}
		body.response_format = responseFormat.value;
	}

	const quality = stringOption(params, "quality", "quality must be a non-empty string.");
	if (!quality.ok) return quality;
	if (quality.value !== undefined) body.quality = quality.value;

	const style = stringOption(params, "style", "style must be a non-empty string.");
	if (!style.ok) return style;
	if (style.value !== undefined) body.style = style.value;

	if (params.guidance_scale !== undefined && params.guidance_scale !== null) {
		const value = params.guidance_scale;
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
			return invalid("guidance_scale must be a positive number.");
		}
		body.guidance_scale = value;
	}

	let outputPath: string | undefined;
	if (params.outputPath !== undefined && params.outputPath !== null) {
		if (typeof params.outputPath !== "string" || params.outputPath.trim().length === 0) {
			return invalid("outputPath must be a non-empty file path.");
		}
		outputPath = resolve(baseDirectory(ctx, options), params.outputPath);
	}

	return { ok: true, value: { model, body, outputPath } };
}

function tokenize(args: string): string[] {
	const tokens: string[] = [];
	for (const match of args.matchAll(/"([^"]*)"|(\S+)/g)) tokens.push(match[1] ?? match[2] ?? "");
	return tokens;
}

function parseNumeric(value: string): number | string {
	return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

const VALUE_FLAGS: Record<string, keyof Qdiv0ImageParams> = {
	"--n": "n",
	"--size": "size",
	"--response-format": "response_format",
	"--quality": "quality",
	"--style": "style",
	"--seed": "seed",
	"--width": "width",
	"--height": "height",
	"--guidance-scale": "guidance_scale",
	"--steps": "num_inference_steps",
	"--output": "outputPath",
};

const NUMERIC_FLAGS = new Set([
	"--n",
	"--seed",
	"--width",
	"--height",
	"--guidance-scale",
	"--steps",
]);

function parseCommandArgs(args: string): { params?: Qdiv0ImageParams; error?: string } {
	const tokens = tokenize(args);
	const params: Qdiv0ImageParams = {};
	const positionals: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token.startsWith("--")) {
			const key = VALUE_FLAGS[token];
			if (!key) return { error: IMAGE_USAGE };
			const value = tokens[++i];
			if (value === undefined) return { error: IMAGE_USAGE };
			params[key] = NUMERIC_FLAGS.has(token) ? parseNumeric(value) : value;
			continue;
		}
		positionals.push(token);
	}
	const model = positionals[0];
	const prompt = positionals.slice(1).join(" ");
	if (!model || prompt.length === 0) return { error: `${IMAGE_USAGE} Nothing was sent.` };
	params.model = model;
	params.prompt = prompt;
	return { params };
}

export function safeFileName(model: string): string {
	const cleaned = model.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^_+/, "");
	return cleaned.length > 0 ? cleaned : "image";
}

export function detectExtension(contentType: string | undefined, bytes: Buffer): string {
	const type = contentType?.toLowerCase() ?? "";
	if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
	if (type.includes("webp")) return "webp";
	if (type.includes("gif")) return "gif";
	if (type.includes("png")) return "png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "png";
	}
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
		return "webp";
	}
	return "png";
}

export interface DecodedImage {
	bytes: Buffer;
	contentType?: string;
}

export function decodeImages(
	payload: unknown,
	failureLabel = "Image generation",
): { ok: true; images: DecodedImage[] } | { ok: false; result: Qdiv0ImageResultText } {
	const record = asRecord(payload);
	const data = Array.isArray(record?.data) ? record.data : undefined;
	if (!data || data.length === 0) {
		return { ok: false, result: fail(`${failureLabel} failed: the response contained no image data.`) };
	}
	const images: DecodedImage[] = [];
	for (let index = 0; index < data.length; index++) {
		const item = asRecord(data[index]);
		const b64 = optionalString(item?.b64_json)?.replace(/\s+/g, "");
		if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
			return {
				ok: false,
				result: fail(`${failureLabel} failed: image ${index + 1} had no valid b64_json image data.`),
			};
		}
		const bytes = Buffer.from(b64, "base64");
		if (bytes.length === 0) {
			return {
				ok: false,
				result: fail(`${failureLabel} failed: image ${index + 1} decoded to zero bytes.`),
			};
		}
		images.push({ bytes, contentType: optionalString(item?.content_type) });
	}
	return { ok: true, images };
}

export function imageOutputTargets(
	model: string,
	prepared: { outputPath?: string },
	images: DecodedImage[],
	options: { tempDir?: string },
	subdir = "qdiv0-image",
): string[] {
	const multiple = images.length > 1;
	return images.map((image, index) => {
		const extension = detectExtension(image.contentType, image.bytes);
		if (prepared.outputPath) {
			if (!multiple) return prepared.outputPath;
			const stem = basename(prepared.outputPath, extname(prepared.outputPath));
			return join(dirname(prepared.outputPath), `${stem}-${index + 1}.${extension}`);
		}
		return join(options.tempDir ?? tmpdir(), subdir, `${safeFileName(model)}-${index + 1}.${extension}`);
	});
}

async function requestFailure(
	prepared: PreparedImageRequest,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0ImageOptions,
	signal: AbortSignal | undefined,
	error: unknown,
): Promise<Qdiv0ImageResultText> {
	if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
		return fail(personalKeyMessage(NOUN, error.status));
	}
	const message = errorText(error);
	const hint = await mediaBillingHint({
		model: prepared.model,
		message,
		mediaKind: "image",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
		timeoutMs: 10_000,
	});
	return fail(`Image generation failed: ${message}.${hint ? ` ${hint}` : ""}`);
}

async function runImage(
	params: Qdiv0ImageParams,
	ctx: Qdiv0ImageContext,
	options: Qdiv0ImageOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0ImageResultText> {
	const preparedResult = prepareImageRequest(params, ctx, options);
	if (!preparedResult.ok) return preparedResult.result;
	const prepared = preparedResult.value;

	const apiKey = await resolveQdiv0UserKey(
		ctx,
		options.readStoredCredential ?? readQdiv0StoredCredential,
	);
	if (!apiKey) return warn(MISSING_KEY_MESSAGE);
	const accountId = options.accountId?.();

	const resolved = await resolveMediaModelAlias({
		model: prepared.model,
		mediaKind: "image",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
	});
	if (!resolved.ok) {
		if (resolved.status === 401 || resolved.status === 403) return fail(personalKeyMessage(NOUN, resolved.status));
		return warn(`${resolved.error} Nothing was sent.`);
	}
	prepared.model = resolved.model;
	prepared.body.model = resolved.model;
	const endpoints: ServingEndpointRecord[] | undefined = resolved.endpoints;
	const tracker = options.spend ?? getActiveSpendTracker();
	if (!prepared.model.startsWith("unlimited:") && !prepared.model.startsWith("public:")) {
		const gate = await checkAndConfirmSpend(ctx as never, tracker, {
			title: "qdiv0 soft budget",
			intent: `Generate image(s) with ${prepared.model}. Known cost is not reported before the request.`,
			model: prepared.model,
			unpriced: true,
			source: "command",
			signal,
		});
		if (!gate.ok) return warn(gate.text);
	}
	tracker.recordMediaAttempt({ kind: "qdiv0_image", model: prepared.model });

	let payload: unknown;
	try {
		payload = await qdiv0Request({
			apiKey,
			method: "POST",
			path: IMAGES_PATH,
			body: prepared.body,
			accountId,
			fetch: options.fetchImpl,
			signal,
			noun: NOUN,
			timeoutMs: IMAGE_TIMEOUT_MS,
		});
	} catch (error) {
		if (signal?.aborted) return warn("qdiv0 image request was cancelled.");
		return requestFailure(prepared, apiKey, accountId, options, signal, error);
	}

	const decoded = decodeImages(payload);
	if (!decoded.ok) return decoded.result;

	const fs = imageFs(options);
	const targets = imageOutputTargets(prepared.model, prepared, decoded.images, options);
	const saved: { path: string; bytes: number }[] = [];
	for (let index = 0; index < decoded.images.length; index++) {
		const image = decoded.images[index]!;
		const target = targets[index]!;
		try {
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, image.bytes);
		} catch (error) {
			return fail(`Image generation failed: could not save the image to ${target}: ${errorText(error)}`);
		}
		saved.push({ path: target, bytes: image.bytes.length });
	}

	const total = saved.length;
	const lines = saved.map((entry, index) =>
		total === 1
			? `Image generated with ${prepared.model}: saved ${entry.path} (${entry.bytes} bytes).`
			: `Image ${index + 1}/${total} generated with ${prepared.model}: saved ${entry.path} (${entry.bytes} bytes).`,
	);
	const priceLines = await imagePriceReportLines({
		model: prepared.model,
		operation: "generation",
		area: imageOutputArea({
			size: typeof prepared.body.size === "string" ? prepared.body.size : undefined,
			width: typeof prepared.body.width === "number" ? prepared.body.width : undefined,
			height: typeof prepared.body.height === "number" ? prepared.body.height : undefined,
		}),
		count: saved.length,
		endpoints,
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
	});
	return info([...lines, ...priceLines].join("\n"));
}

/** The text `/qdiv0:image` notifies for `args`, shared with the `qdiv0_image` tool. */
export async function qdiv0ImageResult(
	args: string,
	ctx: Qdiv0ImageContext,
	options: Qdiv0ImageOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0ImageResultText> {
	const parsed = parseCommandArgs(args);
	if (!parsed.params) return warn(parsed.error ?? `${IMAGE_USAGE} Nothing was sent.`);
	return runImage(parsed.params, ctx, options, signal);
}

export function registerImageCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: Qdiv0ImageCommandContext) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0ImageOptions = {},
): void {
	pi.registerCommand("qdiv0:image", {
		description: `Generate images through QDivZero: ${IMAGE_USAGE}`,
		handler: async (args, ctx) => {
			const result = await qdiv0ImageResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

export interface Qdiv0ImageToolProperty {
	type: string;
	description: string;
	minimum?: number;
	exclusiveMinimum?: number;
	maximum?: number;
}

export interface Qdiv0ImageToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: {
		type: "object";
		properties: Record<string, Qdiv0ImageToolProperty>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0ImageContext,
	): Promise<Qdiv0ToolResult>;
}

const IMAGE_TOOL_DESCRIPTION =
	"Generate images through QDivZero's image generations API and save the image file(s) locally. Pass model (an image serving name or short alias such as h3-image or public:h3-image; names containing ':' are used as-is and short aliases resolve through GET /v1/serving-endpoints; list yours with /qdiv0:serving or qdiv0_serving) and prompt: the tool posts to POST /v1/images/generations, decodes the returned b64_json data and reports the saved path and byte size for each image. Optional fields follow the confirmed API: n (images, default 1), size (for example 1024x1024), quality, style, seed, width, height, num_inference_steps and guidance_scale. outputPath saves a single image to that file, or names numbered files for several images; when omitted images go under a temp folder. The result also shows the resolved serving name, billing lane and, only when the serving catalog reports public_image_price_tiers_eur for that endpoint, the matching per-image price tier and total, labelled as an estimate from the serving catalog; otherwise it says no price is reported. Validation failures warn and send nothing. Needs a personal uk_ key and sends the active account as X-Account-Id. A failed request never claims success; a balance or credits failure names the working billing variant when the serving catalog reports one.";

const IMAGE_PROMPT_SNIPPET =
	"Generate images through QDivZero with qdiv0_image: pass an image serving model or short alias and prompt; it saves the image(s) and reports paths, byte sizes, resolved model, billing lane and catalog price estimate";

const IMAGE_PROMPT_GUIDELINES = [
	"Use qdiv0_image to generate images through QDivZero instead of writing throwaway scripts or calling /v1/images/generations directly.",
	"qdiv0_image needs model (an image serving name or short alias such as h3-image or public:h3-image) and prompt; names containing ':' are used as-is and short aliases resolve through GET /v1/serving-endpoints.",
	"qdiv0_image options follow the confirmed API: n, size (WxH), quality, style, seed, width, height, num_inference_steps, guidance_scale, and outputPath; validation failures warn and send nothing.",
	"qdiv0_image saves a single image to outputPath or numbered files for several images (default temp folder) and reports each saved path and byte size.",
	"qdiv0_image reports the resolved serving name, billing lane and, when public_image_price_tiers_eur is in the serving catalog, the matching per-image price and total as an estimate; when tiers are absent it says no price is reported.",
	"When qdiv0_image fails for balance or credits, report the error and the suggested billing variant; never claim the image was generated.",
];

const IMAGE_PARAMETERS = {
	type: "object" as const,
	properties: {
		model: {
			type: "string",
			description:
				"Image serving endpoint name or short alias, for example h3-image or public:h3-image. Names containing ':' are used as-is; short aliases resolve through GET /v1/serving-endpoints. List serving names with /qdiv0:serving or qdiv0_serving.",
		},
		prompt: {
			type: "string",
			description: "Text prompt for the image(s).",
		},
		n: { type: "integer", minimum: 1, description: "How many images to generate (default 1)." },
		size: { type: "string", description: 'Image size such as "1024x1024".' },
		quality: { type: "string", description: "Optional quality setting accepted by the model." },
		style: { type: "string", description: "Optional style setting accepted by the model." },
		seed: { type: "integer", description: "Optional seed for repeatable generation." },
		width: { type: "integer", minimum: 1, description: "Optional width in pixels." },
		height: { type: "integer", minimum: 1, description: "Optional height in pixels." },
		num_inference_steps: { type: "integer", minimum: 1, description: "Optional number of inference steps." },
		guidance_scale: { type: "number", exclusiveMinimum: 0, description: "Optional guidance scale, a positive number." },
		outputPath: {
			type: "string",
			description:
				"Where to save the image. A single image is written to that file; several images become numbered files with the same base name. Relative paths resolve against the current working directory. When omitted, images are saved under a temp folder.",
		},
	},
	required: ["model", "prompt"],
	additionalProperties: false as const,
};

export function registerImageTools(
	pi: { registerTool(tool: Qdiv0ImageToolDefinition): void },
	options: Qdiv0ImageOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_image",
		label: "qdiv0 image",
		description: IMAGE_TOOL_DESCRIPTION,
		promptSnippet: IMAGE_PROMPT_SNIPPET,
		promptGuidelines: IMAGE_PROMPT_GUIDELINES,
		parameters: IMAGE_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await runImage(params as Qdiv0ImageParams, ctx, options, signal);
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
				...(result.level !== "info" ? { isError: true } : {}),
			};
		},
	});
}
