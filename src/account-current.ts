import { Qdiv0HttpError, qdiv0Request } from "./http.ts";

export const CURRENT_ACCOUNT_PATH = "/accounts/current";
export const CURRENT_ACCOUNT_MEMBERS_PATH = "/accounts/current/members";

export interface Qdiv0CurrentAccount {
	id?: string;
	name?: string;
}

export interface Qdiv0AccountMember {
	email?: string;
	role?: string;
	userId?: string;
}

export interface Qdiv0CurrentAccountRequestOptions {
	fetch?: typeof fetch;
	signal?: AbortSignal;
	accountId?: string;
	noun?: string;
}

export function isApiKeyRejection(error: unknown): error is Qdiv0HttpError {
	return error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403);
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Reads the selected-account response. Returns undefined when it names no account. */
export function currentAccountFrom(payload: unknown): Qdiv0CurrentAccount | undefined {
	const record = asRecord(payload);
	const id = nonEmptyString(record.id);
	const name = nonEmptyString(record.name);
	if (id === undefined && name === undefined) return undefined;
	return { id, name: name ?? id };
}

/** The member that identifies the user: the owner, or the only member with an email. */
export function selectAccountMember(payload: unknown): Qdiv0AccountMember | undefined {
	const members = asRecord(payload).members;
	if (!Array.isArray(members)) return undefined;
	const rows = members.map((member) => {
		const record = asRecord(member);
		return {
			email: nonEmptyString(record.email),
			role: nonEmptyString(record.role),
			userId: nonEmptyString(record.user_id),
		};
	});
	const owner = rows.find((row) => row.role === "owner" && row.email !== undefined);
	if (owner?.email) return owner;
	const withEmail = rows.filter((row) => row.email !== undefined);
	return withEmail.length === 1 ? withEmail[0] : undefined;
}

export function accountMemberEmail(payload: unknown): string | undefined {
	return selectAccountMember(payload)?.email;
}

/** GET /v1/accounts/current, the key-compatible selected-account route. */
export function fetchCurrentAccount(
	apiKey: string,
	options: Qdiv0CurrentAccountRequestOptions = {},
): Promise<unknown> {
	return qdiv0Request({
		apiKey,
		method: "GET",
		path: CURRENT_ACCOUNT_PATH,
		accountId: options.accountId,
		fetch: options.fetch,
		signal: options.signal,
		noun: options.noun ?? "account",
	});
}

/** GET /v1/accounts/current/members, the key-compatible member list of the selected account. */
export function fetchCurrentAccountMembers(
	apiKey: string,
	options: Qdiv0CurrentAccountRequestOptions = {},
): Promise<unknown> {
	return qdiv0Request({
		apiKey,
		method: "GET",
		path: CURRENT_ACCOUNT_MEMBERS_PATH,
		accountId: options.accountId,
		fetch: options.fetch,
		signal: options.signal,
		noun: options.noun ?? "accounts",
	});
}
