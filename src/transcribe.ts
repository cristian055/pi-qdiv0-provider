import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { QDIV0_BASE_URL } from "./catalog.ts";
import {
	errorText,
	MISSING_KEY_MESSAGE,
	personalKeyMessage,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { mediaBillingHint } from "./media-catalog.ts";
import { resolveMediaModelAlias } from "./model-alias.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import type { Qdiv0ToolResult } from "./tools.ts";
import { checkAndConfirmSpend, getActiveSpendTracker, type SpendTracker } from "./spend.ts";

const TRANSCRIPTIONS_PATH = "/audio/transcriptions";
const NOUN = "audio transcriptions";
export const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 120_000;
export const MIN_TRANSCRIBE_TIMEOUT_MS = 5_000;
export const MAX_TRANSCRIBE_TIMEOUT_MS = 1_800_000;
const MAX_ERROR_MESSAGE_CHARS = 200;

export const TRANSCRIBE_FORMATS = ["json", "verbose_json", "diarized_json"] as const;
export const TRANSCRIPTION_TIMESTAMP_GRANULARITIES = ["word", "segment"] as const;

export const TRANSCRIBE_USAGE =
	"Usage: /qdiv0:transcribe <model> <file> [--language <lang>] [--format json|verbose_json|diarized_json] [--timestamps word|segment]... [--output <path>] [--timeout-ms <ms>]";

export interface Qdiv0TranscribeResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0TranscribeStatLike {
	isFile(): boolean;
	size: number;
}

export interface Qdiv0TranscribeFsOps {
	stat(path: string): Promise<Qdiv0TranscribeStatLike>;
	readFile(path: string): Promise<Buffer>;
	writeFile(path: string, data: Uint8Array | string): Promise<void>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
}

const defaultFsOps: Qdiv0TranscribeFsOps = {
	stat: (filePath) => stat(filePath),
	readFile: (filePath) => readFile(filePath),
	writeFile: (filePath, data) => writeFile(filePath, data),
	mkdir: (dirPath, options) => mkdir(dirPath, options),
};

export interface Qdiv0TranscribeOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Base directory for relative audio and output paths; defaults to ctx.cwd, then process.cwd(). */
	cwd?: string;
	fsOps?: Partial<Qdiv0TranscribeFsOps>;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export interface Qdiv0TranscribeContext extends Qdiv0KeyContext {
	cwd?: string;
}

export interface Qdiv0TranscribeCommandContext extends Qdiv0TranscribeContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export interface Qdiv0TranscribeParams {
	model?: unknown;
	file?: unknown;
	language?: unknown;
	response_format?: unknown;
	timestamp_granularities?: unknown;
	outputPath?: unknown;
	timeoutMs?: unknown;
}

interface PreparedTranscribeRequest {
	model: string;
	fileName: string;
	fileBytes: Buffer;
	language?: string;
	responseFormat?: string;
	timestampGranularities: string[];
	outputPath?: string;
	timeoutMs: number;
}

type PrepareResult =
	| { ok: true; value: PreparedTranscribeRequest }
	| { ok: false; result: Qdiv0TranscribeResultText };

function warn(text: string): Qdiv0TranscribeResultText {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0TranscribeResultText {
	return { text, level: "error" };
}

function info(text: string): Qdiv0TranscribeResultText {
	return { text, level: "info" };
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function baseDirectory(ctx: Qdiv0TranscribeContext, options: Qdiv0TranscribeOptions): string {
	return options.cwd ?? ctx.cwd ?? process.cwd();
}

function transcribeFs(options: Qdiv0TranscribeOptions): Qdiv0TranscribeFsOps {
	return { ...defaultFsOps, ...(options.fsOps ?? {}) };
}

function invalid(message: string): PrepareResult {
	return { ok: false, result: warn(`${message} Nothing was sent.`) };
}

function audioMimeType(name: string): string {
	const lower = name.toLowerCase();
	if (lower.endsWith(".mp3")) return "audio/mpeg";
	if (lower.endsWith(".wav")) return "audio/wav";
	if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
	if (lower.endsWith(".ogg") || lower.endsWith(".oga")) return "audio/ogg";
	if (lower.endsWith(".flac")) return "audio/flac";
	if (lower.endsWith(".webm")) return "audio/webm";
	return "application/octet-stream";
}

function normalizeGranularities(raw: unknown): string[] | string {
	if (raw === undefined || raw === null) return [];
	if (typeof raw === "string") return raw.trim().length > 0 ? [raw.trim()] : "timestamp_granularities must contain word or segment.";
	if (!Array.isArray(raw)) return "timestamp_granularities must be an array of word or segment.";
	const values: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string" || !(TRANSCRIPTION_TIMESTAMP_GRANULARITIES as readonly string[]).includes(entry)) {
			return "timestamp_granularities values must be word or segment.";
		}
		values.push(entry);
	}
	return values;
}

async function prepareTranscribeRequest(
	params: Qdiv0TranscribeParams,
	ctx: Qdiv0TranscribeContext,
	options: Qdiv0TranscribeOptions,
): Promise<PrepareResult> {
	const model = optionalString(params.model);
	const file = optionalString(params.file);
	if (!model || !file) return { ok: false, result: warn(`${TRANSCRIBE_USAGE} Nothing was sent.`) };

	let timeoutMs: number = DEFAULT_TRANSCRIBE_TIMEOUT_MS;
	if (params.timeoutMs !== undefined && params.timeoutMs !== null) {
		const value = params.timeoutMs;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			return invalid(`Invalid timeoutMs ${String(value)}. timeoutMs must be a number of milliseconds.`);
		}
		timeoutMs = Math.min(MAX_TRANSCRIBE_TIMEOUT_MS, Math.max(MIN_TRANSCRIBE_TIMEOUT_MS, Math.trunc(value)));
	}

	const audioPath = resolve(baseDirectory(ctx, options), file);
	const fs = transcribeFs(options);
	let fileStat: Qdiv0TranscribeStatLike;
	try {
		fileStat = await fs.stat(audioPath);
	} catch {
		return invalid(`Audio file not found: ${file}.`);
	}
	if (!fileStat.isFile()) return invalid(`Audio path is not a file: ${file}.`);
	let fileBytes: Buffer;
	try {
		fileBytes = await fs.readFile(audioPath);
	} catch {
		return invalid(`Audio file is not readable: ${file}.`);
	}

	let responseFormat: string | undefined;
	if (params.response_format !== undefined && params.response_format !== null) {
		if (
			typeof params.response_format !== "string" ||
			!(TRANSCRIBE_FORMATS as readonly string[]).includes(params.response_format)
		) {
			return invalid(
				`Invalid response_format "${String(params.response_format)}". response_format must be one of ${TRANSCRIBE_FORMATS.join(", ")}.`,
			);
		}
		responseFormat = params.response_format;
	}

	let language: string | undefined;
	if (params.language !== undefined && params.language !== null) {
		if (typeof params.language !== "string" || params.language.trim().length === 0) {
			return invalid("language must be a non-empty string.");
		}
		language = params.language.trim();
	}

	const granularities = normalizeGranularities(params.timestamp_granularities);
	if (typeof granularities === "string") return invalid(granularities);
	if (granularities.length > 0) {
		if (responseFormat !== "verbose_json") {
			return invalid("timestamp_granularities requires response_format verbose_json.");
		}
	}

	let outputPath: string | undefined;
	if (params.outputPath !== undefined && params.outputPath !== null) {
		if (typeof params.outputPath !== "string" || params.outputPath.trim().length === 0) {
			return invalid("outputPath must be a non-empty file path.");
		}
		outputPath = resolve(baseDirectory(ctx, options), params.outputPath);
	}

	return {
		ok: true,
		value: {
			model,
			fileName: basename(audioPath),
			fileBytes,
			language,
			responseFormat,
			timestampGranularities: granularities ?? [],
			outputPath,
			timeoutMs,
		},
	};
}

