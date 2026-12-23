import { confirmAction, type ConfirmContext } from "./confirm.ts";
import type { CreditsContext } from "./credits.ts";
import type { Qdiv0ListResult } from "./deployments.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	pathSegment,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import type { Qdiv0ToolDefinition, Qdiv0ToolResult } from "./tools.ts";

const KEYS_PATH = "/api-keys";
const NOUN = "API keys";
const MAX_JSON_CHARS = 8000;
const TRUNCATED_SUFFIX = "…(truncated)";
const REDACTED = "[redacted]";
const JSON_FLAG = "--json";
const REVOKE_USAGE = "Usage: /qdiv0:key-revoke <key_id>";
const HIDDEN_FROM_AGENT = "The full key was shown to the user once and is not available to the agent.";

export interface Qdiv0ApiKeysOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	accountId?: () => string | undefined;
}

/** Handler context with the confirm and notify surface Pi provides. */
export type Qdiv0KeyActionContext = Qdiv0KeyContext & ConfirmContext & { ui: { notify(text: string, level?: "info" | "warning" | "error"): void } };

export interface Qdiv0KeyCall {
	source: "command" | "tool";
	confirmed?: boolean;
	signal?: AbortSignal;
}

/** `secret` carries a freshly created key; only the command shows it, through the UI. */
export interface Qdiv0KeyCreateOutcome extends Qdiv0ListResult {
	secret?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function redact(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redact);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, key === "plaintext_key" ? REDACTED : redact(item)]),
		);
	}
	return value;
}

function jsonText(payload: unknown, apiKey: string): string {
	let json = JSON.stringify(redact(payload), null, 2) ?? "null";
	json = json.split(apiKey).join(REDACTED);
	return json.length > MAX_JSON_CHARS ? `${json.slice(0, MAX_JSON_CHARS)}${TRUNCATED_SUFFIX}` : json;
}

async function keysRequest<T extends Qdiv0ListResult>(
	ctx: Qdiv0KeyContext,
	options: Qdiv0ApiKeysOptions,
	load: (apiKey: string) => Promise<T>,
): Promise<Qdiv0ListResult> {
	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };
	try {
		return await load(apiKey);
	} catch (error) {
		if (error instanceof Qdiv0HttpError) {
			if (error.status === 401 || error.status === 403) {
				return { text: personalKeyMessage(NOUN, error.status), level: "error" };
			}
			if (error.status === 404) return { text: "API key not found", level: "error" };
		}
		return { text: `Could not complete the qdiv0 API key request: ${errorText(error).split(apiKey).join(REDACTED)}`, level: "error" };
	}
}

/** The text `/qdiv0:keys` notifies, shared with the `qdiv0_keys` tool. */
export async function qdiv0KeysResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0ApiKeysOptions = {},
): Promise<Qdiv0ListResult> {
	return keysRequest(ctx, options, async (apiKey) => {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: KEYS_PATH,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			noun: NOUN,
		});
		if (args.split(/\s+/).includes(JSON_FLAG)) return { text: jsonText(payload, apiKey), level: "info" };
		const keys = asRecord(payload).api_keys;
		if (!Array.isArray(keys)) throw new Error("qdiv0 API keys request returned an invalid payload");
		const lines = [`qdiv0 API keys: ${keys.length}`];
		for (const entry of keys) {
			const key = asRecord(entry);
			const state = typeof key.revoked_at === "string" && key.revoked_at.length > 0 ? "revoked" : "active";
			lines.push(`${text(key.id)} · ${text(key.key_prefix)}… · ${state}`);
		}
		return { text: lines.join("\n"), level: "info" };
	});
}

/** Creates a key after confirmation. The plaintext is returned in `secret`, never in `text`. */
export async function qdiv0KeyCreateResult(
	ctx: Qdiv0KeyActionContext,
	options: Qdiv0ApiKeysOptions,
	call: Qdiv0KeyCall,
): Promise<Qdiv0KeyCreateOutcome> {
	const gate = await confirmAction(ctx, {
		title: "Create qdiv0 API key",
		summary: "A new personal API key will be created for your qdiv0 user.",
		consequence: "The full key is shown only once.",
		source: call.source,
		confirmed: call.confirmed,
		signal: call.signal,
	});
	if (!gate.ok) return { text: gate.text, level: gate.level };

	let secret: string | undefined;
	const result = await keysRequest(ctx, options, async (apiKey) => {
		const payload = asRecord(
			await qdiv0Request({
				apiKey,
				method: "POST",
				path: KEYS_PATH,
				accountId: options.accountId?.(),
				fetch: options.fetchImpl,
				signal: call.signal,
				noun: NOUN,
			}),
		);
		if (typeof payload.plaintext_key === "string" && payload.plaintext_key.length > 0) {
			secret = payload.plaintext_key;
		}
		return { text: `Created key ${text(payload.id)} · ${text(payload.key_prefix)}…`, level: "info" };
	});
	return secret === undefined ? result : { ...result, secret };
}

