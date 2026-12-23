import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { QDIV0_BASE_URL } from "./catalog.ts";
import {
	errorText,
	MISSING_KEY_MESSAGE,
	pathSegment,
	personalKeyMessage,
	Qdiv0HttpError,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { isLimitFailure, limitFailureMessage } from "./concurrency.ts";
import { resolveMediaModelAlias } from "./model-alias.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import type { Qdiv0ToolResult } from "./tools.ts";
import { checkAndConfirmSpend, getActiveSpendTracker, type SpendTracker } from "./spend.ts";

const VIDEO_JOBS_PATH = "/video-jobs";
const NOUN = "video jobs";

export const VIDEO_TASKS = ["t2va", "fl2va", "ref2va"] as const;
export const VIDEO_ASPECT_RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
export const VIDEO_SHORT_EDGES = [480, 768] as const;
export const VIDEO_ACTIONS = ["status", "cancel", "download"] as const;

export const DEFAULT_VIDEO_TASK = "t2va";
export const DEFAULT_VIDEO_DURATION = 5;
export const MIN_VIDEO_DURATION = 4;
export const MAX_VIDEO_DURATION = 15;
export const DEFAULT_VIDEO_ASPECT_RATIO = "16:9";
export const MAX_VIDEO_PROMPT_CHARS = 7000;
export const MAX_VIDEO_REFERENCE_BYTES = 30 * 1024 * 1024;
export const MAX_VIDEO_VIDEO_REFERENCE_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_AUDIO_REFERENCE_BYTES = 15 * 1024 * 1024;
export const MAX_VIDEO_REFERENCES_TOTAL_BYTES = 64 * 1024 * 1024;
export const MIN_VIDEO_DIMENSION = 256;
export const MAX_VIDEO_DIMENSION = 5760;
export const MIN_VIDEO_INFERENCE_STEPS = 1;
export const MAX_VIDEO_INFERENCE_STEPS = 200;
export const MAX_VIDEO_FL2VA_IMAGES = 2;
export const MAX_VIDEO_REF2VA_IMAGES = 9;
export const MAX_VIDEO_REF2VA_VIDEOS = 3;
export const MAX_VIDEO_REF2VA_TOTAL = 12;
export const VIDEO_REFERENCE_VIDEO_FORMATS = ["mp4", "mov", "webm", "m4v", "mkv"] as const;
export const DEFAULT_VIDEO_TIMEOUT_MS = 600_000;
export const MIN_VIDEO_TIMEOUT_MS = 5_000;
export const MAX_VIDEO_TIMEOUT_MS = 1_800_000;
export const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000;
export const VIDEO_AUDIO_MODES = ["mix", "replace"] as const;
export const VIDEO_AUDIO_FORMATS = ["wav", "mp3", "m4a", "ogg", "flac"] as const;
export const VIDEO_REFERENCE_AUDIO_FORMATS = VIDEO_AUDIO_FORMATS;
export const VIDEO_LIST_ACTION = "list";
export const DEFAULT_VIDEO_AUDIO_MODE = "mix";
export const DEFAULT_VIDEO_AUDIO_VOLUME = 0.35;

const API_REQUEST_TIMEOUT_MS = 30_000;
const SUBMIT_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export const VIDEO_USAGE =
	"Usage: /qdiv0:video <model> <prompt> [--task t2va|fl2va|ref2va] [--duration 4-15] [--aspect-ratio adaptive|21:9|16:9|4:3|1:1|3:4|9:16] [--short-edge 480|768] [--seed <n>] [--width <px> --height <px>] [--num-inference-steps 1-200] [--flow-shift <n>] [--audio-flow-shift <n>] [--reference <path>]... [--audio-reference <path>] [--audio <path>] [--audio-mode mix|replace] [--video-audio-volume 0-1] [--output <path>] [--no-wait] [--timeout-ms <ms>] or /qdiv0:video --list or /qdiv0:video --job <id> [--action status|cancel|download] [--output <path>]";

export interface Qdiv0VideoResultText {
	text: string;
	level: "info" | "warning" | "error";
	/** True when a warning-level result still carries a usable successful result. */
	advisory?: boolean;
}

export interface Qdiv0VideoStatLike {
	isFile(): boolean;
	size: number;
}

export interface Qdiv0VideoFsOps {
	stat(path: string): Promise<Qdiv0VideoStatLike>;
	readFile(path: string): Promise<Buffer>;
	writeFile(path: string, data: Uint8Array): Promise<void>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
	rename(from: string, to: string): Promise<void>;
	rm(path: string, options?: { force?: boolean }): Promise<void>;
}

const defaultFsOps: Qdiv0VideoFsOps = {
	stat: (filePath) => stat(filePath),
	readFile: (filePath) => readFile(filePath),
	writeFile: (filePath, data) => writeFile(filePath, data),
	mkdir: (dirPath, options) => mkdir(dirPath, options),
	rename: (from, to) => rename(from, to),
	rm: (target, options) => rm(target, options),
};

export interface Qdiv0CommandResult {
	ok: boolean;
	code?: number | null;
	stderr?: string;
	stdout?: string;
	error?: string;
	missing?: boolean;
}

/** Injectable command runner used for ffmpeg; tests pass a fake to stay offline. */
export type Qdiv0CommandRunner = (command: string, args: string[]) => Promise<Qdiv0CommandResult>;

const MAX_CAPTURED_OUTPUT = 200_000;

const defaultFfmpegRunner: Qdiv0CommandRunner = (command, args) =>
	new Promise((resolveRun) => {
		let settled = false;
		const finish = (result: Qdiv0CommandResult) => {
			if (settled) return;
			settled = true;
			resolveRun(result);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			finish({ ok: false, missing: code === "ENOENT", error: errorText(error) });
			return;
		}
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += String(chunk);
			if (stderr.length > MAX_CAPTURED_OUTPUT) stderr = stderr.slice(-MAX_CAPTURED_OUTPUT);
		});
		child.on("error", (error) => {
			const code = (error as NodeJS.ErrnoException).code;
			finish({ ok: false, missing: code === "ENOENT", error: errorText(error), stderr });
		});
		child.on("close", (code) => finish({ ok: code === 0, code, stderr }));
	});

export interface Qdiv0VideoOptions {
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Wait-loop polling interval in milliseconds; defaults to 5000. */
	pollIntervalMs?: number;
	/** Injectable sleep for deterministic wait/timeout tests. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Folder where jobs are saved when outputPath is omitted; defaults to the OS temp directory. */
	tempDir?: string;
	/** Base directory for relative reference and output paths; defaults to ctx.cwd, then process.cwd(). */
	cwd?: string;
	fsOps?: Partial<Qdiv0VideoFsOps>;
	/** Injectable runner for ffmpeg; tests pass a fake to stay offline. */
	ffmpegRunner?: Qdiv0CommandRunner;
}

export interface Qdiv0VideoContext extends Qdiv0KeyContext {
	cwd?: string;
}

export interface Qdiv0VideoCommandContext extends Qdiv0VideoContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export interface Qdiv0VideoParams {
	model?: unknown;
	prompt?: unknown;
	task?: unknown;
	duration?: unknown;
	aspect_ratio?: unknown;
	short_edge?: unknown;
	references?: unknown;
	seed?: unknown;
	width?: unknown;
	height?: unknown;
	num_inference_steps?: unknown;
	flow_shift?: unknown;
	audio_flow_shift?: unknown;
	audio_reference?: unknown;
	outputPath?: unknown;
	wait?: unknown;
	timeoutMs?: unknown;
	jobId?: unknown;
	action?: unknown;
	audio?: unknown;
	audioMode?: unknown;
	videoAudioVolume?: unknown;
}

interface PreparedReference {
	name: string;
	bytes: Buffer;
	mimeType: string;
	kind: "image" | "video";
}

interface ReferenceEntry {
	entry: string;
	resolved: string;
	name: string;
	kind: "image" | "video";
	size: number;
	mimeType: string;
}

interface PreparedAudioReference {
	name: string;
	bytes: Buffer;
	mimeType: string;
}

interface PreparedSubmit {
	model: string;
	prompt: string;
	task: string;
	duration: number;
	aspectRatio: string;
	shortEdge?: number;
	seed?: number;
	width?: number;
	height?: number;
	numInferenceSteps?: number;
	flowShift?: number;
	audioFlowShift?: number;
	references: PreparedReference[];
	audioReference?: PreparedAudioReference;
	warnings: string[];
	outputPath?: string;
	wait: boolean;
	timeoutMs: number;
	audio?: PreparedAudio;
}

interface PreparedAudio {
	path: string;
	mode: "mix" | "replace";
	videoAudioVolume: number;
}

type PrepareResult = { ok: true; value: PreparedSubmit } | { ok: false; result: Qdiv0VideoResultText };

