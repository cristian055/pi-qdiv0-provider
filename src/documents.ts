import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID, SNAPSHOT_CREDITS } from "./catalog.ts";
import { concurrencyLimitMessage, isConcurrencyLimitFailure } from "./concurrency.ts";
import { errorText, type Qdiv0KeyContext } from "./http.ts";
import { beginQdiv0Request, endQdiv0Request } from "./in-flight.ts";
import { QDIV0_API_KEY_ENV, selectQdiv0ApiKey } from "./provider.ts";
import { checkAndConfirmSpend, getActiveSpendTracker, type SpendTracker } from "./spend.ts";
import type { Qdiv0ToolProperty, Qdiv0ToolResult } from "./tools.ts";

export const DEFAULT_DOCUMENT_MODEL = "unlimited:qwen/qwen4-35b" as const;
/**
 * No-prompt default: an exact-reading instruction instead of a summary. Measured on the B4 spike
 * (docs/spike-document-reading-2026-12-17.md), the old "extract and summarize" default returned
 * 0 of 5 planted cell values, while precise questions returned 5 of 5. A caller that wants a
 * summary asks for one in `prompt`.
 */
export const DEFAULT_DOCUMENT_PROMPT =
	"Read the document exactly and keep the answer short. List every sheet (by name) or page range, with its column headers and row count where visible. For each sheet or page, quote the first 3 data rows verbatim, exactly as written: do not round, convert, reformat, paraphrase or summarize numbers, dates or text. Do not reproduce the rest; the caller will ask about specific cells or rows next.";
/** Paid model with a 1M-token context, named when a document does not fit the default model. */
const DOCUMENT_LARGE_CONTEXT_MODEL = "subscription:z.ai/glm-5.3-flash" as const;
export const MAX_DOCUMENT_FILES = 10;
export const MAX_DOCUMENT_TOTAL_BYTES = 50 * 1024 * 1024;
/** Base of the automatic timeout for a single small file; also its lower clamp bound. */
export const DEFAULT_DOCUMENT_TIMEOUT_MS = 120_000;
export const MIN_DOCUMENT_TIMEOUT_MS = 1_000;
export const MAX_DOCUMENT_TIMEOUT_MS = 1_800_000;
export const QDIV0_DOCUMENT_TIMEOUT_ENV = "QDIV0_DOCUMENT_TIMEOUT_MS";
/**
 * Automatic-timeout terms measured on the issue #18 workbooks: one ~20-sheet XLSX took 143 s
 * alone, so a single heavy workbook already exceeds the 120 s base, and the two such workbooks
 * (0.75 MiB combined) succeeded under 300 s. Charging 30 s per additional file and 300 s per MiB
 * of decoded input gives that pair 120 + 30 + 225 = 375 s.
 */
const DOCUMENT_TIMEOUT_PER_EXTRA_FILE_MS = 30_000;
const DOCUMENT_TIMEOUT_PER_MIB_MS = 300_000;

const RESPONSES_PATH = "/responses";
const MAX_ERROR_DETAIL_CHARS = 200;
const REDACTED = "[redacted]";
/**
 * Closing rule attached to every failure the model can act on. It keeps the next attempt inside
 * this tool instead of pushing the model to a local script or another reader.
 */
const TOOL_FIRST_RULE =
	"Do not switch to python, pdftotext, openpyxl, libreoffice or a parsing script; tell the user why before you fall back to another tool.";
/** A 0-byte file holds nothing any reader could extract, so the only honest next step is telling the user. */
const EMPTY_FILE_NOTE =
	"qdiv0_read_document has nothing to read in it, so tell the user instead of switching to python, pdftotext, openpyxl, libreoffice or a parsing script.";
const INVALID_PAYLOAD_ERROR = `qdiv0 document request returned an invalid payload. Try qdiv0_read_document again. ${TOOL_FIRST_RULE}`;

