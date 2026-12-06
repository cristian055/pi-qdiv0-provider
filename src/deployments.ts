import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "./catalog.ts";
import type { CreditsContext } from "./credits.ts";
import { qdiv0GpuCache, type GpuCatalogAge, type Qdiv0GpuCache } from "./gpu-cache.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	readQdiv0StoredCredential,
	selectQdiv0ApiKey,
	storedPersonalApiKey,
	type StoredCredentialReader,
} from "./provider.ts";

export { QDIV0_USER_API_KEY_ENV };

const DEPLOYMENTS_PATH = "/instances";
const GPUS_PATH = "/instance-config/gpus";
const DEPLOYMENTS_TIMEOUT_MS = 10_000;
const GPUS_TIMEOUT_MS = 60_000;
const DEFAULT_LIMIT = 15;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
const MAX_ERROR_MESSAGE_CHARS = 200;
const TIER_FLAG = "--tier";
const MIN_VRAM_FLAG = "--min-vram";
const LIMIT_FLAG = "--limit";
const REFRESH_FLAG = "--refresh";

export interface Qdiv0Deployment {
	name?: string;
	serving_name?: string;
	state?: string;
	public_gpu_id?: string;
	gpu_count?: number;
	public_price_per_hour_eur?: number;
	failure_reason?: string;
}

export interface Qdiv0GpuOffer {
	display_name?: string;
	vram_gb?: number;
	gpu_count?: number;
	price_per_hour_eur?: number;
	provider_codename?: string;
	capacity_tier?: string;
	market_type?: string;
	country?: string;
}

interface RawQdiv0GpuOffer extends Qdiv0GpuOffer {
	price_eur_per_hour?: number;
	region?: string;
}

export interface FetchQdiv0ListOptions {
	apiKey: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
}

export interface GpusSummaryOptions {
	tier?: string;
	minVram?: number;
	limit?: number;
	/** Where the catalog came from; absent means it was just downloaded (S3). */
	age?: GpuCatalogAge;
}

export interface ParsedGpusArgs extends GpusSummaryOptions {
	/** Ignores the cached catalog and downloads it again (S2). */
	refresh?: boolean;
	error?: { flag: string; value: string };
}

class Qdiv0HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "Qdiv0HttpError";
		this.status = status;
	}
}

function text(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function numeric(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function displayNumber(value: unknown): string {
	const number = numeric(value);
	return number === undefined ? "-" : String(number);
}

function formatPrice(value: unknown): string {
	const price = numeric(value);
	return price === undefined ? "-" : price.toFixed(4);
}

function totalVram(gpu: Qdiv0GpuOffer): number {
	return (numeric(gpu.vram_gb) ?? 0) * (numeric(gpu.gpu_count) ?? 0);
}

function sortByPrice(gpus: readonly Qdiv0GpuOffer[]): Qdiv0GpuOffer[] {
	const priced = gpus.filter((gpu) => numeric(gpu.price_per_hour_eur) !== undefined);
	const unpriced = gpus.filter((gpu) => numeric(gpu.price_per_hour_eur) === undefined);
	priced.sort(
		(left, right) => (numeric(left.price_per_hour_eur) ?? 0) - (numeric(right.price_per_hour_eur) ?? 0),
	);
	return [...priced, ...unpriced];
}

/** S3: ` · fresh` after a download, ` · cached <n> min ago` when served from the cache. */
function catalogAgeSuffix(age: GpuCatalogAge | undefined): string {
	if (age === undefined || age.kind === "fresh") return " · fresh";
	return ` · cached ${Math.floor(age.ageMs / 60_000)} min ago`;
}

export function formatDeploymentsSummary(instances: readonly Qdiv0Deployment[]): string {
	const lines = [`qdiv0 deployments: ${instances.length}`];
	for (const instance of instances) {
		let line = `${text(instance.name)} · serving=${text(instance.serving_name)} · ${text(instance.state)} · gpu=${text(instance.public_gpu_id)}x${displayNumber(instance.gpu_count)} · ${formatPrice(instance.public_price_per_hour_eur)} €/h`;
		if (typeof instance.failure_reason === "string" && instance.failure_reason.length > 0) {
			line += ` · FAIL: ${instance.failure_reason}`;
		}
		lines.push(line);
	}
	return lines.join("\n");
}

export function formatGpusSummary(
	gpus: readonly Qdiv0GpuOffer[],
	options: GpusSummaryOptions = {},
): string {
	const filtered = gpus.filter(
		(gpu) =>
			(options.tier === undefined || gpu.capacity_tier === options.tier) &&
			(options.minVram === undefined || totalVram(gpu) >= options.minVram),
	);
	const sorted = sortByPrice(filtered);
	const limit = Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, options.limit ?? DEFAULT_LIMIT));
	const shown = sorted.slice(0, limit);
	const lines = [
		`qdiv0 GPUs: showing ${shown.length} of ${sorted.length} (cheapest first)${catalogAgeSuffix(options.age)}`,
	];
	for (const gpu of shown) {
		lines.push(
			`${text(gpu.display_name)} x${displayNumber(gpu.gpu_count)} · ${displayNumber(gpu.vram_gb)} GB · ${formatPrice(gpu.price_per_hour_eur)} €/h · ${text(gpu.provider_codename)} · ${text(gpu.capacity_tier)} · ${text(gpu.market_type)}`,
		);
	}
	return lines.join("\n");
}

