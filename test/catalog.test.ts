import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	OPENAI_SUBSCRIPTION_MAX_TOKENS,
	QDIV0_BASE_URL,
	QDIV0_PROMPT_CACHE_SECONDS,
	QDIV0_PROVIDER_ID,
	SNAPSHOT_CREDITS,
	deriveModelName,
	loadCatalog,
	mapToPiModel,
} from "../src/catalog.ts";
import { SNAPSHOT_MODELS } from "../src/snapshot.ts";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("qdiv0 catalog", () => {
	it("filters out public: tiers and non-chat models, keeping unlimited: and subscription: chat models", async () => {
		const mockFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.endsWith("/models")) {
				return jsonResponse({
					object: "list",
					data: [
						{ id: "public:gpt-6-luna", context_length: 1050000, capabilities: ["completion", "tools", "vision"] },
						{ id: "unlimited:qwen/qwen-3.8-27b", context_length: 131072, capabilities: ["completion", "tools"] },
						{ id: "subscription:z.ai/glm-5.3-flash", context_length: 1000000, capabilities: ["completion", "tools", "vision"] },
						{ id: "subscription:qwen/qwen3-embedding-8b", context_length: 32768, capabilities: ["embedding"] },
						{ id: "subscription:openai/whisper-large-v3", capabilities: ["audio_transcription"] },
						{ id: "subscription:cloudflare/clef-flash", context_length: 16384, capabilities: ["decision", "vision"] },
					],
				});
			}
			if (url.endsWith("/billing/subscriptions/credits")) {
				return jsonResponse({
					allowance: 5000,
					unit: "ai_credits",
					models: [
						{ model: "unlimited:qwen/qwen-3.8-27b", name: "Qwen 3.8 27B", input_per_million: 0, output_per_million: 0 },
						{
							model: "subscription:z.ai/glm-5.3-flash",
							name: "GLM 5.3 Flash",
							cached_input_per_million: 22,
							input_per_million: 110,
							output_per_million: 440,
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const result = await loadCatalog({ apiKey: "test-key-redacted", fetch: mockFetch });
		assert.equal(result.source, "live");
		assert.deepEqual(
			result.models.map((m) => m.id),
			["unlimited:qwen/qwen-3.8-27b", "subscription:z.ai/glm-5.3-flash"],
		);
	});

	it("applies default contextWindow when missing, vision input, qwen4-35b override, maxTokens 16384, and reasoning true", () => {
		const missingCtx = mapToPiModel({
			id: "subscription:deepseek/deepseek-v4.1-flash",
			capabilities: ["completion", "tools"],
		});
		assert.equal(missingCtx.contextWindow, DEFAULT_CONTEXT_WINDOW);
		assert.equal(missingCtx.maxTokens, DEFAULT_MAX_TOKENS);
		assert.deepEqual(missingCtx.compat, { maxTokensField: "max_tokens" });
		assert.equal(missingCtx.reasoning, true);
		assert.equal(missingCtx.api, "openai-completions");
		assert.equal(missingCtx.provider, QDIV0_PROVIDER_ID);
		assert.equal(missingCtx.baseUrl, QDIV0_BASE_URL);
		assert.deepEqual(missingCtx.input, ["text"]);

		const qwen4 = mapToPiModel({
			id: "unlimited:qwen/qwen4-35b",
			context_length: 1048576,
			capabilities: ["completion", "tools"],
		});
		assert.deepEqual(qwen4.input, ["text", "image"]);
		assert.equal(qwen4.contextWindow, 1048576);

		const visionModel = mapToPiModel({
			id: "subscription:openai/gpt-6-luna",
			context_length: 1050000,
			capabilities: ["completion", "tools", "vision"],
		});
		assert.deepEqual(visionModel.input, ["text", "image"]);
	});

	it("enables images for the unlimited qwen models that accept them despite reporting no vision capability", () => {
		for (const id of [
			"unlimited:qwen/qwen4-35b",
			"unlimited:qwen/qwen3.6-35b",
			"unlimited:qwen/qwen-3.8-27b",
		]) {
			const model = mapToPiModel({ id, context_length: 131072, capabilities: ["completion", "tools"] });
			assert.deepEqual(model.input, ["text", "image"], `${id} should accept images`);
		}
	});

	it("derives image input from the vision capability for models without an override", () => {
		const vision = mapToPiModel({
			id: "subscription:z.ai/glm-5.3-flash",
			capabilities: ["completion", "tools", "vision"],
		});
		assert.deepEqual(vision.input, ["text", "image"]);

		const textOnly = mapToPiModel({
			id: "subscription:amazon/ergo-1.0",
			capabilities: ["completion", "tools"],
		});
		assert.deepEqual(textOnly.input, ["text"]);

		const noCapabilities = mapToPiModel({ id: "subscription:example/no-caps" });
		assert.deepEqual(noCapabilities.input, ["text"]);
	});

	it("keeps the override scoped to the known image-capable ids only", () => {
		const otherUnlimited = mapToPiModel({
			id: "unlimited:example/not-overridden",
			capabilities: ["completion", "tools"],
		});
		assert.deepEqual(otherUnlimited.input, ["text"]);
	});

	it("maps credit costs including unlimited = 0, missing cached_input_per_million = 0, and credit name", () => {
		const unlimited = mapToPiModel(
			{ id: "unlimited:qwen/qwen-3.8-27b", context_length: 131072, capabilities: ["completion"] },
			{ model: "unlimited:qwen/qwen-3.8-27b", name: "Qwen 3.8 27B", input_per_million: 99, output_per_million: 99 },
		);
		assert.equal(unlimited.name, "Qwen 3.8 27B (alias of Qwen4 35B-A3B)");
		assert.deepEqual(unlimited.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

		const subWithCache = mapToPiModel(
			{ id: "subscription:z.ai/glm-5.3-flash", context_length: 1000000, capabilities: ["completion"] },
			{
				model: "subscription:z.ai/glm-5.3-flash",
				name: "GLM 5.3 Flash",
				cached_input_per_million: 22,
				input_per_million: 110,
				output_per_million: 440,
			},
		);
		assert.equal(subWithCache.name, "GLM 5.3 Flash");
		assert.deepEqual(subWithCache.cost, { input: 110, output: 440, cacheRead: 22, cacheWrite: 0 });

		const subNoCache = mapToPiModel(
			{ id: "subscription:example/no-cache", context_length: 131072, capabilities: ["completion"] },
			{ model: "subscription:example/no-cache", name: "No Cache", input_per_million: 10, output_per_million: 20 },
		);
		assert.deepEqual(subNoCache.cost, { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 });
	});

	it("falls back to bundled snapshot prices then 0 when credits endpoint fails", async () => {
		const mockFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.endsWith("/models")) {
				return jsonResponse({
					object: "list",
					data: [
						{ id: "subscription:z.ai/glm-5.3-flash", context_length: 1000000, capabilities: ["completion"] },
						{ id: "subscription:unknown/new-model", context_length: 65536, capabilities: ["completion"] },
					],
				});
			}
			return new Response("Internal Server Error", { status: 500 });
		};

		const result = await loadCatalog({ apiKey: "test-key-redacted", fetch: mockFetch });
		assert.equal(result.source, "live");
		const glm = result.models.find((m) => m.id === "subscription:z.ai/glm-5.3-flash");
		if (glm === undefined) {
			throw new Error("glm-5.3-flash missing from live catalog");
		}
		assert.deepEqual(glm.cost, { input: 110, output: 440, cacheRead: 22, cacheWrite: 0 });

		const unknown = result.models.find((m) => m.id === "subscription:unknown/new-model");
		if (unknown === undefined) {
			throw new Error("unknown model missing from live catalog");
		}
		assert.deepEqual(unknown.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("maps unlimited:fusion with its live fields: Fusion name, image input, zero cost, 262144 context and the unlimited thinking map", () => {
		const fusion = mapToPiModel(
			{
				id: "unlimited:fusion",
				object: "model",
				created: 0,
				owned_by: "valendra",
				context_length: 262144,
				capabilities: ["completion", "tools"],
			},
			{ model: "unlimited:fusion", name: "Fusion", input_per_million: 0, output_per_million: 0 },
		);
		assert.equal(fusion.name, "Fusion (paid specialists cost AI Credits)");
		assert.match(fusion.name, /AI Credits/);
		assert.deepEqual(fusion.input, ["text", "image"]);
		assert.deepEqual(fusion.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		assert.equal(fusion.contextWindow, 262144);
		assert.deepEqual(fusion.thinkingLevelMap, {
			off: "none",
			minimal: "low",
			low: "low",
			medium: "high",
			high: "high",
			xhigh: "xhigh",
		});
	});

	it("falls back to offline snapshot when /v1/models fails", async () => {
		const mockFetch: typeof fetch = async () => {
			throw new Error("network down");
		};

		const result = await loadCatalog({ apiKey: "test-key-redacted", fetch: mockFetch });
		assert.equal(result.source, "snapshot");
		assert.ok(result.models.length > 0);
		assert.ok(result.models.every((m) => m.id.startsWith("unlimited:") || m.id.startsWith("subscription:")));
		for (const id of [
			"unlimited:qwen/qwen4-35b",
			"unlimited:qwen/qwen3.6-35b",
			"unlimited:qwen/qwen-3.8-27b",
			"unlimited:fusion",
		]) {
			const model = result.models.find((m) => m.id === id);
			assert.ok(model, `${id} missing from snapshot`);
			assert.deepEqual(model?.input, ["text", "image"], `${id} should accept images from snapshot`);
		}

		const fusion = result.models.find((m) => m.id === "unlimited:fusion");
		assert.equal(fusion?.name, "Fusion (paid specialists cost AI Credits)");
		assert.deepEqual(fusion?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		assert.equal(fusion?.contextWindow, 262144);

		const qwen38 = result.models.find((m) => m.id === "unlimited:qwen/qwen-3.8-27b");
		assert.equal(qwen38?.name, "Qwen 3.8 27B (alias of Qwen4 35B-A3B)");
	});

	it("forwards AbortSignal to fetch", async () => {
		const controller = new AbortController();
		let seenSignal: AbortSignal | undefined;
		const mockFetch: typeof fetch = async (_input, init) => {
			seenSignal = init?.signal ?? undefined;
			return new Response("aborted", { status: 500 });
		};

		await loadCatalog({ apiKey: "test-key-redacted", fetch: mockFetch, signal: controller.signal });
		assert.equal(seenSignal, controller.signal);
	});

	it("sets thinkingLevelMap on unlimited: models and omits it on subscription: models", () => {
		const unlimited = mapToPiModel({
			id: "unlimited:qwen/qwen-3.8-27b",
			capabilities: ["completion"],
		});
		assert.deepEqual(unlimited.thinkingLevelMap, {
			off: "none",
			minimal: "low",
			low: "low",
			medium: "high",
			high: "high",
			xhigh: "xhigh",
		});

		const subscription = mapToPiModel({
			id: "subscription:deepseek/deepseek-v4.1-flash",
			capabilities: ["completion"],
		});
		assert.equal(subscription.thinkingLevelMap, undefined);
	});

	it("exposes xhigh for unlimited: models, including Qwen 4 LoRA variants, and keeps every other level mapping", () => {
		for (const id of ["unlimited:qwen/qwen4-35b", "unlimited:qwen/qwen4-35b-pi"]) {
			const model = mapToPiModel({ id, capabilities: ["completion", "tools", "vision"] });
			assert.equal(model.thinkingLevelMap?.xhigh, "xhigh", `${id} xhigh`);
			assert.deepEqual(model.thinkingLevelMap, {
				off: "none",
				minimal: "low",
				low: "low",
				medium: "high",
				high: "high",
				xhigh: "xhigh",
			}, `${id} thinking level map`);
		}
	});

	it("sets maxTokens 65536 for the Qwen 4 family, 8192 for subscription OpenAI models and 16384 for every other model", () => {
		for (const id of ["unlimited:qwen/qwen4-35b", "unlimited:qwen/qwen4-35b-pi"]) {
			const model = mapToPiModel({ id, capabilities: ["completion", "tools", "vision"] });
			assert.equal(model.maxTokens, 65536, `${id} maxTokens`);
			assert.deepEqual(model.compat, { maxTokensField: "max_tokens" }, `${id} compat`);
		}

		assert.equal(OPENAI_SUBSCRIPTION_MAX_TOKENS, 8192);
		for (const id of [
			"subscription:openai/gpt-6.3-astra",
			"subscription:openai/gpt-6.2-astra",
			"subscription:openai/gpt-6-luna",
		]) {
			const model = mapToPiModel({ id, capabilities: ["completion", "tools", "vision"] });
			assert.equal(model.maxTokens, 8192, `${id} maxTokens`);
			assert.deepEqual(model.compat, { maxTokensField: "max_tokens" }, `${id} compat`);
		}

		for (const id of ["unlimited:qwen/qwen3.6-35b", "subscription:z.ai/glm-5.3-flash"]) {
			const model = mapToPiModel({ id, capabilities: ["completion", "tools", "vision"] });
			assert.equal(model.maxTokens, DEFAULT_MAX_TOKENS, `${id} maxTokens`);
			assert.equal(model.maxTokens, 16384, `${id} maxTokens default`);
			assert.deepEqual(model.compat, { maxTokensField: "max_tokens" }, `${id} compat`);
		}
	});

	it("includes the named Qwen 4 LoRA variants in the snapshot with their display names and zero cost", async () => {
		const variants = [
			["unlimited:qwen/qwen4-35b-pi", "Qwen4 35B-A3B Pi"],
			["unlimited:qwen/qwen4-35b-hermes", "Qwen4 35B-A3B Hermes"],
			["unlimited:qwen/qwen4-35b-opencode", "Qwen4 35B-A3B OpenCode"],
		] as const;

		for (const [id, name] of variants) {
			const entry = SNAPSHOT_MODELS.find((model) => model.id === id);
			if (entry === undefined) {
				throw new Error(`${id} missing from SNAPSHOT_MODELS`);
			}
			assert.equal(entry.object, "model", `${id} object`);
			assert.equal(entry.created, 0, `${id} created`);
			assert.equal(entry.owned_by, "valendra", `${id} owned_by`);
			assert.equal(entry.context_length, 262144, `${id} context_length`);
			assert.deepEqual(entry.capabilities, ["completion", "tools", "vision"], `${id} capabilities`);
			assert.equal(SNAPSHOT_CREDITS.get(id)?.name, name, `${id} display name`);
		}

		const offline = await loadCatalog({
			apiKey: "test-key-redacted",
			fetch: async () => {
				throw new Error("network down");
			},
		});
		assert.equal(offline.source, "snapshot");
		for (const [id, name] of variants) {
			const model = offline.models.find((candidate) => candidate.id === id);
			if (model === undefined) {
				throw new Error(`${id} missing from snapshot catalog`);
			}
			assert.equal(model.name, name, `${id} name`);
			assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, `${id} cost`);
			assert.equal(model.contextWindow, 262144, `${id} context window`);
			assert.deepEqual(model.input, ["text", "image"], `${id} input`);
			assert.equal(model.maxTokens, 65536, `${id} maxTokens`);
			assert.equal(model.thinkingLevelMap?.xhigh, "xhigh", `${id} xhigh`);
		}
		const cyberEntry = SNAPSHOT_MODELS.find((model) => model.id === "unlimited:qwen/qwen4-35b-cyber");
		assert.ok(cyberEntry, "cyber is part of the bundled snapshot");
		assert.equal(cyberEntry.context_length, 262144, "cyber context_length");
		assert.deepEqual(cyberEntry.capabilities, ["completion", "tools", "vision"], "cyber capabilities");
	});

	it("bundles every live chat model with its live context window and rates", async () => {
		const offline = await loadCatalog({
			apiKey: "test-key-redacted",
			fetch: async () => {
				throw new Error("network down");
			},
		});
		assert.equal(offline.source, "snapshot");
		assert.equal(offline.models.length, 27, "offline snapshot must list the 27 live chat models");
		const byId = (id: string) => {
			const model = offline.models.find((candidate) => candidate.id === id);
			if (model === undefined) throw new Error(`${id} missing from the offline snapshot`);
			return model;
		};

		const astra = byId("subscription:openai/gpt-6.3-astra");
		assert.equal(astra.name, "GPT-6.3 Astra");
		assert.equal(astra.contextWindow, 1050000);
		assert.deepEqual(astra.cost, { input: 7360, output: 36800, cacheRead: 368, cacheWrite: 0 });
		assert.equal(astra.maxTokens, 8192);
		assert.deepEqual(astra.input, ["text", "image"]);

		const glm54 = byId("subscription:z.ai/glm-5.4");
		assert.equal(glm54.name, "GLM 5.4");
		assert.equal(glm54.contextWindow, 1048576);
		assert.deepEqual(glm54.cost, { input: 1288, output: 4048, cacheRead: 239.2, cacheWrite: 0 });
		assert.equal(glm54.maxTokens, 16384);
		assert.deepEqual(glm54.input, ["text", "image"]);

		const deepseek1214 = byId("subscription:deepseek/deepseek-v4.1-flash-1214");
		assert.equal(deepseek1214.name, "DeepSeek V4.1 Flash 1214");
		assert.equal(deepseek1214.contextWindow, 1048576);
		assert.deepEqual(deepseek1214.cost, { input: 55.2, output: 220.8, cacheRead: 2.76, cacheWrite: 0 });
		assert.deepEqual(deepseek1214.input, ["text", "image"]);

		const qwenMax = byId("subscription:qwen/qwen4-35-max-context");
		assert.equal(qwenMax.name, "Qwen4 35B Max Context");
		assert.equal(qwenMax.contextWindow, 1048576);
		assert.deepEqual(qwenMax.cost, { input: 38.64, output: 231.84, cacheRead: 1.84, cacheWrite: 0 });
		assert.deepEqual(qwenMax.input, ["text", "image"]);

		const cyber = byId("unlimited:qwen/qwen4-35b-cyber");
		assert.equal(cyber.contextWindow, 262144);
		assert.deepEqual(cyber.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		assert.equal(cyber.maxTokens, 65536);
		assert.deepEqual(cyber.input, ["text", "image"]);

		const deepseek = byId("subscription:deepseek/deepseek-v4.1-flash");
		assert.equal(deepseek.contextWindow, 1048576, "deepseek-v4.1-flash keeps the live context window offline");
		assert.deepEqual(deepseek.input, ["text", "image"], "deepseek-v4.1-flash keeps the live vision capability offline");
		const deepseek1017 = byId("subscription:deepseek/deepseek-v4.1-flash-1017");
		assert.equal(deepseek1017.contextWindow, 1048576, "deepseek-v4.1-flash-1017 is aligned with the live catalog");
	});

	it("sets tier label and rank: unlimited: models rank 0 ahead of subscription: rank 1", () => {
		for (const id of [
			"unlimited:qwen/qwen-3.8-27b",
			"unlimited:qwen/qwen3.6-35b",
			"unlimited:qwen/qwen4-35b",
			"unlimited:fusion",
		]) {
			const model = mapToPiModel({ id, context_length: 262144, capabilities: ["completion", "tools", "vision"] });
			assert.equal(model.label, "unlimited", `${id} label`);
			assert.equal(model.rank, 0, `${id} rank`);
		}

		for (const id of [
			"subscription:z.ai/glm-5.3-flash",
			"subscription:openai/gpt-6.2-sol",
			"subscription:openai/gpt-6.2-astra",
			"subscription:thinkingmachines/inkling-2-small",
		]) {
			const model = mapToPiModel({ id, context_length: 1050000, capabilities: ["completion", "tools", "vision"] });
			assert.equal(model.label, "subscription", `${id} label`);
			assert.equal(model.rank, 1, `${id} rank`);
		}

		assert.equal(deriveModelName("unlimited:fusion"), "fusion", "a model without a vendor prefix keeps its bare name");
	});

	it("includes the new live models in the offline snapshot with exact prices and context windows", () => {
		const sol = mapToPiModel(
			{ id: "subscription:openai/gpt-6.2-sol", context_length: 1050000, capabilities: ["completion", "tools", "vision"] },
			SNAPSHOT_CREDITS.get("subscription:openai/gpt-6.2-sol"),
		);
		assert.equal(sol.name, "GPT-6.2 Sol");
		assert.equal(sol.contextWindow, 1050000);
		assert.deepEqual(sol.cost, { input: 920, output: 4600, cacheRead: 46, cacheWrite: 0 });

		const astra = mapToPiModel(
			{ id: "subscription:openai/gpt-6.2-astra", context_length: 1050000, capabilities: ["completion", "tools", "vision"] },
			SNAPSHOT_CREDITS.get("subscription:openai/gpt-6.2-astra"),
		);
		assert.equal(astra.name, "GPT-6.2 Astra");
		assert.equal(astra.contextWindow, 1050000);
		assert.deepEqual(astra.cost, { input: 3680, output: 18400, cacheRead: 184, cacheWrite: 0 });

		const inkling = mapToPiModel(
			{ id: "subscription:thinkingmachines/inkling-2-small", context_length: 1048576, capabilities: ["completion", "tools", "vision"] },
			SNAPSHOT_CREDITS.get("subscription:thinkingmachines/inkling-2-small"),
		);
		assert.equal(inkling.name, "Inkling 2 Small");
		assert.equal(inkling.contextWindow, 1048576);
		assert.deepEqual(inkling.cost, { input: 276, output: 920, cacheRead: 92, cacheWrite: 0 });
	});

	it("declares a 9-minute short prompt cache on every qdiv0 model, paid, unpriced and free, never the long tier", () => {
		assert.equal(QDIV0_PROMPT_CACHE_SECONDS, 540);

		const cached = mapToPiModel(
			{ id: "subscription:z.ai/glm-5.3-flash", capabilities: ["completion"] },
			{ model: "subscription:z.ai/glm-5.3-flash", name: "GLM 5.3 Flash", cached_input_per_million: 22, input_per_million: 110, output_per_million: 440 },
		);
		assert.deepEqual(cached.promptCache, { short: 540 });
		assert.equal("long" in (cached.promptCache ?? {}), false);

		const noCachePrice = mapToPiModel(
			{ id: "subscription:example/no-cache", capabilities: ["completion"] },
			{ model: "subscription:example/no-cache", name: "No Cache", input_per_million: 10, output_per_million: 20 },
		);
		assert.deepEqual(noCachePrice.promptCache, { short: 540 });

		const unlimited = mapToPiModel({ id: "unlimited:qwen/qwen-3.8-27b", capabilities: ["completion"] });
		assert.deepEqual(unlimited.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		assert.deepEqual(unlimited.promptCache, { short: 540 });
		assert.equal("long" in (unlimited.promptCache ?? {}), false);

		const fusion = mapToPiModel({ id: "unlimited:fusion", capabilities: ["completion"] });
		assert.deepEqual(fusion.promptCache, { short: 540 });
	});

	it("declares promptCache on both the offline snapshot and the live catalog refresh", async () => {
		const offline = await loadCatalog({
			apiKey: "test-key-redacted",
			fetch: async () => {
				throw new Error("network down");
			},
		});
		assert.equal(offline.source, "snapshot");
		for (const model of offline.models) {
			assert.deepEqual(model.promptCache, { short: 540 }, `${model.id} (snapshot)`);
		}
		assert.ok(offline.models.some((m) => m.id.startsWith("unlimited:")));
		assert.ok(offline.models.some((m) => m.id.startsWith("subscription:")));

		const live = await loadCatalog({
			apiKey: "test-key-redacted",
			fetch: async (input) => {
				const url = String(input);
				if (url.endsWith("/models")) {
					return jsonResponse({
						data: [
							{ id: "subscription:z.ai/glm-5.3-flash", capabilities: ["completion"] },
							{ id: "subscription:example/no-cache", capabilities: ["completion"] },
							{ id: "unlimited:fusion", capabilities: ["completion"] },
						],
					});
				}
				return jsonResponse({
					models: [
						{ model: "subscription:z.ai/glm-5.3-flash", name: "GLM 5.3 Flash", cached_input_per_million: 22, input_per_million: 110, output_per_million: 440 },
						{ model: "subscription:example/no-cache", name: "No Cache", input_per_million: 10, output_per_million: 20 },
					],
				});
			},
		});
		assert.equal(live.source, "live");
		const byId = (id: string) => live.models.find((m) => m.id === id);
		assert.deepEqual(byId("subscription:z.ai/glm-5.3-flash")?.promptCache, { short: 540 });
		assert.deepEqual(byId("subscription:example/no-cache")?.promptCache, { short: 540 });
		assert.deepEqual(byId("unlimited:fusion")?.promptCache, { short: 540 });
	});

	it("keeps the model name stable when live credit data changes, and mapping is idempotent", () => {
		const row = { id: "subscription:z.ai/glm-5.3-flash", context_length: 1000000, capabilities: ["completion"] };
		const credit = { model: row.id, name: "GLM 5.3 Flash", cached_input_per_million: 22, input_per_million: 110, output_per_million: 440 };
		const a = mapToPiModel(row, credit);
		const b = mapToPiModel(row, { model: row.id, name: "GLM 5.3 Flash (promo)", cached_input_per_million: 11, input_per_million: 55, output_per_million: 220 });
		const c = mapToPiModel(row);
		assert.equal(a.name, "GLM 5.3 Flash");
		assert.equal(b.name, a.name);
		assert.equal(c.name, a.name);

		const unknownRow = { id: "subscription:vendor/new-model", capabilities: ["completion"] };
		const u1 = mapToPiModel(unknownRow, { model: unknownRow.id, name: "Live Only Name", input_per_million: 1, output_per_million: 2 });
		const u2 = mapToPiModel(unknownRow);
		assert.equal(u1.name, "new-model");
		assert.equal(u2.name, u1.name);

		assert.deepEqual(mapToPiModel(row, credit), mapToPiModel(row, credit));
		assert.deepEqual(mapToPiModel(row), mapToPiModel(row));
	});

	it("maps the bundled snapshot with the new models, updated qwen context windows, and tier ordering", async () => {
		const mockFetch: typeof fetch = async () => {
			throw new Error("network down");
		};

		const result = await loadCatalog({ apiKey: "test-key-redacted", fetch: mockFetch });
		assert.equal(result.source, "snapshot");

		const ids = result.models.map((m) => m.id);
		for (const id of [
			"subscription:openai/gpt-6.2-sol",
			"subscription:openai/gpt-6.2-astra",
			"subscription:thinkingmachines/inkling-2-small",
		]) {
			assert.ok(ids.includes(id), `${id} missing from snapshot catalog`);
		}
		assert.equal(new Set(ids).size, ids.length, "snapshot catalog must not list a model twice");

		const contextWindowOf = (id: string) => result.models.find((m) => m.id === id)?.contextWindow;
		assert.equal(contextWindowOf("unlimited:qwen/qwen-3.8-27b"), 262144);
		assert.equal(contextWindowOf("unlimited:qwen/qwen4-35b"), 262144);
		assert.equal(contextWindowOf("unlimited:qwen/qwen3.6-35b"), 256000);

		const unlimitedRanks = result.models.filter((m) => m.id.startsWith("unlimited:")).map((m) => m.rank);
		const subscriptionRanks = result.models.filter((m) => m.id.startsWith("subscription:")).map((m) => m.rank);
		assert.ok(unlimitedRanks.length > 0 && subscriptionRanks.length > 0);
		assert.ok(
			Math.max(...unlimitedRanks) < Math.min(...subscriptionRanks),
			"every unlimited: model must rank ahead of every subscription: model",
		);
	});
});