const DOCUMENT_TOOL_DESCRIPTION =
	"Use this tool first for local PDF, DOCX, PPTX, XLSX (including multi-sheet workbooks) and CSV; do not shell out to python, pdftotext, openpyxl or libreoffice, and do not write a parsing script, while it is available. Pass your exact question in prompt (for example which cells, rows or figures you need): the answer quotes values from the document. With no prompt it returns a structural map (sheets or pages, column headers, row counts) with the first rows of each sheet or page quoted verbatim, not a summary; ask for a summary in prompt when you want one. If a call fails, call it again with one file per call, a higher timeoutMs or a narrower prompt, and say why before falling back to another tool. Reads and analyzes local documents (PDF, DOCX, PPTX, XLSX, CSV, and other supported document formats) via QDivZero's server-side extraction and inference. Accepts 1 to 10 files (max 50 MiB total decoded size) and defaults to unlimited:qwen/qwen4-35b (0 AI credits); the whole request must finish inside the timeout, which is automatic by default (120 s base, +30 s per additional file, +300 s per MiB of input, capped at 30 min) and configurable via timeoutMs or QDIV0_DOCUMENT_TIMEOUT_MS. Several small files can be sent together, but heavy multi-sheet workbooks (for example a large XLSX with many sheets) can take minutes (a ~20-sheet workbook measured 2-4 minutes), so for those prefer one file per call and raise the timeout with timeoutMs or QDIV0_DOCUMENT_TIMEOUT_MS.";

const DOCUMENT_PROMPT_SNIPPET =
	"First choice for local PDF, DOCX, PPTX, XLSX and CSV files: use qdiv0_read_document, not python or a parsing script";

const DOCUMENT_PROMPT_GUIDELINES = [
	"For local PDF, DOCX, PPTX, XLSX (including multi-sheet workbooks) and CSV, use qdiv0_read_document first; do not shell out to python, pdftotext, openpyxl or libreoffice, and do not write a parsing script, while this tool is available.",
	"Pass 1 to 10 local file paths (max 50 MiB total) to qdiv0_read_document; it defaults to unlimited:qwen/qwen4-35b (0 AI credits), and the whole request must finish inside the timeout, which is automatic by default (120 s base, +30 s per additional file, +300 s per MiB of input, capped at 30 min) and configurable via timeoutMs or QDIV0_DOCUMENT_TIMEOUT_MS.",
	"Several small files can be sent together to qdiv0_read_document, but heavy multi-sheet workbooks (for example a large XLSX with many sheets) can take minutes (a ~20-sheet workbook measured 2-4 minutes), so for those prefer one file per call and raise the timeout with timeoutMs or QDIV0_DOCUMENT_TIMEOUT_MS.",
	"When a qdiv0_read_document call fails, call it again before any other tool: one file per call, a higher timeoutMs, or a narrower prompt; say why before falling back to another tool.",
	`When qdiv0_read_document says a document does not fit the model's context window, split the file or ask a narrower question; a paid 1M-context model such as ${DOCUMENT_LARGE_CONTEXT_MODEL} can read it, but it costs AI credits, so tell the user first.`,
	"Pass your exact question to qdiv0_read_document in prompt (the cells, rows or figures you need) so the answer quotes those values; with no prompt it returns a structural map (sheets or pages, column headers, row counts) with the first rows of each sheet or page quoted verbatim, and a summary only when prompt asks for a summary.",
];

/** Pi validates tool parameters as JSON Schema; typebox is not a dependency of this package. */
interface DocumentToolProperty extends Qdiv0ToolProperty {
	minimum?: number;
	maximum?: number;
}

interface DocumentToolParameters {
	type: "object";
	properties: Record<string, DocumentToolProperty>;
	required: string[];
	additionalProperties: false;
}

