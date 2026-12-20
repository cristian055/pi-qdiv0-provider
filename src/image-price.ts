import { billingLaneLabel, classifyServingEndpoint, type BillingLane } from "./media-catalog.ts";
import { readServingEndpoints, type ServingEndpointRecord } from "./model-alias.ts";

export type ImagePriceOperation = "generation" | "editing";

interface PriceTier {
	maxPixels: number;
	price: number;
}

function endpointName(endpoint: ServingEndpointRecord): string | undefined {
	return typeof endpoint.name === "string" && endpoint.name.trim().length > 0
		? endpoint.name.trim()
		: undefined;
}

/** The requested output area in pixels from a WIDTHxHEIGHT size or explicit width and height. */
export function imageOutputArea(params: { size?: string; width?: number; height?: number }): number | undefined {
	if (params.size) {
		const match = /^(\d+)x(\d+)$/i.exec(params.size.trim());
		if (match) {
			const area = Number(match[1]) * Number(match[2]);
			if (Number.isFinite(area) && area > 0) return area;
		}
	}
	if (params.width !== undefined && params.height !== undefined) {
		const area = params.width * params.height;
		if (Number.isFinite(area) && area > 0) return area;
	}
	return undefined;
}

function parseTiers(raw: unknown, operation: ImagePriceOperation): PriceTier[] {
	if (!Array.isArray(raw)) return [];
	const field = operation === "generation" ? "generation_per_image" : "editing_per_image";
	const tiers: PriceTier[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Record<string, unknown>;
		const maxPixels = record.max_pixels;
		const price = record[field];
		if (typeof maxPixels !== "number" || !Number.isFinite(maxPixels) || maxPixels <= 0) continue;
		if (typeof price !== "number" || !Number.isFinite(price) || price < 0) continue;
		tiers.push({ maxPixels, price });
	}
	return tiers.sort((left, right) => left.maxPixels - right.maxPixels);
}

/** First tier whose max_pixels covers the area; an area equal to a boundary uses that tier. */
export function matchImagePriceTier(tiers: Array<{ maxPixels: number; price: number }>, area: number | undefined): PriceTier | undefined {
	if (area === undefined || !Number.isFinite(area) || area <= 0) return undefined;
	return [...tiers].sort((left, right) => left.maxPixels - right.maxPixels).find((tier) => area <= tier.maxPixels);
}

/** Euro text with at least two decimals and up to six, avoiding floating-point noise. */
export function formatEuro(value: number): string {
	const trimmed = value.toFixed(6).replace(/0+$/, "");
	const decimals = (trimmed.split(".")[1] ?? "").length;
	const digits = Math.min(6, Math.max(2, decimals));
	return `€${value.toFixed(digits)}`;
}

function laneText(lane: BillingLane | undefined): string {
	if (!lane) return "not reported";
	return `${billingLaneLabel(lane)} [${lane}]`;
}

export interface ImagePriceReportParams {
	model: string;
	operation: ImagePriceOperation;
	area?: number;
	count: number;
	endpoints?: ServingEndpointRecord[];
	apiKey: string;
	accountId?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}

/**
 * Reports the resolved serving name, billing lane and, only when the serving catalog lists
 * public_image_price_tiers_eur for that endpoint, the matching per-image price and total.
 * A missing catalog, endpoint, tier or size never fails the call: it says no price is reported.
 */
export async function imagePriceReportLines(params: ImagePriceReportParams): Promise<string[]> {
	let endpoints = params.endpoints;
	if (!endpoints) {
		const catalog = await readServingEndpoints({
			apiKey: params.apiKey,
			accountId: params.accountId,
			fetchImpl: params.fetchImpl,
			signal: params.signal,
			timeoutMs: 10_000,
		});
		endpoints = catalog.ok ? catalog.endpoints : undefined;
	}

	const endpoint = endpoints?.find((entry) => endpointName(entry) === params.model);
	const classification = classifyServingEndpoint(endpoint ?? { name: params.model });
	const lines = [`Serving model: ${params.model} · billing lane: ${laneText(classification.billingLane)}.`];

	const tiers = parseTiers(endpoint?.public_image_price_tiers_eur, params.operation);
	if (!endpoint || tiers.length === 0) {
		lines.push("Price estimate from the serving catalog: no price is reported for this endpoint.");
		return lines;
	}
	if (params.area === undefined || params.area <= 0) {
		lines.push(
			"Price estimate from the serving catalog: no price is reported because no output size was requested.",
		);
		return lines;
	}
	const tier = matchImagePriceTier(tiers, params.area);
	if (!tier) {
		lines.push(
			`Price estimate from the serving catalog: no price is reported for ${params.operation} at ${params.area} pixels because no catalog tier covers that area.`,
		);
		return lines;
	}
	const total = tier.price * params.count;
	const images = params.count === 1 ? "image" : "images";
	lines.push(
		`Price estimate from the serving catalog: ${formatEuro(tier.price)} per image (${params.operation}, tier up to ${tier.maxPixels} px); total for ${params.count} ${images}: ${formatEuro(total)}.`,
	);
	return lines;
}
