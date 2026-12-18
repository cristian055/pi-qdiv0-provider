import { qdiv0Request } from "./http.ts";

export type EndpointKind = "chat" | "embedding" | "image" | "video" | "audio" | "other";

export type MediaKind = "image" | "video" | "speech" | "transcription";

export type BillingLane = "euro_balance" | "ai_credits" | "free";

export interface EndpointClassification {
	kind: EndpointKind;
	mediaKind?: MediaKind;
	billingLane?: BillingLane;
	command?: string;
	tool?: string;
}

type JsonObject = Record<string, unknown>;

const BILLING_ENDPOINT_TYPES = new Set(["public_model", "subscription", "unlimited"]);

const EXPLICIT_KINDS: Record<string, { kind: EndpointKind; mediaKind?: MediaKind }> = {
	chat: { kind: "chat" },
	llm: { kind: "chat" },
	completion: { kind: "chat" },
	"text-generation": { kind: "chat" },
	conversation: { kind: "chat" },
	embedding: { kind: "embedding" },
	embeddings: { kind: "embedding" },
	embed: { kind: "embedding" },
	image: { kind: "image", mediaKind: "image" },
	images: { kind: "image", mediaKind: "image" },
	"image-generation": { kind: "image", mediaKind: "image" },
	image_generation: { kind: "image", mediaKind: "image" },
	"text-to-image": { kind: "image", mediaKind: "image" },
	video: { kind: "video", mediaKind: "video" },
	videos: { kind: "video", mediaKind: "video" },
	"video-generation": { kind: "video", mediaKind: "video" },
	video_generation: { kind: "video", mediaKind: "video" },
	"text-to-video": { kind: "video", mediaKind: "video" },
	audio: { kind: "audio", mediaKind: "speech" },
	"audio-generation": { kind: "audio", mediaKind: "speech" },
	audio_generation: { kind: "audio", mediaKind: "speech" },
	speech: { kind: "audio", mediaKind: "speech" },
	tts: { kind: "audio", mediaKind: "speech" },
	transcription: { kind: "audio", mediaKind: "transcription" },
	"audio-transcription": { kind: "audio", mediaKind: "transcription" },
	audio_transcription: { kind: "audio", mediaKind: "transcription" },
	stt: { kind: "audio", mediaKind: "transcription" },
	decision: { kind: "other" },
	decisions: { kind: "other" },
};

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim().toLowerCase() : undefined;
}

function explicitKind(endpoint: JsonObject): { kind: EndpointKind; mediaKind?: MediaKind } | undefined {
	const candidates = [endpoint.workload_kind, endpoint.endpoint_type, endpoint.type, endpoint.task];
	for (const raw of candidates) {
		const token = asString(raw);
		if (!token || BILLING_ENDPOINT_TYPES.has(token)) continue;
		const mapped = EXPLICIT_KINDS[token];
		if (mapped) return mapped;
	}
	const capabilities = endpoint.capabilities ?? endpoint.capability;
	if (Array.isArray(capabilities)) {
		for (const entry of capabilities) {
			const token = asString(entry);
			if (!token) continue;
			const mapped = EXPLICIT_KINDS[token];
			if (mapped) return mapped;
		}
	} else {
		const token = asString(capabilities);
		if (token) {
			const mapped = EXPLICIT_KINDS[token];
			if (mapped) return mapped;
		}
	}
	return undefined;
}

function identityText(endpoint: JsonObject): string {
	const parts: string[] = [];
	for (const field of ["name", "display_name"]) {
		const value = asString(endpoint[field]);
		if (value) parts.push(value);
	}
	if (Array.isArray(endpoint.model_ids)) {
		for (const id of endpoint.model_ids) {
			const value = asString(id);
			if (value) parts.push(value);
		}
	}
	return parts.join(" ");
}

function kindFromFamily(text: string): { kind: EndpointKind; mediaKind?: MediaKind } | undefined {
	if (/whisper|transcri|\bstt\b|speech[-_ ]?to[-_ ]?text/.test(text)) {
		return { kind: "audio", mediaKind: "transcription" };
	}
	if (/duende|\btts\b|speech|audio[-_ ]?generation|\bvoice\b/.test(text)) {
		return { kind: "audio", mediaKind: "speech" };
	}
	if (/video|h3[-_]?lite|h3[-_]?release/.test(text)) {
		return { kind: "video", mediaKind: "video" };
	}
	if (
		/(?:^|[^a-z0-9])(?:h3[-_]?image|qwen[-_ ]?image|ming[-_ ]?image|gpt[-_ ]?image|flux|stable[-_ ]?diffusion|sdxl|dall[-_ ]?e|seedream|imagen|midjourney)(?:$|[^a-z0-9])/.test(
			text,
		)
	) {
		return { kind: "image", mediaKind: "image" };
	}
	if (/embed/.test(text)) return { kind: "embedding" };
	return undefined;
}

function billingLaneOf(endpoint: JsonObject): BillingLane | undefined {
	const endpointType = asString(endpoint.endpoint_type);
	const name = asString(endpoint.name) ?? "";
	if (endpointType === "public_model" || name.startsWith("public:")) return "euro_balance";
	if (endpointType === "subscription" || name.startsWith("subscription:")) return "ai_credits";
	if (endpointType === "unlimited" || name.startsWith("unlimited:")) return "free";
	return undefined;
}

