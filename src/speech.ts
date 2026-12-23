import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

const SPEECH_PATH = "/audio/speech";
const VOICES_PATH = "/audio/voices";
const NOUN = "speech generations";
export const DEFAULT_SPEECH_TIMEOUT_MS = 120_000;
export const MIN_SPEECH_TIMEOUT_MS = 5_000;
export const MAX_SPEECH_TIMEOUT_MS = 1_800_000;
const MAX_ERROR_MESSAGE_CHARS = 200;

export const SPEECH_USAGE =
	"Usage: /qdiv0:speech <model> <text> [--voice <voice>] [--language <lang>] [--instructions <text>] [--format <format>] [--speed <number>] [--seed <int>] [--output <path>] [--timeout-ms <ms>] or /qdiv0:speech --voices <model> [--timeout-ms <ms>]";

export interface Qdiv0SpeechResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0SpeechFsOps {
	writeFile(path: string, data: Uint8Array): Promise<void>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
}

const defaultFsOps: Qdiv0SpeechFsOps = {
	writeFile: (filePath, data) => writeFile(filePath, data),
	mkdir: (dirPath, options) => mkdir(dirPath, options),
};

export interface Qdiv0SpeechOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
	/** Folder where audio is saved when outputPath is omitted; defaults to the OS temp directory. */
	tempDir?: string;
	/** Base directory for relative output paths; defaults to ctx.cwd, then process.cwd(). */
	cwd?: string;
	fsOps?: Partial<Qdiv0SpeechFsOps>;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export interface Qdiv0SpeechContext extends Qdiv0KeyContext {
	cwd?: string;
}

export interface Qdiv0SpeechCommandContext extends Qdiv0SpeechContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export interface Qdiv0SpeechParams {
	model?: unknown;
	text?: unknown;
	voice?: unknown;
	language?: unknown;
	instructions?: unknown;
	response_format?: unknown;
	speed?: unknown;
	seed?: unknown;
	outputPath?: unknown;
	list_voices?: unknown;
	timeoutMs?: unknown;
}

interface PreparedSpeechRequest {
	model: string;
	body: Record<string, unknown>;
	format: string;
	outputPath?: string;
	listVoices: boolean;
	timeoutMs: number;
}

type PrepareResult = { ok: true; value: PreparedSpeechRequest } | { ok: false; result: Qdiv0SpeechResultText };

function warn(text: string): Qdiv0SpeechResultText {
	return { text, level: "warning" };
}

function fail(text: string): Qdiv0SpeechResultText {
	return { text, level: "error" };
}