export function parseGpusArgs(args: string): ParsedGpusArgs {
	const tokens = args.split(/\s+/).filter((token) => token.length > 0);
	const parsed: ParsedGpusArgs = {};

	for (let index = 0; index < tokens.length; index += 1) {
		const flag = tokens[index];
		if (flag === REFRESH_FLAG) {
			parsed.refresh = true;
			continue;
		}
		const value = tokens[index + 1];
		if (value === undefined) continue;

		if (flag === TIER_FLAG) {
			parsed.tier = value;
			index += 1;
			continue;
		}

		if (flag === MIN_VRAM_FLAG) {
			const minVram = Number(value);
			if (!Number.isFinite(minVram)) {
				return { ...parsed, error: { flag: MIN_VRAM_FLAG, value } };
			}
			parsed.minVram = minVram;
			index += 1;
			continue;
		}

		if (flag === LIMIT_FLAG) {
			const limit = Number(value);
			if (!Number.isInteger(limit)) {
				return { ...parsed, error: { flag: LIMIT_FLAG, value } };
			}
			parsed.limit = limit;
			index += 1;
		}
	}

	return parsed;
}

async function errorDetail(response: Response): Promise<string> {
	try {
		const payload = (await response.json()) as { message?: unknown };
		if (payload && typeof payload.message === "string" && payload.message.length > 0) {
			return `: ${payload.message.slice(0, MAX_ERROR_MESSAGE_CHARS)}`;
		}
	} catch {
		// The body is not JSON, so only the HTTP status is reported.
	}
	return "";
}

async function requestQdiv0List(
	options: FetchQdiv0ListOptions,
	path: string,
	noun: "deployments" | "GPUs",
	defaultTimeoutMs: number,
): Promise<Record<string, unknown>> {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const baseUrl = (options.baseUrl ?? QDIV0_BASE_URL).replace(/\/+$/, "");
	const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onOuterAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onOuterAbort, { once: true });

	try {
		if (options.signal?.aborted) {
			controller.abort();
			throw controller.signal.reason;
		}
		const response = await fetchFn(`${baseUrl}${path}`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${options.apiKey}`,
				Accept: "application/json",
			},
			signal: controller.signal,
		});
		if (!response.ok) {
			const detail = await errorDetail(response);
			throw new Qdiv0HttpError(
				response.status,
				`qdiv0 ${noun} request returned HTTP ${response.status}${detail}`,
			);
		}
		const payload = (await response.json()) as unknown;
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			throw new Error(`qdiv0 ${noun} request returned an invalid payload`);
		}
		return payload as Record<string, unknown>;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onOuterAbort);
	}
}

export async function fetchQdiv0Deployments(
	options: FetchQdiv0ListOptions,
): Promise<Qdiv0Deployment[]> {
	const payload = await requestQdiv0List(options, DEPLOYMENTS_PATH, "deployments", DEPLOYMENTS_TIMEOUT_MS);
	const instances = payload.instances;
	if (!Array.isArray(instances)) {
		throw new Error("qdiv0 deployments request returned an invalid payload");
	}
	return instances as Qdiv0Deployment[];
}

export async function fetchQdiv0Gpus(
	options: FetchQdiv0ListOptions,
): Promise<Qdiv0GpuOffer[]> {
	const payload = await requestQdiv0List(options, GPUS_PATH, "GPUs", GPUS_TIMEOUT_MS);
	const gpus = payload.gpus;
	if (!Array.isArray(gpus)) {
		throw new Error("qdiv0 GPUs request returned an invalid payload");
	}
	return (gpus as RawQdiv0GpuOffer[]).map((gpu) => ({
		...gpu,
		price_per_hour_eur: numeric(gpu.price_per_hour_eur) ?? numeric(gpu.price_eur_per_hour),
		country:
			typeof gpu.country === "string" && gpu.country.length > 0 ? gpu.country : gpu.region,
	}));
}

async function resolveUserApiKey(
	ctx: Qdiv0KeyContext,
	readStoredCredential: StoredCredentialReader,
): Promise<string | undefined> {
	const userKey = process.env[QDIV0_USER_API_KEY_ENV]?.trim();
	if (userKey) return userKey;

	const authorization = await ctx.modelRegistry.getProviderAuth?.(QDIV0_PROVIDER_ID);
	const authorizedPersonalKey = authorization?.env?.[QDIV0_USER_API_KEY_ENV]?.trim();
	if (authorizedPersonalKey) return authorizedPersonalKey;

	// A credential holding only the personal key is invisible to provider auth (no account key
	// to resolve), so read the store to keep that credential usable for deployments and GPUs.
	// A failed read (unavailable reader, unreadable store) must not break the command: it falls
	// through to the account key exactly as when nothing personal is stored.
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

function missingKeyWarning(): string {
	return `No qdiv0 API key configured. Run \`/login qdiv0\` (add your personal uk_ key) or set ${QDIV0_USER_API_KEY_ENV}.`;
}

function personalKeyWarning(noun: "deployments" | "GPUs", status: number): string {
	return `qdiv0 ${noun} require a personal uk_ key. Run \`/login qdiv0\` and add it (create one in User settings → API Keys), or set ${QDIV0_USER_API_KEY_ENV}. (HTTP ${status})`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** What a command notifies and an agent tool returns as its text (S8). */
export interface Qdiv0ListResult {
	text: string;
	level: "info" | "warning" | "error";
}

/** The part of the handler context the commands and the tools resolve keys through. */
export type Qdiv0KeyContext = Pick<CreditsContext, "modelRegistry">;

export interface Qdiv0ListOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** GPU catalog cache; the process-wide one is used by default (S1–S4). */
	gpuCache?: Qdiv0GpuCache;
}

export interface RegisterDeploymentsCommandsOptions extends Qdiv0ListOptions {}

async function listResult(
	ctx: Qdiv0KeyContext,
	noun: "deployments" | "GPUs",
	load: (apiKey: string) => Promise<string>,
	readStoredCredential: StoredCredentialReader,
): Promise<Qdiv0ListResult> {
	const apiKey = await resolveUserApiKey(ctx, readStoredCredential);
	if (!apiKey) return { text: missingKeyWarning(), level: "warning" };

	try {
		return { text: await load(apiKey), level: "info" };
	} catch (error) {
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyWarning(noun, error.status), level: "error" };
		}
		return { text: `Could not fetch qdiv0 ${noun}: ${errorMessage(error)}`, level: "error" };
	}
}