const DOCUMENT_PARAMETERS: DocumentToolParameters = {
	type: "object",
	properties: {
		paths: {
			type: "array",
			items: { type: "string" },
			minItems: 1,
			maxItems: MAX_DOCUMENT_FILES,
			description:
				"One to ten local file paths to read (PDF, DOCX, PPTX, XLSX, CSV, etc.). Relative paths resolve against the current working directory. Total decoded size across all files must not exceed 50 MiB.",
		},
		prompt: {
			type: "string",
			description:
				"Your exact question about the document(s), for example which cells, rows or figures you need; it is sent unchanged and the answer quotes values from the document. When omitted, the tool returns a structural map (sheets or pages, column headers, row counts) with the first rows of each sheet or page quoted verbatim, not a summary. Ask for a summary here when you want one.",
		},
		model: {
			type: "string",
			description:
				'qdiv0 model id to use for document analysis. Defaults to "unlimited:qwen/qwen4-35b" (0 AI credits).',
		},
		timeoutMs: {
			type: "integer",
			minimum: MIN_DOCUMENT_TIMEOUT_MS,
			maximum: MAX_DOCUMENT_TIMEOUT_MS,
			description:
				"Optional request timeout in milliseconds (integer, 1000 to 1800000; out-of-range numbers clamp to these bounds). Overrides QDIV0_DOCUMENT_TIMEOUT_MS and the automatic default (120 s base, +30 s per additional file, +300 s per MiB of input, capped at 30 min). Raise it for heavy multi-sheet workbooks, which can take minutes, or send one file per call.",
		},
	},
	required: ["paths"],
	additionalProperties: false,
};

export interface DocumentStatLike {
	isDirectory(): boolean;
	isFile(): boolean;
	size: number;
}

export interface DocumentFsOps {
	stat(path: string): Promise<DocumentStatLike>;
	readFile(path: string): Promise<Buffer>;
}

const defaultFsOps: DocumentFsOps = {
	stat: (filePath) => stat(filePath),
	readFile: (filePath) => readFile(filePath),
};

export interface DocumentToolContext extends Qdiv0KeyContext {
	cwd?: string;
}

export interface Qdiv0UsageRecord {
	kind: string;
	provider: string;
	model: string;
	/** Response/request id used to avoid double-counting a retry. */
	requestId?: string;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		reasoning?: number;
		totalTokens: number;
		cost: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			total: number;
		};
	};
	note?: string;
}

export interface DocumentToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: DocumentToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: DocumentToolContext,
	): Promise<Qdiv0ToolResult>;
}

export interface DocumentToolOptions {
	fetchImpl?: typeof fetch;
	baseUrl?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	fsOps?: DocumentFsOps;
	appendUsage?: (record: Qdiv0UsageRecord) => void;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export interface DocumentReadResult {
	ok: boolean;
	text: string;
}

function scrubSecret(text: string, secret: string): string {
	return secret.length > 0 ? text.split(secret).join(REDACTED) : text;
}

function formatMiB(bytes: number): string {
	return (bytes / (1024 * 1024)).toFixed(2);
}

function formatByteCount(bytes: number): string {
	return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
}

function formatSize(bytes: number): string {
	return `${formatMiB(bytes)} MiB (${formatByteCount(bytes)})`;
}

function formatSizeLimitError(totalBytes: number, fileCount: number): string {
	const countLabel = fileCount === 1 ? "file" : "files";
	const retry =
		fileCount === 1
			? "This one file is over the limit, so qdiv0_read_document cannot send it."
			: "Call qdiv0_read_document again with fewer files per request.";
	return `Total document size exceeds the 50 MiB limit (${formatByteCount(MAX_DOCUMENT_TOTAL_BYTES)}): ${formatByteCount(totalBytes)} across ${fileCount} ${countLabel}. ${retry} ${TOOL_FIRST_RULE}`;
}

function directoryError(rawPath: string): string {
	return `Path is a directory, not a file: ${rawPath}. Pass a document file to qdiv0_read_document. ${TOOL_FIRST_RULE}`;
}

function emptyFileError(rawPath: string): string {
	return `File is empty (0 bytes): ${rawPath}. ${EMPTY_FILE_NOTE}`;
}

function formatTimeoutError(
	timeoutMs: number,
	source: DocumentTimeoutSource,
	fileCount: number,
	totalBytes: number,
): string {
	const seconds = Math.max(1, Math.round(timeoutMs / 1000));
	const countLabel = fileCount === 1 ? "file" : "files";
	const limit =
		source === "explicit"
			? `explicit (${timeoutMs} ms from timeoutMs or ${QDIV0_DOCUMENT_TIMEOUT_ENV})`
			: `automatic (${timeoutMs} ms computed from this request)`;
	return `qdiv0 document request timed out after ${seconds}s with ${fileCount} ${countLabel} sent, ${formatSize(totalBytes)}; the limit was ${limit}. Retry qdiv0_read_document first: send one file at a time (especially heavy multi-sheet workbooks), narrow the request (fewer rows or columns, a smaller ask, fewer or smaller files), or raise the limit with the timeoutMs parameter (up to ${MAX_DOCUMENT_TIMEOUT_MS} ms) or ${QDIV0_DOCUMENT_TIMEOUT_ENV}. ${TOOL_FIRST_RULE}`;
}

function normalizeDocumentTimeoutMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	const floored = Math.floor(value);
	return Math.min(MAX_DOCUMENT_TIMEOUT_MS, Math.max(MIN_DOCUMENT_TIMEOUT_MS, floored));
}