function info(text: string): Qdiv0SpeechResultText {
	return { text, level: "info" };
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function baseDirectory(ctx: Qdiv0SpeechContext, options: Qdiv0SpeechOptions): string {
	return options.cwd ?? ctx.cwd ?? process.cwd();
}

function speechFs(options: Qdiv0SpeechOptions): Qdiv0SpeechFsOps {
	return { ...defaultFsOps, ...(options.fsOps ?? {}) };
}

function invalid(message: string): PrepareResult {
	return { ok: false, result: warn(`${message} Nothing was sent.`) };
}

function prepareSpeechRequest(
	params: Qdiv0SpeechParams,
	ctx: Qdiv0SpeechContext,
	options: Qdiv0SpeechOptions,
): PrepareResult {
	const model = optionalString(params.model);
	if (!model) return { ok: false, result: warn(`${SPEECH_USAGE} Nothing was sent.`) };

	let listVoices = false;
	if (params.list_voices !== undefined && params.list_voices !== null) {
		if (typeof params.list_voices !== "boolean") {
			return invalid("list_voices must be true or false.");
		}
		listVoices = params.list_voices;
	}

	let timeoutMs: number = DEFAULT_SPEECH_TIMEOUT_MS;
	if (params.timeoutMs !== undefined && params.timeoutMs !== null) {
		const value = params.timeoutMs;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			return invalid(
				`Invalid timeoutMs ${String(value)}. timeoutMs must be a number of milliseconds.`,
			);
		}
		timeoutMs = Math.min(MAX_SPEECH_TIMEOUT_MS, Math.max(MIN_SPEECH_TIMEOUT_MS, Math.trunc(value)));
	}

	if (listVoices) {
		return { ok: true, value: { model, body: {}, format: "mp3", listVoices: true, timeoutMs } };
	}

	const text = typeof params.text === "string" && params.text.trim().length > 0 ? params.text : undefined;
	if (!text) return { ok: false, result: warn(`${SPEECH_USAGE} Nothing was sent.`) };

	const format = optionalString(params.response_format) ?? "mp3";
	const body: Record<string, unknown> = { model, input: text, response_format: format };

	for (const field of ["voice", "language", "instructions"] as const) {
		const raw = params[field];
		if (raw === undefined || raw === null) continue;
		if (typeof raw !== "string" || raw.trim().length === 0) {
			return invalid(`${field} must be a non-empty string.`);
		}
		body[field] = raw.trim();
	}

	if (params.speed !== undefined && params.speed !== null) {
		const speed = params.speed;
		if (typeof speed !== "number" || !Number.isFinite(speed) || speed <= 0) {
			return invalid("speed must be a positive number.");
		}
		body.speed = speed;
	}

	if (params.seed !== undefined && params.seed !== null) {
		const seed = params.seed;
		if (typeof seed !== "number" || !Number.isInteger(seed)) {
			return invalid("seed must be an integer.");
		}
		body.seed = seed;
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
		value: { model, body, format: format.toLowerCase(), outputPath, listVoices: false, timeoutMs },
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

const VALUE_FLAGS: Record<string, keyof Qdiv0SpeechParams> = {
	"--voice": "voice",
	"--language": "language",
	"--instructions": "instructions",
	"--format": "response_format",
	"--speed": "speed",
	"--seed": "seed",
	"--output": "outputPath",
};

function parseCommandArgs(args: string): { params?: Qdiv0SpeechParams; error?: string } {
	const tokens = tokenize(args);
	const params: Qdiv0SpeechParams = {};
	const positionals: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token === "--voices") {
			params.list_voices = true;
			const next = tokens[i + 1];
			if (next !== undefined && !next.startsWith("--")) {
				params.model = next;
				i++;
			}
			continue;
		}
		if (token === "--timeout-ms") {
			const value = tokens[++i];
			if (value === undefined || !/^\d+$/.test(value)) {
				return { error: `${SPEECH_USAGE} Nothing was sent.` };
			}
			params.timeoutMs = Number(value);
			continue;
		}
		if (token.startsWith("--")) {
			const key = VALUE_FLAGS[token];
			if (!key) return { error: `${SPEECH_USAGE} Nothing was sent.` };
			const value = tokens[++i];
			if (value === undefined) return { error: `${SPEECH_USAGE} Nothing was sent.` };
			params[key] = token === "--speed" || token === "--seed" ? parseNumeric(value) : value;
			continue;
		}
		positionals.push(token);
	}
	if (params.list_voices === true) {
		if (params.model === undefined && positionals[0] !== undefined) params.model = positionals[0];
		if (!params.model || positionals.length > 1) return { error: `${SPEECH_USAGE} Nothing was sent.` };
		return { params };
	}
	const model = positionals[0];
	const text = positionals.slice(1).join(" ");
	if (!model || text.length === 0) return { error: `${SPEECH_USAGE} Nothing was sent.` };
	params.model = model;
	params.text = text;
	return { params };
}

function safeFileName(model: string): string {
	const cleaned = model.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^_+/, "");
	return cleaned.length > 0 ? cleaned : "speech";
}

function extensionFor(contentType: string | undefined, requestedFormat: string): string {
	const type = contentType?.toLowerCase() ?? "";
	if (type.includes("mpeg") || type.includes("mp3")) return "mp3";
	if (type.includes("wav") || type.includes("wave")) return "wav";
	if (type.includes("ogg")) return "ogg";
	if (type.includes("flac")) return "flac";
	if (type.includes("opus")) return "opus";
	if (type.includes("aac")) return "aac";
	const cleaned = requestedFormat.replace(/[^a-z0-9]/g, "");
	return cleaned.length > 0 ? cleaned : "mp3";
}

interface VoiceEntry {
	name: string;
	languages: string[];
}

function voiceLanguages(entry: Record<string, unknown>): string[] {
	const raw = entry.languages ?? entry.language ?? entry.langs ?? entry.lang;
	if (typeof raw === "string" && raw.trim().length > 0) {
		return raw
			.split(/[,/]/)
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
	}
	if (Array.isArray(raw)) {
		return raw
			.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
			.map((value) => value.trim());
	}
	return [];
}

