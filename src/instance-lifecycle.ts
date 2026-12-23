import { confirmAction, type ConfirmContext } from "./confirm.ts";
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
import { waitForInstance, type WaitForInstanceOptions, type WaitTarget } from "./wait.ts";

export type LifecycleContext = Qdiv0KeyContext & ConfirmContext;

export interface Qdiv0LifecycleOptions {
	fetchImpl?: typeof fetch;
	readStoredCredential?: StoredCredentialReader;
	accountId?: () => string | undefined;
	sleep?: WaitForInstanceOptions["sleep"];
	now?: () => number;
	intervalMs?: number;
}

export interface Qdiv0LifecycleCallOptions extends Qdiv0LifecycleOptions {
	source: "command" | "tool";
	confirmed?: boolean;
	signal?: AbortSignal;
}

export interface Qdiv0LifecycleFlags {
	wait?: boolean;
}

type Action = "start" | "stop" | "delete";

const ACTIONS: Record<
	Action,
	{ title: string; consequence: string; method: "POST" | "DELETE"; suffix: string; target?: WaitTarget; done: string }
> = {
	start: {
		title: "Start qdiv0 deployment",
		consequence: "The instance is billed per second while it is active.",
		method: "POST",
		suffix: "/start",
		target: "running",
		done: "Started",
	},
	stop: {
		title: "Stop qdiv0 deployment",
		consequence: "The instance stops serving requests until it is started again.",
		method: "POST",
		suffix: "/stop",
		target: "stopped",
		done: "Stopped",
	},
	delete: {
		title: "Delete qdiv0 deployment",
		consequence: "Deleting a deployment cannot be undone.",
		method: "DELETE",
		suffix: "",
		done: "Deleted",
	},
};

function stateOf(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const record = payload as Record<string, unknown>;
	const inner =
		typeof record.instance === "object" && record.instance !== null
			? (record.instance as Record<string, unknown>)
			: record;
	return typeof inner.state === "string" ? inner.state : undefined;
}

function failureText(action: Action, id: string, error: unknown): Qdiv0ListResult {
	if (error instanceof Qdiv0HttpError) {
		if (error.status === 402) {
			return { text: `Could not ${action} deployment ${id}: insufficient balance (HTTP 402).`, level: "error" };
		}
		if (error.status === 401 || error.status === 403) {
			return { text: personalKeyMessage("instances", error.status), level: "error" };
		}
		if (error.status === 404) {
			return { text: `Could not ${action} deployment ${id}: deployment not found (HTTP 404).`, level: "error" };
		}
	}
	return { text: `Could not ${action} deployment ${id}: ${errorText(error)}`, level: "error" };
}

async function run(
	action: Action,
	rawId: string,
	flags: Qdiv0LifecycleFlags,
	ctx: LifecycleContext,
	options: Qdiv0LifecycleCallOptions,
): Promise<Qdiv0ListResult> {
	const spec = ACTIONS[action];
	const id = rawId.trim();
	if (!id) return { text: `Usage: /qdiv0:${action} <id>${spec.target ? " [--wait]" : ""}`, level: "warning" };

	const gate = await confirmAction(ctx, {
		title: spec.title,
		summary: `${spec.title}: ${id}`,
		consequence: spec.consequence,
		signal: options.signal,
		source: options.source,
		confirmed: options.confirmed,
	});
	if (!gate.ok) return { text: gate.text, level: gate.level };

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	const request = (method: "GET" | "POST" | "DELETE", path: string, signal?: AbortSignal) =>
		qdiv0Request({
			apiKey,
			method,
			path,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			signal,
			noun: "instance",
		});
	const path = `/instances/${pathSegment(id)}`;

	try {
		const payload = await request(spec.method, `${path}${spec.suffix}`, options.signal);
		if (!spec.target || !flags.wait) {
			const state = stateOf(payload);
			return {
				text: action === "delete" ? `Deleted deployment ${id}` : `${spec.done} deployment ${id}${state ? ` (state ${state})` : ""}`,
				level: "info",
			};
		}
		const waited = await waitForInstance({
			target: spec.target,
			signal: options.signal,
			sleep: options.sleep,
			now: options.now,
			intervalMs: options.intervalMs,
			getInstance: async (signal) => {
				const snapshot = await request("GET", path, signal);
				const record = (typeof snapshot === "object" && snapshot !== null ? snapshot : {}) as Record<string, unknown>;
				const inner = (typeof record.instance === "object" && record.instance !== null ? record.instance : record) as Record<string, unknown>;
				return {
					state: typeof inner.state === "string" ? inner.state : undefined,
					failure_reason: typeof inner.failure_reason === "string" ? inner.failure_reason : undefined,
				};
			},
		});
		const shown = waited.state ?? "unknown";
		switch (waited.status) {
			case "reached":
				return { text: `${spec.done} deployment ${id}; it is ${shown}.`, level: "info" };
			case "failed":
				return {
					text: `${spec.done} deployment ${id} but it failed${waited.reason ? `: ${waited.reason}` : ""} (state ${shown}).`,
					level: "error",
				};
			case "timeout":
				return {
					text: `${spec.done} deployment ${id}, but it was not ${spec.target} before the wait timed out (last state ${shown}).`,
					level: "warning",
				};
			default:
				return { text: `${spec.done} deployment ${id}; stopped waiting (last state ${shown}).`, level: "warning" };
		}
	} catch (error) {
		return failureText(action, id, error);
	}
}