function tokenize(args: string): string[] {
	const tokens: string[] = [];
	for (const match of args.matchAll(/"([^"]*)"|(\S+)/g)) tokens.push(match[1] ?? match[2] ?? "");
	return tokens;
}

function parseCommandArgs(args: string): { params?: Qdiv0TranscribeParams; error?: string } {
	const tokens = tokenize(args);
	const params: Qdiv0TranscribeParams = {};
	const positionals: string[] = [];
	const granularities: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token.startsWith("--")) {
			if (
				token !== "--language" &&
				token !== "--format" &&
				token !== "--timestamps" &&
				token !== "--output" &&
				token !== "--timeout-ms"
			) {
				return { error: `${TRANSCRIBE_USAGE} Nothing was sent.` };
			}
			const value = tokens[++i];
			if (value === undefined) return { error: `${TRANSCRIBE_USAGE} Nothing was sent.` };
			if (token === "--language") params.language = value;
			else if (token === "--format") params.response_format = value;
			else if (token === "--timestamps") granularities.push(value);
			else if (token === "--timeout-ms") {
				if (!/^\d+$/.test(value)) return { error: `${TRANSCRIBE_USAGE} Nothing was sent.` };
				params.timeoutMs = Number(value);
			} else params.outputPath = value;
			continue;
		}
		positionals.push(token);
	}
	if (granularities.length > 0) params.timestamp_granularities = granularities;
	const model = positionals[0];
	const file = positionals[1];
	if (!model || !file || positionals.length > 2) {
		return { error: `${TRANSCRIBE_USAGE} Nothing was sent.` };
	}
	params.model = model;
	params.file = file;
	return { params };
}

