import type { CreditsContext } from "./credits.ts";
import type { Qdiv0ListResult } from "./deployments.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";
import type { Qdiv0ToolDefinition, Qdiv0ToolResult } from "./tools.ts";

const ME_PATH = "/auth/me";
const ACCOUNTS_PATH = "/accounts";
const NOUN = "accounts";
const MAX_JSON_CHARS = 8000;
const TRUNCATED_SUFFIX = "…(truncated)";
const REDACTED = "[redacted]";
const JSON_FLAG = "--json";
const USAGE = "Usage: /qdiv0:account-use <account_id>";

/** The account selected for later calls. Lives in memory only; it is never written to disk. */
export interface Qdiv0ActiveAccount {
	get(): string | undefined;
	set(id: string | undefined): void;
}

let activeAccountId: string | undefined;

export const qdiv0ActiveAccount: Qdiv0ActiveAccount = {
	get: () => activeAccountId,
	set: (id) => {
		const trimmed = id?.trim();
		activeAccountId = trimmed ? trimmed : undefined;
	},
};

export interface Qdiv0AccountOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Which account is active for display; defaults to the in-memory store. */
	accountId?: () => string | undefined;
}

interface Qdiv0Membership {
	account_id?: string;
	role?: string;
	account?: { id?: string; name?: string };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function hasJsonFlag(args: string): boolean {
	return args.split(/\s+/).includes(JSON_FLAG);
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

/** Pretty JSON with secrets removed and capped at 8000 characters. */
function jsonText(payload: unknown, apiKey: string): string {
	let json = JSON.stringify(redact(payload), null, 2) ?? "null";
	json = json.split(apiKey).join(REDACTED);
	return json.length > MAX_JSON_CHARS ? `${json.slice(0, MAX_JSON_CHARS)}${TRUNCATED_SUFFIX}` : json;
}

function membershipsFrom(payload: unknown): Qdiv0Membership[] {
	const memberships = asRecord(payload).memberships;
	if (!Array.isArray(memberships)) {
		throw new Error("qdiv0 accounts request returned an invalid payload");
	}
	return memberships as Qdiv0Membership[];
}

function accountIdOf(membership: Qdiv0Membership): string | undefined {
	return membership.account_id ?? membership.account?.id;
}

/** The active account sent as X-Account-Id, matching the other personal-key tools. */
function activeAccountOf(options: Qdiv0AccountOptions): string | undefined {
	return options.accountId?.() ?? qdiv0ActiveAccount.get();
}

async function accountsRequest(
	ctx: Qdiv0KeyContext,
	options: Qdiv0AccountOptions,
	load: (apiKey: string) => Promise<Qdiv0ListResult>,
): Promise<Qdiv0ListResult> {
	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	try {
		return await load(apiKey);
	} catch (error) {
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyMessage(NOUN, error.status), level: "error" };
		}
		return { text: `Could not fetch qdiv0 ${NOUN}: ${errorText(error)}`, level: "error" };
	}
}

/** The text `/qdiv0:me` notifies, shared with the `qdiv0_me` tool. */
export async function qdiv0MeResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0AccountOptions = {},
): Promise<Qdiv0ListResult> {
	return accountsRequest(ctx, options, async (apiKey) => {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: ME_PATH,
			fetch: options.fetchImpl,
			noun: NOUN,
		});
		if (hasJsonFlag(args)) return { text: jsonText(payload, apiKey), level: "info" };
		const me = asRecord(payload);
		return { text: `qdiv0 user: ${text(me.email)} · id=${text(me.user_id)}`, level: "info" };
	});
}

/** The text `/qdiv0:accounts` notifies, shared with the `qdiv0_accounts` tool. */
export async function qdiv0AccountsResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0AccountOptions = {},
): Promise<Qdiv0ListResult> {
	return accountsRequest(ctx, options, async (apiKey) => {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: ACCOUNTS_PATH,
			accountId: activeAccountOf(options),
			fetch: options.fetchImpl,
			noun: NOUN,
		});
		if (hasJsonFlag(args)) return { text: jsonText(payload, apiKey), level: "info" };

		const memberships = membershipsFrom(payload);
		const active = options.accountId?.() ?? qdiv0ActiveAccount.get();
		const lines = [`qdiv0 accounts: ${memberships.length}`];
		for (const membership of memberships) {
			const id = accountIdOf(membership);
			const mark = id !== undefined && id === active ? "*" : " ";
			lines.push(
				`${mark} ${text(membership.account?.name ?? id)} · id=${text(id)} · role=${text(membership.role)}`,
			);
		}
		return { text: lines.join("\n"), level: "info" };
	});
}

/** The text `/qdiv0:account-use` notifies. Only an id the account list contains is selected. */
export async function qdiv0AccountUseResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0AccountOptions = {},
): Promise<Qdiv0ListResult> {
	const id = args.trim().split(/\s+/)[0];
	if (!id) return { text: USAGE, level: "warning" };

	return accountsRequest(ctx, options, async (apiKey) => {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: ACCOUNTS_PATH,
			accountId: activeAccountOf(options),
			fetch: options.fetchImpl,
			noun: NOUN,
		});
		const match = membershipsFrom(payload).find((membership) => accountIdOf(membership) === id);
		// The id is not echoed back: a mistyped secret must not reappear in the notification.
		if (!match) {
			return {
				text: "Unknown account id. Run /qdiv0:accounts to list your accounts.",
				level: "warning",
			};
		}
		qdiv0ActiveAccount.set(id);
		return {
			text: `qdiv0 active account: ${text(match.account?.name ?? id)} · id=${id}`,
			level: "info",
		};
	});
}

export function registerAccountsCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: CreditsContext) => Promise<void>;
			},
		): void;
	},
	options: Qdiv0AccountOptions = {},
): void {
	pi.registerCommand("qdiv0:me", {
		description: "Show the qdiv0 user behind your personal key",
		handler: async (args, ctx) => {
			const result = await qdiv0MeResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:accounts", {
		description: "List your qdiv0 accounts; the active one is marked with *",
		handler: async (args, ctx) => {
			const result = await qdiv0AccountsResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:account-use", {
		description: "Select the qdiv0 account used for later calls (in memory only)",
		handler: async (args, ctx) => {
			const result = await qdiv0AccountUseResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

function textResult(value: string): Qdiv0ToolResult {
	return { content: [{ type: "text", text: value }], details: undefined };
}

const JSON_PARAMETERS = {
	type: "object" as const,
	properties: {
		json: {
			type: "boolean",
			description: "Return the raw API payload as JSON instead of a summary line.",
		},
	},
	additionalProperties: false as const,
};

/** Read-only account tools. Switching the active account is a command only. */
export function registerAccountsTools(
	pi: { registerTool(tool: Qdiv0ToolDefinition): void },
	options: Qdiv0AccountOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_me",
		label: "qdiv0 Me",
		description:
			"Show the qdiv0 user behind the personal key (read-only). Requires a personal uk_ key.",
		parameters: JSON_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = params.json === true ? JSON_FLAG : "";
			return textResult((await qdiv0MeResult(args, ctx, options)).text);
		},
	});

	pi.registerTool({
		name: "qdiv0_accounts",
		label: "qdiv0 Accounts",
		description:
			"List the qdiv0 accounts you belong to (read-only); the active account is marked. Requires a personal uk_ key.",
		parameters: JSON_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = params.json === true ? JSON_FLAG : "";
			return textResult((await qdiv0AccountsResult(args, ctx, options)).text);
		},
	});
}