export const qdiv0StartResult = (id: string, flags: Qdiv0LifecycleFlags, ctx: LifecycleContext, options: Qdiv0LifecycleCallOptions) =>
	run("start", id, flags, ctx, options);
export const qdiv0StopResult = (id: string, flags: Qdiv0LifecycleFlags, ctx: LifecycleContext, options: Qdiv0LifecycleCallOptions) =>
	run("stop", id, flags, ctx, options);
export const qdiv0DeleteResult = (id: string, flags: Qdiv0LifecycleFlags, ctx: LifecycleContext, options: Qdiv0LifecycleCallOptions) =>
	run("delete", id, flags, ctx, options);

const RUNNERS: Record<Action, typeof qdiv0StartResult> = {
	start: qdiv0StartResult,
	stop: qdiv0StopResult,
	delete: qdiv0DeleteResult,
};

function parseArgs(args: string): { id: string; wait: boolean; error?: string } {
	let id = "";
	let wait = false;
	for (const token of args.split(/\s+/).filter(Boolean)) {
		if (token === "--wait") wait = true;
		else if (token.startsWith("--")) return { id, wait, error: `Unknown option: ${token}` };
		else if (!id) id = token;
		else return { id, wait, error: `Unexpected argument: ${token}` };
	}
	return { id, wait };
}

export function registerInstanceLifecycleCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (
					args: string,
					ctx: LifecycleContext & { ui: { notify(text: string, level: "info" | "warning" | "error"): void } },
				) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0LifecycleOptions = {},
): void {
	for (const action of ["start", "stop", "delete"] as const) {
		const waitable = ACTIONS[action].target !== undefined;
		pi.registerCommand(`qdiv0:${action}`, {
			description: `${ACTIONS[action].title} (asks for confirmation): <id>${waitable ? " [--wait]" : ""}`,
			handler: async (args, ctx) => {
				const parsed = parseArgs(args);
				if (parsed.error) {
					ctx.ui.notify(parsed.error, "warning");
					return;
				}
				const result = await RUNNERS[action](parsed.id, { wait: parsed.wait }, ctx, {
					...options,
					source: "command",
					confirmed: true,
				});
				ctx.ui.notify(result.text, result.level);
			},
		});
	}
}

interface LifecycleToolParameters {
	type: "object";
	properties: Record<string, { type: string; description: string }>;
	required: string[];
	additionalProperties: false;
}

export interface Qdiv0LifecycleToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: LifecycleToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: LifecycleContext,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }>;
}

export function registerInstanceLifecycleTools(
	pi: { registerTool(tool: Qdiv0LifecycleToolDefinition): void },
	options: Qdiv0LifecycleOptions = {},
): void {
	const blurb: Record<Action, string> = {
		start: "Start a stopped qdiv0 deployment. It is billed per second while active.",
		stop: "Stop a running qdiv0 deployment.",
		delete: "Delete a qdiv0 deployment. This cannot be undone.",
	};
	for (const action of ["start", "stop", "delete"] as const) {
		const properties: LifecycleToolParameters["properties"] = {
			id: { type: "string", description: "The deployment (instance) id." },
			confirmed: {
				type: "boolean",
				description: "Set true only after the user agreed in chat. The user is still asked to confirm in the Pi UI.",
			},
		};
		if (ACTIONS[action].target) {
			properties.wait = { type: "boolean", description: "Poll until the deployment reaches the target state." };
		}
		pi.registerTool({
			name: `qdiv0_${action}`,
			label: `qdiv0 ${ACTIONS[action].title}`,
			description: `${blurb[action]} Requires confirmed=true and an interactive Pi session where the user approves.`,
			parameters: { type: "object", properties, required: ["id", "confirmed"], additionalProperties: false },
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const result = await RUNNERS[action](
					String(params.id ?? ""),
					{ wait: params.wait === true },
					ctx,
					{ ...options, source: "tool", confirmed: params.confirmed === true, signal },
				);
				return {
					content: [{ type: "text", text: result.text }],
					details: undefined,
					...(result.level !== "info" ? { isError: true } : {}),
				};
			},
		});
	}
}