function warn(text: string): Qdiv0VideoResultText {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0VideoResultText {
	return { text, level: "error" };
}

function info(text: string): Qdiv0VideoResultText {
	return { text, level: "info" };
}

function cancelledResult(): Qdiv0VideoResultText {
	return warn("qdiv0 video request was cancelled.");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function display(value: unknown): string {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return "-";
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function statusOf(job: Record<string, unknown>): string {
	return typeof job.status === "string" && job.status.length > 0 ? job.status : "unknown";
}

function jobError(job: Record<string, unknown>): string | undefined {
	return typeof job.error === "string" && job.error.length > 0 ? job.error : undefined;
}

function baseDirectory(ctx: Qdiv0VideoContext, options: Qdiv0VideoOptions): string {
	return options.cwd ?? ctx.cwd ?? process.cwd();
}

function videoFs(options: Qdiv0VideoOptions): Qdiv0VideoFsOps {
	return { ...defaultFsOps, ...(options.fsOps ?? {}) };
}

/** True for a PNG whose pixels can carry transparency (alpha color type or tRNS chunk). */
function pngHasAlpha(bytes: Buffer): boolean {
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (bytes.length < 8) return false;
	for (let index = 0; index < signature.length; index += 1) {
		if (bytes[index] !== signature[index]) return false;
	}
	let offset = 8;
	while (offset + 8 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.toString("ascii", offset + 4, offset + 8);
		const dataStart = offset + 8;
		if (type === "IHDR" && dataStart + 13 <= bytes.length) {
			const colorType = bytes[dataStart + 9];
			if (colorType === 4 || colorType === 6) return true;
		}
		if (type === "tRNS") return true;
		if (type === "IEND") break;
		const next = dataStart + length + 4;
		if (next <= offset || next > bytes.length) break;
		offset = next;
	}
	return false;
}

function referenceMimeType(name: string): string {
	const lower = name.toLowerCase();
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".gif")) return "image/gif";
	return "application/octet-stream";
}

const VIDEO_REFERENCE_MIME_TYPES: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".m4v": "video/x-m4v",
	".mkv": "video/x-matroska",
};

const AUDIO_REFERENCE_MIME_TYPES: Record<string, string> = {
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".flac": "audio/flac",
};

function referenceKindAndMime(name: string): { kind: "image" | "video"; mimeType: string } {
	const ext = extname(name).toLowerCase();
	const videoMime = VIDEO_REFERENCE_MIME_TYPES[ext];
	if (videoMime) return { kind: "video", mimeType: videoMime };
	return { kind: "image", mimeType: referenceMimeType(name) };
}

function safeFileName(jobId: string): string {
	const cleaned = jobId.replace(/[^A-Za-z0-9._-]/g, "_");
	return cleaned.length > 0 ? cleaned : "video";
}

function defaultOutputPath(jobId: string, tempDir: string | undefined): string {
	return join(tempDir ?? tmpdir(), "qdiv0-video", `${safeFileName(jobId)}.mp4`);
}

function sameOrigin(url: string): boolean {
	try {
		return new URL(url).origin === new URL(QDIV0_BASE_URL).origin;
	} catch {
		return false;
	}
}

