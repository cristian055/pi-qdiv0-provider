import { errorText, Qdiv0HttpError, qdiv0Request } from "./http.ts";
import { classifyServingEndpoint, flattenServingPayload, type MediaKind } from "./media-catalog.ts";

export interface ResolveMediaModelAliasParams {
	model: string;
	mediaKind: MediaKind;
	apiKey: string;
	accountId?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export type ServingEndpointRecord = Record<string, unknown>;

export type AliasResolution =
	| { ok: true; model: string; resolved: boolean; endpoints?: ServingEndpointRecord[] }
	| { ok: false; error: string; status?: number };

export interface ReadServingEndpointsParams {
	apiKey: string;
	accountId?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export type ServingEndpointsResult =
	| { ok: true; endpoints: ServingEndpointRecord[] }
	| { ok: false; error: string; status?: number };

const SERVING_PATH = "/serving-endpoints";
const CATALOG_TIMEOUT_MS = 10_000;

type EndpointRecord = ServingEndpointRecord;

function endpointName(endpoint: EndpointRecord): string | undefined {
	return typeof endpoint.name === "string" && endpoint.name.trim().length > 0 ? endpoint.name.trim() : undefined;
}

function endpointIdentityValues(endpoint: EndpointRecord): string[] {
	const values: string[] = [];
	const name = endpointName(endpoint);
	if (name) values.push(name.toLowerCase());
	if (Array.isArray(endpoint.model_ids)) {
		for (const id of endpoint.model_ids) {
			if (typeof id === "string" && id.trim().length > 0) values.push(id.trim().toLowerCase());
		}
	}
	return values;
}

/** True when an endpoint name or model id ends with the alias at a path, prefix or hyphen boundary. */
function suffixMatches(values: string[], alias: string): boolean {
	for (const value of values) {
		if (value === alias) return true;
		if (!value.endsWith(alias)) continue;
		const boundary = value[value.length - alias.length - 1];
		if (boundary === "/" || boundary === ":" || boundary === "-" || boundary === "_") return true;
	}
	return false;
}

/** Preference order: subscription: (AI credits), unprefixed deployment, public:, then unlimited:. */
function laneRank(name: string): number {
	if (name.startsWith("subscription:")) return 1;
	if (!/^(public|subscription|unlimited):/.test(name)) return 2;
	if (name.startsWith("public:")) return 3;
	return 4;
}

/** Reads GET /v1/serving-endpoints and flattens its endpoint arrays. */
export async function readServingEndpoints(params: ReadServingEndpointsParams): Promise<ServingEndpointsResult> {
	try {
		const payload = await qdiv0Request({
			apiKey: params.apiKey,
			method: "GET",
			path: SERVING_PATH,
			accountId: params.accountId,
			fetch: params.fetchImpl,
			signal: params.signal,
			timeoutMs: params.timeoutMs ?? CATALOG_TIMEOUT_MS,
			noun: "serving endpoints",
		});
		return { ok: true, endpoints: flattenServingPayload(payload) as EndpointRecord[] };
	} catch (error) {
		return {
			ok: false,
			error: errorText(error),
			...(error instanceof Qdiv0HttpError ? { status: error.status } : {}),
		};
	}
}

function knownNames(endpoints: EndpointRecord[], mediaKind: MediaKind): string[] {
	const ofKind = endpoints
		.filter((endpoint) => classifyServingEndpoint(endpoint).mediaKind === mediaKind)
		.map(endpointName)
		.filter((name): name is string => name !== undefined);
	if (ofKind.length > 0) return ofKind;
	return endpoints.map(endpointName).filter((name): name is string => name !== undefined);
}

/**
 * Resolves a short media model alias through GET /v1/serving-endpoints.
 * A name containing `:` or an exact serving endpoint name is used as-is.
 */
export async function resolveMediaModelAlias(params: ResolveMediaModelAliasParams): Promise<AliasResolution> {
	const model = params.model.trim();
	if (model.includes(":")) return { ok: true, model, resolved: false };

	const catalog = await readServingEndpoints({
		apiKey: params.apiKey,
		accountId: params.accountId,
		fetchImpl: params.fetchImpl,
		signal: params.signal,
		timeoutMs: params.timeoutMs,
	});
	if (!catalog.ok) {
		return {
			ok: false,
			error: `Could not resolve model "${model}": could not read the serving endpoints (${catalog.error}).`,
			...(catalog.status !== undefined ? { status: catalog.status } : {}),
		};
	}
	const endpoints = catalog.endpoints;
	const exact = endpoints.find((endpoint) => endpointName(endpoint) === model);
	if (exact) return { ok: true, model, resolved: false, endpoints };

	const alias = model.toLowerCase();
	const suffixMatched = endpoints.filter((endpoint) => suffixMatches(endpointIdentityValues(endpoint), alias));
	const candidates = suffixMatched.filter(
		(endpoint) => classifyServingEndpoint(endpoint).mediaKind === params.mediaKind,
	);
	const names = candidates.map(endpointName).filter((name): name is string => name !== undefined);
	if (names.length === 0) {
		const known = knownNames(endpoints, params.mediaKind);
		const list =
			known.length > 0
				? ` Known ${params.mediaKind} serving endpoints: ${known.join(", ")}.`
				: ` The serving catalog listed no ${params.mediaKind} endpoints.`;
		return { ok: false, error: `No ${params.mediaKind} serving endpoint matches model "${model}".${list}` };
	}
	const ranked = [...candidates].sort((left, right) => laneRank(endpointName(left) ?? "") - laneRank(endpointName(right) ?? ""));
	const bestRank = laneRank(endpointName(ranked[0]!) ?? "");
	const top = ranked.filter((endpoint) => laneRank(endpointName(endpoint) ?? "") === bestRank);
	if (top.length > 1) {
		const competing = ranked
			.map(endpointName)
			.filter((name): name is string => name !== undefined);
		return {
			ok: false,
			error: `Model "${model}" matches several serving endpoints: ${competing.join(", ")}. Pass the full serving name.`,
		};
	}
	const chosen = endpointName(top[0]!);
	if (!chosen) {
		return { ok: false, error: `No ${params.mediaKind} serving endpoint matches model "${model}".` };
	}
	return { ok: true, model: chosen, resolved: true, endpoints };
}
