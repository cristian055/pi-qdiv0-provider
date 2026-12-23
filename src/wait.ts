import type { Qdiv0KeyContext, Qdiv0ListResult } from "./deployments.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	pathSegment,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
} from "./http.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";

const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_TIMEOUT_SECONDS = 600;
const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 3600;

export type WaitTarget = "running" | "stopped";

export interface WaitInstanceSnapshot {
	state?: string;
	failure_reason?: string;
}

export interface WaitResult {
	status: "reached" | "failed" | "timeout" | "aborted";
	state?: string;
	reason?: string;
}

export interface WaitForInstanceOptions {
	getInstance: (signal?: AbortSignal) => Promise<WaitInstanceSnapshot>;
	target: WaitTarget;
	intervalMs?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Injectable so tests never sleep for real. Must resolve when the signal aborts. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Injectable clock, milliseconds. */
	now?: () => number;
	onProgress?: (state: string) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/** Client errors other than 408/429 cannot fix themselves, so polling stops on them. */
function isFatal(error: unknown): boolean {
	if (!(error instanceof Qdiv0HttpError)) return false;
	return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

/**
 * Polls until the instance reaches `target`, fails, or the timeout passes. Fatal HTTP errors
 * (404, 401, 403...) are rethrown; network errors and 5xx are retried until the timeout.
 */
export async function waitForInstance(o: WaitForInstanceOptions): Promise<WaitResult> {
	const interval = o.intervalMs ?? DEFAULT_INTERVAL_MS;
	const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_SECONDS * 1000;
	const sleep = o.sleep ?? defaultSleep;
	const now = o.now ?? Date.now;
	const start = now();
	let lastState: string | undefined;

	for (;;) {
		if (o.signal?.aborted) return { status: "aborted", state: lastState };
		try {
			const snapshot = await o.getInstance(o.signal);
			const state = typeof snapshot.state === "string" ? snapshot.state : undefined;
			const reason = snapshot.failure_reason?.trim() ? snapshot.failure_reason : undefined;
			if (state !== undefined && state !== lastState) {
				lastState = state;
				o.onProgress?.(state);
			}
			if (state === "failed" || reason) return { status: "failed", state, reason };
			if (state === o.target) return { status: "reached", state, reason: undefined };
		} catch (error) {
			if (o.signal?.aborted) return { status: "aborted", state: lastState };
			if (isFatal(error)) throw error;
		}

		const remaining = timeoutMs - (now() - start);
		if (remaining <= 0) return { status: "timeout", state: lastState };
		await sleep(Math.min(interval, remaining), o.signal);
		if (o.signal?.aborted) return { status: "aborted", state: lastState };
		if (timeoutMs - (now() - start) <= 0) {
			// One last look at the deadline so the final poll is not skipped.
			continue;
		}
	}
}

export interface Qdiv0WaitOptions {
	fetchImpl?: typeof fetch;
	readStoredCredential?: StoredCredentialReader;
	accountId?: () => string | undefined;
	signal?: AbortSignal;
	intervalMs?: number;
	sleep?: WaitForInstanceOptions["sleep"];
	now?: () => number;
}

interface ParsedWaitArgs {
	id?: string;
	target: WaitTarget;
	timeoutSeconds: number;
	error?: string;
}

function clampTimeout(value: number): number {
	return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.floor(value)));
}

function parseWaitArgs(args: string): ParsedWaitArgs {
	const parsed: ParsedWaitArgs = { target: "running", timeoutSeconds: DEFAULT_TIMEOUT_SECONDS };
	const tokens = args.split(/\s+/).filter(Boolean);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === "--for") {
			const value = tokens[++i];
			if (value !== "running" && value !== "stopped") {
				return { ...parsed, error: `Invalid value for --for: ${value ?? "(missing)"} (use running or stopped)` };
			}
			parsed.target = value;
		} else if (token === "--timeout-seconds") {
			const value = tokens[++i];
			const n = Number(value);
			if (value === undefined || !Number.isFinite(n)) {
				return { ...parsed, error: `Invalid value for --timeout-seconds: ${value ?? "(missing)"}` };
			}
			parsed.timeoutSeconds = clampTimeout(n);
		} else if (token.startsWith("--")) {
			return { ...parsed, error: `Unknown option: ${token}` };
		} else if (parsed.id === undefined) {
			parsed.id = token;
		} else {
			return { ...parsed, error: `Unexpected argument: ${token}` };
		}
	}
	if (!parsed.id) parsed.error = "Usage: /qdiv0:wait <id> [--for running|stopped] [--timeout-seconds N]";
	return parsed;
}

