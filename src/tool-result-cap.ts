import { QDIV0_PROVIDER_ID } from "./catalog.ts";

/**
 * Cache-safe cap on oversized new tool results.
 *
 * Large tool results (whole-file reads, long shell output, broad searches) enter the
 * transcript as new input on the next request and stay in every later prompt. Bounding
 * them keeps the new tail small and slows context growth without touching the prompt
 * prefix that the gateway cache keys on.
 *
 * Cache safety: the cap runs in Pi's `tool_result` hook, after a tool returns and before
 * its result is persisted or sent. Results already in the transcript are never rewritten,
 * so earlier request bytes stay identical and the cached prefix keeps hitting. The cap is
 * deterministic: it depends only on the result text and the configured byte budget, never
 * on history, counters or time, so a retry or branch produces the same bytes.
 *
 * The position follows Pi's own conventions: `read` and search-style results keep their
 * head, while shell-style results keep their tail (where errors and final lines are).
 * The note that explains the truncation is added only when a result is actually cut, so
 * there is no head growth for ordinary sessions.
 */

/** Environment switch for the cap in UTF-8 bytes; `0`, `off`, `false` or `disabled` turns it off. */
export const QDIV0_TOOL_RESULT_CAP_ENV = "QDIV0_TOOL_RESULT_MAX_BYTES" as const;

/** Default budget: 16 KiB of tool result text, about 4,096 tokens at the repo's 4-bytes/token estimate. */
export const DEFAULT_TOOL_RESULT_MAX_BYTES = 16 * 1024;
/** Smallest accepted cap; a smaller number would not fit the truncation note plus useful text. */
export const MIN_TOOL_RESULT_MAX_BYTES = 512;

/** Marker that lets anyone find the note and lets a second pass see the result is already capped. */
export const TOOL_RESULT_TRUNCATION_MARKER = "[qdiv0: tool result truncated]" as const;

const TOKENS_PER_BYTE_DIVISOR = 4;
const BYTES_PER_KIB = 1024;

/** Tools whose useful end is the tail: Pi already truncates shell output from the tail. */
const TAIL_TRUNCATED_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"bash_background",
	"powershell",
	"codemode",
]);

export type TruncationPosition = "head" | "tail";

export interface ToolResultTextBlock {
	type: "text";
	text: string;
	[key: string]: unknown;
}
export interface ToolResultImageBlock {
	type: "image";
	[key: string]: unknown;
}
export type ToolResultContentBlock = ToolResultTextBlock | ToolResultImageBlock | { [key: string]: unknown };

export interface ToolResultEventLike {
	toolName?: unknown;
	parentToolCallId?: unknown;
	content?: unknown;
	structuredContent?: unknown;
	[key: string]: unknown;
}

export interface ToolResultCapPatch {
	content: ToolResultContentBlock[];
	structuredContent?: unknown;
}

export interface CapResult {
	content: ToolResultContentBlock[];
	truncated: true;
	originalBytes: number;
	keptBytes: number;
	noteBytes: number;
}

export interface ToolResultCapContext {
	model?: { provider?: string; id?: string };
}

export type ToolResultCapHandler = (
	event: ToolResultEventLike,
	ctx?: ToolResultCapContext,
) => ToolResultCapPatch | undefined;

export interface ToolResultCapHost {
	on?(event: "tool_result", handler: ToolResultCapHandler): void;
}

/**
 * Reads `QDIV0_TOOL_RESULT_MAX_BYTES`: whole digits only. Unset, blank or invalid values
 * use the default cap; `0`, `off`, `false` or `disabled` turns the cap off; a value below
 * the minimum is treated as invalid and falls back to the default.
 */
export function resolveToolResultMaxBytes(raw: string | undefined): number | undefined {
	if (raw === undefined) return DEFAULT_TOOL_RESULT_MAX_BYTES;
	const value = raw.trim();
	if (value.length === 0) return DEFAULT_TOOL_RESULT_MAX_BYTES;
	if (/^(0|off|false|disabled)$/i.test(value)) return undefined;
	if (!/^\d+$/.test(value)) return DEFAULT_TOOL_RESULT_MAX_BYTES;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed < MIN_TOOL_RESULT_MAX_BYTES) return DEFAULT_TOOL_RESULT_MAX_BYTES;
	return parsed;
}

