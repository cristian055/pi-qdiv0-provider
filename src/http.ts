import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "./catalog.ts";
import { concurrencyLimitMessage, isConcurrencyLimitFailure } from "./concurrency.ts";
import type { CreditsContext } from "./credits.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	readQdiv0StoredCredential,
	selectQdiv0ApiKey,
	storedPersonalApiKey,
	type StoredCredentialReader,
} from "./provider.ts";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ERROR_MESSAGE_CHARS = 200;

/** The part of the handler context the commands and the tools resolve keys through. */
export type Qdiv0KeyContext = Pick<CreditsContext, "modelRegistry">;

export class Qdiv0HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "Qdiv0HttpError";
		this.status = status;
	}
}

export interface Qdiv0RequestOptions {
	apiKey: string;
	method: "GET" | "POST" | "PATCH" | "DELETE";
	/** Path with a leading slash, e.g. "/instances/abc/start". */
	path: string;
	/** Undefined values are skipped; the rest are URL-encoded. */
	query?: Record<string, string | number | boolean | undefined>;
	body?: unknown;
	accountId?: string;
	idempotencyKey?: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
	/** Used in error messages, e.g. "instance". */
	noun?: string;
	/** False for public endpoints: no Authorization header is sent. */
	auth?: boolean;
	/** True when the caller ignores the response body (for example a redeem POST with unknown shape). */
	ignoreBody?: boolean;
}

export const MISSING_KEY_MESSAGE = `No qdiv0 API key configured. Run \`/login qdiv0\` (add your personal uk_ key) or set ${QDIV0_USER_API_KEY_ENV}.`;

export function personalKeyMessage(noun: string, status: number): string {
	return `qdiv0 ${noun} require a personal uk_ key. Run \`/login qdiv0\` and add it (create one in User settings → API Keys), or set ${QDIV0_USER_API_KEY_ENV}. (HTTP ${status})`;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function pathSegment(value: string): string {
	if (value.length === 0) throw new Error("A path segment cannot be empty");
	return encodeURIComponent(value);
}

async function errorDetail(response: Response): Promise<string> {
	try {
		const payload = (await response.json()) as { message?: unknown; error?: unknown };
		for (const candidate of [payload?.message, payload?.error]) {
			if (typeof candidate === "string" && candidate.length > 0) {
				return `: ${candidate.slice(0, MAX_ERROR_MESSAGE_CHARS)}`;
			}
		}
	} catch {
		// The body is not JSON, so only the HTTP status is reported.
	}
	return "";
}

function buildUrl(o: Qdiv0RequestOptions): string {
	const baseUrl = (o.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const params: string[] = [];
	for (const [name, value] of Object.entries(o.query ?? {})) {
		if (value === undefined) continue;
		params.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
	}
	return `${baseUrl}${o.path}${params.length > 0 ? `?${params.join("&")}` : ""}`;
}

export async function qdiv0Request(o: Qdiv0RequestOptions): Promise<unknown> {
	const fetchFn = o.fetch ?? globalThis.fetch;
	const noun = o.noun ?? "API";
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const onOuterAbort = () => controller.abort();
	o.signal?.addEventListener("abort", onOuterAbort, { once: true });

	try {
		if (o.signal?.aborted) {
			controller.abort();
			throw controller.signal.reason;
		}
		const headers: Record<string, string> = { Accept: "application/json" };
		if (o.auth !== false) headers.Authorization = `Bearer ${o.apiKey}`;
		if (o.accountId) headers["X-Account-Id"] = o.accountId;
		if (o.idempotencyKey) headers["Idempotency-Key"] = o.idempotencyKey;
		const init: RequestInit = { method: o.method, headers, signal: controller.signal };
		if (o.body !== undefined) {
			headers["Content-Type"] = "application/json";
			init.body = JSON.stringify(o.body);
		}

		const response = await fetchFn(buildUrl(o), init);
		if (!response.ok) {
			const detail = await errorDetail(response);
			if (isConcurrencyLimitFailure({ status: response.status, message: detail })) {
				throw new Qdiv0HttpError(
					response.status,
					concurrencyLimitMessage({ status: response.status, detail }),
				);
			}
			throw new Qdiv0HttpError(
				response.status,
				`qdiv0 ${noun} request returned HTTP ${response.status}${detail}`,
			);
		}
		if (o.ignoreBody || response.status === 204) return undefined;
		const raw = await response.text();
		if (raw.trim().length === 0) return undefined;
		try {
			return JSON.parse(raw) as unknown;
		} catch {
			throw new Error(`qdiv0 ${noun} request returned an invalid payload`);
		}
	} finally {
		clearTimeout(timer);
		o.signal?.removeEventListener("abort", onOuterAbort);
	}
}

/** QDIV0_USER_API_KEY env, provider auth env, stored uk_ key, then the account key. */
export async function resolveQdiv0UserKey(
	ctx: Qdiv0KeyContext,
	readStoredCredential: StoredCredentialReader = readQdiv0StoredCredential,
): Promise<string | undefined> {
	const userKey = process.env[QDIV0_USER_API_KEY_ENV]?.trim();
	if (userKey) return userKey;

	const authorization = await ctx.modelRegistry.getProviderAuth?.(QDIV0_PROVIDER_ID);
	const authorizedPersonalKey = authorization?.env?.[QDIV0_USER_API_KEY_ENV]?.trim();
	if (authorizedPersonalKey) return authorizedPersonalKey;

	// A failed read must not break the command: it falls through to the account key.
	let storedPersonalKey: string | undefined;
	try {
		storedPersonalKey = storedPersonalApiKey(await readStoredCredential());
	} catch {
		storedPersonalKey = undefined;
	}
	if (storedPersonalKey) return storedPersonalKey;

	const stored = await ctx.modelRegistry.getApiKeyForProvider(QDIV0_PROVIDER_ID);
	const selected = selectQdiv0ApiKey({
		credential: stored ? { type: "api_key", key: stored } : undefined,
		envKey: process.env[QDIV0_API_KEY_ENV],
	});
	return selected?.apiKey;
}