function buildForm(prepared: PreparedTranscribeRequest): FormData {
	const form = new FormData();
	form.append("model", prepared.model);
	const blob = new Blob([new Uint8Array(prepared.fileBytes)], { type: audioMimeType(prepared.fileName) });
	form.append("file", blob, prepared.fileName);
	if (prepared.language) form.append("language", prepared.language);
	if (prepared.responseFormat) form.append("response_format", prepared.responseFormat);
	for (const granularity of prepared.timestampGranularities) {
		form.append("timestamp_granularities[]", granularity);
	}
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

async function transcribeFailure(
	prepared: PreparedTranscribeRequest,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0TranscribeOptions,
	signal: AbortSignal | undefined,
	status: number,
	response: Response,
): Promise<Qdiv0TranscribeResultText> {
	if (status === 401 || status === 403) return fail(personalKeyMessage(NOUN, status));
	const gatewayMessage = await gatewayMessageOf(response);
	const detail = gatewayMessage ?? `HTTP ${status}`;
	const hint = await mediaBillingHint({
		model: prepared.model,
		message: detail,
		mediaKind: "transcription",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
		timeoutMs: 10_000,
	});
	return fail(`Transcription failed (HTTP ${status}): ${detail}.${hint ? ` ${hint}` : ""}`);
}

async function runTranscribe(
	params: Qdiv0TranscribeParams,
	ctx: Qdiv0TranscribeContext,
	options: Qdiv0TranscribeOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0TranscribeResultText> {
	const preparedResult = await prepareTranscribeRequest(params, ctx, options);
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
		mediaKind: "transcription",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
	});
	if (!resolved.ok) return warn(`${resolved.error} Nothing was sent.`);
	prepared.model = resolved.model;
	const tracker = options.spend ?? getActiveSpendTracker();
	if (!prepared.model.startsWith("unlimited:") && !prepared.model.startsWith("public:")) {
		const gate = await checkAndConfirmSpend(ctx as never, tracker, {
			title: "qdiv0 soft budget",
			intent: `Transcribe audio with ${prepared.model}. Known cost is not reported before the request.`,
			model: prepared.model,
			unpriced: true,
			source: "command",
			signal,
		});
		if (!gate.ok) return warn(gate.text);
	}
	tracker.recordMediaAttempt({ kind: "qdiv0_transcribe", model: prepared.model });

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), prepared.timeoutMs);
	const onOuterAbort = () => controller.abort();
	signal?.addEventListener("abort", onOuterAbort, { once: true });
	let payload: unknown;
	try {
		if (signal?.aborted) return warn("qdiv0 transcription request was cancelled.");
		const headers: Record<string, string> = {
			Accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
		};
		if (accountId) headers["X-Account-Id"] = accountId;
		const response = await fetchFn(`${QDIV0_BASE_URL}${TRANSCRIPTIONS_PATH}`, {
			method: "POST",
			headers,
			body: buildForm(prepared),
			signal: controller.signal,
		});
		if (!response.ok) {
			return await transcribeFailure(prepared, apiKey, accountId, options, signal, response.status, response);
		}
		const raw = await response.text();
		if (raw.trim().length === 0) {
			return fail("Transcription failed: qdiv0 returned an empty response.");
		}
		try {
			payload = JSON.parse(raw) as unknown;
		} catch {
			return fail("Transcription failed: qdiv0 returned an invalid payload.");
		}
	} catch (error) {
		if (signal?.aborted) return warn("qdiv0 transcription request was cancelled.");
		if (controller.signal.aborted) {
			return fail(
				`Transcription failed: the request timed out after ${prepared.timeoutMs} ms (${Math.round(prepared.timeoutMs / 1000)}s).`,
			);
		}
		return fail(`Transcription failed: ${errorText(error)}.`);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
	}

	const record =
		payload !== null && typeof payload === "object" && !Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: undefined;
	if (!record || typeof record.text !== "string") {
		return fail("Transcription failed: the response did not contain a transcript.");
	}
	const transcript = record.text;

	if (!prepared.outputPath) return info(transcript);

	const bytes = Buffer.from(transcript, "utf8");
	try {
		const fs = transcribeFs(options);
		await fs.mkdir(dirname(prepared.outputPath), { recursive: true });
		await fs.writeFile(prepared.outputPath, bytes);
	} catch (error) {
		return fail(
			`Transcription failed: could not save the transcript to ${prepared.outputPath}: ${errorText(error)}`,
		);
	}
	return info(`${transcript}\nTranscript saved to ${prepared.outputPath} (${bytes.length} bytes).`);
}