/** Whether a tool result keeps its head (files, searches) or its tail (shell output). */
export function truncationPosition(toolName: string): TruncationPosition {
	return TAIL_TRUNCATED_TOOLS.has(toolName) ? "tail" : "head";
}

function isTextBlock(block: unknown): block is ToolResultTextBlock {
	return (
		block !== null &&
		typeof block === "object" &&
		(block as { type?: unknown }).type === "text" &&
		typeof (block as { text?: unknown }).text === "string"
	);
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function textBytes(blocks: readonly ToolResultContentBlock[]): number {
	let bytes = 0;
	for (const block of blocks) if (isTextBlock(block)) bytes += byteLength(block.text);
	return bytes;
}

/** Keeps at most `maxBytes` UTF-8 bytes from the start without splitting a character. */
function sliceHeadUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString("utf8");
}

/** Keeps at most `maxBytes` UTF-8 bytes from the end without splitting a character. */
function sliceTailUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= maxBytes) return text;
	let start = buffer.length - maxBytes;
	while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
	return buffer.subarray(start).toString("utf8");
}

function formatKib(bytes: number): string {
	const kib = bytes / BYTES_PER_KIB;
	return Number.isInteger(kib) ? `${kib} KiB` : `${kib.toFixed(1)} KiB`;
}

function estimateTokens(bytes: number): number {
	return Math.ceil(bytes / TOKENS_PER_BYTE_DIVISOR);
}

function buildNote(originalBytes: number, keptBytes: number, maxBytes: number, position: TruncationPosition): string {
	const kept =
		position === "tail"
			? `kept the last ${keptBytes} bytes (~${estimateTokens(keptBytes)} tokens)`
			: `kept the first ${keptBytes} bytes (~${estimateTokens(keptBytes)} tokens)`;
	const hint =
		position === "tail"
			? "Re-run a narrower command (head/tail, a filter, or a smaller range) to see the omitted part."
			: "Re-run with a narrower range (for read, use offset/limit; for search, narrow the query) instead of repeating the whole request.";
	return `${TOOL_RESULT_TRUNCATION_MARKER}\nTool result truncated: ${originalBytes} bytes (~${estimateTokens(originalBytes)} tokens) exceeded the ${maxBytes}-byte (${formatKib(maxBytes)}) cap; ${kept}. ${hint}`;
}

/** Drops text past `budget` bytes, keeping non-text blocks (images) in order. */
function takeTextBlocks(
	blocks: readonly ToolResultContentBlock[],
	budget: number,
	position: TruncationPosition,
): ToolResultContentBlock[] {
	const kept: ToolResultContentBlock[] = [];
	let remaining = Math.max(0, budget);
	if (position === "head") {
		for (const block of blocks) {
			if (!isTextBlock(block)) {
				kept.push(block);
				continue;
			}
			if (remaining <= 0) continue;
			const part = sliceHeadUtf8(block.text, remaining);
			if (part.length === 0) continue;
			remaining -= byteLength(part);
			kept.push({ ...block, text: part });
		}
		return kept;
	}
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index]!;
		if (!isTextBlock(block)) {
			kept.push(block);
			continue;
		}
		if (remaining <= 0) continue;
		const part = sliceTailUtf8(block.text, remaining);
		if (part.length === 0) continue;
		remaining -= byteLength(part);
		kept.push({ ...block, text: part });
	}
	kept.reverse();
	return kept;
}

/**
 * Bounds the text of one new tool result to `maxBytes` UTF-8 bytes including the note.
 * Returns `undefined` when the result fits or has no oversized text, so the caller can
 * leave the event untouched. Never throws on unexpected shapes and never mutates input.
 */
