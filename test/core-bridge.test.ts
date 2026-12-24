import assert from "node:assert/strict";
import test from "node:test";
import {
	activeProfile,
	catalogMeta,
	catalogRegistry,
} from "@gtrabanco/pi-provider-core";
import {
	QDIV0_CORE_PROFILE,
	QDIV0_CORE_SETTINGS_FILE,
	QDIV0_UNMEASURED_GENERIC_BAD_REQUEST,
	QDIV0_UNMEASURED_TRUNCATION_MARKER,
	installQdiv0CoreBridge,
	toCoreGeneratedModels,
} from "../src/core-bridge.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import { SNAPSHOT_MODELS } from "../src/snapshot.ts";

test("qdiv0 core profile carries qdiv0 measured facts and no NaN signals", () => {
	assert.equal(QDIV0_CORE_PROFILE.id, QDIV0_PROVIDER_ID);
	assert.equal(QDIV0_CORE_PROFILE.name, "qdiv0");
	assert.equal(QDIV0_CORE_PROFILE.envPrefix, "QDIV0");
	assert.equal(QDIV0_CORE_PROFILE.defaultBaseUrl, QDIV0_BASE_URL);
	assert.equal(QDIV0_CORE_PROFILE.packageName, "pi-qdiv0-provider");
	assert.equal(QDIV0_CORE_PROFILE.logTag, "[pi-qdiv0-provider]");
	assert.equal(QDIV0_CORE_PROFILE.settingsFile, QDIV0_CORE_SETTINGS_FILE);
	assert.notEqual(QDIV0_CORE_PROFILE.settingsFile, "qdiv0.json");
	assert.notEqual(QDIV0_CORE_PROFILE.signals.genericBadRequest, "Invalid request. Check your request parameters.");
	assert.equal(QDIV0_CORE_PROFILE.signals.genericBadRequest, QDIV0_UNMEASURED_GENERIC_BAD_REQUEST);
	assert.notEqual(QDIV0_CORE_PROFILE.signals.truncationMarker, "nan_truncation");
	assert.equal(QDIV0_CORE_PROFILE.signals.truncationMarker, QDIV0_UNMEASURED_TRUNCATION_MARKER);
	assert.equal(QDIV0_CORE_PROFILE.signals.coldCacheCeilingTokens, 0);
});

test("qdiv0 catalog bridge maps every snapshot chat model to the core entry shape", () => {
	const models = toCoreGeneratedModels();
	assert.equal(models.length, SNAPSHOT_MODELS.length);
	const fusion = models.find((entry) => entry.id === "unlimited:fusion");
	assert.deepEqual(fusion?.input, ["text", "image"]);
	assert.equal(fusion?.reasoning, true);
	assert.equal(fusion?.contextWindow, 262144);
	assert.equal(fusion?.maxTokens, 16384);
	assert.equal(fusion?.cost.input, 0);
	assert.equal(fusion?.cost.output, 0);
	const gpt = models.find((entry) => entry.id === "subscription:openai/gpt-6.3-astra");
	assert.equal(gpt?.maxTokens, 8192);
	assert.equal(gpt?.contextWindow, 1050000);
	assert.ok((gpt?.cost.input ?? 0) >= 0);
	assert.equal(models.some((entry) => entry.id.startsWith("public:")), false);
});

test("installing the bridge activates the profile and the catalog seams", () => {
	const installed = installQdiv0CoreBridge();
	assert.equal(activeProfile().id, "qdiv0");
	assert.equal(catalogRegistry().generatedModels.length, installed.models.length);
	assert.equal(catalogMeta().modelCount, installed.models.length);
	assert.equal(catalogMeta().source, "bundled SNAPSHOT_MODELS (src/snapshot.ts)");
});