function resolveDownloadUrl(raw: string): string {
	try {
		return new URL(raw, QDIV0_BASE_URL).toString();
	} catch {
		return raw;
	}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolveSleep, rejectSleep) => {
		if (signal?.aborted) {
			rejectSleep(new Error("aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			rejectSleep(new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolveSleep();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** The `subscription:` variant of a model, or undefined when the model is already subscription-tier. */
function subscriptionVariant(model: string): string | undefined {
	if (model.startsWith("subscription:")) return undefined;
	const bare = model.startsWith("public:") ? model.slice("public:".length) : model;
	return bare.length > 0 ? `subscription:${bare}` : undefined;
}

/** Explains the AI-credit subscription alternative when a failure mentions balance or billing. */
function billingHint(model: string | undefined, message: string | undefined): string | undefined {
	if (!message || !/balance|billing/i.test(message)) return undefined;
	if (!model) return undefined;
	const variant = subscriptionVariant(model);
	if (!variant) return undefined;
	return `Hint: ${model} is billed against the euro balance; use ${variant}, the subscription variant of the same model, which is billed against AI credits.`;
}

function withReferenceWarnings(result: Qdiv0VideoResultText, warnings: string[]): Qdiv0VideoResultText {
	if (warnings.length === 0) return result;
	const level = result.level === "error" ? "error" : "warning";
	const advisory = result.level === "info";
	const wrapped: Qdiv0VideoResultText = { text: `${warnings.join("\n")}\n${result.text}`, level };
	if (advisory) wrapped.advisory = true;
	return wrapped;
}

function submissionHint(message: string | undefined): string {
	const lower = (message ?? "").toLowerCase();
	if (lower.includes("short_edge") || lower.includes("short edge")) {
		return "short_edge is only valid when aspect_ratio is adaptive (480 or 768).";
	}
	if (lower.includes("task")) return "task must be t2va, fl2va or ref2va.";
	if (lower.includes("aspect")) {
		return "aspect_ratio must be one of adaptive, 21:9, 16:9, 4:3, 1:1, 3:4, 9:16.";
	}
	if (lower.includes("duration")) return "duration must be an integer from 4 to 15 seconds.";
	if (lower.includes("prompt")) return "prompt must be at most 7000 characters.";
	if (lower.includes("model")) {
		return "model must be a serving name from /qdiv0:serving, for example h3-release-video or public:h3-lite.";
	}
	if (lower.includes("reference") || lower.includes("image")) {
		return "input_reference images must be readable images; a transparent PNG can fail at the runtime, so flatten it onto an opaque JPEG frame.";
	}
	return "Check the fields named in the message.";
}

async function gatewayMessageOf(response: Response): Promise<string | undefined> {
	try {
		const payload = asRecord(await response.json());
		for (const candidate of [payload?.message, payload?.error]) {
			if (typeof candidate === "string" && candidate.length > 0) return candidate;
		}
	} catch {
		// The error body is not JSON; the HTTP status and hint still explain the failure.
	}
	return undefined;
}

async function prepareReferences(
	raw: unknown,
	task: string,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	fs: Qdiv0VideoFsOps,
): Promise<{ ok: true; entries: ReferenceEntry[]; totalBytes: number } | { ok: false; result: Qdiv0VideoResultText }> {
	if (raw === undefined || raw === null) return { ok: true, entries: [], totalBytes: 0 };
	if (!Array.isArray(raw)) return { ok: false, result: warn("references must be an array of local image paths. Nothing was sent.") };
	const baseDir = baseDirectory(ctx, options);
	const entries: ReferenceEntry[] = [];
	let totalBytes = 0;
	for (const entry of raw) {
		if (typeof entry !== "string" || entry.trim().length === 0) {
			return { ok: false, result: warn("Reference image path must be a non-empty string. Nothing was sent.") };
		}
		const resolved = resolve(baseDir, entry);
		const { kind, mimeType } = referenceKindAndMime(entry);
		let fileStat: Qdiv0VideoStatLike;
		try {
			fileStat = await fs.stat(resolved);
		} catch {
			return { ok: false, result: warn(`Reference ${kind} not found: ${entry}. Nothing was sent.`) };
		}
		if (!fileStat.isFile()) {
			return { ok: false, result: warn(`Reference ${kind} is not a file: ${entry}. Nothing was sent.`) };
		}
		const limit = kind === "video" ? MAX_VIDEO_VIDEO_REFERENCE_BYTES : MAX_VIDEO_REFERENCE_BYTES;
		const limitLabel = kind === "video" ? "50 MB" : "30 MB";
		if (!Number.isFinite(fileStat.size) || fileStat.size > limit) {
			return {
				ok: false,
				result: warn(
					`Reference ${kind} ${entry} is ${fileStat.size} bytes; the limit is ${limit} bytes (${limitLabel}). Nothing was sent.`,
				),
			};
		}
		totalBytes += fileStat.size;
		entries.push({ entry, resolved, name: basename(resolved), kind, size: fileStat.size, mimeType });
	}
	const images = entries.filter((item) => item.kind === "image");
	const videos = entries.filter((item) => item.kind === "video");
	if (task !== "ref2va" && videos.length > 0) {
		return {
			ok: false,
			result: warn(
				`Video reference ${videos[0]!.entry} is only supported with task ref2va (got "${task}"). Nothing was sent.`,
			),
		};
	}
	if (task === "fl2va" && images.length > MAX_VIDEO_FL2VA_IMAGES) {
		return {
			ok: false,
			result: warn(
				`FL2VA accepts at most ${MAX_VIDEO_FL2VA_IMAGES} image references (got ${images.length}). Nothing was sent.`,
			),
		};
	}
	if (task === "ref2va") {
		if (images.length > MAX_VIDEO_REF2VA_IMAGES) {
			return {
				ok: false,
				result: warn(
					`Ref2VA accepts at most ${MAX_VIDEO_REF2VA_IMAGES} image references (got ${images.length}). Nothing was sent.`,
				),
			};
		}
		if (videos.length > MAX_VIDEO_REF2VA_VIDEOS) {
			return {
				ok: false,
				result: warn(
					`Ref2VA accepts at most ${MAX_VIDEO_REF2VA_VIDEOS} video references (got ${videos.length}). Nothing was sent.`,
				),
			};
		}
		if (entries.length > MAX_VIDEO_REF2VA_TOTAL) {
			return {
				ok: false,
				result: warn(
					`Ref2VA accepts at most ${MAX_VIDEO_REF2VA_TOTAL} references in total (got ${entries.length}). Nothing was sent.`,
				),
			};
		}
	}
	return { ok: true, entries, totalBytes };
}

async function prepareAudioReference(
	raw: unknown,
	task: string,
	visualReferences: number,
	referencesBytes: number,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	fs: Qdiv0VideoFsOps,
): Promise<{ ok: true; audioReference?: PreparedAudioReference } | { ok: false; result: Qdiv0VideoResultText }> {
	if (raw === undefined || raw === null) return { ok: true };
	if (typeof raw !== "string" || raw.trim().length === 0) {
		return audioInvalid("audio_reference must be a non-empty file path.");
	}
	const rawPath = raw.trim();
	if (task !== "ref2va") {
		return audioInvalid(`audio_reference is only valid with task ref2va (got "${task}").`);
	}
	if (visualReferences === 0) {
		return audioInvalid("audio_reference requires at least one image or video reference.");
	}
	const resolved = resolve(baseDirectory(ctx, options), rawPath);
	const ext = extname(resolved).toLowerCase();
	const format = ext.startsWith(".") ? ext.slice(1) : ext;
	if (!(VIDEO_REFERENCE_AUDIO_FORMATS as readonly string[]).includes(format)) {
		return audioInvalid(
			`Unsupported audio reference format "${ext || "(none)"}". Supported audio reference formats: ${VIDEO_REFERENCE_AUDIO_FORMATS.join(", ")}.`,
		);
	}
	let fileStat: Qdiv0VideoStatLike;
	try {
		fileStat = await fs.stat(resolved);
	} catch {
		return audioInvalid(`Audio reference not found: ${rawPath}.`);
	}
	if (!fileStat.isFile()) return audioInvalid(`Audio reference is not a file: ${rawPath}.`);
	if (!Number.isFinite(fileStat.size) || fileStat.size > MAX_VIDEO_AUDIO_REFERENCE_BYTES) {
		return audioInvalid(
			`Audio reference ${rawPath} is ${fileStat.size} bytes; the limit is ${MAX_VIDEO_AUDIO_REFERENCE_BYTES} bytes (15 MB).`,
		);
	}
	const total = referencesBytes + fileStat.size;
	if (total > MAX_VIDEO_REFERENCES_TOTAL_BYTES) {
		return audioInvalid(
			`References and audio reference total ${total} bytes; the limit is ${MAX_VIDEO_REFERENCES_TOTAL_BYTES} bytes (64 MB).`,
		);
	}
	let bytes: Buffer;
	try {
		bytes = await fs.readFile(resolved);
	} catch {
		return audioInvalid(`Audio reference is not readable: ${rawPath}.`);
	}
	const mimeType = AUDIO_REFERENCE_MIME_TYPES[ext] ?? "application/octet-stream";
	return { ok: true, audioReference: { name: basename(resolved), bytes, mimeType } };
}

async function materializeReferences(
	entries: ReferenceEntry[],
	fs: Qdiv0VideoFsOps,
): Promise<
	| { ok: true; references: PreparedReference[]; warnings: string[] }
	| { ok: false; result: Qdiv0VideoResultText }
> {
	const references: PreparedReference[] = [];
	const warnings: string[] = [];
	for (const item of entries) {
		let bytes: Buffer;
		try {
			bytes = await fs.readFile(item.resolved);
		} catch {
			return {
				ok: false,
				result: warn(`Reference ${item.kind} is not readable: ${item.entry}. Nothing was sent.`),
			};
		}
		if (item.kind === "image" && pngHasAlpha(bytes)) {
			warnings.push(
				`Warning: reference image ${item.entry} has an alpha channel (transparent PNG). The runtime may accept it and then fail after a few seconds with "Video generation failed at the runtime"; flatten transparent logos onto an opaque background (JPEG or opaque PNG) before submitting.`,
			);
		}
		references.push({ name: item.name, bytes, mimeType: item.mimeType, kind: item.kind });
	}
	return { ok: true, references, warnings };
}

function audioInvalid(message: string): { ok: false; result: Qdiv0VideoResultText } {
	return { ok: false, result: warn(`${message} Nothing was sent.`) };
}

async function prepareAudioOptions(
	params: Qdiv0VideoParams,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	fs: Qdiv0VideoFsOps,
): Promise<{ ok: true; audio?: PreparedAudio } | { ok: false; result: Qdiv0VideoResultText }> {
	const rawAudio = params.audio;
	const hasAudioField = rawAudio !== undefined && rawAudio !== null;
	const rawMode = params.audioMode;
	const hasModeField = rawMode !== undefined && rawMode !== null;
	const rawVolume = params.videoAudioVolume;
	const hasVolumeField = rawVolume !== undefined && rawVolume !== null;
	if (!hasAudioField) {
		if (hasModeField) return audioInvalid("audioMode requires audio.");
		if (hasVolumeField) return audioInvalid("videoAudioVolume requires audio.");
		return { ok: true };
	}
	if (typeof rawAudio !== "string" || rawAudio.trim().length === 0) {
		return audioInvalid("audio must be a non-empty file path.");
	}
	const rawPath = rawAudio.trim();
	let mode: "mix" | "replace" = DEFAULT_VIDEO_AUDIO_MODE;
	if (hasModeField) {
		if (typeof rawMode !== "string" || !(VIDEO_AUDIO_MODES as readonly string[]).includes(rawMode)) {
			return audioInvalid(`Invalid audioMode "${String(rawMode)}". audioMode must be mix or replace.`);
		}
		mode = rawMode as "mix" | "replace";
	}
	let videoAudioVolume = DEFAULT_VIDEO_AUDIO_VOLUME;
	if (hasVolumeField) {
		if (typeof rawVolume !== "number" || !Number.isFinite(rawVolume) || rawVolume < 0 || rawVolume > 1) {
			return audioInvalid("Invalid videoAudioVolume. videoAudioVolume must be a number from 0 to 1.");
		}
		if (mode === "replace") {
			return audioInvalid('videoAudioVolume is only valid with audioMode "mix".');
		}
		videoAudioVolume = rawVolume;
	}
	const resolved = resolve(baseDirectory(ctx, options), rawPath);
	let fileStat: Qdiv0VideoStatLike;
	try {
		fileStat = await fs.stat(resolved);
	} catch {
		return audioInvalid(`Audio file not found: ${rawPath}.`);
	}
	if (!fileStat.isFile()) return audioInvalid(`Audio path is not a file: ${rawPath}.`);
	const ext = extname(resolved).toLowerCase();
	const format = ext.startsWith(".") ? ext.slice(1) : ext;
	if (!(VIDEO_AUDIO_FORMATS as readonly string[]).includes(format)) {
		return audioInvalid(
			`Unsupported audio format "${ext || "(none)"}". Supported audio formats: wav, mp3, m4a, ogg, flac.`,
		);
	}
	try {
		await fs.readFile(resolved);
	} catch {
		return audioInvalid(`Audio file is not readable: ${rawPath}.`);
	}
	return { ok: true, audio: { path: resolved, mode, videoAudioVolume } };
}

function collectDurationSeconds(stderr: string): number | undefined {
	const durations: number[] = [];
	for (const match of stderr.matchAll(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)) {
		const hours = Number(match[1] ?? 0);
		const minutes = Number(match[2] ?? 0);
		const seconds = Number(match[3] ?? 0);
		if ([hours, minutes, seconds].every((value) => Number.isFinite(value))) {
			durations.push(hours * 3600 + minutes * 60 + seconds);
		}
	}
	if (durations.length > 0) return Math.min(...durations);
	let lastTime: number | undefined;
	for (const match of stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)) {
		const hours = Number(match[1] ?? 0);
		const minutes = Number(match[2] ?? 0);
		const seconds = Number(match[3] ?? 0);
		if ([hours, minutes, seconds].every((value) => Number.isFinite(value))) {
			lastTime = hours * 3600 + minutes * 60 + seconds;
		}
	}
	return lastTime;
}

function formatDurationSeconds(seconds: number): string {
	return String(Math.round(seconds * 100) / 100);
}

function buildFfmpegArgs(audio: PreparedAudio, rawVideoPath: string, partialOutputPath: string): string[] {
	const inputs = ["-y", "-i", rawVideoPath, "-i", audio.path];
	if (audio.mode === "replace") {
		return [
			...inputs,
			"-map", "0:v:0",
			"-map", "1:a:0",
			"-c:v", "copy",
			"-c:a", "aac",
			"-b:a", "192k",
			"-ar", "48000",
			"-ac", "2",
			"-shortest",
			partialOutputPath,
		];
	}
	const filter = `[0:a:0]volume=${audio.videoAudioVolume}[videoaudio];[1:a:0]volume=1.0[voice];[videoaudio][voice]amix=inputs=2:duration=shortest:dropout_transition=0:normalize=0[mixed]`;
	return [
		...inputs,
		"-filter_complex", filter,
		"-map", "0:v:0",
		"-map", "[mixed]",
		"-c:v", "copy",
		"-c:a", "aac",
		"-b:a", "192k",
		"-ar", "48000",
		"-ac", "2",
		"-shortest",
		partialOutputPath,
	];
}

function lastOutputLine(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.length > 0 ? lines[lines.length - 1] : undefined;
}

async function cleanupPaths(fs: Qdiv0VideoFsOps, paths: string[]): Promise<void> {
	for (const target of paths) {
		try {
			await fs.rm(target, { force: true });
		} catch {
			// Best-effort cleanup: the error path already reports the failure.
		}
	}
}

function audioOutputPath(jobId: string, tempDir: string | undefined): string {
	const native = defaultOutputPath(jobId, tempDir);
	const stem = native.toLowerCase().endsWith(".mp4") ? native.slice(0, -4) : native;
	return `${stem}-with-audio.mp4`;
}

async function combineVideoAudio(
	jobId: string,
	rawVideoPath: string,
	finalPath: string,
	audio: PreparedAudio,
	fs: Qdiv0VideoFsOps,
	options: Qdiv0VideoOptions,
): Promise<Qdiv0VideoResultText> {
	const runner = options.ffmpegRunner ?? defaultFfmpegRunner;
	const partialPath = join(dirname(finalPath), `.${basename(finalPath)}.${randomUUID()}.partial.mp4`);
	let runnerResult: Qdiv0CommandResult;
	try {
		runnerResult = await runner("ffmpeg", buildFfmpegArgs(audio, rawVideoPath, partialPath));
	} catch (error) {
		runnerResult = { ok: false, error: errorText(error) };
	}
	if (!runnerResult.ok) {
		await cleanupPaths(fs, [partialPath, rawVideoPath]);
		const missing = runnerResult.missing === true || /ENOENT|not found|no such file/i.test(runnerResult.error ?? "");
		if (missing) {
			return fail(
				`Audio combine failed: ffmpeg is required but was not found on PATH (${runnerResult.error ?? "ENOENT"}). Install ffmpeg and try again; no combined or partial file was left.`,
			);
		}
		const detail =
			lastOutputLine(runnerResult.stderr) ??
			runnerResult.error ??
			`exit status ${runnerResult.code ?? "unknown"}`;
		return fail(`Audio combine failed: ffmpeg exited with an error: ${detail}. No combined or partial file was left.`);
	}
	try {
		await fs.rename(partialPath, finalPath);
	} catch (error) {
		await cleanupPaths(fs, [partialPath, rawVideoPath]);
		return fail(`Audio combine failed: could not move the combined video to ${finalPath}: ${errorText(error)}`);
	}
	await cleanupPaths(fs, [rawVideoPath]);
	const durationSeconds = collectDurationSeconds(runnerResult.stderr ?? "");
	const durationText = durationSeconds === undefined ? "duration unknown" : `duration ${formatDurationSeconds(durationSeconds)}s`;
	let sizeText = "?";
	try {
		const finalStat = await fs.stat(finalPath);
		sizeText = String(finalStat.size);
	} catch {
		sizeText = "?";
	}
	const modeText =
		audio.mode === "mix"
			? `mixed with voice at 1.0 and video audio at ${audio.videoAudioVolume}`
			: "replaced with voice";
	return info(`Video job ${jobId} succeeded: saved ${finalPath} (${sizeText} bytes, ${durationText}; audio ${modeText}).`);
}

async function prepareSubmit(
	params: Qdiv0VideoParams,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
): Promise<PrepareResult> {
	const model = optionalString(params.model);
	const prompt = typeof params.prompt === "string" && params.prompt.trim().length > 0 ? params.prompt : undefined;
	if (!model || !prompt) return { ok: false, result: warn(VIDEO_USAGE) };

	if (prompt.length > MAX_VIDEO_PROMPT_CHARS) {
		return {
			ok: false,
			result: warn(
				`The prompt is ${prompt.length} characters; the QDivZero video API accepts at most ${MAX_VIDEO_PROMPT_CHARS} characters. Nothing was sent.`,
			),
		};
	}

	let task: string = DEFAULT_VIDEO_TASK;
	if (params.task !== undefined && params.task !== null) {
		if (typeof params.task !== "string" || !(VIDEO_TASKS as readonly string[]).includes(params.task)) {
			return {
				ok: false,
				result: warn(`Invalid task "${String(params.task)}". task must be t2va, fl2va or ref2va. Nothing was sent.`),
			};
		}
		task = params.task;
	}

	let duration: number = DEFAULT_VIDEO_DURATION;
	if (params.duration !== undefined && params.duration !== null) {
		const value = params.duration;
		if (
			typeof value !== "number" ||
			!Number.isInteger(value) ||
			value < MIN_VIDEO_DURATION ||
			value > MAX_VIDEO_DURATION
		) {
			return {
				ok: false,
				result: warn(
					`Invalid duration ${String(value)}. duration must be an integer from ${MIN_VIDEO_DURATION} to ${MAX_VIDEO_DURATION} seconds. Nothing was sent.`,
				),
			};
		}
		duration = value;
	}

	let aspectRatio: string = DEFAULT_VIDEO_ASPECT_RATIO;
	if (params.aspect_ratio !== undefined && params.aspect_ratio !== null) {
		if (
			typeof params.aspect_ratio !== "string" ||
			!(VIDEO_ASPECT_RATIOS as readonly string[]).includes(params.aspect_ratio)
		) {
			return {
				ok: false,
				result: warn(
					`Invalid aspect_ratio "${String(params.aspect_ratio)}". aspect_ratio must be one of ${VIDEO_ASPECT_RATIOS.join(", ")}. Nothing was sent.`,
				),
			};
		}
		aspectRatio = params.aspect_ratio;
	}

	let shortEdge: number | undefined;
	if (params.short_edge !== undefined && params.short_edge !== null) {
		const value = params.short_edge;
		if (typeof value !== "number" || !(VIDEO_SHORT_EDGES as readonly number[]).includes(value)) {
			return {
				ok: false,
				result: warn(`Invalid short_edge ${String(value)}. short_edge must be 480 or 768. Nothing was sent.`),
			};
		}
		if (aspectRatio !== "adaptive") {
			return {
				ok: false,
				result: warn(
					`short_edge requires aspect_ratio "adaptive" (got "${aspectRatio}"). Nothing was sent.`,
				),
			};
		}
		shortEdge = value;
	}

	let seed: number | undefined;
	if (params.seed !== undefined && params.seed !== null) {
		const value = params.seed;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
			return {
				ok: false,
				result: warn(`Invalid seed ${String(value)}. seed must be an integer >= 0. Nothing was sent.`),
			};
		}
		seed = value;
	}

	let width: number | undefined;
	let height: number | undefined;
	const hasWidth = params.width !== undefined && params.width !== null;
	const hasHeight = params.height !== undefined && params.height !== null;
	if (hasWidth !== hasHeight) {
		return { ok: false, result: warn("width and height must be provided together. Nothing was sent.") };
	}
	if (hasWidth && hasHeight) {
		const widthValue = params.width;
		if (
			typeof widthValue !== "number" ||
			!Number.isInteger(widthValue) ||
			widthValue < MIN_VIDEO_DIMENSION ||
			widthValue > MAX_VIDEO_DIMENSION
		) {
			return {
				ok: false,
				result: warn(
					`Invalid width ${String(widthValue)}. width must be an integer from ${MIN_VIDEO_DIMENSION} to ${MAX_VIDEO_DIMENSION}. Nothing was sent.`,
				),
			};
		}
		const heightValue = params.height;
		if (
			typeof heightValue !== "number" ||
			!Number.isInteger(heightValue) ||
			heightValue < MIN_VIDEO_DIMENSION ||
			heightValue > MAX_VIDEO_DIMENSION
		) {
			return {
				ok: false,
				result: warn(
					`Invalid height ${String(heightValue)}. height must be an integer from ${MIN_VIDEO_DIMENSION} to ${MAX_VIDEO_DIMENSION}. Nothing was sent.`,
				),
			};
		}
		width = widthValue;
		height = heightValue;
	}

	let numInferenceSteps: number | undefined;
	if (params.num_inference_steps !== undefined && params.num_inference_steps !== null) {
		const value = params.num_inference_steps;
		if (
			typeof value !== "number" ||
			!Number.isInteger(value) ||
			value < MIN_VIDEO_INFERENCE_STEPS ||
			value > MAX_VIDEO_INFERENCE_STEPS
		) {
			return {
				ok: false,
				result: warn(
					`Invalid num_inference_steps ${String(value)}. num_inference_steps must be an integer from ${MIN_VIDEO_INFERENCE_STEPS} to ${MAX_VIDEO_INFERENCE_STEPS}. Nothing was sent.`,
				),
			};
		}
		numInferenceSteps = value;
	}

	let flowShift: number | undefined;
	if (params.flow_shift !== undefined && params.flow_shift !== null) {
		const value = params.flow_shift;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			return {
				ok: false,
				result: warn(`Invalid flow_shift ${String(value)}. flow_shift must be a number >= 0. Nothing was sent.`),
			};
		}
		flowShift = value;
	}

	let audioFlowShift: number | undefined;
	if (params.audio_flow_shift !== undefined && params.audio_flow_shift !== null) {
		const value = params.audio_flow_shift;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			return {
				ok: false,
				result: warn(
					`Invalid audio_flow_shift ${String(value)}. audio_flow_shift must be a number >= 0. Nothing was sent.`,
				),
			};
		}
		audioFlowShift = value;
	}

	let wait = true;
	if (params.wait !== undefined && params.wait !== null) {
		if (typeof params.wait !== "boolean") {
			return { ok: false, result: warn("wait must be true or false. Nothing was sent.") };
		}
		wait = params.wait;
	}

	let timeoutMs: number = DEFAULT_VIDEO_TIMEOUT_MS;
	if (params.timeoutMs !== undefined && params.timeoutMs !== null) {
		const value = params.timeoutMs;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			return {
				ok: false,
				result: warn(`Invalid timeoutMs ${String(value)}. timeoutMs must be a number of milliseconds. Nothing was sent.`),
			};
		}
		timeoutMs = Math.min(MAX_VIDEO_TIMEOUT_MS, Math.max(MIN_VIDEO_TIMEOUT_MS, Math.trunc(value)));
	}

	let outputPath: string | undefined;
	if (params.outputPath !== undefined && params.outputPath !== null) {
		if (typeof params.outputPath !== "string" || params.outputPath.trim().length === 0) {
			return { ok: false, result: warn("outputPath must be a non-empty file path. Nothing was sent.") };
		}
		outputPath = resolve(baseDirectory(ctx, options), params.outputPath);
	}

	const fs = videoFs(options);
	const referencesResult = await prepareReferences(params.references, task, ctx, options, fs);
	if (!referencesResult.ok) return { ok: false, result: referencesResult.result };
	if (referencesResult.totalBytes > MAX_VIDEO_REFERENCES_TOTAL_BYTES) {
		return {
			ok: false,
			result: warn(
				`References and audio reference total ${referencesResult.totalBytes} bytes; the limit is ${MAX_VIDEO_REFERENCES_TOTAL_BYTES} bytes (64 MB). Nothing was sent.`,
			),
		};
	}
	const audioReferenceResult = await prepareAudioReference(
		params.audio_reference,
		task,
		referencesResult.entries.length,
		referencesResult.totalBytes,
		ctx,
		options,
		fs,
	);
	if (!audioReferenceResult.ok) return { ok: false, result: audioReferenceResult.result };
	const referencesMaterialized = await materializeReferences(referencesResult.entries, fs);
	if (!referencesMaterialized.ok) return { ok: false, result: referencesMaterialized.result };
	const audioResult = await prepareAudioOptions(params, ctx, options, fs);
	if (!audioResult.ok) return { ok: false, result: audioResult.result };

	return {
		ok: true,
		value: {
			model,
			prompt,
			task,
			duration,
			aspectRatio,
			shortEdge,
			seed,
			width,
			height,
			numInferenceSteps,
			flowShift,
			audioFlowShift,
			references: referencesMaterialized.references,
			audioReference: audioReferenceResult.audioReference,
			warnings: referencesMaterialized.warnings,
			outputPath,
			wait,
			timeoutMs,
			audio: audioResult.audio,
		},
	};
}