export function capToolResultContent(
	content: readonly ToolResultContentBlock[],
	maxBytes: number,
	position: TruncationPosition,
): CapResult | undefined {
	if (!Number.isFinite(maxBytes) || maxBytes <= 0) return undefined;
	const originalBytes = textBytes(content);
	if (originalBytes <= maxBytes) return undefined;

	let keptBudget = maxBytes;
	let keptBlocks: ToolResultContentBlock[] = [];
	let keptBytes = textBytes(keptBlocks);
	let note = "";
	let noteBytes = 0;
	for (let pass = 0; pass < 4; pass++) {
		keptBlocks = takeTextBlocks(content, keptBudget, position);
		keptBytes = textBytes(keptBlocks);
		note = buildNote(originalBytes, keptBytes, maxBytes, position);
		// The head note follows the kept text as its own block; the tail note starts the content.
		noteBytes = byteLength(note) + (position === "head" ? 1 : 2);
		const overflow = keptBytes + noteBytes - maxBytes;
		if (overflow <= 0) break;
		const next = Math.max(0, keptBudget - overflow);
		if (next === keptBudget) break;
		keptBudget = next;
	}

	if (keptBytes + noteBytes > maxBytes) {
		// Only reachable for a cap far below the minimum; keep just the note within the cap.
		const bare = buildNote(originalBytes, 0, maxBytes, position);
		const fitted = sliceHeadUtf8(bare, maxBytes);
		return {
			content: [{ type: "text", text: fitted }],
			truncated: true,
			originalBytes,
			keptBytes: 0,
			noteBytes: byteLength(fitted),
		};
	}

	const noteBlock: ToolResultContentBlock = { type: "text", text: position === "head" ? `\n${note}` : `${note}\n\n` };
	const contentOut = position === "head" ? [...keptBlocks, noteBlock] : [noteBlock, ...keptBlocks];
	return {
		content: contentOut,
		truncated: true,
		originalBytes,
		keptBytes,
		noteBytes,
	};
}

/**
 * Builds the Pi `tool_result` patch for one event. Preserves `structuredContent` when the
 * tool supplied it (replacing `content` alone would drop it), and leaves `details`,
 * `isError` and `usage` untouched. The final `codemode` result is never capped: Pi has its
 * own output budget and saves the full text when it truncates. Nested calls inside a script
 * carry `parentToolCallId` and keep the cap, like every other tool.
 */
export function capToolResultEvent(
	event: ToolResultEventLike,
	maxBytes: number,
): ToolResultCapPatch | undefined {
	if (!event || typeof event !== "object") return undefined;
	if (!Number.isFinite(maxBytes) || maxBytes <= 0) return undefined;
	if (!Array.isArray(event.content)) return undefined;
	const toolName = typeof event.toolName === "string" ? event.toolName : "";
	if (toolName === "codemode" && !event.parentToolCallId) return undefined;
	const capped = capToolResultContent(
		event.content as ToolResultContentBlock[],
		maxBytes,
		truncationPosition(toolName),
	);
	if (!capped) return undefined;
	const patch: ToolResultCapPatch = { content: capped.content };
	// Replacing content without returning structuredContent drops it in Pi, so carry it over.
	if (event.structuredContent !== undefined) patch.structuredContent = event.structuredContent;
	return patch;
}

/**
 * Creates the Pi `tool_result` handler. Only qdiv0 models are capped (like the cache-warming
 * and reset hooks), so sessions on other providers keep their results exactly as produced.
 */
export function createToolResultCapHandler(
	readEnv: () => string | undefined = () => process.env[QDIV0_TOOL_RESULT_CAP_ENV],
): ToolResultCapHandler {
	return (event, ctx) => {
		if (ctx?.model?.provider !== QDIV0_PROVIDER_ID) return undefined;
		const maxBytes = resolveToolResultMaxBytes(readEnv());
		if (maxBytes === undefined) return undefined;
		return capToolResultEvent(event, maxBytes);
	};
}

/** Registers the handler on hosts that expose Pi's `on()` hook; older hosts are left alone. */
export function registerToolResultCap(
	pi: ToolResultCapHost,
	handler: ToolResultCapHandler = createToolResultCapHandler(),
): void {
	if (typeof pi.on !== "function") return;
	pi.on("tool_result", handler);
}
