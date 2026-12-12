import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "./catalog.ts";
import { errorText, type Qdiv0KeyContext } from "./http.ts";
import { QDIV0_API_KEY_ENV, selectQdiv0ApiKey } from "./provider.ts";
import type { Qdiv0ToolResult } from "./tools.ts";

export const DEFAULT_WEB_SEARCH_MODEL = "unlimited:qwen/qwen4-35b" as const;

const RESPONSES_PATH = "/responses";
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_ERROR_MESSAGE_CHARS = 200;

const WEB_SEARCH_DESCRIPTION =
	"Search the web via qdiv0 (/v1/responses) and return a sourced summary with URLs. Defaults to unlimited:qwen/qwen4-35b (0 AI credits) and runs sequentially to respect backend rate behavior.";

const WEB_SEARCH_PROMPT_SNIPPET =
	"Search the web via qdiv0 and return a sourced summary with URLs (default 0-credit model)";

const WEB_SEARCH_PROMPT_GUIDELINES = [
	"Use qdiv0_web_search when the user asks to search the web or needs current online information with source URLs.",
	"Call qdiv0_web_search one query at a time (it runs sequentially) and keep queries focused.",
];

export interface Qdiv0WebSearchResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0WebSearchOptions {
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
}

export interface Qdiv0WebSearchParams {
	query?: unknown;
	model?: unknown;
}

function sanitizeSecret(value: string, apiKey: string): string {
	if (!apiKey || !value.includes(apiKey)) return value;
	return value.split(apiKey).join("[redacted]");
}

function buildWebSearchInput(query: string): string {
	return [
		"Search the web to answer the query below.",
		"Answer accurately based on the sources you find, cite the source URLs, and state clearly if the search returned no relevant results.",
		"",
		`Query: ${query}`,
	].join("\n");
}

function extractErrorMessage(payload: unknown): string | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as { message?: unknown; error?: unknown };
	if (typeof record.message === "string" && record.message.trim().length > 0) {
		return record.message.trim();
	}
	if (typeof record.error === "string" && record.error.trim().length > 0) {
		return record.error.trim();
	}
	if (record.error && typeof record.error === "object") {
		const nested = (record.error as { message?: unknown }).message;
		if (typeof nested === "string" && nested.trim().length > 0) {
			return nested.trim();
		}
	}
	return undefined;
}

async function safeErrorDetail(response: Response, apiKey: string): Promise<string> {
	try {
		const payload: unknown = await response.json();
		const message = extractErrorMessage(payload);
		if (message) {
			return `: ${sanitizeSecret(message, apiKey).slice(0, MAX_ERROR_MESSAGE_CHARS)}`;
		}
	} catch {
		// Non-JSON error body: fall back to status code only.
	}
	return "";
}

function formatRetryAfter(headerValue: string | null): string | undefined {
	const trimmed = headerValue?.trim();
	if (!trimmed) return undefined;
	return /^\d+$/.test(trimmed) ? `${trimmed}s` : trimmed;
}

/**
 * Extracts final assistant text from a `/v1/responses` payload:
 * prefers non-empty top-level `output_text`, then falls back to `output_text`
 * parts inside `type === "message"` items, never exposing `reasoning` items.
 */
function extractResponseText(payload: unknown): string | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as { output_text?: unknown; output?: unknown };

	if (typeof record.output_text === "string" && record.output_text.trim().length > 0) {
		return record.output_text.trim();
	}

	if (!Array.isArray(record.output)) return undefined;
	const parts: string[] = [];
	for (const item of record.output) {
		if (!item || typeof item !== "object") continue;
		const entry = item as { type?: unknown; content?: unknown };
		if (entry.type !== "message" || !Array.isArray(entry.content)) continue;
		for (const part of entry.content) {
			if (!part || typeof part !== "object") continue;
			const block = part as { type?: unknown; text?: unknown };
			if (block.type === "output_text" && typeof block.text === "string" && block.text.trim().length > 0) {
				parts.push(block.text.trim());
			}
		}
	}

	return parts.length > 0 ? parts.join("\n") : undefined;
}

function textResult(text: string): Qdiv0ToolResult {
	return { content: [{ type: "text", text }], details: undefined };
}