function buildSubmitForm(prepared: PreparedSubmit): FormData {
	const form = new FormData();
	form.append("model", prepared.model);
	form.append("task", prepared.task);
	form.append("prompt", prepared.prompt);
	form.append("duration", String(prepared.duration));
	form.append("aspect_ratio", prepared.aspectRatio);
	if (prepared.shortEdge !== undefined) form.append("short_edge", String(prepared.shortEdge));
	if (prepared.seed !== undefined) form.append("seed", String(prepared.seed));
	if (prepared.width !== undefined && prepared.height !== undefined) {
		form.append("width", String(prepared.width));
		form.append("height", String(prepared.height));
	}
	if (prepared.numInferenceSteps !== undefined) {
		form.append("num_inference_steps", String(prepared.numInferenceSteps));
	}
	if (prepared.flowShift !== undefined) form.append("flow_shift", String(prepared.flowShift));
	if (prepared.audioFlowShift !== undefined) {
		form.append("audio_flow_shift", String(prepared.audioFlowShift));
	}
	for (const reference of prepared.references) {
		const blob = new Blob([new Uint8Array(reference.bytes)], { type: reference.mimeType });
		form.append("input_reference", blob, reference.name);
	}
	if (prepared.audioReference) {
		const blob = new Blob([new Uint8Array(prepared.audioReference.bytes)], {
			type: prepared.audioReference.mimeType,
		});
		form.append("audio_reference", blob, prepared.audioReference.name);
	}
	return form;
}