/** Revokes a key after confirmation. Irreversible. */
export async function qdiv0KeyRevokeResult(
	args: string,
	ctx: Qdiv0KeyActionContext,
	options: Qdiv0ApiKeysOptions,
	call: Qdiv0KeyCall,
): Promise<Qdiv0ListResult> {
	const id = args.trim().split(/\s+/)[0];
	if (!id) return { text: REVOKE_USAGE, level: "warning" };

	const gate = await confirmAction(ctx, {
		title: "Revoke qdiv0 API key",
		summary: `API key ${id} will be revoked.`,
		consequence: "This cannot be undone. Any client using this key stops working.",
		source: call.source,
		confirmed: call.confirmed,
		signal: call.signal,
	});
	if (!gate.ok) return { text: gate.text, level: gate.level };

	return keysRequest(ctx, options, async (apiKey) => {
		await qdiv0Request({
			apiKey,
			method: "POST",
			path: `${KEYS_PATH}/${pathSegment(id)}/revoke`,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			signal: call.signal,
			noun: NOUN,
		});
		return { text: `Revoked key ${id}`, level: "info" };
	});
}

export function registerApiKeysCommands(
	pi: {
		registerCommand(
			name: string,
			options: { description: string; handler: (args: string, ctx: CreditsContext) => Promise<void> },
		): void;
	},
	options: Qdiv0ApiKeysOptions = {},
): void {
	pi.registerCommand("qdiv0:keys", {
		description: "List your qdiv0 API keys (prefix and state only)",
		handler: async (args, ctx) => {
			const result = await qdiv0KeysResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:key-create", {
		description: "Create a qdiv0 API key (asks for confirmation; the key is shown once)",
		handler: async (_args, ctx) => {
			const result = await qdiv0KeyCreateResult(ctx as unknown as Qdiv0KeyActionContext, options, { source: "command" });
			ctx.ui.notify(result.text, result.level);
			if (result.secret) ctx.ui.notify(`New API key (shown once, copy it now): ${result.secret}`, "info");
		},
	});

	pi.registerCommand("qdiv0:key-revoke", {
		description: "Revoke a qdiv0 API key by id (asks for confirmation; cannot be undone)",
		handler: async (args, ctx) => {
			const result = await qdiv0KeyRevokeResult(args, ctx as unknown as Qdiv0KeyActionContext, options, { source: "command" });
			ctx.ui.notify(result.text, result.level);
		},
	});
}

function textResult(value: string, isError = false): Qdiv0ToolResult {
	const result: Qdiv0ToolResult = { content: [{ type: "text", text: value }], details: undefined };
	if (isError) result.isError = true;
	return result;
}

const CONFIRMED_PROPERTY = {
	type: "boolean",
	description: "Set true only after the user agreed in chat. Pi still asks the user to confirm.",
};

export function registerApiKeysTools(
	pi: { registerTool(tool: Qdiv0ToolDefinition): void },
	options: Qdiv0ApiKeysOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_keys",
		label: "qdiv0 API Keys",
		description: "List qdiv0 API keys (id, prefix, active or revoked; read-only). Requires a personal uk_ key.",
		parameters: {
			type: "object" as const,
			properties: { json: { type: "boolean", description: "Return the payload as JSON." } },
			additionalProperties: false as const,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await qdiv0KeysResult(params.json === true ? JSON_FLAG : "", ctx, options);
			return textResult(result.text, result.level !== "info");
		},
	});

	pi.registerTool({
		name: "qdiv0_key_create",
		label: "qdiv0 Create API Key",
		description:
			"Create a qdiv0 API key. Needs confirmed=true and the user's approval in Pi. The full key goes to the user only, never to the agent.",
		parameters: {
			type: "object" as const,
			properties: { confirmed: CONFIRMED_PROPERTY },
			additionalProperties: false as const,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const full = ctx as unknown as Qdiv0KeyActionContext;
			const result = await qdiv0KeyCreateResult(full, options, {
				source: "tool",
				confirmed: params.confirmed === true,
				signal,
			});
			if (!result.secret) return textResult(result.text, result.level !== "info");
			full.ui.notify(`New API key (shown once, copy it now): ${result.secret}`, "info");
			return textResult(`${result.text}\n${HIDDEN_FROM_AGENT}`, result.level !== "info");
		},
	});

	pi.registerTool({
		name: "qdiv0_key_revoke",
		label: "qdiv0 Revoke API Key",
		description:
			"Revoke a qdiv0 API key by id. Irreversible; clients using it stop working. Needs confirmed=true and the user's approval in Pi.",
		parameters: {
			type: "object" as const,
			properties: {
				id: { type: "string", description: "The API key id to revoke." },
				confirmed: CONFIRMED_PROPERTY,
			},
			additionalProperties: false as const,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const id = typeof params.id === "string" ? params.id : "";
			const result = await qdiv0KeyRevokeResult(id, ctx as unknown as Qdiv0KeyActionContext, options, {
				source: "tool",
				confirmed: params.confirmed === true,
				signal,
			});
			return textResult(result.text, result.level !== "info");
		},
	});
}