function parseVoiceEntries(payload: unknown): VoiceEntry[] | undefined {
	let items: unknown;
	if (Array.isArray(payload)) {
		items = payload;
	} else if (payload !== null && typeof payload === "object") {
		const record = payload as Record<string, unknown>;
		for (const key of ["voices", "data", "items"]) {
			if (Array.isArray(record[key])) {
				items = record[key];
				break;
			}
		}
	}
	if (!Array.isArray(items)) return undefined;
	const entries: VoiceEntry[] = [];
	for (const item of items) {
		if (typeof item === "string" && item.trim().length > 0) {
			entries.push({ name: item.trim(), languages: [] });
			continue;
		}
		if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
		const record = item as Record<string, unknown>;
		let name: string | undefined;
		for (const key of ["name", "id", "voice", "voice_id", "voiceId", "value"]) {
			const candidate = record[key];
			if (typeof candidate === "string" && candidate.trim().length > 0) {
				name = candidate.trim();
				break;
			}
		}
		if (!name) continue;
		entries.push({ name, languages: voiceLanguages(record) });
	}
	return entries;
}

function voicesResult(model: string, entries: VoiceEntry[]): Qdiv0SpeechResultText {
	if (entries.length === 0) return info(`Voices for ${model}: no voices were returned.`);
	const lines = entries.map(
		(entry) =>
			`- ${entry.name} · languages: ${entry.languages.length > 0 ? entry.languages.join(", ") : "not reported"}`,
	);
	return info(`Voices for ${model} (${entries.length}):\n${lines.join("\n")}`);
}

async function listSpeechVoices(
	model: string,
	timeoutMs: number,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0SpeechOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0SpeechResultText> {
	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onOuterAbort = () => controller.abort();
	signal?.addEventListener("abort", onOuterAbort, { once: true });
	try {
		if (signal?.aborted) return warn("qdiv0 speech request was cancelled.");
		const headers: Record<string, string> = {
			Accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
		};
		if (accountId) headers["X-Account-Id"] = accountId;
		const response = await fetchFn(`${QDIV0_BASE_URL}${VOICES_PATH}?model=${encodeURIComponent(model)}`, {
			method: "GET",
			headers,
			signal: controller.signal,
		});
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				return fail(personalKeyMessage(NOUN, response.status));
			}
			const detail = (await gatewayMessageOf(response)) ?? `HTTP ${response.status}`;
			return fail(`Could not list voices for ${model} (HTTP ${response.status}): ${detail}.`);
		}
		const raw = await response.text();
		if (raw.trim().length === 0) {
			return warn(`Could not list voices for ${model}: qdiv0 returned an empty response.`);
		}
		let payload: unknown;
		try {
			payload = JSON.parse(raw) as unknown;
		} catch {
			return fail(`Could not list voices for ${model}: qdiv0 returned an invalid payload.`);
		}
		const entries = parseVoiceEntries(payload);
		if (!entries) {
			return warn(`Could not list voices for ${model}: the response did not contain a voice list.`);
		}
		return voicesResult(model, entries);
	} catch (error) {
		if (signal?.aborted) return warn("qdiv0 speech request was cancelled.");
		if (controller.signal.aborted) {
			return fail(`Could not list voices for ${model}: the request timed out after ${timeoutMs} ms.`);
		}
		return fail(`Could not list voices for ${model}: ${errorText(error)}.`);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
	}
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

async function speechFailureHint(
	prepared: PreparedSpeechRequest,
	apiKey: string,
	accountId: string | undefined,
	options: Qdiv0SpeechOptions,
	signal: AbortSignal | undefined,
	message: string,
): Promise<string | undefined> {
	return mediaBillingHint({
		model: prepared.model,
		message,
		mediaKind: "speech",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
		timeoutMs: 10_000,
	});
}