interface SubmitOutcome {
	ok: boolean;
	job?: Record<string, unknown>;
	result?: Qdiv0VideoResultText;
}

async function submitVideoJob(
	prepared: PreparedSubmit,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
): Promise<SubmitOutcome> {
	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS);
	const onOuterAbort = () => controller.abort();
	signal?.addEventListener("abort", onOuterAbort, { once: true });
	try {
		if (signal?.aborted) {
			controller.abort();
			return { ok: false, result: cancelledResult() };
		}
		const headers: Record<string, string> = {
			Accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
			"Idempotency-Key": randomUUID(),
		};
		if (accountId) headers["X-Account-Id"] = accountId;
		const response = await fetchFn(`${QDIV0_BASE_URL}${VIDEO_JOBS_PATH}`, {
			method: "POST",
			headers,
			body: buildSubmitForm(prepared),
			signal: controller.signal,
		});
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				return { ok: false, result: fail(personalKeyMessage(NOUN, response.status)) };
			}
			const message = await gatewayMessageOf(response);
			if (isLimitFailure({ status: response.status, message })) {
				const detail = message ? `: ${message}` : "";
				return {
					ok: false,
					result: fail(
						`Video job was not created. ${limitFailureMessage({ status: response.status, detail })}`,
					),
				};
			}
			const detail = message ? `: ${message}` : "";
			const billing = billingHint(prepared.model, message);
			return {
				ok: false,
				result: fail(
					`Video job was not created (HTTP ${response.status})${detail}. Hint: ${submissionHint(message)}${billing ? ` ${billing}` : ""}`,
				),
			};
		}
		const raw = await response.text();
		if (raw.trim().length === 0) {
			return { ok: false, result: fail("qdiv0 video job submission returned an empty payload.") };
		}
		let payload: unknown;
		try {
			payload = JSON.parse(raw) as unknown;
		} catch {
			return { ok: false, result: fail("qdiv0 video job submission returned an invalid payload.") };
		}
		const job = asRecord(payload);
		if (!job) return { ok: false, result: fail("qdiv0 video job submission returned an invalid payload.") };
		if (typeof job.id !== "string" || job.id.length === 0) {
			return { ok: false, result: fail("qdiv0 video job submission returned no job id.") };
		}
		return { ok: true, job };
	} catch (error) {
		if (signal?.aborted) return { ok: false, result: cancelledResult() };
		if (controller.signal.aborted) {
			return {
				ok: false,
				result: fail(
					`qdiv0 video job submission timed out after ${Math.round(SUBMIT_TIMEOUT_MS / 1000)}s; the job may still have been created. Check the QDivZero console before submitting again.`,
				),
			};
		}
		return { ok: false, result: fail(`Could not submit qdiv0 video job: ${errorText(error)}`) };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
	}
}

async function readJob(
	jobId: string,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	const payload = await qdiv0Request({
		apiKey,
		method: "GET",
		path: `${VIDEO_JOBS_PATH}/${pathSegment(jobId)}`,
		accountId,
		fetch: options.fetchImpl,
		signal,
		noun: "video job",
		timeoutMs: API_REQUEST_TIMEOUT_MS,
	});
	const job = asRecord(payload);
	if (!job) throw new Error("qdiv0 video job request returned an invalid payload");
	return job;
}

function requestFailure(action: string, error: unknown, jobId?: string): Qdiv0VideoResultText {
	if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
		return fail(personalKeyMessage(NOUN, error.status));
	}
	const suffix = jobId ? ` ${jobId}` : "";
	return fail(`Could not ${action} qdiv0 video job${suffix}: ${errorText(error)}`);
}

type WaitOutcome =
	| { kind: "succeeded"; job: Record<string, unknown> }
	| { kind: "failed"; job: Record<string, unknown> }
	| { kind: "cancelled"; job: Record<string, unknown> }
	| { kind: "timeout"; job: Record<string, unknown>; waited: number };