function timeoutFromEnv(raw: string | undefined): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	return normalizeDocumentTimeoutMs(Number(trimmed));
}

type DocumentTimeoutSource = "automatic" | "explicit";

interface ResolvedDocumentTimeout {
	timeoutMs: number;
	source: DocumentTimeoutSource;
}

/**
 * Automatic request timeout, used only when neither `timeoutMs` nor `QDIV0_DOCUMENT_TIMEOUT_MS` is
 * set: the 120 s base plus 30 s per additional file and 300 s per MiB of decoded input, clamped to
 * the 120 s base and the 30 minute upper bound. It never decreases as files or bytes grow.
 */
export function automaticDocumentTimeoutMs(fileCount: number, totalBytes: number): number {
	const extraFilesMs = DOCUMENT_TIMEOUT_PER_EXTRA_FILE_MS * Math.max(0, fileCount - 1);
	const sizeMs = Math.floor(
		(DOCUMENT_TIMEOUT_PER_MIB_MS * Math.max(0, totalBytes)) / (1024 * 1024),
	);
	const automatic = DEFAULT_DOCUMENT_TIMEOUT_MS + extraFilesMs + sizeMs;
	return Math.min(MAX_DOCUMENT_TIMEOUT_MS, Math.max(DEFAULT_DOCUMENT_TIMEOUT_MS, automatic));
}

function resolveDocumentTimeoutMs(
	paramValue: unknown,
	registeredValue: unknown,
	fileCount: number,
	totalBytes: number,
): ResolvedDocumentTimeout {
	const explicit =
		normalizeDocumentTimeoutMs(paramValue) ?? normalizeDocumentTimeoutMs(registeredValue);
	if (explicit !== undefined) return { timeoutMs: explicit, source: "explicit" };
	return {
		timeoutMs: automaticDocumentTimeoutMs(fileCount, totalBytes),
		source: "automatic",
	};
}

function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return undefined;
}

function formatFsError(rawPath: string, error: unknown): string {
	const code = errorCode(error);
	if (code === "ENOENT") {
		return `File not found: ${rawPath}. Check the path, then call qdiv0_read_document again. ${TOOL_FIRST_RULE}`;
	}
	if (code === "EACCES" || code === "EPERM") {
		return `File is not readable: ${rawPath}. Check the file permissions, then call qdiv0_read_document again. ${TOOL_FIRST_RULE}`;
	}
	if (code === "EISDIR") return directoryError(rawPath);
	return `Could not read file ${rawPath}: ${errorText(error)}. Try qdiv0_read_document again. ${TOOL_FIRST_RULE}`;
}

interface ValidatedArgs {
	paths: string[];
	prompt: string;
	model: string;
}