/** S8: the text `/qdiv0:deployments` notifies, shared with the `qdiv0_deployments` tool. */
export async function qdiv0DeploymentsResult(
	ctx: Qdiv0KeyContext,
	options: Qdiv0ListOptions = {},
): Promise<Qdiv0ListResult> {
	return listResult(
		ctx,
		"deployments",
		async (apiKey) =>
			formatDeploymentsSummary(
				await fetchQdiv0Deployments({ apiKey, fetch: options.fetchImpl }),
			),
		options.readStoredCredential ?? readQdiv0StoredCredential,
	);
}

/** S8: the text `/qdiv0:gpus` notifies for `args`, shared with the `qdiv0_gpus` tool. */
export async function qdiv0GpusResult(
	args: string,
	ctx: Qdiv0KeyContext,
	options: Qdiv0ListOptions = {},
): Promise<Qdiv0ListResult> {
	const parsed = parseGpusArgs(args);
	const invalid = parsed.error;
	if (invalid) {
		return { text: `Invalid value for ${invalid.flag}: ${invalid.value}`, level: "warning" };
	}

	// S1–S4: the cache owns the ten-minute lifetime; the filters only see its catalog.
	const gpuCache = options.gpuCache ?? qdiv0GpuCache;
	return listResult(
		ctx,
		"GPUs",
		async (apiKey) => {
			const catalog = await gpuCache.load({
				apiKey,
				baseUrl: QDIV0_BASE_URL,
				refresh: parsed.refresh,
				download: () => fetchQdiv0Gpus({ apiKey, fetch: options.fetchImpl }),
			});
			return formatGpusSummary(catalog.gpus, {
				tier: parsed.tier,
				minVram: parsed.minVram,
				limit: parsed.limit,
				age: catalog.age,
			});
		},
		options.readStoredCredential ?? readQdiv0StoredCredential,
	);
}

export function registerDeploymentsCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: CreditsContext) => Promise<void>;
			},
		): void;
	},
	options: RegisterDeploymentsCommandsOptions = {},
): void {
	pi.registerCommand("qdiv0:deployments", {
		description: "List your qdiv0 GPU deployments",
		handler: async (_args, ctx) => {
			const result = await qdiv0DeploymentsResult(ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});

	pi.registerCommand("qdiv0:gpus", {
		description: "List the qdiv0 GPU catalog with prices",
		handler: async (args, ctx) => {
			const result = await qdiv0GpusResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}