async function waitForJob(
	jobId: string,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<WaitOutcome> {
	const sleep = options.sleep ?? defaultSleep;
	const pollInterval = Math.max(1, Math.floor(options.pollIntervalMs ?? DEFAULT_VIDEO_POLL_INTERVAL_MS));
	let waited = 0;
	while (true) {
		const job = await readJob(jobId, apiKey, accountId, options, signal);
		const status = statusOf(job);
		if (status === "succeeded") return { kind: "succeeded", job };
		if (status === "failed") return { kind: "failed", job };
		if (status === "cancelled") return { kind: "cancelled", job };
		if (waited >= timeoutMs) return { kind: "timeout", job, waited };
		const step = Math.min(pollInterval, timeoutMs - waited);
		await sleep(step, signal);
		waited += step;
	}
}

function failedResult(
	jobId: string,
	job: Record<string, unknown>,
	fallbackModel?: string,
): Qdiv0VideoResultText {
	const error = jobError(job);
	const model = typeof job.model === "string" && job.model.length > 0 ? job.model : fallbackModel;
	const hint = billingHint(model, error);
	return fail(`Video job ${jobId} failed: ${error ?? "the job reported no error text"}.${hint ? ` ${hint}` : ""}`);
}

function timeoutResult(jobId: string, job: Record<string, unknown>, waited: number): Qdiv0VideoResultText {
	const status = statusOf(job);
	return warn(
		`Video job ${jobId} is still running (status ${status}) after waiting ${waited} ms. It was not cancelled or resubmitted. Check it later with /qdiv0:video --job ${jobId} --action status or qdiv0_video with jobId "${jobId}" and action "status".`,
	);
}

function submittedText(job: Record<string, unknown>): string {
	const id = display(job.id);
	const parts = [`id=${id}`, `status=${statusOf(job)}`, `model=${display(job.model)}`];
	if (typeof job.task === "string") parts.push(`task=${job.task}`);
	if (typeof job.duration === "number") parts.push(`duration=${job.duration}s`);
	if (typeof job.aspect_ratio === "string") parts.push(`aspect_ratio=${job.aspect_ratio}`);
	return `Video job submitted: ${parts.join(" · ")}. Check later with /qdiv0:video --job ${id} --action status or qdiv0_video with jobId "${id}" and action "status".`;
}

function statusResult(jobId: string, job: Record<string, unknown>): Qdiv0VideoResultText {
	const status = statusOf(job);
	const parts = [
		`status=${status}`,
		`model=${display(job.model)}`,
		`task=${display(job.task)}`,
		`duration=${display(job.duration)}s`,
		`aspect_ratio=${display(job.aspect_ratio)}`,
	];
	if (job.cancel_requested === true) parts.push("cancel_requested=true");
	const error = jobError(job);
	if (error) parts.push(`error=${error}`);
	return { text: `Video job ${jobId}: ${parts.join(" · ")}`, level: status === "failed" ? "error" : "info" };
}

function cancelResult(jobId: string, job: Record<string, unknown>): Qdiv0VideoResultText {
	const parts = [`status=${statusOf(job)}`];
	if (job.cancel_requested === true) parts.push("cancel_requested=true");
	return info(`Video job ${jobId}: ${parts.join(" · ")}`);
}

async function downloadJob(
	jobId: string,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
	outputPath: string | undefined,
	audio?: PreparedAudio,
): Promise<Qdiv0VideoResultText> {
	let contentPayload: unknown;
	try {
		contentPayload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: `${VIDEO_JOBS_PATH}/${pathSegment(jobId)}/content`,
			accountId,
			fetch: options.fetchImpl,
			signal,
			noun: "video job content",
			timeoutMs: API_REQUEST_TIMEOUT_MS,
		});
	} catch (error) {
		if (signal?.aborted) return cancelledResult();
		return requestFailure("read content for", error, jobId);
	}
	const content = asRecord(contentPayload);
	const rawUrl = optionalString(content?.download_url) ?? optionalString(content?.url);
	if (!rawUrl) return fail(`qdiv0 video job ${jobId} content response had no url or download_url.`);
	const downloadUrl = resolveDownloadUrl(rawUrl);

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
	const onOuterAbort = () => controller.abort();
	signal?.addEventListener("abort", onOuterAbort, { once: true });
	try {
		const headers: Record<string, string> = {};
		if (sameOrigin(downloadUrl)) headers.Authorization = `Bearer ${apiKey}`;
		const response = await fetchFn(downloadUrl, { method: "GET", headers, signal: controller.signal });
		if (!response.ok) {
			return fail(`Could not download video job ${jobId}: HTTP ${response.status}.`);
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		const fs = videoFs(options);
		if (audio) {
			const finalTarget = outputPath ?? audioOutputPath(jobId, options.tempDir);
			const rawTarget = outputPath
				? join(dirname(outputPath), `.${basename(outputPath)}.${randomUUID()}.raw.mp4`)
				: defaultOutputPath(jobId, options.tempDir);
			try {
				await fs.mkdir(dirname(rawTarget), { recursive: true });
				await fs.writeFile(rawTarget, bytes);
				await fs.mkdir(dirname(finalTarget), { recursive: true });
			} catch (error) {
				await cleanupPaths(fs, [rawTarget]);
				return fail(`Could not save the video to ${rawTarget}: ${errorText(error)}`);
			}
			return await combineVideoAudio(jobId, rawTarget, finalTarget, audio, fs, options);
		}
		const target = outputPath ?? defaultOutputPath(jobId, options.tempDir);
		try {
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, bytes);
		} catch (error) {
			return fail(`Could not save the video to ${target}: ${errorText(error)}`);
		}
		return info(`Video job ${jobId} succeeded: saved ${target} (${bytes.length} bytes).`);
	} catch (error) {
		if (signal?.aborted) return cancelledResult();
		if (controller.signal.aborted) {
			return fail(`Downloading video job ${jobId} timed out after ${Math.round(DOWNLOAD_TIMEOUT_MS / 1000)}s.`);
		}
		return fail(`Could not download video job ${jobId}: ${errorText(error)}`);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
	}
}

async function resolveKey(ctx: Qdiv0VideoContext, options: Qdiv0VideoOptions): Promise<string | undefined> {
	return resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
}

async function runExistingJob(
	jobId: string,
	params: Qdiv0VideoParams,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0VideoResultText> {
	const rawAction = params.action === undefined || params.action === null ? "status" : params.action;
	if (typeof rawAction !== "string" || !(VIDEO_ACTIONS as readonly string[]).includes(rawAction)) {
		return warn(
			`Invalid action "${String(rawAction)}". action must be status, cancel or download. Nothing was sent.`,
		);
	}
	const action = rawAction as "status" | "cancel" | "download";

	let outputPath: string | undefined;
	if (action === "download" && params.outputPath !== undefined && params.outputPath !== null) {
		if (typeof params.outputPath !== "string" || params.outputPath.trim().length === 0) {
			return warn("outputPath must be a non-empty file path. Nothing was sent.");
		}
		outputPath = resolve(baseDirectory(ctx, options), params.outputPath);
	}
	let audio: PreparedAudio | undefined;
	if (action === "download") {
		const audioResult = await prepareAudioOptions(params, ctx, options, videoFs(options));
		if (!audioResult.ok) return audioResult.result;
		audio = audioResult.audio;
	}

	const apiKey = await resolveKey(ctx, options);
	if (!apiKey) return warn(MISSING_KEY_MESSAGE);
	const accountId = options.accountId?.();

	if (action === "status") {
		try {
			const job = await readJob(jobId, apiKey, accountId, options, signal);
			return statusResult(jobId, job);
		} catch (error) {
			if (signal?.aborted) return cancelledResult();
			return requestFailure("read", error, jobId);
		}
	}

	if (action === "cancel") {
		try {
			const payload = await qdiv0Request({
				apiKey,
				method: "POST",
				path: `${VIDEO_JOBS_PATH}/${pathSegment(jobId)}/cancel`,
				accountId,
				fetch: options.fetchImpl,
				signal,
				noun: "video job",
				timeoutMs: API_REQUEST_TIMEOUT_MS,
			});
			return cancelResult(jobId, asRecord(payload) ?? {});
		} catch (error) {
			if (signal?.aborted) return cancelledResult();
			return requestFailure("cancel", error, jobId);
		}
	}

	try {
		const job = await readJob(jobId, apiKey, accountId, options, signal);
		const status = statusOf(job);
		if (status === "failed") return failedResult(jobId, job);
		if (status === "cancelled") {
			return warn(`Video job ${jobId} was cancelled; nothing was downloaded.`);
		}
		if (status !== "succeeded") {
			return warn(
				`Video job ${jobId} is still ${status}, not succeeded yet; nothing was downloaded. Check it later with /qdiv0:video --job ${jobId} --action status.`,
			);
		}
		return await downloadJob(jobId, apiKey, accountId, options, signal, outputPath, audio);
	} catch (error) {
		if (signal?.aborted) return cancelledResult();
		return requestFailure("read", error, jobId);
	}
}

async function runSubmit(
	params: Qdiv0VideoParams,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0VideoResultText> {
	const preparedResult = await prepareSubmit(params, ctx, options);
	if (!preparedResult.ok) return preparedResult.result;
	const prepared = preparedResult.value;

	const apiKey = await resolveKey(ctx, options);
	if (!apiKey) return warn(MISSING_KEY_MESSAGE);
	const accountId = options.accountId?.();

	const resolvedModel = await resolveMediaModelAlias({
		model: prepared.model,
		mediaKind: "video",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
	});
	if (!resolvedModel.ok) {
		return withReferenceWarnings(warn(`${resolvedModel.error} Nothing was sent.`), prepared.warnings);
	}
	prepared.model = resolvedModel.model;
	const tracker = options.spend ?? getActiveSpendTracker();
	if (!prepared.model.startsWith("unlimited:") && !prepared.model.startsWith("public:")) {
		const gate = await checkAndConfirmSpend(ctx as never, tracker, {
			title: "qdiv0 soft budget",
			intent: `Submit video job with ${prepared.model}. Known cost is not reported before the request.`,
			model: prepared.model,
			unpriced: true,
			source: "command",
			signal,
		});
		if (!gate.ok) return withReferenceWarnings(warn(gate.text), prepared.warnings);
	}
	tracker.recordMediaAttempt({ kind: "qdiv0_video", model: prepared.model });

	const submitted = await submitVideoJob(prepared, apiKey, accountId, options, signal);
	if (!submitted.ok || !submitted.job) {
		return withReferenceWarnings(submitted.result ?? fail("qdiv0 video job submission failed."), prepared.warnings);
	}
	const job = submitted.job;
	const jobId = String(job.id);
	if (!prepared.wait) return withReferenceWarnings(info(submittedText(job)), prepared.warnings);

	try {
		const outcome = await waitForJob(jobId, apiKey, accountId, options, signal, prepared.timeoutMs);
		if (outcome.kind === "failed") {
			return withReferenceWarnings(failedResult(jobId, outcome.job, prepared.model), prepared.warnings);
		}
		if (outcome.kind === "cancelled") {
			return withReferenceWarnings(warn(`Video job ${jobId} was cancelled.`), prepared.warnings);
		}
		if (outcome.kind === "timeout") {
			return withReferenceWarnings(timeoutResult(jobId, outcome.job, outcome.waited), prepared.warnings);
		}
		return withReferenceWarnings(
			await downloadJob(jobId, apiKey, accountId, options, signal, prepared.outputPath, prepared.audio),
			prepared.warnings,
		);
	} catch (error) {
		if (signal?.aborted) return withReferenceWarnings(cancelledResult(), prepared.warnings);
		return withReferenceWarnings(requestFailure("check", error, jobId), prepared.warnings);
	}
}

async function runListJobs(
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0VideoResultText> {
	const apiKey = await resolveKey(ctx, options);
	if (!apiKey) return warn(MISSING_KEY_MESSAGE);
	const accountId = options.accountId?.();
	let payload: unknown;
	try {
		payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: VIDEO_JOBS_PATH,
			accountId,
			fetch: options.fetchImpl,
			signal,
			noun: "video jobs",
			timeoutMs: API_REQUEST_TIMEOUT_MS,
		});
	} catch (error) {
		if (signal?.aborted) return cancelledResult();
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return fail(personalKeyMessage(NOUN, error.status));
		}
		return fail(`Could not list qdiv0 video jobs: ${errorText(error)}`);
	}
	const record = asRecord(payload);
	const data = record?.data;
	if (!Array.isArray(data)) return fail("qdiv0 video jobs list returned an invalid payload.");
	if (data.length === 0) return info("No qdiv0 video jobs were returned for this account.");
	const lines = [`Video jobs (${data.length}):`];
	for (const item of data) {
		const job = asRecord(item) ?? {};
		const parts = [`id=${display(job.id)}`, `status=${statusOf(job)}`];
		if (typeof job.model === "string" && job.model.length > 0) parts.push(`model=${job.model}`);
		parts.push(`created=${display(job.created_at)}`);
		lines.push(parts.join(" · "));
	}
	lines.push(
		'Check one with /qdiv0:video --job <id> --action status or download, or qdiv0_video with jobId "<id>" and action "status" or "download".',
	);
	return info(lines.join("\n"));
}

