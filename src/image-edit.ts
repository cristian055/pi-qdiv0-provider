import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { QDIV0_BASE_URL } from "./catalog.ts";
import {
	errorText,
	MISSING_KEY_MESSAGE,
	personalKeyMessage,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import {
	decodeImages,
	imageOutputTargets,
	type Qdiv0ImageToolDefinition,
} from "./image.ts";
import { imageOutputArea, imagePriceReportLines } from "./image-price.ts";
import { mediaBillingHint } from "./media-catalog.ts";
import { resolveMediaModelAlias, type ServingEndpointRecord } from "./model-alias.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import { checkAndConfirmSpend, getActiveSpendTracker, type SpendTracker } from "./spend.ts";
import type { Qdiv0ToolResult } from "./tools.ts";

const IMAGE_EDITS_PATH = "/images/edits";
const NOUN = "image edits";
const MAX_ERROR_MESSAGE_CHARS = 200;

export const IMAGE_EDIT_TIMEOUT_MS = 180_000;
export const MAX_IMAGE_EDIT_BYTES = 50 * 1024 * 1024;
export const ACCEPTED_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;

export const IMAGE_EDIT_USAGE =
	"Usage: /qdiv0:image-edit <model> <image> <prompt> [--mask <path>] [--strength <number>] [--size <WxH>] [--seed <int>] [--steps <int>] [--guidance-scale <number>] [--output <path>]";

export interface Qdiv0ImageEditResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0ImageEditStatLike {
	isFile(): boolean;
	size: number;
}

export interface Qdiv0ImageEditFsOps {
	stat(path: string): Promise<Qdiv0ImageEditStatLike>;
	readFile(path: string): Promise<Buffer>;
	writeFile(path: string, data: Uint8Array): Promise<void>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
}

const defaultFsOps: Qdiv0ImageEditFsOps = {
	stat: (filePath) => stat(filePath),
	readFile: (filePath) => readFile(filePath),
	writeFile: (filePath, data) => writeFile(filePath, data),
	mkdir: (dirPath, options) => mkdir(dirPath, options),
};

export interface Qdiv0ImageEditOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Folder where images are saved when outputPath is omitted; defaults to the OS temp directory. */
	tempDir?: string;
	/** Base directory for relative input and output paths; defaults to ctx.cwd, then process.cwd(). */
	cwd?: string;
	fsOps?: Partial<Qdiv0ImageEditFsOps>;
	/** Request timeout in milliseconds; defaults to 180000. */
	timeoutMs?: number;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export interface Qdiv0ImageEditContext extends Qdiv0KeyContext {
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

export interface Qdiv0ImageEditCommandContext extends Qdiv0ImageEditContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export interface Qdiv0ImageEditParams {
	model?: unknown;
	prompt?: unknown;
	image?: unknown;
	mask?: unknown;
	strength?: unknown;
	size?: unknown;
	seed?: unknown;
	num_inference_steps?: unknown;
	guidance_scale?: unknown;
	outputPath?: unknown;
}

export type Qdiv0ImageEditToolDefinition = Qdiv0ImageToolDefinition;

interface InputImage {
	path: string;
	fileName: string;
	bytes: Buffer;
	mimeType: string;
}

interface PreparedImageEditRequest {
	model: string;
	prompt: string;
	image: InputImage;
	mask?: InputImage;
	strength?: number;
	size?: string;
	seed?: number;
	numInferenceSteps?: number;
	guidanceScale?: number;
	outputPath?: string;
	timeoutMs: number;
}

type PrepareResult =
	| { ok: true; value: PreparedImageEditRequest }
	| { ok: false; result: Qdiv0ImageEditResultText };

function warn(text: string): Qdiv0ImageEditResultText {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0ImageEditResultText {
	return { text, level: "error" };
}

function info(text: string): Qdiv0ImageEditResultText {
	return { text, level: "info" };
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function baseDirectory(ctx: Qdiv0ImageEditContext, options: Qdiv0ImageEditOptions): string {
	return options.cwd ?? ctx.cwd ?? process.cwd();
}

function editFs(options: Qdiv0ImageEditOptions): Qdiv0ImageEditFsOps {
	return { ...defaultFsOps, ...(options.fsOps ?? {}) };
}

function invalid(message: string): PrepareResult {
	return { ok: false, result: warn(`${message} Nothing was sent.`) };
}

function imageMimeType(extension: string): string {
	if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
	if (extension === "webp") return "image/webp";
	return "image/png";
}

type ReadImageResult =
	| { ok: true; value: InputImage }
	| { ok: false; result: Qdiv0ImageEditResultText };

async function readInputImage(
	label: "Image" | "Mask",
	rawPath: string,
	ctx: Qdiv0ImageEditContext,
	options: Qdiv0ImageEditOptions,
	fs: Qdiv0ImageEditFsOps,
): Promise<ReadImageResult> {
	const resolvedPath = resolve(baseDirectory(ctx, options), rawPath);
	let fileStat: Qdiv0ImageEditStatLike;
	try {
		fileStat = await fs.stat(resolvedPath);
	} catch {
		return { ok: false, result: warn(`${label} file not found: ${rawPath}. Nothing was sent.`) };
	}
	if (!fileStat.isFile()) {
		return { ok: false, result: warn(`${label} path is not a file: ${rawPath}. Nothing was sent.`) };
	}
	const extension = extname(resolvedPath).slice(1).toLowerCase();
	if (!(ACCEPTED_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
		const typeLabel = extension.length > 0 ? `.${extension}` : "none";
		return {
			ok: false,
			result: warn(
				`Unsupported image type "${typeLabel}" for ${label.toLowerCase()} ${rawPath}. Accepted types: png, jpg, jpeg, webp. Nothing was sent.`,
			),
		};
	}
	if (!Number.isFinite(fileStat.size) || fileStat.size > MAX_IMAGE_EDIT_BYTES) {
		return {
			ok: false,
			result: warn(
				`${label} file is ${fileStat.size} bytes; the limit is ${MAX_IMAGE_EDIT_BYTES} bytes (50 MiB). Nothing was sent.`,
			),
		};
	}
	let bytes: Buffer;
	try {
		bytes = await fs.readFile(resolvedPath);
	} catch {
		return { ok: false, result: warn(`${label} file is not readable: ${rawPath}. Nothing was sent.`) };
	}
	if (bytes.length === 0) {
		return { ok: false, result: warn(`${label} file is empty: ${rawPath}. Nothing was sent.`) };
	}
	if (bytes.length > MAX_IMAGE_EDIT_BYTES) {
		return {
			ok: false,
			result: warn(
				`${label} file is ${bytes.length} bytes; the limit is ${MAX_IMAGE_EDIT_BYTES} bytes (50 MiB). Nothing was sent.`,
			),
		};
	}
	return {
		ok: true,
		value: {
			path: resolvedPath,
			fileName: basename(resolvedPath),
			bytes,
			mimeType: imageMimeType(extension),
		},
	};
}

async function prepareImageEditRequest(
	params: Qdiv0ImageEditParams,
	ctx: Qdiv0ImageEditContext,
	options: Qdiv0ImageEditOptions,
): Promise<PrepareResult> {
	const model = optionalString(params.model);
	const prompt = typeof params.prompt === "string" && params.prompt.trim().length > 0 ? params.prompt : undefined;
	const image = optionalString(params.image);
	if (!model || !prompt || !image) {
		return { ok: false, result: warn(`${IMAGE_EDIT_USAGE} Nothing was sent.`) };
	}

	let strength: number | undefined;
	if (params.strength !== undefined && params.strength !== null) {
		const value = params.strength;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
			return invalid("strength must be a number between 0 and 1.");
		}
		strength = value;
	}

	let size: string | undefined;
	if (params.size !== undefined && params.size !== null) {
		const value = params.size;
		if (typeof value !== "string" || value.trim().length === 0) {
			return invalid("size must be a non-empty string such as 1024x1024.");
		}
		const trimmed = value.trim();
		const match = /^(\d+)x(\d+)$/i.exec(trimmed);
		if (!match || Number(match[1]) < 1 || Number(match[2]) < 1) {
			return invalid(`Invalid size "${trimmed}". size must look like 1024x1024.`);
		}
		size = trimmed;
	}

	let seed: number | undefined;
	if (params.seed !== undefined && params.seed !== null) {
		const value = params.seed;
		if (typeof value !== "number" || !Number.isInteger(value)) {
			return invalid("seed must be an integer.");
		}
		seed = value;
	}

	let numInferenceSteps: number | undefined;
	if (params.num_inference_steps !== undefined && params.num_inference_steps !== null) {
		const value = params.num_inference_steps;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 200) {
			return invalid("num_inference_steps must be an integer between 1 and 200.");
		}
		numInferenceSteps = value;
	}

	let guidanceScale: number | undefined;
	if (params.guidance_scale !== undefined && params.guidance_scale !== null) {
		const value = params.guidance_scale;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 20) {
			return invalid("guidance_scale must be a number between 0 and 20.");
		}
		guidanceScale = value;
	}

	let outputPath: string | undefined;
	if (params.outputPath !== undefined && params.outputPath !== null) {
		if (typeof params.outputPath !== "string" || params.outputPath.trim().length === 0) {
			return invalid("outputPath must be a non-empty file path.");
		}
		outputPath = resolve(baseDirectory(ctx, options), params.outputPath);
	}

	const fs = editFs(options);
	const imageResult = await readInputImage("Image", image, ctx, options, fs);
	if (!imageResult.ok) return { ok: false, result: imageResult.result };

	let mask: InputImage | undefined;
	if (params.mask !== undefined && params.mask !== null) {
		const rawMask = optionalString(params.mask);
		if (!rawMask) return invalid("mask must be a non-empty file path.");
		const maskResult = await readInputImage("Mask", rawMask, ctx, options, fs);
		if (!maskResult.ok) return { ok: false, result: maskResult.result };
		mask = maskResult.value;
	}

	return {
		ok: true,
		value: {
			model,
			prompt,
			image: imageResult.value,
			mask,
			strength,
			size,
			seed,
			numInferenceSteps,
			guidanceScale,
			outputPath,
			timeoutMs: options.timeoutMs ?? IMAGE_EDIT_TIMEOUT_MS,
		},
	};
}

function tokenize(args: string): string[] {
	const tokens: string[] = [];
	for (const match of args.matchAll(/"([^"]*)"|(\S+)/g)) tokens.push(match[1] ?? match[2] ?? "");
	return tokens;
}

function parseNumeric(value: string): number | string {
	return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

const VALUE_FLAGS: Record<string, keyof Qdiv0ImageEditParams> = {
	"--mask": "mask",
	"--strength": "strength",
	"--size": "size",
	"--seed": "seed",
	"--steps": "num_inference_steps",
	"--guidance-scale": "guidance_scale",
	"--output": "outputPath",
};

const NUMERIC_FLAGS = new Set(["--strength", "--seed", "--steps", "--guidance-scale"]);

function parseCommandArgs(args: string): { params?: Qdiv0ImageEditParams; error?: string } {
	const tokens = tokenize(args);
	const params: Qdiv0ImageEditParams = {};
	const positionals: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token.startsWith("--")) {
			const key = VALUE_FLAGS[token];
			if (!key) return { error: `${IMAGE_EDIT_USAGE} Nothing was sent.` };
			const value = tokens[++i];
			if (value === undefined) return { error: `${IMAGE_EDIT_USAGE} Nothing was sent.` };
			params[key] = NUMERIC_FLAGS.has(token) ? parseNumeric(value) : value;
			continue;
		}
		positionals.push(token);
	}
	const model = positionals[0];
	const image = positionals[1];
	const prompt = positionals.slice(2).join(" ");
	if (!model || !image || prompt.length === 0) {
		return { error: `${IMAGE_EDIT_USAGE} Nothing was sent.` };
	}
	params.model = model;
	params.image = image;
	params.prompt = prompt;
	return { params };
}

function buildForm(prepared: PreparedImageEditRequest): FormData {
	const form = new FormData();
	form.append("model", prepared.model);
	form.append("prompt", prepared.prompt);
	form.append(
		"image",
		new Blob([new Uint8Array(prepared.image.bytes)], { type: prepared.image.mimeType }),
		prepared.image.fileName,
	);
	if (prepared.mask) {
		form.append(
			"mask",
			new Blob([new Uint8Array(prepared.mask.bytes)], { type: prepared.mask.mimeType }),
			prepared.mask.fileName,
		);
	}
	if (prepared.strength !== undefined) form.append("strength", String(prepared.strength));
	if (prepared.size !== undefined) form.append("size", prepared.size);
	if (prepared.seed !== undefined) form.append("seed", String(prepared.seed));
	if (prepared.numInferenceSteps !== undefined) {
		form.append("num_inference_steps", String(prepared.numInferenceSteps));
	}
	if (prepared.guidanceScale !== undefined) form.append("guidance_scale", String(prepared.guidanceScale));
	return form;
}

async function gatewayMessageOf(response: Response): Promise<string | undefined> {
	const raw = await response.text().catch(() => "");
	if (raw.trim().length === 0) return undefined;
	try {
		const payload = JSON.parse(raw) as { message?: unknown; error?: unknown };
		for (const candidate of [payload.message, payload.error]) {
			if (typeof candidate === "string" && candidate.length > 0) {
				return candidate.slice(0, MAX_ERROR_MESSAGE_CHARS);
			}
		}
	} catch {
		// Fall through to the plain text body.
	}
	return raw.trim().slice(0, MAX_ERROR_MESSAGE_CHARS);
}

async function imageEditFailure(
	prepared: PreparedImageEditRequest,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0ImageEditOptions,
	signal: AbortSignal | undefined,
	status: number,
	response: Response,
): Promise<Qdiv0ImageEditResultText> {
	if (status === 401 || status === 403) return fail(personalKeyMessage(NOUN, status));
	const gatewayMessage = await gatewayMessageOf(response);
	const message = `qdiv0 ${NOUN} request returned HTTP ${status}${gatewayMessage ? `: ${gatewayMessage}` : ""}`;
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
	return fail(`Image edit failed: ${message}.${hint ? ` ${hint}` : ""}`);
}

async function runImageEdit(
	params: Qdiv0ImageEditParams,
	ctx: Qdiv0ImageEditContext,
	options: Qdiv0ImageEditOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0ImageEditResultText> {
	const preparedResult = await prepareImageEditRequest(params, ctx, options);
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
	const endpoints: ServingEndpointRecord[] | undefined = resolved.endpoints;
	const tracker = options.spend ?? getActiveSpendTracker();
	if (!prepared.model.startsWith("unlimited:") && !prepared.model.startsWith("public:")) {
		const gate = await checkAndConfirmSpend(ctx as never, tracker, {
			title: "qdiv0 soft budget",
			intent: `Edit image with ${prepared.model}. Known cost is not reported before the request.`,
			model: prepared.model,
			unpriced: true,
			source: "command",
			signal,
		});
		if (!gate.ok) return warn(gate.text);
	}
	tracker.recordMediaAttempt({ kind: "qdiv0_image_edit", model: prepared.model });

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), prepared.timeoutMs);
	const onOuterAbort = () => controller.abort();
	signal?.addEventListener("abort", onOuterAbort, { once: true });

	let payload: unknown;
	try {
		if (signal?.aborted) return warn("qdiv0 image edit request was cancelled.");
		const headers: Record<string, string> = {
			Accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
		};
		if (accountId) headers["X-Account-Id"] = accountId;
		const response = await fetchFn(`${QDIV0_BASE_URL}${IMAGE_EDITS_PATH}`, {
			method: "POST",
			headers,
			body: buildForm(prepared),
			signal: controller.signal,
		});
		if (!response.ok) {
			return await imageEditFailure(prepared, apiKey, accountId, options, signal, response.status, response);
		}
		const raw = await response.text();
		if (raw.trim().length === 0) {
			return fail("Image edit failed: qdiv0 returned an empty response.");
		}
		try {
			payload = JSON.parse(raw) as unknown;
		} catch {
			return fail("Image edit failed: qdiv0 returned an invalid payload.");
		}
	} catch (error) {
		if (signal?.aborted) return warn("qdiv0 image edit request was cancelled.");
		if (controller.signal.aborted) {
			return fail(
				`Image edit failed: the request timed out after ${prepared.timeoutMs} ms (${Math.round(prepared.timeoutMs / 1000)}s).`,
			);
		}
		return fail(`Image edit failed: ${errorText(error)}.`);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
	}

	const decoded = decodeImages(payload, "Image edit");
	if (!decoded.ok) return decoded.result;

	const fs = editFs(options);
	const targets = imageOutputTargets(prepared.model, prepared, decoded.images, options, "qdiv0-image-edit");
	const saved: { path: string; bytes: number }[] = [];
	for (let index = 0; index < decoded.images.length; index++) {
		const image = decoded.images[index]!;
		const target = targets[index]!;
		try {
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, image.bytes);
		} catch (error) {
			return fail(`Image edit failed: could not save the image to ${target}: ${errorText(error)}`);
		}
		saved.push({ path: target, bytes: image.bytes.length });
	}

	const total = saved.length;
	const lines = saved.map((entry, index) =>
		total === 1
			? `Image edited with ${prepared.model}: saved ${entry.path} (${entry.bytes} bytes).`
			: `Image ${index + 1}/${total} edited with ${prepared.model}: saved ${entry.path} (${entry.bytes} bytes).`,
	);
	const priceLines = await imagePriceReportLines({
		model: prepared.model,
		operation: "editing",
		area: imageOutputArea({ size: prepared.size }),
		count: saved.length,
		endpoints,
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
	});
	return info([...lines, ...priceLines].join("\n"));
}