async function runSpeech(
	params: Qdiv0SpeechParams,
	ctx: Qdiv0SpeechContext,
	options: Qdiv0SpeechOptions,
	signal: AbortSignal | undefined,
): Promise<Qdiv0SpeechResultText> {
	const preparedResult = prepareSpeechRequest(params, ctx, options);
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
		mediaKind: "speech",
		apiKey,
		accountId,
		fetchImpl: options.fetchImpl,
		signal,
	});
	if (!resolved.ok) return warn(`${resolved.error} Nothing was sent.`);
	prepared.model = resolved.model;
	prepared.body.model = resolved.model;
	if (prepared.listVoices) {
		return listSpeechVoices(prepared.model, prepared.timeoutMs, apiKey, accountId, options, signal);
	}
	const tracker = options.spend ?? getActiveSpendTracker();
	if (!prepared.model.startsWith("unlimited:") && !prepared.model.startsWith("public:")) {
		const gate = await checkAndConfirmSpend(ctx as never, tracker, {
			title: "qdiv0 soft budget",
			intent: `Generate speech with ${prepared.model}. Known cost is not reported before the request.`,
			model: prepared.model,
			unpriced: true,
			source: "command",
			signal,
		});
		if (!gate.ok) return warn(gate.text);
	}
	tracker.recordMediaAttempt({ kind: "qdiv0_speech", model: prepared.model });

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), prepared.timeoutMs);
	const onOuterAbort = () => controller.abort();
	signal?.addEventListener("abort", onOuterAbort, { once: true });
	try {
		if (signal?.aborted) return warn("qdiv0 speech request was cancelled.");
		const headers: Record<string, string> = {
			Accept: "audio/*",
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		};
		if (accountId) headers["X-Account-Id"] = accountId;
		const response = await fetchFn(`${QDIV0_BASE_URL}${SPEECH_PATH}`, {
			method: "POST",
			headers,
			body: JSON.stringify(prepared.body),
			signal: controller.signal,
		});
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				return fail(personalKeyMessage(NOUN, response.status));
			}
			const gatewayMessage = await gatewayMessageOf(response);
			const detail = gatewayMessage ?? `HTTP ${response.status}`;
			const hint = await speechFailureHint(prepared, apiKey, accountId, options, signal, detail);
			return fail(
				`Speech generation failed (HTTP ${response.status}): ${detail}.${hint ? ` ${hint}` : ""}`,
			);
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.length === 0) {
			return fail("Speech generation failed: qdiv0 returned an empty audio response.");
		}
		const extension = extensionFor(response.headers.get("content-type") ?? undefined, prepared.format);
		const target =
			prepared.outputPath ??
			join(options.tempDir ?? tmpdir(), "qdiv0-speech", `${safeFileName(prepared.model)}.${extension}`);
		try {
			const fs = speechFs(options);
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, bytes);
		} catch (error) {
			return fail(`Speech generation failed: could not save the audio to ${target}: ${errorText(error)}`);
		}
		return info(
			`Speech generated with ${prepared.model}: saved ${target} (${bytes.length} bytes).`,
		);
	} catch (error) {
		if (signal?.aborted) return warn("qdiv0 speech request was cancelled.");
		if (controller.signal.aborted) {
			return fail(
				`Speech generation failed: the request timed out after ${prepared.timeoutMs} ms (${Math.round(prepared.timeoutMs / 1000)}s).`,
			);
		}
		return fail(`Speech generation failed: ${errorText(error)}.`);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
	}
}

