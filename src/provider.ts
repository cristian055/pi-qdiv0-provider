import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	QDIV0_BASE_URL,
	QDIV0_PROVIDER_ID,
	isAllowedTier,
	isChatModel,
	loadCatalog,
	mapToPiModel,
	maxTokensForModel,
	type Qdiv0PiModel,
} from "./catalog.ts";
import { classifyLimitFailure, rewriteLimitErrorMessage } from "./concurrency.ts";
import {
	abortableRetrySleep,
	createRecoveryFetch,
	createStreamDiagnosticsState,
	markDiagnosticAttempt,
	markDiagnosticError,
	normalizeFinalSuccessMessage,
	observeDiagnosticChunk,
	recordThrownStreamFailure,
	rewriteFailureErrorMessage,
	startDiagnosticAttempt,
	type AssistantMessageLike,
	type RetrySleep,
	type StreamDiagnosticsState,
} from "./failure-recovery.ts";
import { beginQdiv0Request, endQdiv0Request } from "./in-flight.ts";
import { isInsufficientCreditsFailure } from "./insufficient-credits.ts";
import { filterQdiv0Models } from "./model-filter.ts";
import { SNAPSHOT_CREDITS, SNAPSHOT_MODELS } from "./snapshot.ts";
import { sanitizeQdiv0Payload } from "./sanitizer.ts";
import {
	rewriteMidSessionSystemMessages,
	rewritesMidSessionSystemMessages,
	type ContextLike,
} from "./system-notes.ts";

export const QDIV0_API_KEY_ENV = "QDIV0_API_KEY" as const;
export const QDIV0_USER_API_KEY_ENV = "QDIV0_USER_API_KEY" as const;

/** Option ids returned by the login key-choice prompt. */
export const QDIV0_ACCOUNT_KEY_CHOICE_ID = "account" as const;
export const QDIV0_PERSONAL_KEY_CHOICE_ID = "personal" as const;

export interface OpenAICompletionsStreams {
	stream(model: unknown, context: unknown, options?: unknown): unknown;
	streamSimple(model: unknown, context: unknown, options?: unknown): unknown;
}

export interface ModelsStoreEntry {
	models: readonly unknown[];
	lastModified?: number;
	checkedAt?: number;
	etag?: string;
}

export interface RefreshModelsPublication {
	persist?: ModelsStoreEntry | null;
	update?: () => void;
}

export interface RefreshModelsContext {
	credential?: { type: string; key?: string; env?: Record<string, string> };
	stored?: Readonly<ModelsStoreEntry>;
	allowNetwork: boolean;
	force?: boolean;
	signal: AbortSignal;
	baseUrl?: string;
	publish(publication: RefreshModelsPublication): Promise<boolean>;
}

export interface AuthContext {
	env(name: string): Promise<string | undefined>;
	fileExists(path: string): Promise<boolean>;
}

export interface ApiKeyCredential {
	type: "api_key";
	key?: string;
	env?: Record<string, string>;
}

export interface AuthResult {
	auth: {
		apiKey?: string;
		headers?: Record<string, string>;
		baseUrl?: string;
	};
	env?: Record<string, string>;
	source?: string;
}

export interface AuthInfoLink {
	url: string;
	label?: string;
}