function validateArgs(params: Record<string, unknown>): ValidatedArgs | { error: string } {
	const rawPaths = params.paths;
	if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
		return {
			error: `Invalid paths: provide a non-empty array of 1 to ${MAX_DOCUMENT_FILES} local file paths.`,
		};
	}
	if (rawPaths.length > MAX_DOCUMENT_FILES) {
		return {
			error: `Too many files: received ${rawPaths.length}, maximum is ${MAX_DOCUMENT_FILES} files per request. Split them into batches of up to ${MAX_DOCUMENT_FILES} files and call qdiv0_read_document again. ${TOOL_FIRST_RULE}`,
		};
	}

	const paths: string[] = [];
	for (let i = 0; i < rawPaths.length; i++) {
		const entry = rawPaths[i];
		if (typeof entry !== "string") {
			return { error: `Invalid path at index ${i}: expected a non-empty string.` };
		}
		const trimmed = entry.trim();
		const normalized = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
		if (normalized.length === 0) {
			return { error: `Invalid path at index ${i}: path must not be empty.` };
		}
		paths.push(normalized);
	}

	let prompt = DEFAULT_DOCUMENT_PROMPT;
	if (params.prompt !== undefined) {
		if (typeof params.prompt !== "string") {
			return { error: "Invalid prompt: expected a string." };
		}
		const trimmedPrompt = params.prompt.trim();
		if (trimmedPrompt.length > 0) prompt = trimmedPrompt;
	}

	let model: string = DEFAULT_DOCUMENT_MODEL;
	if (params.model !== undefined) {
		if (typeof params.model !== "string" || params.model.trim().length === 0) {
			return { error: "Invalid model: expected a non-empty string." };
		}
		model = params.model.trim();
	}

	return { paths, prompt, model };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractResponseText(payload: Record<string, unknown>): string {
	if (typeof payload.output_text === "string" && payload.output_text.trim().length > 0) {
		return payload.output_text;
	}

	const output = payload.output;
	if (!Array.isArray(output)) return "";

	const parts: string[] = [];
	for (const item of output) {
		const record = asRecord(item);
		if (!record || record.type !== "message" || !Array.isArray(record.content)) continue;
		for (const part of record.content) {
			const contentPart = asRecord(part);
			if (
				contentPart &&
				contentPart.type === "output_text" &&
				typeof contentPart.text === "string" &&
				contentPart.text.length > 0
			) {
				parts.push(contentPart.text);
			}
		}
	}
	return parts.join("\n");
}

function buildUsageRecord(
	payload: Record<string, unknown>,
	requestedModel: string,
): Qdiv0UsageRecord | undefined {
	const rawUsage = asRecord(payload.usage);
	if (!rawUsage) return undefined;

	const input = finiteNumber(rawUsage.input_tokens) ?? finiteNumber(rawUsage.prompt_tokens);
	const output = finiteNumber(rawUsage.output_tokens) ?? finiteNumber(rawUsage.completion_tokens);
	const total = finiteNumber(rawUsage.total_tokens);
	if (input === undefined && output === undefined && total === undefined) return undefined;

	const inputTokens = input ?? 0;
	const outputTokens = output ?? 0;
	const inputDetails = asRecord(rawUsage.input_tokens_details);
	const outputDetails = asRecord(rawUsage.output_tokens_details);
	const cacheRead = finiteNumber(inputDetails?.cached_tokens) ?? 0;
	const cacheWrite = 0;
	const reasoning = finiteNumber(outputDetails?.reasoning_tokens);
	const totalTokens = total ?? inputTokens + outputTokens;

	const responseModel =
		typeof payload.model === "string" && payload.model.trim().length > 0
			? payload.model.trim()
			: requestedModel;
	const creditInfo = responseModel.startsWith("unlimited:")
		? undefined
		: SNAPSHOT_CREDITS.get(responseModel);

	const inputCost = creditInfo ? (inputTokens * creditInfo.input_per_million) / 1_000_000 : 0;
	const outputCost = creditInfo ? (outputTokens * creditInfo.output_per_million) / 1_000_000 : 0;
	const cacheReadCost =
		creditInfo && typeof creditInfo.cached_input_per_million === "number"
			? (cacheRead * creditInfo.cached_input_per_million) / 1_000_000
			: 0;

	const responseId =
		typeof payload.id === "string"
			? payload.id
			: typeof payload.response_id === "string"
				? payload.response_id
				: undefined;

	return {
		kind: "tool",
		provider: QDIV0_PROVIDER_ID,
		model: responseModel,
		...(responseId ? { requestId: responseId } : {}),
		usage: {
			input: inputTokens,
			output: outputTokens,
			cacheRead,
			cacheWrite,
			...(reasoning === undefined ? {} : { reasoning }),
			totalTokens,
			cost: {
				input: inputCost,
				output: outputCost,
				cacheRead: cacheReadCost,
				cacheWrite: 0,
				total: inputCost + outputCost + cacheReadCost,
			},
		},
		note: "qdiv0_read_document",
	};
}