/** The text `/qdiv0:transcribe` notifies for `args`, shared with the `qdiv0_transcribe` tool. */
export async function qdiv0TranscribeResult(
	args: string,
	ctx: Qdiv0TranscribeContext,
	options: Qdiv0TranscribeOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0TranscribeResultText> {
	const parsed = parseCommandArgs(args);
	if (!parsed.params) return warn(parsed.error ?? `${TRANSCRIBE_USAGE} Nothing was sent.`);
	return runTranscribe(parsed.params, ctx, options, signal);
}

export function registerTranscribeCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: Qdiv0TranscribeCommandContext) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0TranscribeOptions = {},
): void {
	pi.registerCommand("qdiv0:transcribe", {
		description: `Transcribe a local audio file through QDivZero: ${TRANSCRIBE_USAGE}`,
		handler: async (args, ctx) => {
			const result = await qdiv0TranscribeResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

export interface Qdiv0TranscribeToolProperty {
	type: string;
	description: string;
	items?: { type: string };
	minimum?: number;
	maximum?: number;
}

export interface Qdiv0TranscribeToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: {
		type: "object";
		properties: Record<string, Qdiv0TranscribeToolProperty>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0TranscribeContext,
	): Promise<Qdiv0ToolResult>;
}

const TRANSCRIBE_TOOL_DESCRIPTION =
	"Transcribe a local audio file to text through QDivZero's audio transcriptions API. Pass model (a transcription serving name such as subscription:openai/whisper-large-v3 or a short alias like whisper-large-v3; list yours with /qdiv0:serving or qdiv0_serving) and file (a local audio path): the tool posts multipart/form-data to POST /v1/audio/transcriptions, returns the transcript text and optionally saves it to outputPath. Short aliases resolve through GET /v1/serving-endpoints and prefer the subscription: endpoint (AI credits), then an unprefixed name, then public:. Optional confirmed API fields: language, response_format (json default, verbose_json or diarized_json), timestamp_granularities (word or segment, requires verbose_json) and timeoutMs (default 120000, clamped 5000-1800000; the timeout error names the elapsed time). Validation failures warn and send nothing. Needs a personal uk_ key and sends the active account as X-Account-Id. A failed request never claims success; a balance or credits failure names the working billing variant when the serving catalog reports one.";

const TRANSCRIBE_PROMPT_SNIPPET =
	"Transcribe a local audio file with qdiv0_transcribe: pass a whisper serving model and file; it returns the transcript and optionally saves it";

const TRANSCRIBE_PROMPT_GUIDELINES = [
	"Use qdiv0_transcribe to transcribe audio through QDivZero instead of writing throwaway scripts or calling /v1/audio/transcriptions directly.",
	"qdiv0_transcribe needs model (a transcription serving name from /qdiv0:serving, for example whisper-large-v3) and file (a local audio path that exists and is readable).",
	"qdiv0_transcribe optional fields follow the confirmed API: language, response_format (json default, verbose_json or diarized_json), timestamp_granularities (word or segment, only with verbose_json) and outputPath; validation failures warn and send nothing.",
	"qdiv0_transcribe prints the transcript and saves it to outputPath when given; never claim success on a failed request.",
	"qdiv0_transcribe accepts a short serving alias and resolves it through the serving catalog, preferring the subscription: endpoint (AI credits), then an unprefixed name, then public:.",
	"qdiv0_transcribe timeoutMs (default 120000, clamped 5000-1800000) bounds the request and the timeout error names the elapsed time.",
	"When qdiv0_transcribe fails for balance or credits, report the error and the suggested billing variant.",
];

const TRANSCRIBE_PARAMETERS = {
	type: "object" as const,
	properties: {
		model: {
			type: "string",
			description:
				"Transcription serving endpoint name, for example whisper-large-v3 or subscription:openai/whisper-large-v3. List serving names with /qdiv0:serving.",
		},
		file: { type: "string", description: "Local audio file path to transcribe." },
		language: { type: "string", description: "Optional source language code, for example en or es." },
		response_format: {
			type: "string",
			description: 'Response format: "json" (default), "verbose_json" or "diarized_json".',
		},
		timestamp_granularities: {
			type: "array",
			items: { type: "string" },
			description: 'Timestamp granularity values, "word" or "segment". Requires response_format verbose_json.',
		},
		outputPath: {
			type: "string",
			description:
				"Optional file path where the transcript text is saved. Relative paths resolve against the current working directory.",
		},
		timeoutMs: {
			type: "integer",
			minimum: MIN_TRANSCRIBE_TIMEOUT_MS,
			maximum: MAX_TRANSCRIBE_TIMEOUT_MS,
			description:
				"Optional request timeout in milliseconds (default 120000, clamped 5000-1800000). On timeout the error names the elapsed time.",
		},
	},
	required: ["model", "file"],
	additionalProperties: false as const,
};

export function registerTranscribeTools(
	pi: { registerTool(tool: Qdiv0TranscribeToolDefinition): void },
	options: Qdiv0TranscribeOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_transcribe",
		label: "qdiv0 transcribe",
		description: TRANSCRIBE_TOOL_DESCRIPTION,
		promptSnippet: TRANSCRIBE_PROMPT_SNIPPET,
		promptGuidelines: TRANSCRIBE_PROMPT_GUIDELINES,
		parameters: TRANSCRIBE_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await runTranscribe(params as Qdiv0TranscribeParams, ctx, options, signal);
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
				...(result.level !== "info" ? { isError: true } : {}),
			};
		},
	});
}