function snapshotOf(payload: unknown): WaitInstanceSnapshot {
	if (typeof payload !== "object" || payload === null) return {};
	const record = payload as Record<string, unknown>;
	const inner =
		typeof record.instance === "object" && record.instance !== null
			? (record.instance as Record<string, unknown>)
			: record;
	return {
		state: typeof inner.state === "string" ? inner.state : undefined,
		failure_reason: typeof inner.failure_reason === "string" ? inner.failure_reason : undefined,
	};
}

/** The text `/qdiv0:wait` notifies for `args`, shared with the `qdiv0_wait` tool. */
export async function qdiv0WaitResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0WaitOptions = {},
): Promise<Qdiv0ListResult> {
	const parsed = parseWaitArgs(args);
	if (parsed.error || !parsed.id) {
		return { text: parsed.error ?? "Usage: /qdiv0:wait <id>", level: "warning" };
	}
	const id = parsed.id;
	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	try {
		const result = await waitForInstance({
			target: parsed.target,
			timeoutMs: parsed.timeoutSeconds * 1000,
			intervalMs: options.intervalMs,
			signal: options.signal,
			sleep: options.sleep,
			now: options.now,
			getInstance: async (signal) =>
				snapshotOf(
					await qdiv0Request({
						apiKey,
						method: "GET",
						path: `/instances/${pathSegment(id)}`,
						accountId: options.accountId?.(),
						fetch: options.fetchImpl,
						signal,
						noun: "instance",
					}),
				),
		});
		const shown = result.state ?? "unknown";
		switch (result.status) {
			case "reached":
				return { text: `Instance ${id} is ${shown}.`, level: "info" };
			case "failed":
				return {
					text: `Instance ${id} failed${result.reason ? `: ${result.reason}` : ""} (state ${shown}).`,
					level: "error",
				};
			case "timeout":
				return {
					text: `Timed out after ${parsed.timeoutSeconds}s waiting for instance ${id} to be ${parsed.target} (last state ${shown}). It may still change; check again later.`,
					level: "warning",
				};
			default:
				return { text: `Stopped waiting for instance ${id} (last state ${shown}).`, level: "warning" };
		}
	} catch (error) {
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyMessage("instances", error.status), level: "error" };
		}
		return { text: `Could not wait for instance ${id}: ${errorText(error)}`, level: "error" };
	}
}

export function registerWaitCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (
					args: string,
					ctx: Qdiv0KeyContext & { ui: { notify(text: string, level: "info" | "warning" | "error"): void } },
				) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0WaitOptions = {},
): void {
	pi.registerCommand("qdiv0:wait", {
		description: "Wait until a qdiv0 instance is running or stopped: <id> [--for running|stopped] [--timeout-seconds N]",
		handler: async (args, ctx) => {
			const result = await qdiv0WaitResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

interface WaitToolParameters {
	type: "object";
	properties: Record<string, { type: string; description: string; enum?: string[] }>;
	required: string[];
	additionalProperties: false;
}

const WAIT_PARAMETERS: WaitToolParameters = {
	type: "object",
	properties: {
		id: { type: "string", description: "The instance id to wait for." },
		for: { type: "string", enum: ["running", "stopped"], description: "State to wait for (default running)." },
		timeoutSeconds: {
			type: "integer",
			description: "Give up after this many seconds (default 600, clamped to 10-3600).",
		},
	},
	required: ["id"],
	additionalProperties: false,
};

export interface Qdiv0WaitToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: WaitToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0KeyContext,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }>;
}

export function registerWaitTools(
	pi: { registerTool(tool: Qdiv0WaitToolDefinition): void },
	options: Qdiv0WaitOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_wait",
		label: "qdiv0 Wait",
		description:
			"Poll a qdiv0 instance until it is running or stopped, fails, or the timeout passes. Read-only; polling is always bounded.",
		parameters: WAIT_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const parts = [String(params.id ?? "").trim()];
			if (params.for !== undefined) parts.push("--for", String(params.for));
			if (params.timeoutSeconds !== undefined) parts.push("--timeout-seconds", String(params.timeoutSeconds));
			const result = await qdiv0WaitResult(parts.join(" "), ctx, { ...options, signal });
			return {
				content: [{ type: "text", text: result.text }],
				details: undefined,
				...(result.level !== "info" ? { isError: true } : {}),
			};
		},
	});
}
