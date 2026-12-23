import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	QDIV0_BASE_URL,
	QDIV0_PROVIDER_ID,
	SNAPSHOT_CREDITS,
	creditMap,
	isAllowedTier,
} from "./catalog.ts";
import {
	errorText,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import {
	applyModelFilter,
	qdiv0AgentDir,
	readModelFilterConfig,
	type Qdiv0ModelFilterConfig,
} from "./model-filter.ts";
import {
	QDIV0_API_KEY_ENV,
	readQdiv0StoredCredential,
	selectQdiv0ApiKey,
	type ApiKeyCredential,
	type StoredCredentialReader,
} from "./provider.ts";

const MODELS_PATH = "/models";
const CREDITS_PATH = "/billing/subscriptions/credits";
const SERVING_PATH = "/serving-endpoints";
const MAX_PRICE_JSON_CHARS = 40000;
const TRUNCATED_SUFFIX = "…(truncated)";

/** Unit of the chat model price rows in the default `/qdiv0:models` view. */
export const CHAT_PRICE_UNIT = "AI credits per 1M tokens" as const;
/** Unit of the `public:` pay-per-use section. */
export const PUBLIC_PRICE_UNIT = "EUR per 1M tokens" as const;
/** Unit of the included `unlimited:` lane. */
export const FREE_UNIT = "free (included)" as const;
/** Unit of a `subscription:` model the provider currently prices at 0. */
const INCLUDED_UNIT = "included in the plan" as const;
/** Marker for a chat model the user's model filter keeps out of `/model`. */
export const HIDDEN_IN_MODEL_MARKER = "hidden in /model" as const;

/** Text shown when no key can be resolved for the chat price view. */
export const MISSING_PRICE_KEY_MESSAGE =
	"No qdiv0 API key configured. Run `/login qdiv0` and add your account tk_ key (the one chat uses), or set QDIV0_API_KEY.";

export type PriceLane = "unlimited" | "subscription" | "public";
export type PriceSource = "live" | "saved" | "unavailable";

export interface PriceRow {
	id: string;
	name: string;
	lane: PriceLane;
	unit: string;
	input: number | null;
	cachedInput: number | null;
	output: number | null;
	hiddenInModelPicker: boolean;
}

export interface PriceSectionData {
	rows: PriceRow[];
	source: PriceSource;
	fetchedAt: string | null;
}

export interface ChatPriceData extends PriceSectionData {
	publicSection?: PriceSectionData;
}

export interface ChatPricesOptions {
	fetchImpl?: typeof fetch;
	readStoredCredential?: StoredCredentialReader;
	accountId?: () => string | undefined;
	/** Fixture or override payload for Pi's models-store.json offline fallback. */
	modelsStore?: unknown;
	/** Injectable clock for the live fetchedAt timestamp. */
	now?: () => number;
}

export interface ChatPricesArgs {
	json: boolean;
	limit?: number;
	query: string;
	includePublic: boolean;
}

export interface PriceResultText {
	text: string;
	level: "info" | "warning" | "error";
	structured?: Record<string, unknown>;
}

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as JsonObject)
		: undefined;
}

function numberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveOrNull(value: unknown): number | null {
	// Pi stores 0 for an unpublished subscription rate, so a saved 0 is unknown here.
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function entryId(entry: JsonObject): string | undefined {
	return stringOrUndefined(entry.id) ?? stringOrUndefined(entry.repo_id);
}

function entryCapabilities(entry: JsonObject): string[] {
	return Array.isArray(entry.capabilities)
		? entry.capabilities.filter((item): item is string => typeof item === "string")
		: [];
}

function isHiddenInModelPicker(id: string, filter: Qdiv0ModelFilterConfig): boolean {
	return applyModelFilter([{ id }], filter).length === 0;
}

function isPublicChatEntry(entry: JsonObject): boolean {
	const id = entryId(entry);
	return id !== undefined && id.startsWith("public:") && entryCapabilities(entry).includes("completion");
}

function isTierChatEntry(entry: JsonObject): boolean {
	const id = entryId(entry);
	return id !== undefined && isAllowedTier(id) && entryCapabilities(entry).includes("completion");
}

function modelEntries(payload: unknown): JsonObject[] {
	const record = asRecord(payload);
	const list = Array.isArray(record?.data)
		? record.data
		: Array.isArray(record?.models)
			? record.models
			: undefined;
	if (!Array.isArray(list)) {
		throw new Error("qdiv0 chat prices request returned an invalid models payload");
	}
	return list.map(asRecord).filter((entry): entry is JsonObject => entry !== undefined);
}

interface CreditEntry {
	name?: string;
	input: number | null;
	cachedInput: number | null;
	output: number | null;
}

function parseCredits(payload: unknown): Map<string, CreditEntry> {
	const record = asRecord(payload);
	if (!record || !Array.isArray(record.models)) {
		throw new Error("qdiv0 chat prices request returned an invalid credits payload");
	}
	const credits = new Map<string, CreditEntry>();
	for (const [model, entry] of creditMap(record.models)) {
		credits.set(model, {
			name: stringOrUndefined(entry.name),
			input: numberOrNull(entry.input_per_million),
			cachedInput: numberOrNull(entry.cached_input_per_million),
			output: numberOrNull(entry.output_per_million),
		});
	}
	return credits;
}

function liveChatRows(
	entries: readonly JsonObject[],
	credits: ReadonlyMap<string, CreditEntry>,
	filter: Qdiv0ModelFilterConfig,
): PriceRow[] {
	const rows: PriceRow[] = [];
	for (const entry of entries) {
		if (!isTierChatEntry(entry)) continue;
		const id = entryId(entry);
		if (!id) continue;
		const credit = credits.get(id);
		const name = credit?.name ?? id;
		const hiddenInModelPicker = isHiddenInModelPicker(id, filter);
		if (id.startsWith("unlimited:")) {
			rows.push({
				id,
				name,
				lane: "unlimited",
				unit: FREE_UNIT,
				input: 0,
				cachedInput: 0,
				output: 0,
				hiddenInModelPicker,
			});
			continue;
		}
		rows.push({
			id,
			name,
			lane: "subscription",
			unit: credit?.input === 0 && credit.output === 0 ? INCLUDED_UNIT : CHAT_PRICE_UNIT,
			input: credit?.input ?? null,
			cachedInput: credit?.cachedInput ?? null,
			output: credit?.output ?? null,
			hiddenInModelPicker,
		});
	}
	return sortRows(rows);
}

function servingEndpoints(payload: unknown): JsonObject[] | undefined {
	const record = asRecord(payload);
	if (!record) return undefined;
	const endpoints: JsonObject[] = [];
	for (const value of Object.values(record)) {
		if (!Array.isArray(value)) continue;
		for (const item of value) {
			const endpoint = asRecord(item);
			if (endpoint) endpoints.push(endpoint);
		}
	}
	return endpoints;
}

function livePublicRows(
	entries: readonly JsonObject[],
	endpoints: readonly JsonObject[],
	filter: Qdiv0ModelFilterConfig,
): PriceRow[] {
	const endpointByName = new Map<string, JsonObject>();
	for (const endpoint of endpoints) {
		const name = stringOrUndefined(endpoint.name);
		if (name) endpointByName.set(name, endpoint);
	}
	const rows: PriceRow[] = [];
	for (const entry of entries) {
		if (!isPublicChatEntry(entry)) continue;
		const id = entryId(entry);
		if (!id) continue;
		const endpoint = endpointByName.get(id);
		const name = stringOrUndefined(endpoint?.display_name) ?? id;
		rows.push({
			id,
			name,
			lane: "public",
			unit: PUBLIC_PRICE_UNIT,
			input: numberOrNull(endpoint?.public_input_per_million_eur),
			cachedInput: null,
			output: numberOrNull(endpoint?.public_output_per_million_eur),
			hiddenInModelPicker: isHiddenInModelPicker(id, filter),
		});
	}
	return sortRows(rows);
}

interface SavedCatalog {
	rows: PriceRow[];
	checkedAt: string | null;
}

type StorePayload = JsonObject | JsonObject[];

function readModelsStore(options: ChatPricesOptions): StorePayload | undefined {
	if (options.modelsStore !== undefined) {
		return (Array.isArray(options.modelsStore) || asRecord(options.modelsStore) !== undefined
			? options.modelsStore
			: undefined) as StorePayload | undefined;
	}
	const raw = readFileSync(join(qdiv0AgentDir(), "models-store.json"), "utf8");
	const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
	if (Array.isArray(parsed)) return parsed.map((item) => asRecord(item) ?? {});
	return asRecord(parsed);
}

function parseSavedCatalog(data: StorePayload | undefined, filter: Qdiv0ModelFilterConfig): SavedCatalog {
	const root = Array.isArray(data) ? undefined : asRecord(data);
	const provider = asRecord(root?.[QDIV0_PROVIDER_ID]);
	const container = provider ?? root;
	const models = Array.isArray(data) ? data : container?.models;
	const checked = container?.checkedAt ?? root?.checkedAt;
	const checkedAt =
		typeof checked === "number" && Number.isFinite(checked)
			? new Date(checked).toISOString()
			: null;
	if (!Array.isArray(models)) return { rows: [], checkedAt };
	const rows: PriceRow[] = [];
	for (const raw of models) {
		const entry = asRecord(raw);
		if (!entry) continue;
		const id = stringOrUndefined(entry.id);
		if (!id || !isAllowedTier(id)) continue;
		const name = stringOrUndefined(entry.name) ?? id;
		const hiddenInModelPicker = isHiddenInModelPicker(id, filter);
		if (id.startsWith("unlimited:")) {
			rows.push({
				id,
				name,
				lane: "unlimited",
				unit: FREE_UNIT,
				input: 0,
				cachedInput: 0,
				output: 0,
				hiddenInModelPicker,
			});
			continue;
		}
		const cost = asRecord(entry.cost) ?? {};
		// A model with a bundled rate only saves 0 and 0 when the provider priced it so.
		const included = cost.input === 0 && cost.output === 0 && SNAPSHOT_CREDITS.has(id);
		const rate = included ? numberOrNull : positiveOrNull;
		rows.push({
			id,
			name,
			lane: "subscription",
			unit: included ? INCLUDED_UNIT : CHAT_PRICE_UNIT,
			input: rate(cost.input),
			cachedInput: rate(cost.cacheRead),
			output: rate(cost.output),
			hiddenInModelPicker,
		});
	}
	return { rows: sortRows(rows), checkedAt };
}

function laneRank(lane: PriceLane): number {
	if (lane === "unlimited") return 0;
	if (lane === "subscription") return 1;
	return 2;
}

function compareNullable(left: number | null, right: number | null): number {
	const leftRank = left === null ? Number.POSITIVE_INFINITY : left;
	const rightRank = right === null ? Number.POSITIVE_INFINITY : right;
	return leftRank - rightRank;
}

/** Cheapest first: free included models, then priced rows by input, unknown prices last. */
function sortRows(rows: PriceRow[]): PriceRow[] {
	return [...rows].sort((left, right) => {
		const laneDiff = laneRank(left.lane) - laneRank(right.lane);
		if (laneDiff !== 0) return laneDiff;
		const inputDiff = compareNullable(left.input, right.input);
		if (inputDiff !== 0) return inputDiff;
		const outputDiff = compareNullable(left.output, right.output);
		if (outputDiff !== 0) return outputDiff;
		return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
	});
}

async function resolveChatKey(
	ctx: Qdiv0KeyContext,
	options: ChatPricesOptions,
): Promise<string | undefined> {
	const read = options.readStoredCredential ?? readQdiv0StoredCredential;
	let stored: ApiKeyCredential | undefined;
	try {
		stored = await read();
	} catch {
		stored = undefined;
	}
	const selected = selectQdiv0ApiKey({
		credential: stored,
		envKey: process.env[QDIV0_API_KEY_ENV],
	});
	if (selected) return selected.apiKey;
	try {
		const registryKey = await ctx.modelRegistry.getApiKeyForProvider(QDIV0_PROVIDER_ID);
		if (registryKey) return registryKey;
	} catch {
		// Fall through to the personal key resolution.
	}
	return resolveQdiv0UserKey(ctx, read);
}

async function requestJson(
	path: string,
	noun: string,
	apiKey: string,
	options: ChatPricesOptions,
): Promise<unknown> {
	return qdiv0Request({
		apiKey,
		method: "GET",
		path,
		baseUrl: QDIV0_BASE_URL,
		fetch: options.fetchImpl,
		noun,
		accountId: options.accountId?.(),
	});
}

async function loadPublicSection(
	entries: readonly JsonObject[],
	ctx: Qdiv0KeyContext,
	options: ChatPricesOptions,
	filter: Qdiv0ModelFilterConfig,
	fetchedAt: string,
): Promise<PriceSectionData> {
	const read = options.readStoredCredential ?? readQdiv0StoredCredential;
	let endpoints: JsonObject[] | undefined;
	try {
		const key = await resolveQdiv0UserKey(ctx, read);
		if (key) {
			const payload = await requestJson(SERVING_PATH, "serving endpoints", key, options);
			endpoints = servingEndpoints(payload);
		}
	} catch {
		endpoints = undefined;
	}
	const rows = livePublicRows(entries, endpoints ?? [], filter);
	return { rows, source: endpoints ? "live" : "unavailable", fetchedAt: endpoints ? fetchedAt : null };
}

async function loadChatPriceData(
	ctx: Qdiv0KeyContext,
	options: ChatPricesOptions,
	includePublic: boolean,
): Promise<{ ok: true; data: ChatPriceData } | { ok: false; message: string }> {
	const apiKey = await resolveChatKey(ctx, options);
	if (!apiKey) return { ok: false, message: MISSING_PRICE_KEY_MESSAGE };
	const filter = readModelFilterConfig().config;
	const clock = options.now ?? (() => Date.now());
	let liveError: unknown;
	try {
		const modelsPayload = await requestJson(MODELS_PATH, "chat prices", apiKey, options);
		const creditsPayload = await requestJson(CREDITS_PATH, "chat prices", apiKey, options);
		const entries = modelEntries(modelsPayload);
		const credits = parseCredits(creditsPayload);
		const rows = liveChatRows(entries, credits, filter);
		const fetchedAt = new Date(clock()).toISOString();
		const data: ChatPriceData = { rows, source: "live", fetchedAt };
		if (includePublic) {
			data.publicSection = await loadPublicSection(entries, ctx, options, filter, fetchedAt);
		}
		return { ok: true, data };
	} catch (error) {
		liveError = error;
	}
	try {
		const saved = parseSavedCatalog(readModelsStore(options), filter);
		if (saved.rows.length > 0) {
			const data: ChatPriceData = {
				rows: saved.rows,
				source: "saved",
				fetchedAt: saved.checkedAt,
			};
			if (includePublic) {
				data.publicSection = {
					rows: [],
					source: "unavailable",
					fetchedAt: null,
				};
			}
			return { ok: true, data };
		}
	} catch {
		// No readable saved catalog: report the live failure below.
	}
	return {
		ok: false,
		message: `Could not fetch qdiv0 chat model prices: ${errorText(liveError)}`,
	};
}

function queryTokensOf(query: string): string[] {
	return query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter((token) => token.length > 0);
}

function filterRows(rows: readonly PriceRow[], tokens: readonly string[]): PriceRow[] {
	if (tokens.length === 0) return [...rows];
	return rows.filter((row) => {
		const haystack = `${row.name} ${row.id}`.toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	});
}

function formatAmount(value: number | null): string {
	return value === null ? "unknown" : String(value);
}

function formatSource(section: { source: PriceSource; fetchedAt: string | null }): string {
	if (section.source === "live") return "source: live";
	if (section.source === "saved") {
		return section.fetchedAt
			? `source: saved catalog fetched ${section.fetchedAt}`
			: "source: saved catalog fetched at an unknown time";
	}
	return "source: unavailable";
}

function pluralModels(count: number): string {
	return `${count} ${count === 1 ? "model" : "models"}`;
}

function countLabel(total: number, shown: number, query: string): string {
	const scope = query.length > 0 ? ` matching "${query}"` : "";
	if (shown === total) return `${pluralModels(total)}${scope}`;
	return `showing ${shown} of ${pluralModels(total)}${scope}`;
}

function chatHeader(
	total: number,
	shown: number,
	query: string,
	section: PriceSectionData,
): string {
	return `qdiv0 chat model prices: ${countLabel(total, shown, query)} · unit: ${CHAT_PRICE_UNIT} · ${formatSource(section)}`;
}

function publicHeader(
	total: number,
	shown: number,
	query: string,
	section: PriceSectionData,
): string {
	return `qdiv0 public models (euro balance, pay-per-use): ${countLabel(total, shown, query)} · unit: ${PUBLIC_PRICE_UNIT} · ${formatSource(section)}`;
}

function formatChatRow(row: PriceRow): string {
	const parts = [row.name, row.id];
	if (row.unit === INCLUDED_UNIT) {
		parts.push(INCLUDED_UNIT, row.lane);
	} else if (row.lane === "unlimited") {
		parts.push(FREE_UNIT, "unlimited");
	} else {
		parts.push(
			`in ${formatAmount(row.input)}`,
			`cached ${formatAmount(row.cachedInput)}`,
			`out ${formatAmount(row.output)}`,
			row.lane,
			row.unit,
		);
	}
	if (row.hiddenInModelPicker) parts.push(HIDDEN_IN_MODEL_MARKER);
	return parts.join(" · ");
}

function formatPublicRow(row: PriceRow): string {
	const parts = [
		row.name,
		row.id,
		`in ${formatAmount(row.input)}`,
		`out ${formatAmount(row.output)}`,
		row.lane,
		row.unit,
	];
	if (row.hiddenInModelPicker) parts.push(HIDDEN_IN_MODEL_MARKER);
	return parts.join(" · ");
}

function priceJson(payload: unknown): string {
	const json = JSON.stringify(payload, null, 2) ?? "null";
	return json.length > MAX_PRICE_JSON_CHARS
		? `${json.slice(0, MAX_PRICE_JSON_CHARS)}${TRUNCATED_SUFFIX}`
		: json;
}

/** The text `/qdiv0:models` notifies for its default price view and the shared `qdiv0_models` tool. */
export async function qdiv0ChatPricesResult(
	args: ChatPricesArgs,
	ctx: Qdiv0KeyContext,
	options: ChatPricesOptions = {},
): Promise<PriceResultText> {
	const loaded = await loadChatPriceData(ctx, options, args.includePublic);
	if (!loaded.ok) {
		return {
			text: loaded.message,
			level: loaded.message === MISSING_PRICE_KEY_MESSAGE ? "warning" : "error",
		};
	}
	const { data } = loaded;
	const query = args.query.trim();
	const tokens = queryTokensOf(query);
	const matched = filterRows(data.rows, tokens);
	const shown = args.limit === undefined ? matched : matched.slice(0, args.limit);
	const publicMatched = data.publicSection ? filterRows(data.publicSection.rows, tokens) : undefined;
	const publicShown =
		publicMatched === undefined
			? undefined
			: args.limit === undefined
				? publicMatched
				: publicMatched.slice(0, args.limit);

	const structuredRows = (rows: readonly PriceRow[]) =>
		rows.map((row) => ({
			id: row.id,
			name: row.name,
			lane: row.lane,
			unit: row.unit,
			input: row.input,
			cachedInput: row.cachedInput,
			output: row.output,
			hiddenInModelPicker: row.hiddenInModelPicker,
		}));
	const structured: Record<string, unknown> = {
		source: data.source,
		unit: CHAT_PRICE_UNIT,
		fetchedAt: data.fetchedAt,
		total: matched.length,
		truncated: shown.length < matched.length,
		...(query.length > 0 ? { query } : {}),
		models: structuredRows(shown),
	};
	if (data.publicSection && publicShown) {
		const publicTotal = publicMatched?.length ?? publicShown.length;
		structured.public = {
			source: data.publicSection.source,
			unit: PUBLIC_PRICE_UNIT,
			fetchedAt: data.publicSection.fetchedAt,
			total: publicTotal,
			truncated: publicShown.length < publicTotal,
			models: structuredRows(publicShown),
		};
	}
	if (args.json) {
		const payload: JsonObject = {
			unit: CHAT_PRICE_UNIT,
			source: data.source,
			fetchedAt: data.fetchedAt,
			total: matched.length,
			models: shown,
		};
		if (query.length > 0) payload.query = query;
		if (data.publicSection && publicMatched && publicShown) {
			payload.public = {
				unit: PUBLIC_PRICE_UNIT,
				source: data.publicSection.source,
				fetchedAt: data.publicSection.fetchedAt,
				total: publicMatched.length,
				models: publicShown,
			};
		}
		return { text: priceJson(payload), level: "info", structured };
	}

	const lines = [chatHeader(matched.length, shown.length, query, data)];
	for (const row of shown) lines.push(formatChatRow(row));
	if (data.publicSection && publicMatched && publicShown) {
		lines.push(publicHeader(publicMatched.length, publicShown.length, query, data.publicSection));
		for (const row of publicShown) lines.push(formatPublicRow(row));
	}
	return { text: lines.join("\n"), level: "info", structured };
}