interface HttpErrorDetail {
	/** Scrubbed, truncated message prefixed with ": ", or empty when the body carries none. */
	detail: string;
	/** True when the gateway says the input does not fit the model's context window. */
	contextExceeded: boolean;
}

const CONTEXT_EXCEEDED_CODE = "context_length_exceeded";
const CONTEXT_EXCEEDED_MESSAGE = /context[ _](window|length)/i;

async function extractHttpErrorDetail(response: Response, apiKey: string): Promise<HttpErrorDetail> {
	try {
		const payload = asRecord(await response.json());
		const nestedError = asRecord(payload?.error);
		let contextExceeded = [nestedError?.code, payload?.code].some(
			(code) => code === CONTEXT_EXCEEDED_CODE,
		);
		for (const candidate of [nestedError?.message, payload?.message, payload?.error]) {
			if (typeof candidate === "string" && candidate.trim().length > 0) {
				if (CONTEXT_EXCEEDED_MESSAGE.test(candidate)) contextExceeded = true;
				const clean = scrubSecret(candidate.trim(), apiKey).slice(0, MAX_ERROR_DETAIL_CHARS);
				return { detail: `: ${clean}`, contextExceeded };
			}
		}
		return { detail: "", contextExceeded };
	} catch {
		// Non-JSON error body: fall back to status code alone.
	}
	return { detail: "", contextExceeded: false };
}

function formatContextExceededError(status: number, detail: string): string {
	return `qdiv0 document request does not fit the model's context window (HTTP ${status}${detail}). The document does not fit: split the file into smaller parts (fewer sheets or pages per file) and call qdiv0_read_document once per part, or ask a narrower question. A paid model with a 1M-token context can read it: retry with model "${DOCUMENT_LARGE_CONTEXT_MODEL}" (it costs AI credits, so tell the user first). ${TOOL_FIRST_RULE}`;
}

function formatHttpError(status: number, { detail, contextExceeded }: HttpErrorDetail): string {
	if (contextExceeded) return formatContextExceededError(status, detail);
	if (isConcurrencyLimitFailure({ status, message: detail })) {
		return `${concurrencyLimitMessage({ status, detail })} Retry qdiv0_read_document when the other request finishes. ${TOOL_FIRST_RULE}`;
	}
	if (status === 400) {
		return `qdiv0 document request could not be processed (HTTP 400)${detail}. The input may be more than the model can take in: retry qdiv0_read_document with fewer or smaller files (one file at a time) or ask for a shorter answer. ${TOOL_FIRST_RULE}`;
	}
	if (status === 401 || status === 403) {
		return `qdiv0 document request was rejected (HTTP ${status})${detail}. Check your qdiv0 API key with \`/login qdiv0\` or ${QDIV0_API_KEY_ENV}, then retry qdiv0_read_document. ${TOOL_FIRST_RULE}`;
	}
	if (status === 413) {
		return `qdiv0 document request was too large (HTTP 413)${detail}. Retry qdiv0_read_document with fewer or smaller files, one file per call. ${TOOL_FIRST_RULE}`;
	}
	if (status >= 500) {
		return `qdiv0 document service error (HTTP ${status})${detail}. Try qdiv0_read_document again. ${TOOL_FIRST_RULE}`;
	}
	return `qdiv0 document request returned HTTP ${status}${detail}. Retry qdiv0_read_document first (one file per call shows which file fails). ${TOOL_FIRST_RULE}`;
}

