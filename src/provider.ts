import {
	QDIV0_BASE_URL,
	QDIV0_PROVIDER_ID,
	isAllowedTier,
	isChatModel,
	loadCatalog,
	mapToPiModel,
	type Qdiv0PiModel,
} from "./catalog.ts";
import { SNAPSHOT_CREDITS, SNAPSHOT_MODELS } from "./snapshot.ts";

export const QDIV0_API_KEY_ENV = "QDIV0_API_KEY" as const;
export const QDIV0_USER_API_KEY_ENV = "QDIV0_USER_API_KEY" as const;

export interface OpenAICompletionsStreams {
	stream(model: unknown, context: unknown, options?: unknown): unknown;
	streamSimple(model: unknown, context: unknown, options?: unknown): unknown;
}

export interface RefreshModelsContext {
	credential?: { type: string; key?: string; env?: Record<string, string> };
	allowNetwork: boolean;
	signal: AbortSignal;
	baseUrl?: string;
	publish(publication: { persist?: unknown; update?: () => void }): Promise<boolean>;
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

export interface ProviderAuthInteraction {
	signal: AbortSignal;
	prompt(options: { type: string; message: string }): Promise<string>;
}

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
	refreshModels(context: RefreshModelsContext): Promise<void>;
	stream(model: unknown, context: unknown, options?: unknown): unknown;
	streamSimple(model: unknown, context: unknown, options?: unknown): unknown;
}

export interface CreateQdiv0ProviderOptions {
	fetchImpl?: typeof fetch;
	resolveApi?: () => Promise<OpenAICompletionsStreams>;
}

export function getSnapshotModels(): Qdiv0PiModel[] {
	return SNAPSHOT_MODELS.filter((m) => isAllowedTier(m.id) && isChatModel(m)).map((m) =>
		mapToPiModel(m, SNAPSHOT_CREDITS.get(m.id)),
	);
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

function storedPersonalApiKey(credential?: ApiKeyCredential): string | undefined {
	if (credential?.type !== "api_key") return undefined;
	const personalKey = credential.env?.[QDIV0_USER_API_KEY_ENV]?.trim();
	return personalKey ? personalKey : undefined;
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

async function defaultResolveOpenAICompletionsApi(): Promise<OpenAICompletionsStreams> {
	const piAi = (await import("@earendil-works/pi-ai")) as Record<string, unknown>;
	const factory = piAi.openAICompletionsApi;
	if (typeof factory === "function") {
		return (factory as () => OpenAICompletionsStreams)();
	}
	throw new Error("openAICompletionsApi is not available on @earendil-works/pi-ai");
}

export async function createQdiv0Provider(
	options: CreateQdiv0ProviderOptions = {},
): Promise<Qdiv0Provider> {
	const resolveApi = options.resolveApi ?? defaultResolveOpenAICompletionsApi;
	const api = await resolveApi();

	let currentModels: Qdiv0PiModel[] = getSnapshotModels();

	return {
		id: QDIV0_PROVIDER_ID,
		name: QDIV0_PROVIDER_ID,
		baseUrl: QDIV0_BASE_URL,
		auth: {
			apiKey: {
				name: "qdiv0 API key",
				login: async (interaction) => {
					interaction.signal.throwIfAborted();
					const rawAccountKey = await interaction.prompt({
						type: "secret",
						message: "Enter qdiv0 account API key (tk_…)",
					});
					interaction.signal.throwIfAborted();
					const accountKey = rawAccountKey.trim();
					if (!accountKey) {
						throw new Error("qdiv0 API key cannot be empty");
					}

					const rawPersonalKey = await interaction.prompt({
						type: "secret",
						message:
							"Enter qdiv0 personal API key (uk_…) for deployments and GPUs — leave empty to skip",
					});
					interaction.signal.throwIfAborted();
					const personalKey = rawPersonalKey.trim();
					if (!personalKey) {
						return { type: "api_key", key: accountKey };
					}
					return {
						type: "api_key",
						key: accountKey,
						env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
					};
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
		getModels: () => currentModels,
		refreshModels: async (context) => {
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
				update: () => {
					currentModels = result.models;
				},
			});
		},
		stream: (model, context, streamOptions) => api.stream(model, context, streamOptions),
		streamSimple: (model, context, streamOptions) =>
			api.streamSimple(model, context, streamOptions),
	};
}