/** Login progress events Pi can show or open (mirrors pi-ai's AuthEvent). */
export type AuthEvent =
	| { type: "info"; message: string; links?: readonly AuthInfoLink[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			openBrowserOnConfirm?: boolean;
			copyCodeOnConfirm?: boolean;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

export interface ProviderAuthInteraction {
	signal: AbortSignal;
	prompt(options: AuthPrompt): Promise<string>;
	/** Pi shows info events and opens auth_url events; optional for older hosts. */
	notify?(event: AuthEvent): void;
}

/** Prompt shapes accepted by Pi's login interaction. */
export interface AuthPrompt {
	type: "text" | "secret" | "select" | "manual_code";
	message: string;
	placeholder?: string;
	options?: readonly { id: string; label: string; description?: string }[];
	signal?: AbortSignal;
}

/** Reads the credential Pi has stored for qdiv0. */
export type StoredCredentialReader = () =>
	| ApiKeyCredential
	| undefined
	| Promise<ApiKeyCredential | undefined>;

export interface Qdiv0Provider {
	readonly id: string;
	readonly name: string;
	readonly baseUrl: string;
	readonly auth: {
		apiKey: {
			name: string;
			login?: (interaction: ProviderAuthInteraction) => Promise<ApiKeyCredential>;
			resolve: (input: {
				ctx: AuthContext;
				credential?: ApiKeyCredential;
				signal: AbortSignal;
			}) => Promise<AuthResult | undefined>;
		};
	};
	getModels(): readonly Qdiv0PiModel[];
	/** The current catalog before the user's model filter is applied. */
	getCatalogModels?(): readonly Qdiv0PiModel[];
	refreshModels(context: RefreshModelsContext): Promise<void>;
	stream(model: unknown, context: unknown, options?: unknown): unknown;
	streamSimple(model: unknown, context: unknown, options?: unknown): unknown;
}

export interface CreateQdiv0ProviderOptions {
	fetchImpl?: typeof fetch;
	/** Soft-budget gate run before any request is sent; a denied gate throws before fetch. */
	spendGate?: (model: unknown, payload: unknown) => Promise<{ ok: true } | { ok: false; message: string }>;
	resolveApi?: () => Promise<OpenAICompletionsStreams>;
	/** Overrides how login and the deployments commands read the stored credential. */
	readStoredCredential?: StoredCredentialReader;
	/** Hostname used in the suggested models key name; tests inject it. */
	hostname?: () => string;
	/** Clock used for the suggested models key date; tests inject it. */
	now?: () => Date;
	/** Receives the billing account the user picked on the login account question. */
	selectAccount?: (id: string) => void;
	/** Retry sleep used for one bounded pre-stream retry; tests inject it. */
	retrySleep?: RetrySleep;
	/**
	 * Optional best-effort rewrite for a stream error message. The extension wires the
	 * reset hint here; without it, insufficient-credit errors stay unchanged.
	 */
	rewriteErrorMessage?: (message: string) => Promise<string>;
}

/** The bundled snapshot's tier/chat models before the user's model filter is applied. */
function snapshotCatalogModels(): Qdiv0PiModel[] {
	return SNAPSHOT_MODELS.filter((m) => isAllowedTier(m.id) && isChatModel(m)).map((m) =>
		mapToPiModel(m, SNAPSHOT_CREDITS.get(m.id)),
	);
}

function isStoredQdiv0Model(value: unknown): value is Qdiv0PiModel {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const candidate = value as { provider?: unknown; id?: unknown; api?: unknown };
	return (
		candidate.provider === QDIV0_PROVIDER_ID &&
		typeof candidate.id === "string" &&
		isAllowedTier(candidate.id) &&
		candidate.api === "openai-completions"
	);
}

/**
 * Stored catalogs persist whole mapped model rows; normalize the cap and the
 * max_tokens compat field on restore so rows saved by older versions (no compat,
 * old 16384 cap for OpenAI) behave like a fresh snapshot or live refresh offline.
 */
function normalizeStoredModel(model: Qdiv0PiModel): Qdiv0PiModel {
	return {
		...model,
		maxTokens: maxTokensForModel(model.id),
		compat: { ...(model.compat ?? {}), maxTokensField: "max_tokens" },
	};
}

function storedCatalogModels(stored: Readonly<ModelsStoreEntry> | undefined): Qdiv0PiModel[] {
	const models = stored?.models;
	if (!Array.isArray(models)) return [];
	return models.filter(isStoredQdiv0Model).map(normalizeStoredModel);
}

/** The snapshot's chat model ids before the user's model filter is applied. */
export function qdiv0SnapshotModelIds(): string[] {
	return SNAPSHOT_MODELS.filter((m) => isAllowedTier(m.id) && isChatModel(m)).map((m) => m.id);
}

export function getSnapshotModels(): Qdiv0PiModel[] {
	return filterQdiv0Models(snapshotCatalogModels());
}

export function selectQdiv0ApiKey(options: {
	credential?: { type: string; key?: string };
	envKey?: string;
}): { apiKey: string; source: "stored" | typeof QDIV0_API_KEY_ENV } | undefined {
	const stored =
		options.credential?.type === "api_key"
			? options.credential.key?.trim()
			: undefined;
	if (stored) {
		return { apiKey: stored, source: "stored" };
	}

	const env = options.envKey?.trim();
	if (env) {
		return { apiKey: env, source: QDIV0_API_KEY_ENV };
	}

	return undefined;
}

export function storedPersonalApiKey(credential?: ApiKeyCredential): string | undefined {
	if (credential?.type !== "api_key") return undefined;
	const personalKey = credential.env?.[QDIV0_USER_API_KEY_ENV]?.trim();
	return personalKey ? personalKey : undefined;
}

export function storedAccountApiKey(credential?: ApiKeyCredential): string | undefined {
	if (credential?.type !== "api_key") return undefined;
	const accountKey = credential.key?.trim();
	return accountKey ? accountKey : undefined;
}

/**
 * Keeps only the credential fields this provider reads: Pi's `readStoredCredential`
 * returns the parsed auth.json entry without validating it.
 */
function normalizeStoredCredential(value: unknown): ApiKeyCredential | undefined {
	if (!value || typeof value !== "object") return undefined;
	const candidate = value as { type?: unknown; key?: unknown; env?: Record<string, unknown> };
	if (candidate.type !== "api_key") return undefined;
	const credential: ApiKeyCredential = { type: "api_key" };
	if (typeof candidate.key === "string") credential.key = candidate.key;
	const personalKey = candidate.env?.[QDIV0_USER_API_KEY_ENV];
	if (typeof personalKey === "string") {
		credential.env = { [QDIV0_USER_API_KEY_ENV]: personalKey };
	}
	return credential;
}

/**
 * Reads the qdiv0 entry from an auth.json file. A missing file means nothing is
 * stored; any other failure (permissions, IO, unparsable JSON, another credential
 * type) throws instead of being reported as "nothing stored", mirroring Pi's own
 * store (auth-storage.js:171-186).
 */
export function readStoredCredentialFile(authPath: string): ApiKeyCredential | undefined {
	let raw: string;
	try {
		raw = readFileSync(authPath, "utf-8");
	} catch (error) {
		if ((error as { code?: unknown }).code === "ENOENT") return undefined;
		throw error;
	}
	let data: unknown;
	try {
		data = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		// Fixed message: JSON.parse errors can echo a fragment of the file, which holds keys.
		throw new Error("auth.json is not valid JSON");
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new Error("auth.json does not contain an object");
	}
	const entry = (data as Record<string, unknown>)[QDIV0_PROVIDER_ID];
	if (entry === undefined) return undefined;
	const credential = normalizeStoredCredential(entry);
	if (!credential) {
		throw new Error("the stored qdiv0 credential is not an api_key credential");
	}
	return credential;
}

/** The slice of pi-coding-agent the credential reader needs. */
export interface CodingAgentModule {
	readStoredCredential?: (providerId: string) => unknown;
	getAgentDir?: () => string;
}

/** Loads pi-coding-agent; injectable so tests never depend on the package resolving. */
export type CodingAgentLoader = () => Promise<CodingAgentModule>;

const defaultCodingAgentLoader: CodingAgentLoader = async () =>
	(await import("@earendil-works/pi-coding-agent")) as CodingAgentModule;

/**
 * Reads the qdiv0 credential through Pi's public `readStoredCredential`, which
 * reads the same auth.json the provider is registered against.
 *
 * Resolves `undefined` only when nothing is stored (missing file or no `qdiv0`
 * entry); an unavailable reader, an unreadable file or an entry that is not a
 * qdiv0 api-key credential rejects, so callers can tell "nothing stored" apart
 * from "could not read". When Pi's reader reports nothing but the probe
 * finds a qdiv0 entry, the entry wins so a stored key is never dropped.
 */
export async function readQdiv0StoredCredential(
	loadModule: CodingAgentLoader = defaultCodingAgentLoader,
): Promise<ApiKeyCredential | undefined> {
	const pi = await loadModule();
	if (typeof pi.readStoredCredential !== "function") {
		throw new Error("readStoredCredential is not available on @earendil-works/pi-coding-agent");
	}
	const stored = pi.readStoredCredential(QDIV0_PROVIDER_ID);
	if (stored === undefined) {
		if (typeof pi.getAgentDir !== "function") {
			throw new Error("getAgentDir is not available on @earendil-works/pi-coding-agent");
		}
		// Pi's reader turns IO and parse failures into "nothing stored"; probe the same file so
		// login never replaces a stored key it could not read, and use the entry it finds so
		// a key Pi's reader missed is never reported as absent. The probe already validates
		// the entry, throwing for an invalid shape and returning undefined only when absent.
		return readStoredCredentialFile(join(pi.getAgentDir(), "auth.json"));
	}
	const credential = normalizeStoredCredential(stored);
	if (!credential) {
		throw new Error("the stored qdiv0 credential is not an api_key credential");
	}
	return credential;
}

const UNREADABLE_CREDENTIAL_ERROR =
	"Could not read the stored qdiv0 credential; nothing was changed.";

/**
 * A stored key must never be dropped because the store could not be read, so
 * every failure — an unavailable reader, a rejection, or a value that is not a
 * qdiv0 credential — aborts login with the same message. `undefined` means nothing
 * is stored and login may proceed.
 */
export async function readStoredCredentialForLogin(
	read: StoredCredentialReader,
): Promise<ApiKeyCredential | undefined> {
	let stored: unknown;
	try {
		stored = await read();
	} catch {
		throw new Error(UNREADABLE_CREDENTIAL_ERROR);
	}
	if (stored === undefined) return undefined;
	const credential = normalizeStoredCredential(stored);
	if (!credential) throw new Error(UNREADABLE_CREDENTIAL_ERROR);
	return credential;
}

/** The status label for one key, never including key material. */
export function keyStatusLabel(stored: boolean, envName: string): string {
	if (stored) return "✓ saved";
	return process.env[envName]?.trim() ? `✓ from ${envName}` : "not set";
}

export function resolveQdiv0ApiKey(options: {
	storedKey?: string;
	envKey?: string;
} = {}): string {
	const selected = selectQdiv0ApiKey({
		credential:
			options.storedKey !== undefined
				? { type: "api_key", key: options.storedKey }
				: undefined,
		envKey: options.envKey ?? process.env[QDIV0_API_KEY_ENV],
	});
	if (selected) return selected.apiKey;

	throw new Error(
		`Missing qdiv0 API key. Run \`/login qdiv0\` or set ${QDIV0_API_KEY_ENV}.`,
	);
}

/** Module loaders for the two places pi-ai has exposed the OpenAI-completions api. */
export interface OpenAICompletionsModuleLoaders {
	/** Loads the package root; older pi-ai exported an `openAICompletionsApi` factory here. */
	loadRoot(): Promise<Record<string, unknown>>;
	/** Loads `@earendil-works/pi-ai/api/openai-completions` (pi-ai 1.8+), which exports `stream` and `streamSimple`. */
	loadSubpath(): Promise<Record<string, unknown>>;
}

async function tryLoad(
	load: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown> | undefined> {
	try {
		return await load();
	} catch {
		return undefined;
	}
}

/**
 * Resolves the OpenAI-completions stream pair: the root `openAICompletionsApi`
 * factory first, then the subpath module's `stream`/`streamSimple`. Throws only
 * when neither path yields both functions.
 */
export async function resolveOpenAICompletionsApiFrom(
	loaders: OpenAICompletionsModuleLoaders,
): Promise<OpenAICompletionsStreams> {
	const root = await tryLoad(loaders.loadRoot);
	const factory = root?.openAICompletionsApi;
	if (typeof factory === "function") {
		return (factory as () => OpenAICompletionsStreams)();
	}
	const sub = await tryLoad(loaders.loadSubpath);
	if (typeof sub?.stream === "function" && typeof sub.streamSimple === "function") {
		return {
			stream: sub.stream as OpenAICompletionsStreams["stream"],
			streamSimple: sub.streamSimple as OpenAICompletionsStreams["streamSimple"],
		};
	}
	throw new Error("openAICompletionsApi is not available on @earendil-works/pi-ai");
}

function defaultResolveOpenAICompletionsApi(): Promise<OpenAICompletionsStreams> {
	return resolveOpenAICompletionsApiFrom({
		loadRoot: async () => (await import("@earendil-works/pi-ai")) as Record<string, unknown>,
		loadSubpath: async () =>
			(await import("@earendil-works/pi-ai/api/openai-completions")) as Record<string, unknown>,
	});
}

interface StreamErrorMessageLike {
	stopReason?: string;
	errorMessage?: string;
	[key: string]: unknown;
}

interface AssistantStreamEventLike {
	type?: string;
	error?: StreamErrorMessageLike;
	message?: StreamErrorMessageLike;
	[key: string]: unknown;
}

interface AssistantStreamLike {
	[Symbol.asyncIterator]?: () => AsyncIterator<AssistantStreamEventLike>;
	result?: () => Promise<StreamErrorMessageLike>;
	[key: string]: unknown;
}

interface ProviderErrorHooks {
	rewriteErrorMessage?: (message: string) => Promise<string>;
}

type ErrorRewriteCache = Map<string, Promise<string>>;

function markFallbackError(message: string, state: StreamDiagnosticsState): void {
	const current = state.current ?? startDiagnosticAttempt(state, { status: null });
	if (/abort/i.test(message) || current.termination === "aborted") {
		markDiagnosticAttempt(state, {
			streamPhase: "aborted",
			termination: "aborted",
			category: "aborted",
			stopReason: "aborted",
		});
		return;
	}
	const existing = current.category;
	const category =
		existing.length > 0 && existing !== "pending" && existing !== "streaming"
			? existing
			: /fetch failed|network|ECONN|ENOTFOUND|getaddrinfo|socket/i.test(message)
				? "network_error"
				: "error";
	markDiagnosticError(state, { category, stopReason: "error" });
}

async function rewriteProviderErrorMessage(
	message: string,
	hooks: ProviderErrorHooks,
	cache: ErrorRewriteCache,
	state: StreamDiagnosticsState,
): Promise<string> {
	const limit = rewriteLimitErrorMessage(message);
	if (limit !== message) {
		const kind = classifyLimitFailure({ message });
		markDiagnosticError(state, {
			category: kind === "capacity" ? "capacity_limit" : kind === "concurrency" ? "concurrency_limit" : "rate_limit",
			termination: "http_error",
			stopReason: "error",
		});
		return limit;
	}
	if (isInsufficientCreditsFailure({ message })) {
		markDiagnosticError(state, {
			category: "insufficient_credits",
			termination: "http_error",
			stopReason: "error",
		});
		if (!hooks.rewriteErrorMessage) return message;
		const cached = cache.get(message);
		if (cached) return cached;
		const pending = Promise.resolve()
			.then(() => hooks.rewriteErrorMessage?.(message))
			.then((rewritten) => (typeof rewritten === "string" && rewritten.length > 0 ? rewritten : message))
			.catch(() => message);
		cache.set(message, pending);
		return pending;
	}
	const failure = rewriteFailureErrorMessage(message, state);
	if (failure !== null) return failure;
	markFallbackError(message, state);
	return message;
}

async function processStreamEvent(
	event: AssistantStreamEventLike,
	hooks: ProviderErrorHooks,
	cache: ErrorRewriteCache,
	state: StreamDiagnosticsState,
): Promise<AssistantStreamEventLike> {
	if (event.type === "error" && event.error) {
		const error = event.error;
		if (error.stopReason === "aborted") {
			markDiagnosticAttempt(state, {
				streamPhase: "aborted",
				termination: "aborted",
				category: "aborted",
				stopReason: "aborted",
			});
			return event;
		}
		if (typeof error.errorMessage !== "string") return event;
		const rewritten = await rewriteProviderErrorMessage(error.errorMessage, hooks, cache, state);
		if (rewritten === error.errorMessage) return event;
		return { ...event, error: { ...error, errorMessage: rewritten } };
	}
	if (event.type === "done" && event.message) {
		const processed = await processTerminalMessage(event.message, hooks, cache, state);
		if (processed === event.message) return event;
		if (processed.stopReason === "error") {
			return { type: "error", reason: "error", error: processed };
		}
		return { ...event, message: processed };
	}
	return event;
}

async function processTerminalMessage(
	message: StreamErrorMessageLike,
	hooks: ProviderErrorHooks,
	cache: ErrorRewriteCache,
	state: StreamDiagnosticsState,
): Promise<StreamErrorMessageLike> {
	if (message.stopReason === "aborted") {
		markDiagnosticAttempt(state, {
			streamPhase: "aborted",
			termination: "aborted",
			category: "aborted",
			stopReason: "aborted",
		});
		return message;
	}
	const hasErrorMessage = typeof message.errorMessage === "string" && message.errorMessage.length > 0;
	if (message.stopReason === "error" || hasErrorMessage) {
		if (hasErrorMessage) {
			const rewritten = await rewriteProviderErrorMessage(
				message.errorMessage as string,
				hooks,
				cache,
				state,
			);
			if (rewritten !== message.errorMessage) {
				return { ...message, errorMessage: rewritten };
			}
			return message;
		}
		markDiagnosticError(state, { category: "error", stopReason: "error" });
		return message;
	}
	return normalizeFinalSuccessMessage(message as AssistantMessageLike, state) as StreamErrorMessageLike;
}

async function rewriteStreamMessage(
	message: StreamErrorMessageLike,
	hooks: ProviderErrorHooks,
	cache: ErrorRewriteCache,
	state: StreamDiagnosticsState,
): Promise<StreamErrorMessageLike> {
	return processTerminalMessage(message, hooks, cache, state);
}

type Qdiv0IteratorSource =
	| AsyncIterator<AssistantStreamEventLike>
	| PromiseLike<AsyncIterator<AssistantStreamEventLike>>;

function wrapQdiv0Iterator(
	iteratorSource: Qdiv0IteratorSource,
	onClosed: () => void,
	onAcquireFailure: () => void,
	hooks: ProviderErrorHooks,
	cache: ErrorRewriteCache,
	state: StreamDiagnosticsState,
): AsyncIterableIterator<AssistantStreamEventLike> {
	let closed = false;
	let released = false;
	let iterator: AsyncIterator<AssistantStreamEventLike> | undefined;
	let acquireFailure: { error: unknown } | undefined;
	let pending: Promise<AsyncIterator<AssistantStreamEventLike> | undefined> | undefined;
	const release = (afterFailure = false): void => {
		if (released) return;
		released = true;
		if (afterFailure) onAcquireFailure();
		else onClosed();
	};
	const source = iteratorSource as { then?: unknown } | null;
	if (typeof source?.then === "function") {
		pending = Promise.resolve(iteratorSource as PromiseLike<AsyncIterator<AssistantStreamEventLike>>).then(
			(resolved) => resolved,
			(error) => {
				acquireFailure = { error };
				release(true);
				return undefined;
			},
		);
	} else {
		iterator = iteratorSource as AsyncIterator<AssistantStreamEventLike>;
	}
	const ensureIterator = async (): Promise<AsyncIterator<AssistantStreamEventLike>> => {
		if (iterator) return iterator;
		if (pending) {
			const resolved = await pending;
			if (acquireFailure) throw acquireFailure.error;
			if (resolved) iterator = resolved;
		}
		if (!iterator) {
			release(true);
			throw new TypeError("qdiv0 stream iterator is unavailable");
		}
		return iterator;
	};
	const failClosed = async (error: unknown): Promise<never> => {
		closed = true;
		try {
			if (iterator && typeof iterator.return === "function") await iterator.return();
		} catch {
			// Closing an errored stream is best effort; the original error wins.
		} finally {
			release();
		}
		throw error;
	};
	const closeWithReturn = async (
		value?: unknown,
	): Promise<IteratorResult<AssistantStreamEventLike>> => {
		if (closed) return { done: true, value: undefined };
		closed = true;
		try {
			const active = await ensureIterator();
			if (typeof active.return === "function") return await active.return(value);
			return { done: true, value: undefined };
		} finally {
			release();
		}
	};
	const wrapper: AsyncIterableIterator<AssistantStreamEventLike> = {
		[Symbol.asyncIterator]() {
			return wrapper;
		},
		async next(): Promise<IteratorResult<AssistantStreamEventLike>> {
			if (closed) return { done: true, value: undefined };
			try {
				const active = await ensureIterator();
				const step = await active.next();
				if (step.done === true) {
					closed = true;
					release();
					return step;
				}
				return { done: false, value: await processStreamEvent(step.value, hooks, cache, state) };
			} catch (error) {
				return failClosed(error);
			}
		},
		return(value?: unknown) {
			return closeWithReturn(value);
		},
		async throw(error?: unknown): Promise<IteratorResult<AssistantStreamEventLike>> {
			if (closed) {
				if (error === undefined) return { done: true, value: undefined };
				throw error;
			}
			let active: AsyncIterator<AssistantStreamEventLike>;
			try {
				active = await ensureIterator();
			} catch (acquisitionError) {
				return failClosed(acquisitionError);
			}
			if (typeof active.throw === "function") {
				try {
					const step = await active.throw(error);
					if (step.done === true) {
						closed = true;
						release();
						return step;
					}
					return { done: false, value: await processStreamEvent(step.value, hooks, cache, state) };
				} catch (thrown) {
					return failClosed(thrown);
				}
			}
			await closeWithReturn();
			throw error;
		},
	};
	return wrapper;
}

/**
 * Keeps the in-flight counter correct for the whole stream and rewrites a concurrency or
 * rate-limit error message, plus an insufficient-credits 402 through the optional hook.
 * Other stream events and messages pass through unchanged.
 */
function watchQdiv0Stream(
	stream: unknown,
	hooks: ProviderErrorHooks,
	state: StreamDiagnosticsState,
): object {
	const candidate = stream as AssistantStreamLike | null;
	if (!candidate || typeof candidate !== "object") {
		endQdiv0Request();
		return stream as object;
	}
	const hasIterator = typeof candidate[Symbol.asyncIterator] === "function";
	const hasResult = typeof candidate.result === "function";
	if (!hasIterator && !hasResult) {
		endQdiv0Request();
		return candidate;
	}
	const rewriteCache: ErrorRewriteCache = new Map();
	let finished = false;
	const finish = (): void => {
		if (finished) return;
		finished = true;
		endQdiv0Request();
	};
	if (hasResult) {
		// result() settles when the real request ends, even after an early iterator exit.
		void Promise.resolve()
			.then(() => (candidate.result as () => Promise<StreamErrorMessageLike>).call(candidate))
			.then(finish, finish);
	}
	return new Proxy(candidate, {
		get(target, property) {
			if (property === Symbol.asyncIterator && hasIterator) {
				return function (): AsyncIterableIterator<AssistantStreamEventLike> {
					let source: Qdiv0IteratorSource;
					try {
						source = (target[Symbol.asyncIterator] as () => Qdiv0IteratorSource).call(target);
					} catch (error) {
						finish();
						throw error;
					}
					return wrapQdiv0Iterator(
						source,
						() => {
							if (!hasResult) finish();
						},
						finish,
						hooks,
						rewriteCache,
						state,
					);
				};
			}
			if (property === "result" && hasResult) {
				return async () => {
					try {
						const message = await (target.result as () => Promise<StreamErrorMessageLike>).call(target);
						finish();
						return await rewriteStreamMessage(message, hooks, rewriteCache, state);
					} catch (error) {
						finish();
						throw error;
					}
				};
			}
			const value = Reflect.get(target, property, target);
			if (typeof value === "function") return value.bind(target);
			return value;
		},
	});
}

function streamModelInfo(model: unknown): {
	modelId: string | null;
	modelMaxTokens: number | null;
	modelContextWindow: number | null;
} {
	const candidate = model as { id?: unknown; maxTokens?: unknown; contextWindow?: unknown } | null;
	const modelId = candidate && typeof candidate.id === "string" && candidate.id.length > 0 ? candidate.id : null;
	const modelMaxTokens =
		candidate && typeof candidate.maxTokens === "number" && Number.isFinite(candidate.maxTokens)
			? candidate.maxTokens
			: null;
	const modelContextWindow =
		candidate && typeof candidate.contextWindow === "number" && Number.isFinite(candidate.contextWindow)
			? candidate.contextWindow
			: null;
	return { modelId, modelMaxTokens, modelContextWindow };
}

function runQdiv0Stream(
	invoke: (state: StreamDiagnosticsState) => unknown,
	hooks: ProviderErrorHooks,
	modelInfo: { modelId: string | null; modelMaxTokens: number | null; modelContextWindow: number | null },
): object {
	beginQdiv0Request();
	const state = createStreamDiagnosticsState(
		modelInfo.modelId,
		modelInfo.modelMaxTokens,
		modelInfo.modelContextWindow,
	);
	try {
		return watchQdiv0Stream(invoke(state), hooks, state);
	} catch (error) {
		recordThrownStreamFailure(state, error);
		endQdiv0Request();
		throw error;
	}
}

export async function createQdiv0Provider(
	options: CreateQdiv0ProviderOptions = {},
): Promise<Qdiv0Provider> {
	const resolveApi = options.resolveApi ?? defaultResolveOpenAICompletionsApi;
	const api = await resolveApi();
	const errorHooks: ProviderErrorHooks = { rewriteErrorMessage: options.rewriteErrorMessage };
	const readStoredCredential = options.readStoredCredential ?? readQdiv0StoredCredential;
	const retrySleep = options.retrySleep ?? abortableRetrySleep;
	const spendGate = options.spendGate;

	let currentCatalog: Qdiv0PiModel[] = snapshotCatalogModels();

	const withSanitizer = (options: unknown, state: StreamDiagnosticsState): Record<string, unknown> => {
		// pi-ai's StreamOptions.onPayload hook lets a provider inspect or replace the
		// request body just before it is sent (awaited in openai-completions.js, so
		// both stream and streamSimple reach it). A caller-supplied onPayload is
		// preserved and chained AFTER sanitization, so the final payload is always
		// byte-stable.
		const optionObject = (options ?? {}) as Record<string, unknown>;
		const userOnPayload = optionObject.onPayload;
		const userOnProviderStreamEvent = optionObject.onProviderStreamEvent;
		const merged: Record<string, unknown> = { ...optionObject };
		merged.onPayload = async (payload: unknown, model: unknown): Promise<unknown> => {
			const sanitized = sanitizeQdiv0Payload(payload);
			let finalPayload: unknown = sanitized;
			if (typeof userOnPayload === "function") {
				const userResult = await (userOnPayload as (p: unknown, m: unknown) => unknown)(
					sanitized,
					model,
				);
				finalPayload = userResult ?? sanitized;
			}
			if (spendGate) {
				const gate = await spendGate(model, finalPayload);
				if (!gate.ok) throw new Error(gate.message);
			}
			return finalPayload;
		};
		merged.onProviderStreamEvent = async (chunk: unknown, model: unknown): Promise<unknown> => {
			observeDiagnosticChunk(state, chunk);
			if (typeof userOnProviderStreamEvent === "function") {
				return await (userOnProviderStreamEvent as (c: unknown, m: unknown) => unknown)(chunk, model);
			}
			return undefined;
		};
		const baseFetch =
			typeof optionObject.fetch === "function" ? (optionObject.fetch as typeof fetch) : globalThis.fetch;
		if (typeof baseFetch === "function") {
			merged.fetch = createRecoveryFetch(baseFetch, state, retrySleep);
		}
		return merged;
	};

	return {
		id: QDIV0_PROVIDER_ID,
		name: QDIV0_PROVIDER_ID,
		baseUrl: QDIV0_BASE_URL,
		auth: {
			apiKey: {
				name: "qdiv0 API key",
				login: async (interaction) => {
					// Loaded lazily: login.ts uses http.ts, which imports this module, so a static
					// import here would evaluate http.ts before this module finishes initializing.
					const { createQdiv0Login } = await import("./login.ts");
					return createQdiv0Login({
						fetchImpl: options.fetchImpl,
						readStoredCredential,
						hostname: options.hostname,
						now: options.now,
						selectAccount: options.selectAccount,
					})(interaction);
				},
				resolve: async (input) => {
					input.signal.throwIfAborted();
					const envKey = await input.ctx.env(QDIV0_API_KEY_ENV);
					const selected = selectQdiv0ApiKey({
						credential: input.credential,
						envKey,
					});
					if (!selected) return undefined;
					const personalKey = storedPersonalApiKey(input.credential);
					return {
						auth: { apiKey: selected.apiKey },
						...(personalKey
							? { env: { [QDIV0_USER_API_KEY_ENV]: personalKey } }
							: {}),
						source: selected.source,
					};
				},
			},
		},
		getModels: () => filterQdiv0Models(currentCatalog),
		getCatalogModels: () => currentCatalog,
		refreshModels: async (context) => {
			context.signal.throwIfAborted();
			const restored = storedCatalogModels(context.stored);
			const restoredCatalog = restored.length > 0 ? restored : snapshotCatalogModels();
			const restoredPublished = await context.publish({
				update: () => {
					currentCatalog = restoredCatalog;
				},
			});
			if (!restoredPublished) return;
			if (!context.allowNetwork) return;
			const selected = selectQdiv0ApiKey({
				credential: context.credential,
				envKey: process.env[QDIV0_API_KEY_ENV],
			});
			if (!selected) return;
			context.signal.throwIfAborted();
			const result = await loadCatalog({
				apiKey: selected.apiKey,
				fetch: options.fetchImpl,
				signal: context.signal,
				baseUrl: context.baseUrl ?? QDIV0_BASE_URL,
			});
			context.signal.throwIfAborted();
			if (result.source !== "live") return;
			await context.publish({
				persist: { models: result.models, checkedAt: Date.now() },
				update: () => {
					currentCatalog = result.models;
				},
			});
		},
		stream: (model, context, streamOptions) =>
			runQdiv0Stream(
				(state) =>
					api.stream(
							model,
							rewritesMidSessionSystemMessages((model as { id?: string }).id ?? "")
									? rewriteMidSessionSystemMessages(context as ContextLike & Record<string, unknown>)
									: context,
							withSanitizer(streamOptions, state),
					),
				errorHooks,
				streamModelInfo(model),
			),
		streamSimple: (model, context, streamOptions) =>
			runQdiv0Stream(
				(state) =>
					api.streamSimple(
								model,
								rewritesMidSessionSystemMessages((model as { id?: string }).id ?? "")
									? rewriteMidSessionSystemMessages(context as ContextLike & Record<string, unknown>)
									: context,
								withSanitizer(streamOptions, state),
					),
				errorHooks,
				streamModelInfo(model),
			),
	};
}
