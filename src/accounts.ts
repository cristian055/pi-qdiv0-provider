import type { CreditsContext } from "./credits.ts";
import type { Qdiv0ListResult } from "./deployments.ts";
import {
	currentAccountFrom,
	fetchCurrentAccount,
	fetchCurrentAccountMembers,
	isApiKeyRejection,
	selectAccountMember,
	type Qdiv0AccountMember,
	type Qdiv0CurrentAccount,
} from "./account-current.ts";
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
const WEB_CONSOLE_URL = "https://platform.qdiv0.com";
const FULL_LIST_NEEDS_WEB = "full list needs the web";
const MAX_JSON_CHARS = 8000;
const TRUNCATED_SUFFIX = "…(truncated)";
const REDACTED = "[redacted]";
const JSON_FLAG = "--json";
const USAGE = "Usage: /qdiv0:account-use <account_id>";

export {
	qdiv0ActiveAccount,
	type Qdiv0ActiveAccount,
} from "./active-account.ts";
import { qdiv0ActiveAccount } from "./active-account.ts";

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

interface Qdiv0AccountsLoad {
	memberships: Qdiv0Membership[];
	limited: boolean;
	payload: unknown;
	currentAccountPayload?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function nonEmptyText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasJsonFlag(args: string): boolean {
	return args.split(/\s+/).includes(JSON_FLAG);
}

type RedactedJson = string | number | boolean | null | RedactedJson[] | { [key: string]: RedactedJson };

function asObjectMap(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function redact(value: unknown): RedactedJson {
	if (Array.isArray(value)) return value.map(redact);
	const record = asObjectMap(value);
	if (record !== undefined) {
		const redacted: { [key: string]: RedactedJson } = {};
		for (const [key, item] of Object.entries(record)) {
			redacted[key] = key === "plaintext_key" ? REDACTED : redact(item);
		}
		return redacted;
	}
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	return null;
}

function scrub(value: string, apiKey: string): string {
	return value.split(apiKey).join(REDACTED);
}

/** Pretty JSON with secrets removed and capped at 8000 characters. */
function jsonText(payload: unknown, apiKey: string): string {
	let json = JSON.stringify(redact(payload), null, 2) ?? "null";
	json = scrub(json, apiKey);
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

function membershipFromCurrent(account: Qdiv0CurrentAccount): Qdiv0Membership {
	const id = account.id;
	const name = account.name ?? id;
	const accountRecord = id !== undefined || name !== undefined
		? { ...(id !== undefined ? { id } : {}), ...(name !== undefined ? { name } : {}) }
		: undefined;
	return {
		...(id !== undefined ? { account_id: id } : {}),
		...(accountRecord !== undefined ? { account: accountRecord } : {}),
	};
}

/**
 * Loads the accounts list. The live gateway answers 401 to API keys on GET /accounts, so
 * an auth rejection (or an empty list) falls back to the selected account endpoint.
 */
async function loadAccounts(apiKey: string, options: Qdiv0AccountOptions): Promise<Qdiv0AccountsLoad> {
	const active = activeAccountOf(options);
	let listRejected = false;
	try {
		const payload = await qdiv0Request({
			apiKey,
			method: "GET",
			path: ACCOUNTS_PATH,
			accountId: active,
			fetch: options.fetchImpl,
			noun: NOUN,
		});
		const memberships = membershipsFrom(payload);
		if (memberships.length > 0) return { memberships, limited: false, payload };
	} catch (error) {
		if (!isApiKeyRejection(error)) throw error;
		listRejected = true;
	}

	let currentPayload: unknown;
	try {
		currentPayload = await fetchCurrentAccount(apiKey, {
			accountId: active,
			fetch: options.fetchImpl,
			noun: NOUN,
		});
	} catch (error) {
		if (listRejected) throw error;
		return { memberships: [], limited: false, payload: undefined };
	}
	const current = currentAccountFrom(currentPayload);
	if (!current) {
		if (listRejected) throw new Error("qdiv0 accounts request returned an invalid payload");
		return { memberships: [], limited: false, payload: undefined };
	}
	return {
		memberships: [membershipFromCurrent(current)],
		limited: true,
		payload: undefined,
		currentAccountPayload: currentPayload,
	};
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
		return { text: `Could not fetch qdiv0 ${NOUN}: ${scrub(errorText(error), apiKey)}`, level: "error" };
	}
}

/** The text `/qdiv0:me` notifies, shared with the `qdiv0_me` tool. */
export async function qdiv0MeResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0AccountOptions = {},
): Promise<Qdiv0ListResult> {
	return accountsRequest(ctx, options, async (apiKey) => {
		let mePayload: unknown;
		let fromFallback = false;
		try {
			mePayload = await qdiv0Request({
				apiKey,
				method: "GET",
				path: ME_PATH,
				fetch: options.fetchImpl,
				noun: NOUN,
			});
		} catch (error) {
			if (!isApiKeyRejection(error)) throw error;
			fromFallback = true;
		}

		let currentAccountPayload: unknown;
		let currentAccount: Qdiv0CurrentAccount | undefined;
		try {
			const payload = await fetchCurrentAccount(apiKey, {
				fetch: options.fetchImpl,
				noun: NOUN,
			});
			const parsed = currentAccountFrom(payload);
			if (parsed) {
				currentAccountPayload = payload;
				currentAccount = parsed;
			} else if (fromFallback) {
				throw new Error("qdiv0 accounts request returned an invalid payload");
			}
		} catch (error) {
			if (fromFallback) throw error;
		}

		let member: Qdiv0AccountMember | undefined;
		if (fromFallback) {
			try {
				member = selectAccountMember(
					await fetchCurrentAccountMembers(apiKey, {
						accountId: currentAccount?.id,
						fetch: options.fetchImpl,
						noun: NOUN,
					}),
				);
			} catch {
				member = undefined;
			}
		}

		if (hasJsonFlag(args)) {
			const userPayload = fromFallback
				? member
					? {
							...(member.email !== undefined ? { email: member.email } : {}),
							...(member.userId !== undefined ? { user_id: member.userId } : {}),
							...(member.role !== undefined ? { role: member.role } : {}),
						}
					: currentAccount
						? { name: currentAccount.name ?? currentAccount.id }
						: null
				: mePayload;
			return {
				text: jsonText({ user: userPayload ?? null, account: currentAccountPayload ?? null }, apiKey),
				level: "info",
			};
		}

		const me = fromFallback ? undefined : asRecord(mePayload);
		const email = nonEmptyText(me?.email) ?? member?.email;
		const userId = nonEmptyText(me?.user_id) ?? member?.userId;
		const displayUser = email ?? currentAccount?.name ?? currentAccount?.id ?? "your qdiv0 account";
		const lines = [userId !== undefined ? `qdiv0 user: ${displayUser} · id=${userId}` : `qdiv0 user: ${displayUser}`];
		if (currentAccount) {
			const accountName = currentAccount.name ?? currentAccount.id ?? "-";
			const accountId = currentAccount.id !== undefined ? ` · id=${currentAccount.id}` : "";
			lines.push(`qdiv0 account: ${accountName}${accountId}`);
		}
		return { text: lines.join("\n"), level: "info" };
	});
}

/** The text `/qdiv0:accounts` notifies, shared with the `qdiv0_accounts` tool. */
export async function qdiv0AccountsResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0AccountOptions = {},
): Promise<Qdiv0ListResult> {
	return accountsRequest(ctx, options, async (apiKey) => {
		const load = await loadAccounts(apiKey, options);
		if (hasJsonFlag(args)) {
			if (!load.limited) return { text: jsonText(load.payload, apiKey), level: "info" };
			return {
				text: jsonText(
					{
						limited: true,
						source: "accounts/current",
						note: `The full list needs the web (${WEB_CONSOLE_URL}).`,
						current_account: load.currentAccountPayload,
						memberships: load.memberships,
					},
					apiKey,
				),
				level: "info",
			};
		}
		if (load.memberships.length === 0) {
			return { text: "No qdiv0 accounts were found for this personal key.", level: "warning" };
		}

		const active = activeAccountOf(options);
		const header = load.limited
			? `qdiv0 accounts: ${load.memberships.length} · showing the current account only; the ${FULL_LIST_NEEDS_WEB} (${WEB_CONSOLE_URL})`
			: `qdiv0 accounts: ${load.memberships.length}`;
		const lines = [header];
		for (const membership of load.memberships) {
			const id = accountIdOf(membership);
			const isActive = id !== undefined && (id === active || (load.limited && active === undefined));
			const mark = isActive ? "*" : " ";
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
		const load = await loadAccounts(apiKey, options);
		const match = load.memberships.find((membership) => accountIdOf(membership) === id);
		// The id is not echoed back: a mistyped secret must not reappear in the notification.
		if (!match) {
			const base = "Unknown account id. Run /qdiv0:accounts to list your accounts.";
			return {
				text: load.limited
					? `${base} The ${FULL_LIST_NEEDS_WEB} (${WEB_CONSOLE_URL}).`
					: base,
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

function textResult(value: string, isError = false): Qdiv0ToolResult {
	const result: Qdiv0ToolResult = { content: [{ type: "text", text: value }], details: undefined };
	if (isError) result.isError = true;
	return result;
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
			"Show the qdiv0 user behind the personal key and the current account (read-only). Requires a personal uk_ key.",
		parameters: JSON_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = params.json === true ? JSON_FLAG : "";
			const result = await qdiv0MeResult(args, ctx, options);
			return textResult(result.text, result.level !== "info");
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
			const result = await qdiv0AccountsResult(args, ctx, options);
			const failed = result.level === "error" || result.text === MISSING_KEY_MESSAGE;
			return textResult(result.text, failed);
		},
	});
}