/** The text `/qdiv0:speech` notifies for `args`, shared with the `qdiv0_speech` tool. */
export async function qdiv0SpeechResult(
	args: string,
	ctx: Qdiv0SpeechContext,
	options: Qdiv0SpeechOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0SpeechResultText> {
	const parsed = parseCommandArgs(args);
	if (!parsed.params) return warn(parsed.error ?? `${SPEECH_USAGE} Nothing was sent.`);
	return runSpeech(parsed.params, ctx, options, signal);
}

export function registerSpeechCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: Qdiv0SpeechCommandContext) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0SpeechOptions = {},
): void {
	pi.registerCommand("qdiv0:speech", {
		description: `Generate speech (text to audio) through QDivZero: ${SPEECH_USAGE}`,
		handler: async (args, ctx) => {
			const result = await qdiv0SpeechResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

export interface Qdiv0SpeechToolProperty {
	type: string;
	description: string;
	minimum?: number;
	maximum?: number;
	exclusiveMinimum?: number;
}

export interface Qdiv0SpeechToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: {
		type: "object";
		properties: Record<string, Qdiv0SpeechToolProperty>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0SpeechContext,
	): Promise<Qdiv0ToolResult>;
}

const SPEECH_TOOL_DESCRIPTION =
	"Turn text into narration audio through QDivZero's audio speech API and save the file locally. Pass model (a speech serving name such as subscription:valendra/duende-expressive-1.7b-experimental or a short alias like duende-expressive-1.7b-experimental; list yours with /qdiv0:serving or qdiv0_serving) and text: the tool posts to POST /v1/audio/speech with response_format mp3 by default, saves the returned audio bytes and reports the saved path and byte size. Short aliases resolve through GET /v1/serving-endpoints and prefer the subscription: endpoint (AI credits), then an unprefixed name, then public:. Set list_voices true (with model, no text) to call GET /v1/audio/voices?model=<resolved name> and report voices and languages without generating audio. Optional confirmed API fields: voice, language, instructions, response_format, speed, seed, outputPath and timeoutMs (default 120000, clamped 5000-1800000; the timeout error names the elapsed time). Validation failures warn and send nothing. Needs a personal uk_ key and sends the active account as X-Account-Id. A failed request never claims success; a balance or credits failure names the working billing variant when the serving catalog reports one.";

const SPEECH_PROMPT_SNIPPET =
	"Turn text into speech with qdiv0_speech: pass a speech serving model and text; it saves the audio and reports the path and byte size";

const SPEECH_PROMPT_GUIDELINES = [
	"Use qdiv0_speech to turn text into narration audio through QDivZero instead of writing throwaway scripts or calling /v1/audio/speech directly.",
	"qdiv0_speech needs model (a speech serving name from /qdiv0:serving, for example duende-expressive-1.7b-experimental) and text.",
	"qdiv0_speech optional fields follow the confirmed API: voice, language, instructions, response_format (default mp3), speed, seed and outputPath; validation failures warn and send nothing.",
	"qdiv0_speech saves the audio to outputPath or a temp folder and reports the saved path and byte size.",
	"qdiv0_speech accepts a short serving alias and resolves it through the serving catalog, preferring the subscription: endpoint (AI credits), then an unprefixed name, then public:; set list_voices true (or /qdiv0:speech --voices <model>) to list a speech model's voices and languages without generating audio.",
	"qdiv0_speech timeoutMs (default 120000, clamped 5000-1800000) bounds the request and the timeout error names the elapsed time.",
	"When qdiv0_speech fails for balance or credits, report the error and the suggested billing variant; never claim the audio was generated.",
];

const SPEECH_PARAMETERS = {
	type: "object" as const,
	properties: {
		model: {
			type: "string",
			description:
				"Speech serving endpoint name or short alias, for example duende-expressive-1.7b-experimental or subscription:valendra/duende-expressive-1.7b-experimental. List serving names with /qdiv0:serving.",
		},
		text: { type: "string", description: "Text to turn into speech (required unless list_voices is true)." },
		voice: { type: "string", description: "Optional voice name for the model (list them with GET /v1/audio/voices)." },
		language: { type: "string", description: "Optional language code, for example en or es." },
		instructions: { type: "string", description: "Optional narration style instructions." },
		response_format: {
			type: "string",
			description: 'Audio format passed to the API, for example "mp3" (default) or "wav".',
		},
		speed: { type: "number", exclusiveMinimum: 0, description: "Optional speaking speed, a positive number." },
		seed: { type: "integer", description: "Optional seed for repeatable generation." },
		outputPath: {
			type: "string",
			description:
				"Where to save the audio. Relative paths resolve against the current working directory. When omitted, the file is saved under a temp folder and the path is returned.",
		},
		list_voices: {
			type: "boolean",
			description:
				"When true, call GET /v1/audio/voices?model=<resolved name> and report the voices and languages without generating audio; text is not needed.",
		},
		timeoutMs: {
			type: "integer",
			minimum: MIN_SPEECH_TIMEOUT_MS,
			maximum: MAX_SPEECH_TIMEOUT_MS,
			description:
				"Optional request timeout in milliseconds (default 120000, clamped 5000-1800000). On timeout the error names the elapsed time.",
		},
	},
	required: ["model"],
	additionalProperties: false as const,
};

export function registerSpeechTools(
	pi: { registerTool(tool: Qdiv0SpeechToolDefinition): void },
	options: Qdiv0SpeechOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_speech",
		label: "qdiv0 speech",
		description: SPEECH_TOOL_DESCRIPTION,
		promptSnippet: SPEECH_PROMPT_SNIPPET,
		promptGuidelines: SPEECH_PROMPT_GUIDELINES,
		parameters: SPEECH_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await runSpeech(params as Qdiv0SpeechParams, ctx, options, signal);
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
				...(result.level !== "info" ? { isError: true } : {}),
			};
		},
	});
}