function mediaTarget(mediaKind: MediaKind): { command: string; tool: string } {
	if (mediaKind === "image") return { command: "/qdiv0:image", tool: "qdiv0_image" };
	if (mediaKind === "video") return { command: "/qdiv0:video", tool: "qdiv0_video" };
	if (mediaKind === "speech") return { command: "/qdiv0:speech", tool: "qdiv0_speech" };
	return { command: "/qdiv0:transcribe", tool: "qdiv0_transcribe" };
}

/** Classifies one serving endpoint from API type fields first, then served model name/family. */
export function classifyServingEndpoint(endpoint: JsonObject): EndpointClassification {
	const resolved = explicitKind(endpoint) ?? kindFromFamily(identityText(endpoint)) ?? { kind: "other" };
	if (!resolved.mediaKind) return { kind: resolved.kind };
	const target = mediaTarget(resolved.mediaKind);
	const classification: EndpointClassification = {
		kind: resolved.kind,
		mediaKind: resolved.mediaKind,
		command: target.command,
		tool: target.tool,
	};
	const lane = billingLaneOf(endpoint);
	if (lane) classification.billingLane = lane;
	return classification;
}

/** True when the serving name already carries a billing prefix such as `public:` or `subscription:`. */
export function nameStatesBillingLane(name: unknown): boolean {
	return typeof name === "string" && /^(public|subscription|unlimited):/.test(name);
}

export function billingLaneLabel(lane: BillingLane): string {
	if (lane === "euro_balance") return "euro balance";
	if (lane === "ai_credits") return "AI credits";
	return "free (0 AI credits)";
}

export interface MediaBillingHintParams {
	model: string;
	message: string | undefined;
	mediaKind: MediaKind;
	apiKey: string;
	accountId?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
}

function normalizeModelFamily(value: string): string {
	const bare = value.toLowerCase().replace(/^(public|subscription|unlimited):/, "");
	const segments = bare.split("/");
	return segments[segments.length - 1] ?? bare;
}

function endpointFamilies(endpoint: JsonObject): string[] {
	const values: string[] = [];
	if (typeof endpoint.name === "string") values.push(endpoint.name);
	if (Array.isArray(endpoint.model_ids)) {
		for (const id of endpoint.model_ids) {
			if (typeof id === "string") values.push(id);
		}
	}
	return values.map(normalizeModelFamily);
}

export function flattenServingPayload(payload: unknown): JsonObject[] {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
	const endpoints: JsonObject[] = [];
	for (const value of Object.values(payload as JsonObject)) {
		if (!Array.isArray(value)) continue;
		for (const endpoint of value) {
			if (endpoint && typeof endpoint === "object") endpoints.push(endpoint as JsonObject);
		}
	}
	return endpoints;
}

/**
 * Explains a balance or credits failure and names the complementary billing-lane endpoint the
 * serving catalog reports for the same model, when there is one. Best-effort: a catalog lookup
 * failure still returns the generic balance and credits pointer.
 */
export async function mediaBillingHint(params: MediaBillingHintParams): Promise<string | undefined> {
	const message = params.message ?? "";
	if (!/balance|billing|insufficient\s+(?:ai\s+)?credits?|payment required|\b402\b/i.test(message)) return undefined;

	let endpoints: JsonObject[] | undefined;
	try {
		const payload = await qdiv0Request({
			apiKey: params.apiKey,
			method: "GET",
			path: "/serving-endpoints",
			accountId: params.accountId,
			fetch: params.fetchImpl,
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			noun: "serving endpoints",
		});
		endpoints = flattenServingPayload(payload);
	} catch {
		endpoints = undefined;
	}

	const lowerModel = params.model.toLowerCase();
	let failedLane: BillingLane | undefined = lowerModel.startsWith("subscription:")
		? "ai_credits"
		: lowerModel.startsWith("public:")
			? "euro_balance"
			: undefined;
	const family = normalizeModelFamily(params.model);

	let candidateName: string | undefined;
	let candidateLane: BillingLane | undefined;
	if (endpoints) {
		const self = endpoints.find((endpoint) => typeof endpoint.name === "string" && endpoint.name === params.model);
		if (self) failedLane = failedLane ?? classifyServingEndpoint(self).billingLane;
		const matches = endpoints.filter(
			(endpoint) =>
				classifyServingEndpoint(endpoint).mediaKind === params.mediaKind &&
				endpointFamilies(endpoint).includes(family),
		);
		const preferred: BillingLane = failedLane === "ai_credits" ? "euro_balance" : "ai_credits";
		const secondary: BillingLane = failedLane === "ai_credits" ? "ai_credits" : "euro_balance";
		for (const lane of [preferred, secondary]) {
			const match = matches.find(
				(endpoint) =>
					classifyServingEndpoint(endpoint).billingLane === lane && typeof endpoint.name === "string",
			);
			if (match) {
				candidateName = match.name as string;
				candidateLane = lane;
				break;
			}
		}
	}

	if (candidateName && candidateLane === "ai_credits") {
		if (failedLane === "euro_balance") {
			return `Hint: ${params.model} is billed against the euro balance; use ${candidateName}, the subscription variant of the same model, which is billed against AI credits.`;
		}
		return `Hint: ${params.model} failed for balance or credits; use ${candidateName}, which is billed against AI credits.`;
	}
	if (candidateName && candidateLane === "euro_balance") {
		if (failedLane === "ai_credits") {
			return `Hint: ${params.model} is billed against AI credits; use ${candidateName}, the public variant of the same model, which is billed against your euro balance.`;
		}
		return `Hint: ${params.model} failed for balance or credits; use ${candidateName}, which is billed against your euro balance.`;
	}
	return "Hint: check your euro balance with /qdiv0:balance and your AI credits with /qdiv0:credits.";
}
