/**
 * Milestone 1 bridge to `@gtrabanco/pi-provider-core`.
 *
 * This module only declares qdiv0's identity to the core: it activates the
 * qdiv0 profile and installs the bundled snapshot through the core's catalog
 * seam. Nothing in the live request path imports it yet.
 *
 * Every profile value below is a qdiv0 fact with its source. Values qdiv0 has
 * not measured carry an explicit `UNMEASURED_` sentinel instead of a NaN value;
 * see `odd/core-integration-findings.md` for the pending signals.
 */

import {
	activateProfile,
	setCatalogAccess,
	setCatalogAdapter,
	setCatalogMeta,
	type CatalogAdapter,
	type CoreProfile,
	type GeneratedModelEntry,
} from "@gtrabanco/pi-provider-core";
import {
	QDIV0_BASE_URL,
	QDIV0_PROVIDER_ID,
	isAllowedTier,
	isChatModel,
	mapToPiModel,
} from "./catalog.ts";
import { SNAPSHOT_CREDITS, SNAPSHOT_MODELS } from "./snapshot.ts";

/** Log prefix the plugin already writes in `src/index.ts`. */
export const QDIV0_CORE_LOG_TAG = "[pi-qdiv0-provider]";

/**
 * Persisted-settings file the core would own. It is not qdiv0.json, which
 * holds the model filter and autoReset settings with a different schema, and
 * it is not written until T3 routes a core toggle through it.
 */
export const QDIV0_CORE_SETTINGS_FILE = "qdiv0-provider.json";

/** Sidecar prefix for qdiv0 evidence files; the plugin writes none today. */
export const QDIV0_CORE_SIDECAR_PREFIX = "qdiv0";

/**
 * Sentinels standing in for gateway signals qdiv0 has not measured yet.
 * They must never match a real qdiv0 message (an empty string would match
 * every message, and NaN's measured values would classify qdiv0 failures as
 * NaN's). Replace each sentinel only with a measured qdiv0 value.
 */
export const QDIV0_UNMEASURED_GENERIC_BAD_REQUEST = "__qdiv0_unmeasured_generic_bad_request__";
export const QDIV0_UNMEASURED_TRUNCATION_MARKER = "__qdiv0_unmeasured_truncation_marker__";

/**
 * qdiv0 profile for `activateProfile`.
 *
 * Measured facts:
 * - `id`: the provider id registered in pi (`QDIV0_PROVIDER_ID`, src/catalog.ts).
 * - `name`: the display name registered with the fallback provider (src/index.ts).
 * - `envPrefix`: every qdiv0 environment variable starts with `QDIV0_`.
 * - `logTag`: the plugin's existing log prefix (src/index.ts).
 * - `defaultBaseUrl`: the documented API base (src/catalog.ts).
 * - `packageName`: this package's name (package.json).
 *
 * Unmeasured: `genericBadRequest`, `coldCacheCeilingTokens` (0 = unset; the
 * core has no unmeasured sentinel for the number) and `truncationMarker`.
 */
export const QDIV0_CORE_PROFILE: CoreProfile = {
	id: QDIV0_PROVIDER_ID,
	name: QDIV0_PROVIDER_ID,
	envPrefix: "QDIV0",
	sidecarPrefix: QDIV0_CORE_SIDECAR_PREFIX,
	logTag: QDIV0_CORE_LOG_TAG,
	settingsFile: QDIV0_CORE_SETTINGS_FILE,
	defaultBaseUrl: QDIV0_BASE_URL,
	packageName: "pi-qdiv0-provider",
	signals: {
		genericBadRequest: QDIV0_UNMEASURED_GENERIC_BAD_REQUEST,
		coldCacheCeilingTokens: 0,
		truncationMarker: QDIV0_UNMEASURED_TRUNCATION_MARKER,
	},
};

/**
 * Map qdiv0's bundled snapshot to the core's generated-entry shape.
 * Only the rows this provider registers as models are kept, and every value
 * comes from the same `mapToPiModel` used for live registration.
 */
export function toCoreGeneratedModels(): GeneratedModelEntry[] {
	const entries: GeneratedModelEntry[] = [];
	for (const entry of SNAPSHOT_MODELS) {
		if (!isAllowedTier(entry.id) || !isChatModel(entry)) continue;
		const model = mapToPiModel(entry, undefined, SNAPSHOT_CREDITS.get(entry.id));
		entries.push({
			id: model.id,
			name: model.name,
			reasoning: model.reasoning,
			input: model.input,
			cost: model.cost,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
			compat: model.compat as GeneratedModelEntry["compat"],
			promptCache: model.promptCache,
		});
	}
	return entries;
}

/**
 * qdiv0 answers every core catalog question from today's provider behavior:
 * no `dedicated/<uuid>` ids, no `-responses` twins, tools accepted on
 * `/v1/chat/completions` for every chat model, and no non-chat row in the
 * bundled mechanics: non-chat rows are classified separately by
 * `src/media-catalog.ts` and never enter `SNAPSHOT_MODELS`.
 */
export const qdiv0CatalogAdapter: CatalogAdapter = {
	isDedicatedModelId: () => false,
	responsesTwinBaseId: () => undefined,
	chatCompletionsToolPolicyFor: () => "keep",
	nonChatModelIds: () => [],
};

/**
 * Install the qdiv0 profile and catalog into the core.
 * The core keeps catalog access and the catalog adapter in two registries, so
 * both are installed with the same adapter.
 */
export function installQdiv0CoreBridge(): { profile: CoreProfile; models: GeneratedModelEntry[] } {
	activateProfile(QDIV0_CORE_PROFILE);
	const models = toCoreGeneratedModels();
	setCatalogAdapter(qdiv0CatalogAdapter);
	setCatalogAccess({
		...qdiv0CatalogAdapter,
		generatedModels: models,
	});
	setCatalogMeta({
		source: "bundled SNAPSHOT_MODELS (src/snapshot.ts)",
		fetchedAt: "unknown",
		modelCount: models.length,
	});
	return { profile: QDIV0_CORE_PROFILE, models };
}
