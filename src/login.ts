import { hostname as osHostname } from "node:os";
import { qdiv0ActiveAccount } from "./active-account.ts";
import { Qdiv0HttpError, errorText, qdiv0Request } from "./http.ts";
import {
	QDIV0_ACCOUNT_KEY_CHOICE_ID,
	QDIV0_API_KEY_ENV,
	QDIV0_PERSONAL_KEY_CHOICE_ID,
	QDIV0_USER_API_KEY_ENV,
	keyStatusLabel,
	readStoredCredentialForLogin,
	storedAccountApiKey,
	storedPersonalApiKey,
	type ApiKeyCredential,
	type AuthEvent,
	type ProviderAuthInteraction,
	type StoredCredentialReader,
} from "./provider.ts";

/** The QDivZero console page where a personal `uk_` key is created. */
export const QDIV0_PERSONAL_KEYS_URL = "https://platform.qdiv0.com/en/settings/user/api-keys";
const QDIV0_ACCOUNT_KEYS_URL = "https://platform.qdiv0.com/en/account/api-keys";

const ME_PATH = "/auth/me";
const ACCOUNTS_PATH = "/accounts";
const CURRENT_ACCOUNT_PATH = "/accounts/current";
const CURRENT_ACCOUNT_MEMBERS_PATH = "/accounts/current/members";
const API_KEYS_PATH = "/api-keys";

const NOUN_USER = "user";
const NOUN_ACCOUNTS = "accounts";
const NOUN_ACCOUNT = "account";
const NOUN_API_KEYS = "API keys";

const EMPTY_KEY_ERROR = "qdiv0 API key cannot be empty";
const INVALID_KEY_ERROR =
	"That does not look like a qdiv0 API key. Personal keys start with uk_ and models keys start with tk_. Nothing was saved.";
const PERSONAL_IN_ADVANCED_ERROR =
	"That is a personal key (uk_…). This advanced option expects a models key (tk_…). Nothing was saved.";
const INVALID_MODELS_KEY_ERROR =
	"That does not look like a qdiv0 models key. Models keys start with tk_. Nothing was saved.";
const MODELS_KEY_PASTED_MESSAGE =
	"Saved your models key (tk_…) for chat and model refresh. Tools and commands such as /qdiv0:deployments need your personal key (uk_…): run /login qdiv0 again and paste it.";

export interface Qdiv0LoginOptions {
	fetchImpl?: typeof fetch;
	readStoredCredential: StoredCredentialReader;
	hostname?: () => string;
	now?: () => Date;
	/** Receives the account id the user picked on the billing account question. */
	selectAccount?: (id: string) => void;
}

interface AccountOption {
	id?: string;
	name?: string;
	role?: string;
}