/** Executes a QDivZero web search via `POST /v1/responses` and returns user-facing text. */
export async function qdiv0WebSearchResult(
	params: Qdiv0WebSearchParams,
	ctx: Qdiv0KeyContext,
	options: Qdiv0WebSearchOptions = {},
): Promise<Qdiv0WebSearchResultText> {
	if (typeof params.query !== "string" || params.query.trim().length === 0) {
		return {
			text: "Invalid value for query: provide a non-empty search query.",
			level: "warning",
		};
	}
	const query = params.query.trim();

	let model: string = DEFAULT_WEB_SEARCH_MODEL;
	if (params.model !== undefined) {
		if (typeof params.model !== "string" || params.model.trim().length === 0) {
			return {
				text: "Invalid value for model: provide a non-empty model id or omit it to use the default.",
				level: "warning",
			};
		}
		model = params.model.trim();
	}

	const stored = await ctx.modelRegistry.getApiKeyForProvider(QDIV0_PROVIDER_ID);
	const selected = selectQdiv0ApiKey({
		credential: stored ? { type: "api_key", key: stored } : undefined,
		envKey: process.env[QDIV0_API_KEY_ENV],
	});
	if (!selected) {
		return {
			text: `No qdiv0 API key configured. Run \`/login qdiv0\` or set ${QDIV0_API_KEY_ENV}.`,
			level: "warning",
		};
	}

	if (options.signal?.aborted) {
		return {
			text: "Could not complete qdiv0 web search: request was cancelled.",
			level: "error",
		};
	}

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const onOuterAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onOuterAbort, { once: true });

	try {
		const response = await fetchFn(`${baseUrl}${RESPONSES_PATH}`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${selected.apiKey}`,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({
				model,
				store: false,
				input: buildWebSearchInput(query),
				tools: [{ type: "web_search" }],
			}),
			signal: controller.signal,
		});

		if (!response.ok) {
			const detail = await safeErrorDetail(response, selected.apiKey);
			if (response.status === 401 || response.status === 403) {
				return {
					text: `qdiv0 web search authentication failed (HTTP ${response.status})${detail}. Check your key with \`/login qdiv0\` or ${QDIV0_API_KEY_ENV}.`,
					level: "error",
				};
			}
			if (response.status === 429) {
				const retryAfter = formatRetryAfter(response.headers.get("retry-after"));
				const retryPart = retryAfter
					? ` Retry after ${retryAfter}.`
					: " Please wait before trying again.";
				return {
					text: `qdiv0 web search rate limited (HTTP 429)${detail}.${retryPart}`,
					level: "error",
				};
			}
			return {
				text: `qdiv0 web search request returned HTTP ${response.status}${detail}`,
				level: "error",
			};
		}

		const raw = await response.text();
		if (raw.trim().length === 0) {
			return { text: "qdiv0 web search returned an empty response.", level: "error" };
		}

		let payload: unknown;
		try {
			payload = JSON.parse(raw) as unknown;
		} catch {
			return { text: "qdiv0 web search returned an invalid JSON payload.", level: "error" };
		}

		const answer = extractResponseText(payload);
		if (!answer) {
			return { text: "qdiv0 web search returned no output text.", level: "error" };
		}

		return { text: sanitizeSecret(answer, selected.apiKey), level: "info" };
	} catch (error) {
		if (timedOut) {
			return {
				text: "Could not complete qdiv0 web search: request timed out.",
				level: "error",
			};
		}
		if (options.signal?.aborted) {
			return {
				text: "Could not complete qdiv0 web search: request was cancelled.",
				level: "error",
			};
		}
		return {
			text: `Could not complete qdiv0 web search: ${sanitizeSecret(errorText(error), selected.apiKey)}`,
			level: "error",
		};
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onOuterAbort);
	}
}

export interface Qdiv0WebSearchToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	executionMode?: "parallel" | "sequential";
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string }>;
		required?: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<Qdiv0ToolResult>;
}

export function registerWebSearchTools(
	pi: { registerTool(tool: Qdiv0WebSearchToolDefinition): void },
	options: Qdiv0WebSearchOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_web_search",
		label: "qdiv0 web search",
		description: WEB_SEARCH_DESCRIPTION,
		executionMode: "sequential",
		promptSnippet: WEB_SEARCH_PROMPT_SNIPPET,
		promptGuidelines: WEB_SEARCH_PROMPT_GUIDELINES,
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Search query or web research question (required, non-empty).",
				},
				model: {
					type: "string",
					description:
						'Optional qdiv0 model id for web search (defaults to "unlimited:qwen/qwen4-35b", 0 AI credits).',
				},
			},
			required: ["query"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await qdiv0WebSearchResult(params as Qdiv0WebSearchParams, ctx, {
				...options,
				signal,
			});
			return textResult(result.text);
		},
	});
}