/** The text `/qdiv0:image-edit` notifies for `args`, shared with the `qdiv0_image_edit` tool. */
export async function qdiv0ImageEditResult(
	args: string,
	ctx: Qdiv0ImageEditContext,
	options: Qdiv0ImageEditOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0ImageEditResultText> {
	const parsed = parseCommandArgs(args);
	if (!parsed.params) return warn(parsed.error ?? `${IMAGE_EDIT_USAGE} Nothing was sent.`);
	return runImageEdit(parsed.params, ctx, options, signal);
}

export function registerImageEditCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: Qdiv0ImageEditCommandContext) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0ImageEditOptions = {},
): void {
	pi.registerCommand("qdiv0:image-edit", {
		description: `Edit an image from a local reference photo through QDivZero: ${IMAGE_EDIT_USAGE}`,
		handler: async (args, ctx) => {
			const result = await qdiv0ImageEditResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

const IMAGE_EDIT_TOOL_DESCRIPTION =
	"Edit an image from a local reference photo through QDivZero's image edits API and save the edited image file(s) locally. Pass model (an image serving name or short alias such as h3-image or public:h3-image; names containing ':' are used as-is and short aliases resolve through GET /v1/serving-endpoints; list yours with /qdiv0:serving or qdiv0_serving), prompt, and image (a local file path: png, jpg, jpeg or webp, readable regular file up to 50 MiB). The tool posts multipart/form-data to POST /v1/images/edits with the documented field names model, prompt, image, and optional mask, strength (0-1), size (WIDTHxHEIGHT), seed, num_inference_steps (1-200) and guidance_scale (0-20), decodes the returned b64_json data and reports the saved path and byte size for each image. outputPath saves a single image to that file, or names numbered files for several images; when omitted images go under a temp folder. Every validation failure warns, sends nothing and writes no file. The result also shows the resolved serving name, billing lane and, only when the serving catalog reports public_image_price_tiers_eur for that endpoint, the matching per-image price tier and total, labelled as an estimate from the serving catalog; otherwise it says no price is reported. Needs a personal uk_ key and sends the active account as X-Account-Id. A failed request never claims success; a balance or credits failure names the working billing variant when the serving catalog reports one.";

const IMAGE_EDIT_PROMPT_SNIPPET =
	"Edit an existing local image through QDivZero with qdiv0_image_edit: pass model or short alias, prompt and image; it saves the edited image(s) and reports paths, byte sizes, resolved model, billing lane and catalog price estimate";

const IMAGE_EDIT_PROMPT_GUIDELINES = [
	"Use qdiv0_image_edit to edit a local image through QDivZero instead of writing throwaway scripts or calling /v1/images/edits directly.",
	"qdiv0_image_edit needs model (an image serving name or short alias from /qdiv0:serving, for example h3-image or public:h3-image), prompt, and image (a local png, jpg, jpeg or webp file up to 50 MiB).",
	"qdiv0_image_edit optional fields follow the confirmed API: mask (a local image path), strength (0 to 1), size (WIDTHxHEIGHT), seed, num_inference_steps (1 to 200) and guidance_scale (0 to 20), plus outputPath; validation failures warn and send nothing.",
	"qdiv0_image_edit saves a single image to outputPath or numbered files for several images (default temp folder) and reports each saved path and byte size.",
	"qdiv0_image_edit reports the resolved serving name, billing lane and, when public_image_price_tiers_eur is in the serving catalog, the matching per-image editing price and total as an estimate; when tiers are absent it says no price is reported.",
	"When qdiv0_image_edit fails for balance or credits, report the error and the suggested billing variant; never claim the image was edited.",
];

const IMAGE_EDIT_PARAMETERS = {
	type: "object" as const,
	properties: {
		model: {
			type: "string",
			description:
				"Image serving endpoint name or short alias, for example h3-image or public:h3-image. Names containing ':' are used as-is; short aliases resolve through GET /v1/serving-endpoints. List serving names with /qdiv0:serving or qdiv0_serving.",
		},
		prompt: {
			type: "string",
			description: "Text prompt describing the edit.",
		},
		image: {
			type: "string",
			description:
				"Local path to the source image. It must exist, be a readable regular file, be png, jpg, jpeg or webp, and be at most 50 MiB. Relative paths resolve against the current working directory.",
		},
		mask: {
			type: "string",
			description:
				"Optional local path to a mask image with the same checks as image (readable regular png, jpg, jpeg or webp file, up to 50 MiB).",
		},
		strength: {
			type: "number",
			minimum: 0,
			maximum: 1,
			description: "Denoising strength between 0 and 1; lower values preserve the original image.",
		},
		size: { type: "string", description: 'Output size such as "1024x1024".' },
		seed: { type: "integer", description: "Optional integer random seed." },
		num_inference_steps: {
			type: "integer",
			minimum: 1,
			maximum: 200,
			description: "Optional number of inference steps, an integer from 1 to 200.",
		},
		guidance_scale: {
			type: "number",
			minimum: 0,
			maximum: 20,
			description: "Optional guidance scale from 0 to 20.",
		},
		outputPath: {
			type: "string",
			description:
				"Where to save the edited image. A single image is written to that file; several images become numbered files with the same base name. Relative paths resolve against the current working directory. When omitted, images are saved under a temp folder.",
		},
	},
	required: ["model", "prompt", "image"],
	additionalProperties: false as const,
};

export function registerImageEditTools(
	pi: { registerTool(tool: Qdiv0ImageEditToolDefinition): void },
	options: Qdiv0ImageEditOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_image_edit",
		label: "qdiv0 image edit",
		description: IMAGE_EDIT_TOOL_DESCRIPTION,
		promptSnippet: IMAGE_EDIT_PROMPT_SNIPPET,
		promptGuidelines: IMAGE_EDIT_PROMPT_GUIDELINES,
		parameters: IMAGE_EDIT_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await runImageEdit(params as Qdiv0ImageEditParams, ctx, options, signal);
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
				...(result.level !== "info" ? { isError: true } : {}),
			} satisfies Qdiv0ToolResult;
		},
	});
}
