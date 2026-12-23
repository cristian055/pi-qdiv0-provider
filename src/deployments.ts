import { QDIV0_BASE_URL } from "./catalog.ts";
import type { CreditsContext } from "./credits.ts";
import { qdiv0GpuCache, type GpuCatalogAge, type Qdiv0GpuCache } from "./gpu-cache.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import {
	QDIV0_USER_API_KEY_ENV,
	readQdiv0StoredCredential,
	type StoredCredentialReader,
} from "./provider.ts";

export { QDIV0_USER_API_KEY_ENV };
export type { Qdiv0KeyContext };

const DEPLOYMENTS_PATH = "/instances";
const GPUS_PATH = "/instance-config/gpus";
const DEPLOYMENTS_TIMEOUT_MS = 10_000;
const GPUS_TIMEOUT_MS = 60_000;
const DEFAULT_LIMIT = 15;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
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
	public_gpu_id?: string;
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
	/** Account sent as X-Account-Id; omitted when unset. */
	accountId?: string;
}

export interface GpusSummaryOptions {
	tier?: string;
	minVram?: number;
	limit?: number;
	/** Where the catalog came from; absent means it was just downloaded. */
	age?: GpuCatalogAge;
}

export interface ParsedGpusArgs extends GpusSummaryOptions {
	/** Ignores the cached catalog and downloads it again. */
	refresh?: boolean;
	error?: { flag: string; value: string };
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

/** ` · fresh` after a download, ` · cached <n> min ago` when served from the cache. */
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

function selectGpuOffers(
	gpus: readonly Qdiv0GpuOffer[],
	options: GpusSummaryOptions = {},
): { shown: Qdiv0GpuOffer[]; total: number } {
	const filtered = gpus.filter(
		(gpu) =>
			(options.tier === undefined || gpu.capacity_tier === options.tier) &&
			(options.minVram === undefined || totalVram(gpu) >= options.minVram),
	);
	const sorted = sortByPrice(filtered);
	const limit = Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, options.limit ?? DEFAULT_LIMIT));
	return { shown: sorted.slice(0, limit), total: sorted.length };
}

export interface StructuredGpuOffer {
	id?: string;
	name?: string;
	gpuCount?: number;
	vramGb?: number;
	hourlyEur?: number;
	tier?: string;
	provider?: string;
	marketType?: string;
}

function structuredString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function structuredNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function gpusStructured(
	gpus: readonly Qdiv0GpuOffer[],
	options: GpusSummaryOptions = {},
): { offers: StructuredGpuOffer[]; total: number; truncated: boolean } {
	const { shown, total } = selectGpuOffers(gpus, options);
	return {
		offers: shown.map((gpu) => {
			const offer: StructuredGpuOffer = {};
			const id = structuredString(gpu.public_gpu_id);
			if (id !== undefined) offer.id = id;
			const name = structuredString(gpu.display_name);
			if (name !== undefined) offer.name = name;
			const gpuCount = structuredNumber(gpu.gpu_count);
			if (gpuCount !== undefined) offer.gpuCount = gpuCount;
			const vramGb = structuredNumber(gpu.vram_gb);
			if (vramGb !== undefined) offer.vramGb = vramGb;
			const hourlyEur = structuredNumber(gpu.price_per_hour_eur);
			if (hourlyEur !== undefined) offer.hourlyEur = hourlyEur;
			const tier = structuredString(gpu.capacity_tier);
			if (tier !== undefined) offer.tier = tier;
			const provider = structuredString(gpu.provider_codename);
			if (provider !== undefined) offer.provider = provider;
			const marketType = structuredString(gpu.market_type);
			if (marketType !== undefined) offer.marketType = marketType;
			return offer;
		}),
		total,
		truncated: shown.length < total,
	};
}

export interface StructuredDeployment {
	name?: string;
	servingName?: string;
	state?: string;
	gpuId?: string;
	gpuCount?: number;
	pricePerHourEur?: number;
	failureReason?: string;
}

function deploymentsStructured(
	instances: readonly Qdiv0Deployment[],
): { deployments: StructuredDeployment[] } {
	return {
		deployments: instances.map((instance) => {
			const item: StructuredDeployment = {};
			const name = structuredString(instance.name);
			if (name !== undefined) item.name = name;
			const servingName = structuredString(instance.serving_name);
			if (servingName !== undefined) item.servingName = servingName;
			const state = structuredString(instance.state);
			if (state !== undefined) item.state = state;
			const gpuId = structuredString(instance.public_gpu_id);
			if (gpuId !== undefined) item.gpuId = gpuId;
			const gpuCount = structuredNumber(instance.gpu_count);
			if (gpuCount !== undefined) item.gpuCount = gpuCount;
			const pricePerHourEur = structuredNumber(instance.public_price_per_hour_eur);
			if (pricePerHourEur !== undefined) item.pricePerHourEur = pricePerHourEur;
			const failureReason = structuredString(instance.failure_reason);
			if (failureReason !== undefined) item.failureReason = failureReason;
			return item;
		}),
	};
}