/** Suggested description for a created models key: `Pi · <host> · <YYYY-MM-DD>`. */
export function defaultModelsKeyDescription(host: string, date: Date): string {
	const cleanHost = host.trim().replace(/\.local$/i, "");
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	const cleanDate = `${date.getFullYear()}-${month}-${day}`;
	return `Pi · ${cleanHost.length > 0 ? cleanHost : "unknown"} · ${cleanDate}`;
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

/** Replaces every secret so an echoed value never reaches an error message. */
function safeErrorText(error: unknown, secrets: readonly string[]): string {
	let text = errorText(error);
	for (const secret of secrets) {
		if (secret.length > 0) text = text.split(secret).join("[redacted]");
	}
	return text.length > 0 ? text : "network error";
}

function rejectedPersonalKeyMessage(status: number): string {
	return `qDivZero rejected your personal key (HTTP ${status}). Check that the whole key is pasted and that it is not revoked. Nothing was saved.`;
}

function accountLabelOf(account: AccountOption | undefined): string {
	return account?.name ?? account?.id ?? "default account";
}

export function createQdiv0Login(options: Qdiv0LoginOptions) {
	const fetchImpl = options.fetchImpl;
	const readStored = options.readStoredCredential;
	const host = options.hostname ?? osHostname;
	const now = options.now ?? (() => new Date());
	const selectAccount = options.selectAccount ?? ((id: string) => qdiv0ActiveAccount.set(id));

	const notify = (interaction: ProviderAuthInteraction, event: AuthEvent): void => {
		interaction.notify?.(event);
	};

	const request = (
		interaction: ProviderAuthInteraction,
		apiKey: string,
		method: "GET" | "POST",
		path: string,
		extra: { accountId?: string; body?: unknown; noun: string },
	): Promise<unknown> =>
		qdiv0Request({
			apiKey,
			method,
			path,
			accountId: extra.accountId,
			body: extra.body,
			fetch: fetchImpl,
			signal: interaction.signal,
			noun: extra.noun,
		});

	async function fetchMemberEmail(
		interaction: ProviderAuthInteraction,
		personalKey: string,
		accountId: string | undefined,
	): Promise<string | undefined> {
		try {
			const payload = asRecord(
				await request(interaction, personalKey, "GET", CURRENT_ACCOUNT_MEMBERS_PATH, {
					accountId,
					noun: NOUN_ACCOUNTS,
				}),
			);
			const members = Array.isArray(payload.members) ? payload.members : [];
			const rows = members.map((member) => {
				const record = asRecord(member);
				return { email: nonEmptyString(record.email), role: nonEmptyString(record.role) };
			});
			const owner = rows.find((row) => row.role === "owner" && row.email !== undefined);
			if (owner?.email) return owner.email;
			const withEmail = rows.filter((row) => row.email !== undefined);
			return withEmail.length === 1 ? withEmail[0]?.email : undefined;
		} catch {
			interaction.signal.throwIfAborted();
			return undefined;
		}
	}

	/**
	 * Checks the key against `GET /v1/auth/me`. Deployments whose gateway only accepts
	 * session credentials on that route reject API keys with 401/403, so the selected
	 * account endpoint is the fallback proof that the key is valid.
	 */
	async function verifyPersonalKey(
		interaction: ProviderAuthInteraction,
		personalKey: string,
	): Promise<{ userLabel?: string; currentAccount?: AccountOption }> {
		try {
			const me = asRecord(
				await request(interaction, personalKey, "GET", ME_PATH, { noun: NOUN_USER }),
			);
			return { userLabel: nonEmptyString(me.email) ?? nonEmptyString(me.user_id) };
		} catch (error) {
			interaction.signal.throwIfAborted();
			if (!(error instanceof Qdiv0HttpError)) {
				throw new Error(
					`Could not reach qDivZero to check your personal key: ${safeErrorText(error, [personalKey])}. Nothing was saved.`,
				);
			}
			if (error.status !== 401 && error.status !== 403) {
				throw new Error(
					`Could not verify your qdiv0 personal key: ${safeErrorText(error, [personalKey])}. Nothing was saved.`,
				);
			}
		}

		let currentAccount: AccountOption | undefined;
		try {
			const payload = asRecord(
				await request(interaction, personalKey, "GET", CURRENT_ACCOUNT_PATH, { noun: NOUN_ACCOUNT }),
			);
			const id = nonEmptyString(payload.id);
			const name = nonEmptyString(payload.name);
			if (id !== undefined || name !== undefined) currentAccount = { id, name: name ?? id };
		} catch (error) {
			interaction.signal.throwIfAborted();
			if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
				throw new Error(rejectedPersonalKeyMessage(error.status));
			}
			if (error instanceof Qdiv0HttpError) {
				throw new Error(
					`Could not verify your qdiv0 personal key: ${safeErrorText(error, [personalKey])}. Nothing was saved.`,
				);
			}
			throw new Error(
				`Could not reach qDivZero to check your personal key: ${safeErrorText(error, [personalKey])}. Nothing was saved.`,
			);
		}
		const userLabel = await fetchMemberEmail(interaction, personalKey, currentAccount?.id);
		return { userLabel, currentAccount };
	}

	async function resolveAccounts(
		interaction: ProviderAuthInteraction,
		personalKey: string,
		knownCurrent: AccountOption | undefined,
	): Promise<AccountOption[] | undefined> {
		try {
			const payload = asRecord(
				await request(interaction, personalKey, "GET", ACCOUNTS_PATH, { noun: NOUN_ACCOUNTS }),
			);
			const memberships = payload.memberships;
			if (!Array.isArray(memberships)) return knownCurrent ? [knownCurrent] : undefined;
			const list: AccountOption[] = [];
			for (const membership of memberships) {
				const record = asRecord(membership);
				const account = asRecord(record.account);
				const id = nonEmptyString(record.account_id) ?? nonEmptyString(account.id);
				const name = nonEmptyString(account.name) ?? id;
				const role = nonEmptyString(record.role);
				if (id !== undefined || name !== undefined) list.push({ id, name, role });
			}
			return list.length === 0 && knownCurrent ? [knownCurrent] : list;
		} catch (error) {
			interaction.signal.throwIfAborted();
			if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
				// The live gateway accepts API keys on the selected-account endpoint but not
				// on the account list, so an account already proven during validation is used.
				if (knownCurrent) return [knownCurrent];
				try {
					const payload = asRecord(
						await request(interaction, personalKey, "GET", CURRENT_ACCOUNT_PATH, {
							noun: NOUN_ACCOUNT,
						}),
					);
					const id = nonEmptyString(payload.id);
					const name = nonEmptyString(payload.name);
					if (id !== undefined || name !== undefined) return [{ id, name: name ?? id }];
				} catch {
					interaction.signal.throwIfAborted();
				}
			}
			return undefined;
		}
	}

	async function createModelsKey(
		interaction: ProviderAuthInteraction,
		displayUser: string,
		personalKey: string,
		account: AccountOption | undefined,
		accountsUnknown: boolean,
	): Promise<ApiKeyCredential> {
		const defaultDescription = defaultModelsKeyDescription(host(), now());
		const offer = await interaction.prompt({
			type: "select",
			message: "Create a models API key for chat now?",
			options: [
				{ id: "create", label: `Create it now · suggested name: ${defaultDescription}` },
				{ id: "skip", label: "Do not create it now · chat needs a models key" },
			],
		});
		interaction.signal.throwIfAborted();

		if (offer !== "create") {
			notify(interaction, {
				type: "info",
				message: `qdiv0 login complete · user: ${displayUser} · account: ${accountLabelOf(account)} · models key: none — chat needs a models key (run /login qdiv0 again to create one)`,
			});
			return { type: "api_key", env: { [QDIV0_USER_API_KEY_ENV]: personalKey } };
		}

		const answer = await interaction.prompt({
			type: "text",
			message: "Name for the new models key (press Enter to keep the suggested name)",
			placeholder: defaultDescription,
		});
		interaction.signal.throwIfAborted();
		const description = answer.trim().length > 0 ? answer.trim() : defaultDescription;

		if (accountsUnknown) {
			notify(interaction, {
				type: "info",
				message: "Could not list your qdiv0 accounts; the models key uses your default account.",
			});
		}

		let payload: Record<string, unknown>;
		try {
			payload = asRecord(
				await request(interaction, personalKey, "POST", API_KEYS_PATH, {
					accountId: account?.id,
					body: { description },
					noun: NOUN_API_KEYS,
				}),
			);
		} catch (error) {
			if (interaction.signal.aborted) {
				// The request was cancelled after it may have reached the server: name the key so
				// the user can still revoke it if it was created.
				notify(interaction, {
					type: "info",
					message: `Could not confirm whether the models key "${description}" was created before login stopped. Check /qdiv0:keys and revoke it by that name if it exists.`,
				});
				interaction.signal.throwIfAborted();
			}
			if (error instanceof Qdiv0HttpError) {
				throw new Error(
					`Could not create the models key: ${safeErrorText(error, [personalKey])}. Nothing was saved.`,
				);
			}
			throw new Error(
				`Could not confirm whether the models key "${description}" was created: ${safeErrorText(error, [personalKey])}. Check /qdiv0:keys and revoke it by that name if it exists. Nothing was saved.`,
			);
		}

		const plaintext = nonEmptyString(payload.plaintext_key);
		if (plaintext === undefined) {
			throw new Error(
				`qDivZero created the models key "${description}" but did not return its secret. Revoke it by that name in the QDivZero console. Nothing was saved.`,
			);
		}
		const credential: ApiKeyCredential = {
			type: "api_key",
			key: plaintext,
			env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
		};
		notify(interaction, {
			type: "info",
			message: `qdiv0 login complete · user: ${displayUser} · account: ${accountLabelOf(account)} · models key: created "${description}" (if saving your login fails, revoke it by that name in the QDivZero console)`,
		});
		return credential;
	}

	async function personalKeyFlow(
		interaction: ProviderAuthInteraction,
		ctx: { storedAccount?: string; storedPersonal?: string },
	): Promise<ApiKeyCredential> {
		notify(interaction, {
			type: "auth_url",
			url: QDIV0_PERSONAL_KEYS_URL,
			instructions: "Create a personal API key and copy it, then return here and paste it.",
		});
		const rawKey = await interaction.prompt({
			type: "secret",
			message: `Paste your qdiv0 personal API key (uk_…). Create one at ${QDIV0_PERSONAL_KEYS_URL}`,
		});
		interaction.signal.throwIfAborted();

		const enteredKey = rawKey.trim();
		if (enteredKey.length === 0) throw new Error(EMPTY_KEY_ERROR);
		if (enteredKey.startsWith("tk_")) {
			notify(interaction, { type: "info", message: MODELS_KEY_PASTED_MESSAGE });
			return {
				type: "api_key",
				key: enteredKey,
				...(ctx.storedPersonal
					? { env: { [QDIV0_USER_API_KEY_ENV]: ctx.storedPersonal } }
					: {}),
			};
		}
		if (!enteredKey.startsWith("uk_")) throw new Error(INVALID_KEY_ERROR);

		const { userLabel, currentAccount } = await verifyPersonalKey(interaction, enteredKey);
		const displayUser = userLabel ?? currentAccount?.name ?? "your qdiv0 account";
		notify(interaction, { type: "info", message: `Connected as ${displayUser}` });

		const accounts = await resolveAccounts(interaction, enteredKey, currentAccount);

		if (ctx.storedAccount !== undefined) {
			const account =
				currentAccount ?? (accounts && accounts.length === 1 ? accounts[0] : undefined);
			notify(interaction, {
				type: "info",
				message: `qdiv0 login complete · user: ${displayUser} · account: ${accountLabelOf(account)} · models key: kept the stored models key`,
			});
			return {
				type: "api_key",
				key: ctx.storedAccount,
				env: { [QDIV0_USER_API_KEY_ENV]: enteredKey },
			};
		}

		let chosenAccount: AccountOption | undefined;
		let accountsUnknown = false;
		if (accounts === undefined) {
			accountsUnknown = true;
		} else if (accounts.length > 1) {
			const options = accounts
				.filter((account): account is AccountOption & { id: string } => account.id !== undefined)
				.map((account) => ({
					id: account.id,
					label: [account.name ?? account.id, `id=${account.id}`, account.role ? `role=${account.role}` : undefined]
						.filter((part): part is string => part !== undefined && part.length > 0)
						.join(" · "),
				}));
			if (options.length > 1) {
				const chosenId = await interaction.prompt({
					type: "select",
					message: "Which qdiv0 account should the models be billed to?",
					options,
				});
				interaction.signal.throwIfAborted();
				chosenAccount = accounts.find((account) => account.id === chosenId) ?? accounts[0];
				if (chosenAccount?.id !== undefined) selectAccount(chosenAccount.id);
			} else {
				chosenAccount = accounts[0];
			}
		} else if (accounts.length === 1) {
			chosenAccount = accounts[0];
		}

		return createModelsKey(interaction, displayUser, enteredKey, chosenAccount, accountsUnknown);
	}

	async function existingKeysFlow(
		interaction: ProviderAuthInteraction,
		stored: ApiKeyCredential | undefined,
		storedAccount: string,
		storedPersonal: string,
	): Promise<ApiKeyCredential> {
		const personalStatus = keyStatusLabel(true, QDIV0_USER_API_KEY_ENV);
		const accountStatus = keyStatusLabel(true, QDIV0_API_KEY_ENV);
		const choice = await interaction.prompt({
			type: "select",
			message: "qdiv0 keys are already set up",
			options: [
				{
					id: QDIV0_PERSONAL_KEY_CHOICE_ID,
					label: `Personal key (uk_…) — deployments and GPUs · ${personalStatus}`,
				},
				{
					id: QDIV0_ACCOUNT_KEY_CHOICE_ID,
					label: `Account key (tk_…) — models, chat and credits (advanced, paste manually) · ${accountStatus}`,
				},
				{ id: "keep", label: "Keep both stored keys (no changes)" },
			],
		});
		interaction.signal.throwIfAborted();

		if (choice === QDIV0_PERSONAL_KEY_CHOICE_ID) {
			return personalKeyFlow(interaction, { storedAccount, storedPersonal });
		}
		if (choice === QDIV0_ACCOUNT_KEY_CHOICE_ID) {
			const rawKey = await interaction.prompt({
				type: "secret",
				message: `Paste your qdiv0 models API key (tk_…). Create one at ${QDIV0_ACCOUNT_KEYS_URL}`,
			});
			interaction.signal.throwIfAborted();
			const enteredKey = rawKey.trim();
			if (enteredKey.length === 0) throw new Error(EMPTY_KEY_ERROR);
			if (enteredKey.startsWith("uk_")) throw new Error(PERSONAL_IN_ADVANCED_ERROR);
			if (!enteredKey.startsWith("tk_")) throw new Error(INVALID_MODELS_KEY_ERROR);
			notify(interaction, { type: "info", message: MODELS_KEY_PASTED_MESSAGE });
			return {
				type: "api_key",
				key: enteredKey,
				env: { [QDIV0_USER_API_KEY_ENV]: storedPersonal },
			};
		}

		notify(interaction, {
			type: "info",
			message: `qdiv0 keys unchanged · personal: ${personalStatus} · models: ${accountStatus}`,
		});
		return (
			stored ?? {
				type: "api_key",
				key: storedAccount,
				env: { [QDIV0_USER_API_KEY_ENV]: storedPersonal },
			}
		);
	}

	return async function login(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential> {
		interaction.signal.throwIfAborted();
		// Read first: an unreadable store aborts before any prompt or network call, so a
		// stored key can never be dropped.
		const stored = await readStoredCredentialForLogin(readStored);
		interaction.signal.throwIfAborted();

		const storedAccount = storedAccountApiKey(stored);
		const storedPersonal = storedPersonalApiKey(stored);
		if (storedAccount !== undefined && storedPersonal !== undefined) {
			return existingKeysFlow(interaction, stored, storedAccount, storedPersonal);
		}
		return personalKeyFlow(interaction, {
			...(storedAccount !== undefined ? { storedAccount } : {}),
			...(storedPersonal !== undefined ? { storedPersonal } : {}),
		});
	};
}