/**
 * Validates paths, enforces the 10-file / 50 MiB limits, base64-encodes the files, and calls
 * `POST /v1/responses` with `store: false`. Never leaks the resolved API key.
 */
export async function qdiv0ReadDocumentResult(
	params: Record<string, unknown>,
	ctx: DocumentToolContext,
	options: DocumentToolOptions = {},
): Promise<DocumentReadResult> {
	const validated = validateArgs(params);
	if ("error" in validated) return { ok: false, text: validated.error };

	const fsOps = options.fsOps ?? defaultFsOps;
	const baseDir =
		typeof ctx.cwd === "string" && ctx.cwd.trim().length > 0 ? ctx.cwd : process.cwd();

	const resolvedFiles: Array<{ rawPath: string; resolvedPath: string; filename: string }> = [];
	let totalStatBytes = 0;

	for (const rawPath of validated.paths) {
		const resolvedPath = resolve(baseDir, rawPath);
		let info: DocumentStatLike;
		try {
			info = await fsOps.stat(resolvedPath);
		} catch (error) {
			return { ok: false, text: formatFsError(rawPath, error) };
		}
		if (info.isDirectory()) {
			return { ok: false, text: directoryError(rawPath) };
		}
		if (!info.isFile()) {
			return {
				ok: false,
				text: `Path is not a regular file: ${rawPath}. Pass a document file to qdiv0_read_document. ${TOOL_FIRST_RULE}`,
			};
		}
		if (!Number.isFinite(info.size) || info.size < 0) {
			return { ok: false, text: `File size could not be determined: ${rawPath}` };
		}
		if (info.size === 0) {
			return { ok: false, text: emptyFileError(rawPath) };
		}
		totalStatBytes += info.size;
		if (totalStatBytes > MAX_DOCUMENT_TOTAL_BYTES) {
			return {
				ok: false,
				text: formatSizeLimitError(totalStatBytes, validated.paths.length),
			};
		}
		resolvedFiles.push({
			rawPath,
			resolvedPath,
			filename: basename(resolvedPath) || rawPath,
		});
	}

	const stored = await ctx.modelRegistry.getApiKeyForProvider(QDIV0_PROVIDER_ID);
	const selected = selectQdiv0ApiKey({
		credential: stored ? { type: "api_key", key: stored } : undefined,
		envKey: process.env[QDIV0_API_KEY_ENV],
	});
	if (!selected) {
		return {
			ok: false,
			text: `No qdiv0 API key configured. Run \`/login qdiv0\` or set ${QDIV0_API_KEY_ENV}.`,
		};
	}

	if (options.signal?.aborted) {
		return { ok: false, text: "qdiv0 document request was cancelled." };
	}

	const encodedFiles: Array<{ filename: string; base64: string }> = [];
	let totalReadBytes = 0;
	for (const file of resolvedFiles) {
		let data: Buffer;
		try {
			data = await fsOps.readFile(file.resolvedPath);
		} catch (error) {
			return { ok: false, text: scrubSecret(formatFsError(file.rawPath, error), selected.apiKey) };
		}
		if (data.byteLength === 0) {
			return { ok: false, text: emptyFileError(file.rawPath) };
		}
		totalReadBytes += data.byteLength;
		if (totalReadBytes > MAX_DOCUMENT_TOTAL_BYTES) {
			return {
				ok: false,
				text: formatSizeLimitError(totalReadBytes, resolvedFiles.length),
			};
		}
		encodedFiles.push({ filename: file.filename, base64: data.toString("base64") });
	}

	if (!validated.model.startsWith("unlimited:")) {
		const gate = await checkAndConfirmSpend(ctx as never, options.spend ?? getActiveSpendTracker(), {
			title: "qdiv0 soft budget",
			intent: `Read documents with paid model ${validated.model}. The final cost is estimated from gateway usage; an exact preflight estimate is unavailable.`,
			model: validated.model,
			unpriced: true,
			source: "command",
			signal: options.signal,
		});
		if (!gate.ok) return { ok: false, text: gate.text };
	}

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const { timeoutMs, source: timeoutSource } = resolveDocumentTimeoutMs(
		params.timeoutMs,
		options.timeoutMs,
		encodedFiles.length,
		totalReadBytes,
	);
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const onOuterAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onOuterAbort, { once: true });
	let tracked = false;

	try {
		const requestBody = {
			model: validated.model,
			store: false,
			input: [
				{
					role: "user",
					content: [
						...encodedFiles.map((file) => ({
							type: "input_file",
							filename: file.filename,
							file_data: file.base64,
						})),
						{
							type: "input_text",
							text: validated.prompt,
						},
					],
				},
			],
		};

		beginQdiv0Request();
		tracked = true;
		const response = await fetchFn(`${baseUrl}${RESPONSES_PATH}`, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				Authorization: `Bearer ${selected.apiKey}`,
			},
			body: JSON.stringify(requestBody),
			signal: controller.signal,
		});

		if (!response.ok) {
			const errorDetail = await extractHttpErrorDetail(response, selected.apiKey);
			return { ok: false, text: formatHttpError(response.status, errorDetail) };
		}

		const raw = await response.text();
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return { ok: false, text: INVALID_PAYLOAD_ERROR };
		}
		const payload = asRecord(parsed);
		if (!payload) {
			return { ok: false, text: INVALID_PAYLOAD_ERROR };
		}

		if (typeof options.appendUsage === "function") {
			const usageRecord = buildUsageRecord(payload, validated.model);
			if (usageRecord) {
				try {
					options.appendUsage(usageRecord);
				} catch {
					// Usage reporting is optional and must not fail the document read.
				}
			}
		}

		const outputText = extractResponseText(payload);
		if (outputText.trim().length === 0) {
			return {
				ok: false,
				text: `qdiv0 document request returned an empty response. Try qdiv0_read_document again with one file per call or a narrower prompt. ${TOOL_FIRST_RULE}`,
			};
		}

		return { ok: true, text: scrubSecret(outputText, selected.apiKey) };
	} catch (error) {
		if (options.signal?.aborted) {
			return { ok: false, text: "qdiv0 document request was cancelled." };
		}
		if (timedOut) {
			return {
				ok: false,
				text: formatTimeoutError(timeoutMs, timeoutSource, encodedFiles.length, totalReadBytes),
			};
		}
		return {
			ok: false,
			text: `Could not read document with qdiv0: ${scrubSecret(errorText(error), selected.apiKey)}. Try qdiv0_read_document again. ${TOOL_FIRST_RULE}`,
		};
	} finally {
		if (tracked) endQdiv0Request();
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onOuterAbort);
	}
}

export function registerDocumentTools(
	pi: {
		registerTool(tool: DocumentToolDefinition): void;
		appendUsage?(record: Qdiv0UsageRecord): void;
	},
	options: DocumentToolOptions = {},
): void {
	const appendUsage =
		options.appendUsage ??
		(typeof pi.appendUsage === "function" ? pi.appendUsage.bind(pi) : undefined);
	const registeredTimeoutMs =
		options.timeoutMs ?? timeoutFromEnv(process.env[QDIV0_DOCUMENT_TIMEOUT_ENV]);

	pi.registerTool({
		name: "qdiv0_read_document",
		label: "qdiv0 read document",
		description: DOCUMENT_TOOL_DESCRIPTION,
		promptSnippet: DOCUMENT_PROMPT_SNIPPET,
		promptGuidelines: DOCUMENT_PROMPT_GUIDELINES,
		parameters: DOCUMENT_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await qdiv0ReadDocumentResult(params, ctx, {
				...options,
				timeoutMs: registeredTimeoutMs,
				signal,
				appendUsage,
			});
			return { content: [{ type: "text", text: result.text }], details: undefined };
		},
	});
}