async function runVideo(
	params: Qdiv0VideoParams,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0VideoResultText> {
	if (params.jobId !== undefined && params.jobId !== null) {
		const jobId = optionalString(params.jobId);
		if (!jobId) return warn(`jobId must be a non-empty string. Nothing was sent.`);
		return runExistingJob(jobId, params, ctx, options, signal);
	}
	if (params.action !== undefined && params.action !== null) {
		if (params.action === VIDEO_LIST_ACTION) return runListJobs(ctx, options, signal);
		return warn("action is only valid with jobId. Nothing was sent.");
	}
	return runSubmit(params, ctx, options, signal);
}

/** The text `/qdiv0:video` notifies, shared with the `qdiv0_video` tool. */
export async function qdiv0VideoResult(
	args: string,
	ctx: Qdiv0VideoContext,
	options: Qdiv0VideoOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0VideoResultText> {
	const parsed = parseCommandArgs(args);
	if (!parsed.params) return warn(parsed.error ?? VIDEO_USAGE);
	return runVideo(parsed.params, ctx, options, signal);
}

export function registerVideoCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: Qdiv0VideoCommandContext) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0VideoOptions = {},
): void {
	pi.registerCommand("qdiv0:video", {
		description: `Generate video through QDivZero: ${VIDEO_USAGE}`,
		handler: async (args, ctx) => {
			const result = await qdiv0VideoResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

function tokenize(args: string): string[] {
	const tokens: string[] = [];
	for (const match of args.matchAll(/"([^"]*)"|(\S+)/g)) tokens.push(match[1] ?? match[2] ?? "");
	return tokens;
}

function parseNumeric(value: string): number | string {
	return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

function parseCommandArgs(args: string): { params?: Qdiv0VideoParams; error?: string } {
	const tokens = tokenize(args);
	if (tokens.length === 0) return { error: VIDEO_USAGE };
	const params: Qdiv0VideoParams = {};
	const positionals: string[] = [];
	let waitFlag: boolean | undefined;
	let listFlag = false;
	let jobSeen = false;
	let actionFlag: string | undefined;
	const references: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token === "--list") {
			listFlag = true;
			continue;
		}
		if (token === "--no-wait") {
			waitFlag = false;
			continue;
		}
		if (token === "--wait") {
			waitFlag = true;
			continue;
		}
		if (
			token === "--task" ||
			token === "--duration" ||
			token === "--aspect-ratio" ||
			token === "--short-edge" ||
			token === "--seed" ||
			token === "--width" ||
			token === "--height" ||
			token === "--num-inference-steps" ||
			token === "--flow-shift" ||
			token === "--audio-flow-shift" ||
			token === "--reference" ||
			token === "--audio-reference" ||
			token === "--output" ||
			token === "--timeout-ms" ||
			token === "--job" ||
			token === "--action" ||
			token === "--audio" ||
			token === "--audio-mode" ||
			token === "--video-audio-volume"
		) {
			const value = tokens[++i];
			if (value === undefined) return { error: VIDEO_USAGE };
			if (token === "--task") params.task = value;
			else if (token === "--duration") params.duration = parseNumeric(value);
			else if (token === "--aspect-ratio") params.aspect_ratio = value;
			else if (token === "--short-edge") params.short_edge = parseNumeric(value);
			else if (token === "--seed") params.seed = parseNumeric(value);
			else if (token === "--width") params.width = parseNumeric(value);
			else if (token === "--height") params.height = parseNumeric(value);
			else if (token === "--num-inference-steps") params.num_inference_steps = parseNumeric(value);
			else if (token === "--flow-shift") params.flow_shift = parseNumeric(value);
			else if (token === "--audio-flow-shift") params.audio_flow_shift = parseNumeric(value);
			else if (token === "--reference") references.push(value);
			else if (token === "--audio-reference") params.audio_reference = value;
			else if (token === "--output") params.outputPath = value;
			else if (token === "--audio") params.audio = value;
			else if (token === "--audio-mode") params.audioMode = value;
			else if (token === "--video-audio-volume") params.videoAudioVolume = parseNumeric(value);
			else if (token === "--timeout-ms") {
				if (!/^\d+$/.test(value)) return { error: VIDEO_USAGE };
				params.timeoutMs = Number(value);
			} else if (token === "--job") {
				jobSeen = true;
				params.jobId = value;
			} else if (token === "--action") actionFlag = value;
			continue;
		}
		if (token.startsWith("--")) return { error: VIDEO_USAGE };
		positionals.push(token);
	}
	if (references.length > 0) params.references = references;

	if (listFlag) {
		if (positionals.length > 0 || jobSeen || actionFlag !== undefined || Object.keys(params).length > 0) {
			return { error: VIDEO_USAGE };
		}
		return { params: { action: VIDEO_LIST_ACTION } };
	}

	if (jobSeen) {
		if (positionals.length > 1) return { error: VIDEO_USAGE };
		params.action = actionFlag ?? positionals[0] ?? "status";
		return { params };
	}
	if (actionFlag !== undefined) return { error: VIDEO_USAGE };
	const model = positionals[0];
	if (!model) return { error: VIDEO_USAGE };
	const prompt = positionals.slice(1).join(" ");
	if (prompt.length === 0) return { error: VIDEO_USAGE };
	params.model = model;
	params.prompt = prompt;
	if (waitFlag !== undefined) params.wait = waitFlag;
	return { params };
}

export interface Qdiv0VideoToolProperty {
	type: string;
	description: string;
	items?: { type: string };
	minimum?: number;
	maximum?: number;
}

export interface Qdiv0VideoToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	executionMode?: "parallel" | "sequential";
	parameters: {
		type: "object";
		properties: Record<string, Qdiv0VideoToolProperty>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0VideoContext,
	): Promise<Qdiv0ToolResult>;
}

const VIDEO_TOOL_DESCRIPTION =
	"Generate video through QDivZero's video-jobs API and save the MP4; use this instead of writing throwaway scripts or calling /video-jobs directly. Pass model (a video serving name such as h3-release-video, public:h3-lite or a short alias like h3-lite; list yours with /qdiv0:serving or /qdiv0:deployments) and prompt (up to 7000 characters): the tool submits the job with one Idempotency-Key, waits for it, downloads the MP4 and reports the saved path. task defaults to t2va (text to video); fl2va is first/last frame and ref2va uses reference images. duration is 4-15 integer seconds (default 5); aspect_ratio is adaptive, 21:9, 16:9, 4:3, 1:1, 3:4 or 9:16 (default 16:9); short_edge (480 or 768) is only valid with aspect_ratio adaptive; references are local images attached in order as input_reference (each must exist, be readable and at most 30 MB); optional documented request fields seed (integer >= 0), width and height (integers 256-5760, provided together), num_inference_steps (integer 1-200), flow_shift (number >= 0) and audio_flow_shift (number >= 0) are sent with their exact multipart names and omitted when unset; references may also include local video files (mp4, mov, webm, m4v or mkv, at most 50 MB) and audio_reference may attach a local wav, mp3, m4a, ogg or flac file (at most 15 MB) for ref2va, with FL2VA accepting up to 2 images, Ref2VA up to 9 images, 3 videos and 12 references in total, and references plus audio_reference at most 64 MB; wait defaults true; timeoutMs bounds the wait (default 600000, clamped 5000-1800000) and a timeout reports the still-running jobId without cancelling or resubmitting. Optional audio (a local wav, mp3, m4a, ogg or flac file) combines a voice track with ffmpeg when the video is saved: audioMode replace drops the native video audio; mix (default) keeps both with voice at 1.0 and video audio at videoAudioVolume (0-1, default 0.35), copies the video stream, encodes AAC 192k stereo 48 kHz and uses the shortest duration; the final file is saved beside the video (or at outputPath) and reported with path and duration. A missing ffmpeg or an ffmpeg failure returns an error and leaves no partial combined file. For an existing job pass jobId with action status, cancel or download; pass action list without jobId to list the account's recent video jobs from GET /video-jobs. Needs a personal uk_ key and a running video-capable serving endpoint, which bills per second while active. A 4 s clip took about 8 minutes, a 15 s job can outlive a 900 s idle timeout, and a transparent PNG reference can be accepted and then fail at the runtime.";

const VIDEO_PROMPT_SNIPPET =
	"Generate video through QDivZero with qdiv0_video: pass model (serving name) and prompt; it submits, waits, downloads the MP4 and reports the saved path";

const VIDEO_PROMPT_GUIDELINES = [
	"Use qdiv0_video to generate video through QDivZero instead of writing throwaway scripts or calling /video-jobs directly.",
	"qdiv0_video needs model (a video serving name from /qdiv0:serving, for example h3-release-video or public:h3-lite) and prompt up to 7000 characters; it submits the job, waits, downloads the MP4 and reports the saved path.",
	"qdiv0_video task must be t2va (text to video, default), fl2va (first/last frame) or ref2va (references); duration is an integer from 4 to 15 seconds; short_edge (480 or 768) is only valid with aspect_ratio adaptive.",
	"qdiv0_video references are local images attached in order as input_reference; a transparent PNG can be accepted and then fail at the runtime, so flatten transparent logos onto an opaque JPEG frame.",
	"When qdiv0_video times out waiting, the job is still running: report its jobId and check it later with qdiv0_video jobId and action status; never cancel or resubmit on timeout and never reuse an Idempotency-Key.",
	"qdiv0_video download writes the MP4 to outputPath (or a temp folder when omitted) and reports its size and path; a deployment bills per second while active and a 15 s job can outlive a 900 s idle timeout.",
	"For an existing job use qdiv0_video with jobId and action status, cancel or download.",
	"qdiv0_video accepts a short serving alias such as h3-lite and resolves it through the serving catalog, preferring the subscription: endpoint (AI credits), then an unprefixed name, then public:.",
	"qdiv0_video optional audio combines a local wav, mp3, m4a, ogg or flac voice track with ffmpeg: audioMode mix (default, voice at 1.0 and video audio at videoAudioVolume 0.35) or replace; ffmpeg is required and a failure leaves no partial combined file.",
	"qdiv0_video sends the documented optional fields seed (integer >= 0), width and height (256-5760, together), num_inference_steps (1-200), flow_shift (>= 0) and audio_flow_shift (>= 0) as exact multipart names and omits them when unset.",
	"qdiv0_video references accept local images (up to 30 MB) and videos (mp4, mov, webm, m4v or mkv, up to 50 MB) as input_reference, and audio_reference accepts a local wav, mp3, m4a, ogg or flac file (up to 15 MB) for ref2va only; FL2VA allows up to 2 images, Ref2VA up to 9 images, 3 videos and 12 references in total, and references plus audio_reference at most 64 MB.",
	"qdiv0_video with action list (or /qdiv0:video --list) lists up to 100 recent video jobs from GET /video-jobs with id, status, model, created time and a hint to use status or download with a jobId.",
];

const VIDEO_PARAMETERS = {
	type: "object" as const,
	properties: {
		model: {
			type: "string",
			description:
				"Video serving endpoint name, for example h3-release-video or public:h3-lite. List serving names with /qdiv0:serving or /qdiv0:deployments. Required unless jobId is given.",
		},
		prompt: {
			type: "string",
			description: "Text prompt for the video (up to 7000 characters). Required unless jobId is given.",
		},
		task: {
			type: "string",
			description:
				'Task to run: "t2va" (text to video, default), "fl2va" (first/last frame) or "ref2va" (reference images). Any other value is rejected before any request.',
		},
		duration: {
			type: "integer",
			minimum: MIN_VIDEO_DURATION,
			maximum: MAX_VIDEO_DURATION,
			description: `Clip length in seconds, an integer from ${MIN_VIDEO_DURATION} to ${MAX_VIDEO_DURATION} (default ${DEFAULT_VIDEO_DURATION}).`,
		},
		aspect_ratio: {
			type: "string",
			description:
				'Aspect ratio: "adaptive", "21:9", "16:9" (default), "4:3", "1:1", "3:4" or "9:16". Unknown values are rejected before any request.',
		},
		short_edge: {
			type: "integer",
			description:
				"Target short edge in pixels, 480 or 768. Only valid with aspect_ratio adaptive; rejected before any request otherwise.",
		},
		references: {
			type: "array",
			items: { type: "string" },
			description:
				"Local image paths (each up to 30 MB) or video paths (mp4, mov, webm, m4v or mkv, each up to 50 MB) attached in order as input_reference fields. Each path must exist, be readable and respect the per-task limits: FL2VA up to 2 images; Ref2VA up to 9 images, 3 videos and 12 references in total; references plus audio_reference at most 64 MB. Validated before any request.",
		},
		seed: {
			type: "integer",
			minimum: 0,
			description: "Optional random seed (integer >= 0) sent as seed; omitted when unset.",
		},
		width: {
			type: "integer",
			minimum: MIN_VIDEO_DIMENSION,
			maximum: MAX_VIDEO_DIMENSION,
			description: `Output width in pixels, integer from ${MIN_VIDEO_DIMENSION} to ${MAX_VIDEO_DIMENSION}; requires height and is omitted when unset.`,
		},
		height: {
			type: "integer",
			minimum: MIN_VIDEO_DIMENSION,
			maximum: MAX_VIDEO_DIMENSION,
			description: `Output height in pixels, integer from ${MIN_VIDEO_DIMENSION} to ${MAX_VIDEO_DIMENSION}; requires width and is omitted when unset.`,
		},
		num_inference_steps: {
			type: "integer",
			minimum: MIN_VIDEO_INFERENCE_STEPS,
			maximum: MAX_VIDEO_INFERENCE_STEPS,
			description: `Inference steps, integer from ${MIN_VIDEO_INFERENCE_STEPS} to ${MAX_VIDEO_INFERENCE_STEPS}; omitted when unset.`,
		},
		flow_shift: {
			type: "number",
			minimum: 0,
			description: "Non-negative video flow shift; omitted when unset.",
		},
		audio_flow_shift: {
			type: "number",
			minimum: 0,
			description: "Non-negative audio flow shift; omitted when unset.",
		},
		audio_reference: {
			type: "string",
			description:
				"Optional local audio reference file (wav, mp3, m4a, ogg or flac, up to 15 MB) attached as audio_reference. Only valid with task ref2va and requires at least one image or video reference.",
		},
		outputPath: {
			type: "string",
			description:
				"Where to save the MP4. Relative paths resolve against the current working directory. When omitted, the video is saved under a temp folder and the path is returned.",
		},
		wait: {
			type: "boolean",
			description:
				"Wait for the job to finish, then download the MP4 (default true). Set false to return right after submission with the jobId.",
		},
		timeoutMs: {
			type: "integer",
			minimum: MIN_VIDEO_TIMEOUT_MS,
			maximum: MAX_VIDEO_TIMEOUT_MS,
			description:
				"Bounded wait for the job to finish in milliseconds (default 600000, clamped 5000 to 1800000). On timeout the tool reports the still-running jobId and does not cancel or resubmit.",
		},
		jobId: {
			type: "string",
			description:
				"Existing video job id. Use with action status, cancel or download instead of model and prompt.",
		},
		action: {
			type: "string",
			description:
				'Action for an existing job: "status" (default), "cancel" or "download" (requires jobId). Use "list" without jobId to list the account\'s recent video jobs.',
		},
		audio: {
			type: "string",
			description:
				"Optional local audio file (wav, mp3, m4a, ogg or flac) to combine with the saved video using ffmpeg. Validated before any request: the file must exist, be a file and be readable.",
		},
		audioMode: {
			type: "string",
			description:
				'How to combine the audio: "mix" (default; voice at 1.0 plus video audio at videoAudioVolume) or "replace" (drops the native video audio).',
		},
		videoAudioVolume: {
			type: "number",
			minimum: 0,
			maximum: 1,
			description:
				"Volume of the video's own audio in mix mode, a number from 0 to 1 (default 0.35). Only valid with audioMode mix.",
		},
	},
	additionalProperties: false as const,
};

export function registerVideoTools(
	pi: { registerTool(tool: Qdiv0VideoToolDefinition): void },
	options: Qdiv0VideoOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_video",
		label: "qdiv0 video",
		description: VIDEO_TOOL_DESCRIPTION,
		promptSnippet: VIDEO_PROMPT_SNIPPET,
		promptGuidelines: VIDEO_PROMPT_GUIDELINES,
		parameters: VIDEO_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await runVideo(params as Qdiv0VideoParams, ctx, options, signal);
			const failed = result.level === "error" || (result.level === "warning" && result.advisory !== true);
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
				...(failed ? { isError: true } : {}),
			};
		},
	});
}