export function formatGpusSummary(
	gpus: readonly Qdiv0GpuOffer[],
	options: GpusSummaryOptions = {},
): string {
	const { shown, total } = selectGpuOffers(gpus, options);
	const lines = [
		`qdiv0 GPUs: showing ${shown.length} of ${total} (cheapest first)${catalogAgeSuffix(options.age)}`,
	];
	for (const gpu of shown) {
		let line = `${text(gpu.display_name)} x${displayNumber(gpu.gpu_count)} · ${displayNumber(gpu.vram_gb)} GB · ${formatPrice(gpu.price_per_hour_eur)} €/h · ${text(gpu.provider_codename)} · ${text(gpu.capacity_tier)} · ${text(gpu.market_type)}`;
		if (typeof gpu.public_gpu_id === "string" && gpu.public_gpu_id.length > 0) {
			line += ` · id=${gpu.public_gpu_id}`;
		}
		lines.push(line);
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

async function requestQdiv0List(
	options: FetchQdiv0ListOptions,
	path: string,
	noun: "deployments" | "GPUs",
	defaultTimeoutMs: number,
): Promise<Record<string, unknown>> {
	const payload = await qdiv0Request({
		apiKey: options.apiKey,
		method: "GET",
		path,
		fetch: options.fetch,
		signal: options.signal,
		timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
		baseUrl: options.baseUrl,
		accountId: options.accountId,
		noun,
	});
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error(`qdiv0 ${noun} request returned an invalid payload`);
	}
	return payload as Record<string, unknown>;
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

/** What a command notifies and an agent tool returns as its text. */
export interface Qdiv0ListResult {
	text: string;
	level: "info" | "warning" | "error";
	/** Data that matches a tool's outputSchema, when the caller wants structured content. */
	structured?: Record<string, unknown>;
}

export interface Qdiv0ListOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** GPU catalog cache; the process-wide one is used by default. */
	gpuCache?: Qdiv0GpuCache;
	/** Active account getter; its id is sent as X-Account-Id. */
	accountId?: () => string | undefined;
}

export interface RegisterDeploymentsCommandsOptions extends Qdiv0ListOptions {}

async function listResult(
	ctx: Qdiv0KeyContext,
	noun: "deployments" | "GPUs",
	load: (apiKey: string) => Promise<string | { text: string; structured?: Record<string, unknown> }>,
	readStoredCredential: StoredCredentialReader,
): Promise<Qdiv0ListResult> {
	const apiKey = await resolveQdiv0UserKey(ctx, readStoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	try {
		const loaded = await load(apiKey);
		if (typeof loaded === "string") return { text: loaded, level: "info" };
		const result: Qdiv0ListResult = { text: loaded.text, level: "info" };
		if (loaded.structured !== undefined) result.structured = loaded.structured;
		return result;
	} catch (error) {
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyMessage(noun, error.status), level: "error" };
		}
		return { text: `Could not fetch qdiv0 ${noun}: ${errorText(error)}`, level: "error" };
	}
}

/** The text `/qdiv0:deployments` notifies, shared with the `qdiv0_deployments` tool. */
export async function qdiv0DeploymentsResult(
	ctx: Qdiv0KeyContext,
	options: Qdiv0ListOptions = {},
): Promise<Qdiv0ListResult> {
	const accountId = options.accountId?.();
	return listResult(
		ctx,
		"deployments",
		async (apiKey) => {
			const instances = await fetchQdiv0Deployments({ apiKey, fetch: options.fetchImpl, accountId });
			return {
				text: formatDeploymentsSummary(instances),
				structured: deploymentsStructured(instances),
			};
		},
		options.readStoredCredential ?? readQdiv0StoredCredential,
	);
}

/** The text `/qdiv0:gpus` notifies for `args`, shared with the `qdiv0_gpus` tool. */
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

	// The cache owns the ten-minute lifetime; the filters only see its catalog.
	const gpuCache = options.gpuCache ?? qdiv0GpuCache;
	const accountId = options.accountId?.();
	return listResult(
		ctx,
		"GPUs",
		async (apiKey) => {
			const catalog = await gpuCache.load({
				apiKey,
				baseUrl: QDIV0_BASE_URL,
				accountId,
				refresh: parsed.refresh,
				download: () => fetchQdiv0Gpus({ apiKey, fetch: options.fetchImpl, accountId }),
			});
			const summaryOptions: GpusSummaryOptions = {
				tier: parsed.tier,
				minVram: parsed.minVram,
				limit: parsed.limit,
				age: catalog.age,
			};
			return {
				text: formatGpusSummary(catalog.gpus, summaryOptions),
				structured: gpusStructured(catalog.gpus, summaryOptions),
			};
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
