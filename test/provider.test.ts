import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	createQdiv0Provider,
	getSnapshotModels,
	readQdiv0StoredCredential,
	readStoredCredentialFile,
	resolveQdiv0ApiKey,
	resolveOpenAICompletionsApiFrom,
	type CodingAgentLoader,
	type StoredCredentialReader,
} from "../src/provider.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import { MODEL_FILTER_FILE } from "../src/model-filter.ts";

const modelsFixture = {
	data: [
		{
			id: "unlimited:qwen/qwen-3.8-27b",
			context_length: 131072,
			capabilities: ["completion", "reasoning"],
		},
		{
			id: "subscription:deepseek/deepseek-v4.1-flash",
			context_length: 131072,
			capabilities: ["completion", "reasoning"],
		},
	],
};

const choicePrompt = (accountStatus: string, personalStatus: string) => ({
	type: "select",
	message: "Which qdiv0 key do you want to add?",
	options: [
		{
			id: "account",
			label: `Account key (tk_…) — models, chat and credits · ${accountStatus}`,
		},
		{ id: "personal", label: `Personal key (uk_…) — deployments and GPUs · ${personalStatus}` },
	],
});
const notSetChoicePrompt = choicePrompt("not set", "not set");

type PromptCapture = {
	type: string;
	message: string;
	readonly options?: ReadonlyArray<{ id: string; label: string }>;
};

/** Cancels right after the choice prompt so its labels can be inspected without storing a key. */
async function captureChoicePrompt(readStoredCredential: () => unknown): Promise<PromptCapture> {
	const provider = await createQdiv0Provider({
		resolveApi: async () => ({
			stream: () => ({}) as never,
			streamSimple: () => ({}) as never,
		}),
		readStoredCredential: readStoredCredential as unknown as StoredCredentialReader,
	});
	let captured: PromptCapture | undefined;
	await assert.rejects(
		() =>
			provider.auth.apiKey.login!({
				signal: new AbortController().signal,
				prompt: async (opts) => {
					captured = opts;
					throw new Error("Login cancelled");
				},
			}),
		/Login cancelled/,
	);
	if (!captured) throw new Error("the choice prompt should have been shown");
	return captured;
}

function optionLabels(prompt: PromptCapture): string[] {
	return (prompt.options ?? []).map((option) => option.label);
}

// Temp auth fixtures so the production reader is exercised without touching ~/.pi/agent/auth.json.
const tempAuthDirs: string[] = [];
function tempAuthDirWriting(raw: string): string {
	const dir = mkdtempSync(join(tmpdir(), "qdiv0-auth-"));
	tempAuthDirs.push(dir);
	writeFileSync(join(dir, "auth.json"), raw);
	return dir;
}
function tempAuthDirWith(authJson: unknown): string {
	return tempAuthDirWriting(JSON.stringify(authJson));
}
function tempAuthDirEmpty(): string {
	const dir = mkdtempSync(join(tmpdir(), "qdiv0-auth-"));
	tempAuthDirs.push(dir);
	return dir;
}
/** A module loader whose `getAgentDir` points at a temp dir (never the real agent dir). */
function loaderPointingAt(dir: string, read: () => unknown = () => undefined): CodingAgentLoader {
	return async () => ({
		readStoredCredential: read as (providerId: string) => unknown,
		getAgentDir: () => dir,
	});
}
const accountPrompt = {
	type: "secret",
	message: "Enter qdiv0 account API key (tk_…)",
};
const personalPrompt = {
	type: "secret",
	message: "Enter qdiv0 personal API key (uk_…)",
};

const creditsFixture = {
	allowance: 5000,
	unit: "ai_credits",
	models: [
		{
			model: "subscription:deepseek/deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			input_per_million: 0.5,
			output_per_million: 1.5,
		},
	],
};

function mockFetch(
	responses: Record<string, { status: number; body: unknown }>,
	calls: Array<{ url: string; init?: RequestInit }> = [],
): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		if (init?.signal?.aborted) {
			throw new DOMException("The operation was aborted.", "AbortError");
		}
		let url: string;
		if (typeof input === "string") {
			url = input;
		} else if (input instanceof URL) {
			url = input.toString();
		} else {
			url = input.url;
		}
		calls.push({ url, init });
		const match = Object.entries(responses).find(([path]) => url.endsWith(path));
		if (!match) {
			return new Response("Not Found", { status: 404 });
		}
		const [, { status, body }] = match;
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
}

function storedModel(id: string) {
	return { ...getSnapshotModels()[0]!, id };
}

describe("qdiv0 provider", () => {
	const originalApiKey = process.env[QDIV0_API_KEY_ENV];
	const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let filterAgentDir = "";

	function writeFilter(value: unknown): void {
		writeFileSync(join(filterAgentDir, MODEL_FILTER_FILE), JSON.stringify(value));
	}

	beforeEach(() => {
		delete process.env[QDIV0_API_KEY_ENV];
		delete process.env[QDIV0_USER_API_KEY_ENV];
		filterAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-provider-filter-"));
		process.env.PI_CODING_AGENT_DIR = filterAgentDir;
	});

	afterEach(() => {
		while (tempAuthDirs.length > 0) {
			const dir = tempAuthDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
		if (filterAgentDir) rmSync(filterAgentDir, { recursive: true, force: true });
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalApiKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
		else process.env[QDIV0_API_KEY_ENV] = originalApiKey;
		if (originalUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
		else process.env[QDIV0_USER_API_KEY_ENV] = originalUserKey;
	});

	it("provides bundled snapshot models synchronously without network", () => {
		const snapshot = getSnapshotModels();
		assert.ok(snapshot.length > 0, "snapshot models should be non-empty");
		for (const model of snapshot) {
			assert.equal(model.provider, QDIV0_PROVIDER_ID);
			assert.equal(model.api, "openai-completions");
			assert.equal(model.baseUrl, QDIV0_BASE_URL);
		}

		const fusion = snapshot.find((m) => m.id === "unlimited:fusion");
		if (!fusion) throw new Error("unlimited:fusion should be in the bundled snapshot");
		assert.equal(fusion.name, "Fusion (paid specialists cost AI Credits)");
		assert.deepEqual(fusion.input, ["text", "image"]);
		assert.equal(fusion.contextWindow, 262144);
	});

	it("carries Pi 1.10.0 tier label and rank on native and legacy registration models", async () => {
		const fakeApi = {
			stream: () => ({}) as never,
			streamSimple: () => ({}) as never,
		};

		// Native provider path
		const provider = await createQdiv0Provider({ resolveApi: async () => fakeApi });
		const nativeModels = provider.getModels();
		const nativeFind = (id: string) => {
			const hit = nativeModels.find((m) => m.id === id);
			if (!hit) throw new Error(`${id} missing from native provider models`);
			return hit;
		};
		const nativeUnlimited = nativeFind("unlimited:fusion");
		assert.equal(nativeUnlimited.label, "unlimited");
		assert.equal(nativeUnlimited.rank, 0);
		const nativeSubscription = nativeFind("subscription:openai/gpt-6.2-sol");
		assert.equal(nativeSubscription.label, "subscription");
		assert.equal(nativeSubscription.rank, 1);

		// Legacy ProviderConfig fallback path shares the same model metadata
		const registered: unknown[] = [];
		const origWarn = console.warn;
		console.warn = () => {};
		try {
			await qdiv0Extension({ registerProvider: (...args: unknown[]) => registered.push(args) } as never, {
				createProvider: async () => {
					throw new Error("pi-ai not available");
				},
			});
		} finally {
			console.warn = origWarn;
		}
		assert.equal(registered.length, 1);
		const [, legacyConfig] = registered[0] as [string, { models: { id: string; label: string; rank: number }[] }];
		const legacyFusion = legacyConfig.models.find((m) => m.id === "unlimited:fusion");
		if (!legacyFusion) throw new Error("unlimited:fusion missing from legacy config models");
		assert.equal(legacyFusion.label, "unlimited");
		assert.equal(legacyFusion.rank, 0);
	});

	it("resolves auth in order: stored credential first, then QDIV0_API_KEY via ctx.env, else undefined", async () => {
		const storedKey = "qdiv0-stored-secret-999";
		const envKey = "qdiv0-env-secret-888";

		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		const signal = new AbortController().signal;
		const makeCtx = (envValue?: string) => ({
			env: async (name: string) => (name === "QDIV0_API_KEY" ? envValue : undefined),
			fileExists: async () => false,
		});

		// Stored credential beats env
		const fromStored = await provider.auth.apiKey.resolve({
			ctx: makeCtx(envKey),
			credential: { type: "api_key", key: storedKey },
			signal,
		});
		assert.deepEqual(fromStored, { auth: { apiKey: storedKey }, source: "stored" });

		// Env used when no stored credential (or whitespace-only)
		const fromEnv = await provider.auth.apiKey.resolve({
			ctx: makeCtx(envKey),
			credential: { type: "api_key", key: "   " },
			signal,
		});
		assert.deepEqual(fromEnv, { auth: { apiKey: envKey }, source: "QDIV0_API_KEY" });

		// Undefined when neither is set
		const unconfigured = await provider.auth.apiKey.resolve({
			ctx: makeCtx(undefined),
			signal,
		});
		assert.equal(unconfigured, undefined);

		// Honors AbortSignal
		const aborted = new AbortController();
		aborted.abort();
		await assert.rejects(() =>
			provider.auth.apiKey.resolve({
				ctx: makeCtx(envKey),
				credential: { type: "api_key", key: storedKey },
				signal: aborted.signal,
			}),
		);

		// Helper still throws without leaking (hermetic: clear QDIV0_API_KEY)
		const prevEnv = process.env.QDIV0_API_KEY;
		delete process.env.QDIV0_API_KEY;
		try {
			assert.throws(
				() => resolveQdiv0ApiKey({ storedKey: undefined, envKey: undefined }),
				(err: unknown) => {
					if (!(err instanceof Error)) throw new Error("expected an Error");
					assert.match(err.message, /qdiv0/i);
					assert.ok(!err.message.includes(storedKey));
					assert.ok(!err.message.includes(envKey));
					return true;
				},
			);
		} finally {
			if (prevEnv !== undefined) {
				process.env.QDIV0_API_KEY = prevEnv;
			}
		}
	});

	it("registers native provider with id qdiv0, baseUrl, and snapshot models", async () => {
		const registered: unknown[] = [];
		const fakePi = {
			registerProvider: (...args: unknown[]) => {
				registered.push(args);
			},
		};

		const fakeApi = {
			stream: () => ({}) as never,
			streamSimple: () => ({}) as never,
		};

		const provider = await createQdiv0Provider({
			resolveApi: async () => fakeApi,
		});
		assert.equal(provider.id, "qdiv0");
		assert.equal(provider.name, "qdiv0");
		assert.equal(provider.baseUrl, "https://api.qdiv0.com/v1");
		assert.ok(provider.getModels().length > 0);

		await qdiv0Extension(fakePi as never, {
			createProvider: async () => provider,
		});

		assert.equal(registered.length, 1);
		assert.equal((registered[0] as unknown[]).length, 1);
		assert.equal((registered[0] as [typeof provider])[0].id, "qdiv0");
	});

	it("falls back to legacy registration when native provider creation fails", async () => {
		const secret = "qdiv0-legacy-fallback-secret";
		const registered: unknown[] = [];
		const warnings: string[] = [];
		const origWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		const prevEnv = process.env.QDIV0_API_KEY;
		process.env.QDIV0_API_KEY = secret;
		try {
			const fakePi = {
				registerProvider: (...args: unknown[]) => {
					registered.push(args);
				},
			};

			await qdiv0Extension(fakePi as never, {
				createProvider: async () => {
					throw new Error("pi-ai not available");
				},
			});

			assert.equal(registered.length, 1);
			assert.equal(typeof (registered[0] as unknown[])[0], "string");
			const [id, config] = registered[0] as [string, Record<string, unknown>];
			assert.equal(id, "qdiv0");
			assert.equal(config.baseUrl, "https://api.qdiv0.com/v1");
			assert.equal(config.apiKey, "$QDIV0_API_KEY");
			assert.equal(config.api, "openai-completions");
			assert.ok(Array.isArray(config.models) && config.models.length > 0);
			assert.ok(warnings.some((w) => w.includes("falling back to legacy")));
			for (const w of warnings) {
				assert.ok(!w.includes(secret), "warning must not contain API key");
			}
		} finally {
			console.warn = origWarn;
			if (prevEnv !== undefined) {
				process.env.QDIV0_API_KEY = prevEnv;
			} else {
				delete process.env.QDIV0_API_KEY;
			}
		}
	});

	it("refreshModels publishes live models, sends auth header to baseUrl, and honors AbortSignal", async () => {
		const secret = "qdiv0-live-secret-777";
		const liveOnlyId = "subscription:test/live-only-model-999";
		const liveModelsFixture = {
			data: [
				...modelsFixture.data,
				{
					id: liveOnlyId,
					context_length: 65536,
					capabilities: ["completion"],
				},
			],
		};
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const fetchImpl = mockFetch(
			{
				"/v1/models": { status: 200, body: liveModelsFixture },
				"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
			},
			calls,
		);

		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl,
		});

		let published = false;
		const controller = new AbortController();

		await provider.refreshModels!({
			allowNetwork: true,
			signal: controller.signal,
			credential: { type: "api_key", key: secret },
			publish: async (pub) => {
				published = true;
				pub.update?.();
				return true;
			},
		});

		assert.equal(published, true);
		const modelIds = provider.getModels().map((m) => m.id);
		assert.ok(modelIds.includes(liveOnlyId), "getModels() must return live models after refresh");
		assert.ok(calls.length > 0, "expected fetch calls");
		for (const call of calls) {
			assert.ok(
				call.url.startsWith(`${QDIV0_BASE_URL}/`),
				`expected request to ${QDIV0_BASE_URL}, got ${call.url}`,
			);
			const headers = new Headers(call.init?.headers);
			assert.equal(headers.get("authorization"), `Bearer ${secret}`);
			assert.equal(call.init?.signal, controller.signal);
		}

		// Aborted refresh must reject and retain previously published live-only model
		const abortedController = new AbortController();
		abortedController.abort();
		await assert.rejects(() =>
			provider.refreshModels!({
				allowNetwork: true,
				signal: abortedController.signal,
				credential: { type: "api_key", key: secret },
				publish: async (pub) => {
					pub.update?.();
					return true;
				},
			}),
		);
		assert.ok(
			provider.getModels().some((m) => m.id === liveOnlyId),
			"live-only model must survive an aborted refresh",
		);

		// Failed refresh (snapshot fallback) must retain previously published live-only model
		const failingProvider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith("/v1/models") && failingCalls++ === 0) {
					return new Response(JSON.stringify(liveModelsFixture), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				if (url.endsWith("/v1/billing/subscriptions/credits") && failingCalls === 1) {
					return new Response(JSON.stringify(creditsFixture), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				if (init?.signal?.aborted) {
					throw new DOMException("The operation was aborted.", "AbortError");
				}
				return new Response("Server Error", { status: 500 });
			}) as typeof fetch,
		});
		let failingCalls = 0;
		let persistedCatalog: { models: readonly unknown[]; checkedAt?: number } | undefined;
		const publishFailing = async (pub: {
			persist?: { models: readonly unknown[]; checkedAt?: number } | null;
			update?: () => void;
		}) => {
			if (pub.persist != null) persistedCatalog = pub.persist;
			pub.update?.();
			return true;
		};
		await failingProvider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: secret },
			publish: publishFailing,
		});
		assert.ok(failingProvider.getModels().some((m) => m.id === liveOnlyId));

		await failingProvider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: secret },
			...(persistedCatalog ? { stored: persistedCatalog } : {}),
			publish: publishFailing,
		});
		assert.ok(
			failingProvider.getModels().some((m) => m.id === liveOnlyId),
			"live-only model must survive a failed refresh",
		);
	});

	it("refreshModels handles missing key, env fallback, and allowNetwork: false", async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const fetchImpl = mockFetch(
			{
				"/v1/models": { status: 200, body: modelsFixture },
				"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
			},
			calls,
		);

		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl,
		});

		const snapshotIds = provider.getModels().map((m) => m.id);
		const prevEnv = process.env.QDIV0_API_KEY;
		delete process.env.QDIV0_API_KEY;
		try {
			// allowNetwork: true with no credential and no env -> no fetch, no throw, keeps snapshot
			await provider.refreshModels!({
				allowNetwork: true,
				signal: new AbortController().signal,
				publish: async (pub) => {
					pub.update?.();
					return true;
				},
			});
			assert.equal(calls.length, 0);
			assert.deepEqual(
				provider.getModels().map((m) => m.id),
				snapshotIds,
			);

			// allowNetwork: false -> no fetch, keeps snapshot
			await provider.refreshModels!({
				allowNetwork: false,
				signal: new AbortController().signal,
				credential: { type: "api_key", key: "qdiv0-unused-key" },
				publish: async (pub) => {
					pub.update?.();
					return true;
				},
			});
			assert.equal(calls.length, 0);

			// allowNetwork: true with QDIV0_API_KEY env fallback -> fetches with env key
			process.env.QDIV0_API_KEY = "qdiv0-env-refresh-key";
			await provider.refreshModels!({
				allowNetwork: true,
				signal: new AbortController().signal,
				publish: async (pub) => {
					pub.update?.();
					return true;
				},
			});
			assert.ok(calls.length > 0);
			const headers = new Headers(calls[0]?.init?.headers);
			assert.equal(headers.get("authorization"), "Bearer qdiv0-env-refresh-key");
		} finally {
			if (prevEnv !== undefined) {
				process.env.QDIV0_API_KEY = prevEnv;
			} else {
				delete process.env.QDIV0_API_KEY;
			}
		}
	});

	it("persists the unfiltered live catalog so a snapshot-missing model is listed", async () => {
		const liveOnlyId = "subscription:deepseek/deepseek-v4.1-flash-1214";
		const fetchImpl = mockFetch({
			"/v1/models": {
				status: 200,
				body: {
					data: [
						...modelsFixture.data,
						{
							id: liveOnlyId,
							context_length: 131072,
							capabilities: ["completion"],
						},
					],
				},
			},
			"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
		});
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl,
		});

		const publications: Array<{ persist?: unknown; update?: () => void }> = [];
		await provider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "tk-persist-live" },
			publish: async (pub) => {
				publications.push(pub);
				pub.update?.();
				return true;
			},
		});

		const persisted = publications.filter(
			(pub) => pub.persist !== undefined && pub.persist !== null,
		);
		assert.equal(persisted.length, 1, "live refresh must publish one persisted catalog");
		const entry = persisted[0]!.persist as {
			models: Array<{ id: string }>;
			checkedAt?: number;
		};
		assert.ok(Array.isArray(entry.models));
		assert.ok(entry.models.some((model) => model.id === liveOnlyId));
		assert.equal(typeof entry.checkedAt, "number");
		assert.ok(provider.getModels().some((model) => model.id === liveOnlyId));
	});

	it("restores stored models at startup without network access", async () => {
		const storedOnlyId = "subscription:test/stored-only-model";
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl: mockFetch({}, calls),
		});

		let restorePublished = false;
		await provider.refreshModels!({
			allowNetwork: false,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "tk-unused" },
			stored: { models: [storedModel(storedOnlyId)], checkedAt: 123 },
			publish: async (pub) => {
				assert.equal(pub.persist, undefined);
				pub.update?.();
				restorePublished = true;
				return true;
			},
		});

		assert.equal(restorePublished, true);
		assert.equal(calls.length, 0);
		assert.deepEqual(
			provider.getModels().map((model) => model.id),
			[storedOnlyId],
		);
	});

	it("applies hiddenModels to stored and live lists while persisting the unfiltered live list", async () => {
		writeFilter({ hiddenModels: ["*hidden*"] });
		const hiddenStoredId = "subscription:test/hidden-stored";
		const visibleStoredId = "subscription:test/visible-stored";
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		await provider.refreshModels!({
			allowNetwork: false,
			signal: new AbortController().signal,
			stored: {
				models: [storedModel(hiddenStoredId), storedModel(visibleStoredId)],
			},
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});
		assert.deepEqual(
			provider.getModels().map((model) => model.id),
			[visibleStoredId],
		);

		const hiddenLiveId = "subscription:test/hidden-live";
		const visibleLiveId = "subscription:test/visible-live";
		const liveProvider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl: mockFetch({
				"/v1/models": {
					status: 200,
					body: {
						data: [
							{ id: hiddenLiveId, context_length: 131072, capabilities: ["completion"] },
							{ id: visibleLiveId, context_length: 131072, capabilities: ["completion"] },
						],
					},
				},
				"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
			}),
		});

		const publications: Array<{ persist?: unknown; update?: () => void }> = [];
		await liveProvider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "tk-filter-live" },
			publish: async (pub) => {
				publications.push(pub);
				pub.update?.();
				return true;
			},
		});

		assert.deepEqual(
			liveProvider.getModels().map((model) => model.id),
			[visibleLiveId],
		);
		const persist = publications.find((pub) => pub.persist != null)?.persist as {
			models: Array<{ id: string }>;
		};
		assert.ok(persist.models.some((model) => model.id === hiddenLiveId));
		assert.ok(persist.models.some((model) => model.id === visibleLiveId));
	});

	it("falls back to the snapshot for missing, empty, or malformed stored models", async () => {
		const snapshotIds = getSnapshotModels().map((model) => model.id);
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});
		const restore = async (stored?: { models: readonly unknown[] }): Promise<void> => {
			let update = false;
			await provider.refreshModels!({
				allowNetwork: false,
				signal: new AbortController().signal,
				...(stored ? { stored } : {}),
				publish: async (pub) => {
					assert.equal(pub.persist, undefined);
					pub.update?.();
					update = true;
					return true;
				},
			});
			assert.equal(update, true);
			assert.deepEqual(
				provider.getModels().map((model) => model.id),
				snapshotIds,
			);
		};

		await restore();
		await restore({ models: [] });
		await restore({
			models: [
				null,
				"not a model",
				{ id: "subscription:test/no-provider", api: "openai-completions" },
				{ id: "public:test/wrong-tier", provider: "qdiv0", api: "openai-completions" },
				{ id: "subscription:test/wrong-api", provider: "qdiv0", api: "responses" },
				{ id: 42, provider: "qdiv0", api: "openai-completions" },
			],
		});

		const storedOnlyId = "subscription:test/valid-stored";
		await provider.refreshModels!({
			allowNetwork: false,
			signal: new AbortController().signal,
			stored: {
				models: [
					null,
					{ id: "public:test/wrong-tier", provider: "qdiv0", api: "openai-completions" },
					storedModel(storedOnlyId),
				],
			},
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});
		assert.deepEqual(
			provider.getModels().map((model) => model.id),
			[storedOnlyId],
		);
	});

	it("never persists a snapshot refresh result", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl: mockFetch({}),
		});
		const publications: Array<{ persist?: unknown; update?: () => void }> = [];
		await provider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "tk-snapshot" },
			publish: async (pub) => {
				publications.push(pub);
				pub.update?.();
				return true;
			},
		});
		assert.ok(publications.length > 0);
		assert.ok(publications.every((pub) => pub.persist == null));
	});

	it("stops before fetching when the restore publish is rejected", async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl: mockFetch(
				{
					"/v1/models": { status: 200, body: modelsFixture },
					"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
				},
				calls,
			),
		});
		const snapshotIds = provider.getModels().map((model) => model.id);
		const publications: Array<{ persist?: unknown; update?: () => void }> = [];
		await provider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "tk-rejected-restore" },
			stored: { models: [storedModel("subscription:test/rejected")] },
			publish: async (pub) => {
				publications.push(pub);
				return false;
			},
		});

		assert.equal(calls.length, 0);
		assert.equal(publications.length, 1);
		assert.equal(publications[0]!.persist, undefined);
		assert.deepEqual(
			provider.getModels().map((model) => model.id),
			snapshotIds,
		);
	});

	it("leaves the restored catalog unchanged when the persist publish is rejected", async () => {
		const storedOnlyId = "subscription:test/stored-kept";
		const liveOnlyId = "subscription:test/live-discarded";
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl: mockFetch({
				"/v1/models": {
					status: 200,
					body: {
						data: [
							{ id: liveOnlyId, context_length: 131072, capabilities: ["completion"] },
						],
					},
				},
				"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
			}),
		});
		let persistAttempted = false;
		await provider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "tk-rejected-persist" },
			stored: { models: [storedModel(storedOnlyId)] },
			publish: async (pub) => {
				if (pub.persist !== undefined) {
					persistAttempted = true;
					return false;
				}
				pub.update?.();
				return true;
			},
		});

		assert.equal(persistAttempted, true);
		assert.deepEqual(
			provider.getModels().map((model) => model.id),
			[storedOnlyId],
		);
	});

	it("auth.apiKey.login asks which key to add, then asks only for the account key", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => undefined,
		});

		assert.equal(typeof provider.auth.apiKey.login, "function");

		const prompts: Array<{ type: string; message: string }> = [];
		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => {
				prompts.push(opts);
				return prompts.length === 1 ? "account" : "  tk-account-login-123  ";
			},
		});

		assert.deepEqual(prompts, [notSetChoicePrompt, accountPrompt]);
		assert.deepEqual(cred, { type: "api_key", key: "tk-account-login-123" });
	});

	it("auth.apiKey.login stores a personal key on its own when no account key is stored", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => undefined,
		});

		const prompts: Array<{ type: string; message: string }> = [];
		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => {
				prompts.push(opts);
				return prompts.length === 1 ? "personal" : "  uk-personal-login-456  ";
			},
		});

		assert.deepEqual(prompts, [notSetChoicePrompt, personalPrompt]);
		assert.deepEqual(cred, {
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-personal-login-456" },
		});
		assert.equal(
			Object.hasOwn(cred, "key"),
			false,
			"a personal-only credential must not store an empty account key",
		);
	});

	it("auth.apiKey.login keeps the stored personal key when adding the account key", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => ({
				type: "api_key",
				key: "tk-stored-account-000",
				env: { [QDIV0_USER_API_KEY_ENV]: "uk-stored-personal-000" },
			}),
		});

		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => (opts.type === "select" ? "account" : "tk-new-account-111"),
		});

		assert.deepEqual(cred, {
			type: "api_key",
			key: "tk-new-account-111",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-stored-personal-000" },
		});
	});

	it("auth.apiKey.login keeps the stored account key when adding the personal key", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => ({ type: "api_key", key: "tk-stored-account-222" }),
		});

		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => (opts.type === "select" ? "personal" : "uk-new-personal-222"),
		});

		assert.deepEqual(cred, {
			type: "api_key",
			key: "tk-stored-account-222",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-new-personal-222" },
		});
	});

	it("auth.apiKey.login keeps the personal key of a personal-only credential when adding the account key", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => ({
				type: "api_key",
				env: { [QDIV0_USER_API_KEY_ENV]: "uk-stored-personal-only-777" },
			}),
		});

		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => (opts.type === "select" ? "account" : "tk-new-account-777"),
		});

		assert.deepEqual(cred, {
			type: "api_key",
			key: "tk-new-account-777",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-stored-personal-only-777" },
		});
	});

	it("auth.apiKey.login falls back to the account prompt for an unknown choice", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => undefined,
		});

		const prompts: Array<{ type: string; message: string }> = [];
		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => {
				prompts.push(opts);
				return prompts.length === 1 ? "nonsense" : "tk-account-login-333";
			},
		});

		assert.deepEqual(prompts, [notSetChoicePrompt, accountPrompt]);
		assert.deepEqual(cred, { type: "api_key", key: "tk-account-login-333" });
	});

	it("auth.apiKey.login rejects an empty key without storing or echoing it", async () => {
		let storeReads = 0;
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => {
				storeReads += 1;
				return undefined;
			},
		});

		for (const choice of ["account", "personal"]) {
			const prompts: Array<{ type: string; message: string }> = [];
			await assert.rejects(
				() =>
					provider.auth.apiKey.login!({
						signal: new AbortController().signal,
						prompt: async (opts) => {
							prompts.push(opts);
							return prompts.length === 1 ? choice : "   ";
						},
					}),
				(err: unknown) => {
					if (!(err instanceof Error)) throw new Error("expected an Error");
					assert.equal(err.message, "qdiv0 API key cannot be empty");
					return true;
				},
			);
			assert.deepEqual(prompts, [
				notSetChoicePrompt,
				choice === "personal" ? personalPrompt : accountPrompt,
			]);
		}

		assert.equal(
			storeReads,
			2,
			"the stored credential is read before prompting, so both attempts read it",
		);
	});

	it("auth.apiKey.login changes nothing when the user cancels a prompt", async () => {
		let storeReads = 0;
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => {
				storeReads += 1;
				return { type: "api_key", key: "tk-stored-account-444" };
			},
		});

		for (const cancelOnCall of [1, 2]) {
			let calls = 0;
			await assert.rejects(
				() =>
					provider.auth.apiKey.login!({
						signal: new AbortController().signal,
						prompt: async () => {
							calls += 1;
							if (calls === cancelOnCall) throw new Error("Login cancelled");
							return calls === 1 ? "personal" : "uk-personal-cancel-444";
						},
					}),
				/Login cancelled/,
				`cancelling prompt ${cancelOnCall} must reject`,
			);
			assert.equal(calls, cancelOnCall, "no prompt runs after a cancel");
		}

		assert.equal(
			storeReads,
			2,
			"the stored credential is read once per attempt, before the choice prompt",
		);
	});

	it("auth.apiKey.login honours AbortSignal before and after each prompt", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => undefined,
		});

		const cases = [
			{ label: "before the choice prompt", abortOnCall: 0 },
			{ label: "after the choice prompt", abortOnCall: 1 },
			{ label: "after the key prompt", abortOnCall: 2 },
		];

		for (const { label, abortOnCall } of cases) {
			const controller = new AbortController();
			if (abortOnCall === 0) controller.abort();
			const prompts: Array<{ type: string; message: string }> = [];

			await assert.rejects(
				() =>
					provider.auth.apiKey.login!({
						signal: controller.signal,
						prompt: async (opts) => {
							prompts.push(opts);
							if (prompts.length === abortOnCall) controller.abort();
							return prompts.length === 1 ? "account" : "tk-abort-key";
						},
					}),
				`aborting ${label} must reject`,
			);
			assert.equal(prompts.length, Math.min(abortOnCall, 2), `aborting ${label}`);
		}
	});

	it("shows ✓ saved for the stored account key and not set for the missing personal key", async () => {
		const choice = await captureChoicePrompt(() => ({ type: "api_key", key: "tk-saved-account-901" }));

		assert.equal(choice.message, "Which qdiv0 key do you want to add?");
		assert.deepEqual(
			choice.options?.map((option) => option.id),
			["account", "personal"],
			"option ids stay account/personal",
		);
		assert.deepEqual(optionLabels(choice), [
			"Account key (tk_…) — models, chat and credits · ✓ saved",
			"Personal key (uk_…) — deployments and GPUs · not set",
		]);
	});

	it("shows ✓ saved for a stored personal key and not set for the missing account key", async () => {
		const choice = await captureChoicePrompt(() => ({
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-saved-personal-902" },
		}));

		assert.deepEqual(optionLabels(choice), [
			"Account key (tk_…) — models, chat and credits · not set",
			"Personal key (uk_…) — deployments and GPUs · ✓ saved",
		]);
	});

	it("shows ✓ from QDIV0_API_KEY when only the environment holds the account key", async () => {
		process.env[QDIV0_API_KEY_ENV] = "tk-env-only-903";
		const choice = await captureChoicePrompt(() => undefined);

		assert.deepEqual(optionLabels(choice), [
			"Account key (tk_…) — models, chat and credits · ✓ from QDIV0_API_KEY",
			"Personal key (uk_…) — deployments and GPUs · not set",
		]);
	});

	it("shows ✓ from QDIV0_USER_API_KEY when only the environment holds the personal key", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = "uk-env-only-904";
		const choice = await captureChoicePrompt(() => undefined);

		assert.deepEqual(optionLabels(choice), [
			"Account key (tk_…) — models, chat and credits · not set",
			"Personal key (uk_…) — deployments and GPUs · ✓ from QDIV0_USER_API_KEY",
		]);
	});

	it("prefers ✓ saved over the environment status for both keys", async () => {
		process.env[QDIV0_API_KEY_ENV] = "tk-env-shadowed-905";
		process.env[QDIV0_USER_API_KEY_ENV] = "uk-env-shadowed-906";
		const choice = await captureChoicePrompt(() => ({
			type: "api_key",
			key: "tk-stored-905",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-stored-906" },
		}));

		assert.deepEqual(optionLabels(choice), [
			"Account key (tk_…) — models, chat and credits · ✓ saved",
			"Personal key (uk_…) — deployments and GPUs · ✓ saved",
		]);
	});

	it("treats a blank environment key as not set", async () => {
		process.env[QDIV0_API_KEY_ENV] = "   ";
		process.env[QDIV0_USER_API_KEY_ENV] = "\t";
		const choice = await captureChoicePrompt(() => undefined);

		assert.deepEqual(optionLabels(choice), [
			"Account key (tk_…) — models, chat and credits · not set",
			"Personal key (uk_…) — deployments and GPUs · not set",
		]);
	});

	it("never puts key material in the choice labels", async () => {
		const storedAccount = "tk-stored-do-not-leak-907";
		const storedPersonal = "uk-stored-do-not-leak-908";
		const envAccount = "tk-env-do-not-leak-909";
		const envPersonal = "uk-env-do-not-leak-910";
		process.env[QDIV0_API_KEY_ENV] = envAccount;
		process.env[QDIV0_USER_API_KEY_ENV] = envPersonal;
		const choice = await captureChoicePrompt(() => ({
			type: "api_key",
			key: storedAccount,
			env: { [QDIV0_USER_API_KEY_ENV]: storedPersonal },
		}));

		const rendered = JSON.stringify(choice);
		for (const key of [storedAccount, storedPersonal, envAccount, envPersonal]) {
			assert.ok(!rendered.includes(key), "the choice prompt must not contain any key");
		}
	});

	it("fails before any prompt when the stored credential cannot be read", async () => {
		const unreadable = "Could not read the stored qdiv0 credential; nothing was changed.";
		const readers: Array<{ label: string; read: () => unknown }> = [
			{
				label: "the reader throws",
				read: () => {
					throw new Error("store unavailable");
				},
			},
			{
				label: "the reader rejects",
				read: async () => {
					throw new Error("store unavailable");
				},
			},
			{ label: "the reader returns a string", read: () => "nonsense" },
			{ label: "the reader returns a number", read: () => 42 },
			{ label: "the reader returns null", read: () => null },
			{
				label: "the reader returns another credential type",
				read: () => ({ type: "oauth", access: "a" }),
			},
			{ label: "the reader returns an object without a type", read: () => ({ key: "x" }) },
		];

		for (const { label, read } of readers) {
			const provider = await createQdiv0Provider({
				resolveApi: async () => ({
					stream: () => ({}) as never,
					streamSimple: () => ({}) as never,
				}),
				readStoredCredential: read as unknown as StoredCredentialReader,
			});
			let prompts = 0;

			await assert.rejects(
				() =>
					provider.auth.apiKey.login!({
						signal: new AbortController().signal,
						prompt: async () => {
							prompts += 1;
							return "account";
						},
					}),
				(err: unknown) => {
					if (!(err instanceof Error)) throw new Error("expected an Error");
					assert.equal(err.message, unreadable, label);
					return true;
				},
				label,
			);
			assert.equal(prompts, 0, `${label}: login must fail before any prompt`);
		}
	});

	it("fails without prompting when the production credential reader is unavailable", async () => {
		let prompts = 0;
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			// Injected loader: the outcome does not depend on the package resolving and never
			// touches the real auth file.
			readStoredCredential: () =>
				readQdiv0StoredCredential(async () => {
					throw new Error("pi-coding-agent is not available");
				}),
		});

		await assert.rejects(
			() =>
				provider.auth.apiKey.login!({
					signal: new AbortController().signal,
					prompt: async () => {
						prompts += 1;
						return "account";
					},
				}),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.equal(
					err.message,
					"Could not read the stored qdiv0 credential; nothing was changed.",
				);
				return true;
			},
		);
		assert.equal(prompts, 0);
	});

	it("the production reader reports a failed read instead of reporting nothing stored", async () => {
		const corrupt = tempAuthDirWriting("{ not valid json SECRET_LEAK_DO_NOT");
		await assert.rejects(() => readQdiv0StoredCredential(loaderPointingAt(corrupt)));
	});

	it("uses the probed entry when Pi's reader reports nothing but the file has a qdiv0 key", async () => {
		const dir = tempAuthDirWith({
			qdiv0: {
				type: "api_key",
				key: "tk-probed-911",
				env: { [QDIV0_USER_API_KEY_ENV]: "uk-probed-912" },
			},
		});

		const cred = await readQdiv0StoredCredential(loaderPointingAt(dir));

		assert.deepEqual(cred, {
			type: "api_key",
			key: "tk-probed-911",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-probed-912" },
		});
	});

	it("fails instead of reporting nothing stored when the probe finds an invalid qdiv0 entry", async () => {
		const dir = tempAuthDirWith({ qdiv0: "garbage" });

		await assert.rejects(() => readQdiv0StoredCredential(loaderPointingAt(dir)));

		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			readStoredCredential: () => readQdiv0StoredCredential(loaderPointingAt(dir)),
		});
		let prompts = 0;
		await assert.rejects(
			() =>
				provider.auth.apiKey.login!({
					signal: new AbortController().signal,
					prompt: async () => {
						prompts += 1;
						return "account";
					},
				}),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.equal(
					err.message,
					"Could not read the stored qdiv0 credential; nothing was changed.",
				);
				return true;
			},
		);
		assert.equal(prompts, 0);
	});

	it("reports nothing stored for a missing file or a file without a qdiv0 entry", async () => {
		assert.equal(
			await readQdiv0StoredCredential(loaderPointingAt(tempAuthDirEmpty())),
			undefined,
			"a missing auth.json means nothing is stored",
		);
		assert.equal(
			await readQdiv0StoredCredential(
				loaderPointingAt(tempAuthDirWith({ other: { type: "api_key", key: "x" } })),
			),
			undefined,
			"a file without a qdiv0 entry means nothing is stored",
		);
	});

	it("raises a fixed message with no file fragment when the auth file is corrupt JSON", () => {
		const dir = tempAuthDirWriting('{ "qdiv0": { "key": "tk_SECRET_LEAK_DO_NOT');
		assert.throws(
			() => readStoredCredentialFile(join(dir, "auth.json")),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				const message = err.message;
				assert.equal(message, "auth.json is not valid JSON");
				assert.ok(!message.includes("SECRET_LEAK"));
				assert.ok(!message.includes("tk_SECRET"));
				assert.ok(!message.includes("qdiv0"));
				return true;
			},
		);
	});

	it("uses the injected module loader instead of importing the real package", async () => {
		const cred = await readQdiv0StoredCredential(async () => ({
			readStoredCredential: () => ({ type: "api_key", key: "tk-from-loader-913" }),
			getAgentDir: () => "/should-not-be-read",
		}));
		assert.deepEqual(cred, { type: "api_key", key: "tk-from-loader-913" });
	});

	it("tells a missing auth.json apart from an unreadable one", () => {
		assert.equal(
			readStoredCredentialFile("/nonexistent-qdiv0-tests/auth.json"),
			undefined,
			"a missing file means nothing is stored",
		);
		assert.throws(
			() => readStoredCredentialFile(process.cwd()),
			"a file that cannot be read must not be reported as nothing stored",
		);
	});

	it("resolve returns only the account key for inference and exposes the stored personal key via env", async () => {
		const accountKey = "tk-account-resolve-111";
		const personalKey = "uk-personal-resolve-222";
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		const resolved = await provider.auth.apiKey.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false },
			credential: {
				type: "api_key",
				key: accountKey,
				env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
			},
			signal: new AbortController().signal,
		});

		// Captured before deepEqual narrows `resolved` to the literal shape of the expected value.
		const resolvedAuth = resolved?.auth;
		assert.deepEqual(resolved, {
			auth: { apiKey: accountKey },
			env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
			source: "stored",
		});
		assert.equal(resolvedAuth?.headers, undefined, "auth must not carry the personal key");
		assert.ok(
			!JSON.stringify(resolved?.auth).includes(personalKey),
			"the personal key must never be part of the inference auth",
		);

		// A personal key alone is not a chat credential.
		const personalOnly = await provider.auth.apiKey.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false },
			credential: {
				type: "api_key",
				env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
			},
			signal: new AbortController().signal,
		});
		assert.equal(personalOnly, undefined);
	});

	it("treats a personal-only credential as no qdiv0 API key for inference and model refresh", async () => {
		const personalKey = "uk-personal-only-555";
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const fetchImpl = mockFetch(
			{
				"/v1/models": { status: 200, body: modelsFixture },
				"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
			},
			calls,
		);
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl,
		});
		const credential = { type: "api_key" as const, env: { [QDIV0_USER_API_KEY_ENV]: personalKey } };

		const resolved = await provider.auth.apiKey.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false },
			credential,
			signal: new AbortController().signal,
		});
		assert.equal(resolved, undefined, "a personal key alone must not configure inference auth");

		await provider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential,
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});
		assert.equal(calls.length, 0, "a personal key alone must not refresh the catalog");
	});

	it("refreshModels uses only the account key when the credential also stores a personal key", async () => {
		const accountKey = "tk-account-refresh-333";
		const personalKey = "uk-personal-refresh-444";
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const fetchImpl = mockFetch(
			{
				"/v1/models": { status: 200, body: modelsFixture },
				"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
			},
			calls,
		);

		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
			fetchImpl,
		});

		await provider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: {
				type: "api_key",
				key: accountKey,
				env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
			},
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});

		assert.ok(calls.length > 0, "expected fetch calls");
		for (const call of calls) {
			assert.equal(
				new Headers(call.init?.headers).get("authorization"),
				`Bearer ${accountKey}`,
				"refreshModels must never send the personal key",
			);
		}
	});

	it("propagates registerProvider errors without falling back to legacy registration", async () => {
		const registered: unknown[] = [];
		const fakePi = {
			registerProvider: (...args: unknown[]) => {
				registered.push(args);
				throw new Error("host rejected registration");
			},
		};
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		await assert.rejects(
			() =>
				qdiv0Extension(fakePi as never, {
					createProvider: async () => provider,
				}),
			/host rejected registration/,
		);
		assert.equal(registered.length, 1);
	});

	it("never leaks API key in thrown errors or console output", async () => {
		const secret = "qdiv0-super-secret-do-not-leak";
		const personalSecret = "qdiv0-super-personal-secret-do-not-leak";
		const credential = {
			type: "api_key" as const,
			key: secret,
			env: { [QDIV0_USER_API_KEY_ENV]: personalSecret },
		};
		const logs: string[] = [];
		const origLog = console.log;
		const origInfo = console.info;
		const origDebug = console.debug;
		const origWarn = console.warn;
		const origError = console.error;
		const capture = (...args: unknown[]) => logs.push(args.map(String).join(" "));
		console.log = capture;
		console.info = capture;
		console.debug = capture;
		console.warn = capture;
		console.error = capture;

		try {
			const provider = await createQdiv0Provider({
				resolveApi: async () => ({
					stream: () => ({}) as never,
					streamSimple: () => ({}) as never,
				}),
				readStoredCredential: () => undefined,
				fetchImpl: (async () => {
					throw new Error(`upstream rejected ${secret}`);
				}) as typeof fetch,
			});

			// Failing refreshModels path receiving the secret
			await provider.refreshModels!({
				allowNetwork: true,
				signal: new AbortController().signal,
				credential,
				publish: async (pub) => {
					pub.update?.();
					return true;
				},
			});

			// Aborted refreshModels path receiving the secret (throws)
			const aborted = new AbortController();
			aborted.abort();
			let thrownFromRefresh = "";
			try {
				await provider.refreshModels!({
					allowNetwork: true,
					signal: aborted.signal,
					credential,
					publish: async (pub) => {
						pub.update?.();
						return true;
					},
				});
			} catch (err) {
				thrownFromRefresh = err instanceof Error ? err.message : String(err);
			}
			assert.ok(thrownFromRefresh.length > 0);
			assert.ok(!thrownFromRefresh.includes(secret), "secret must not appear in thrown error");
			assert.ok(
				!thrownFromRefresh.includes(personalSecret),
				"the personal key must not appear in a thrown error",
			);

			// Login errors must not echo either key.
			await assert.rejects(
				() =>
					provider.auth.apiKey.login!({
						signal: new AbortController().signal,
						prompt: async () => "   ",
					}),
				(err: unknown) => {
					if (!(err instanceof Error)) throw new Error("expected an Error");
					assert.ok(!err.message.includes(secret));
					assert.ok(!err.message.includes(personalSecret));
					return true;
				},
			);

		for (const line of logs) {
				assert.ok(!line.includes(secret), "secret must not appear in console output");
				assert.ok(
					!line.includes(personalSecret),
					"the personal key must not appear in console output",
				);
			}
		} finally {
			console.log = origLog;
			console.info = origInfo;
			console.debug = origDebug;
			console.warn = origWarn;
			console.error = origError;
		}
	});

	it("rewrites concurrency and rate-limit stream errors into a plain Lite message and leaves other errors unchanged", async () => {
		const completions = await import("@earendil-works/pi-ai/api/openai-completions");
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: completions.stream as (m: unknown, c: unknown, o?: unknown) => unknown,
				streamSimple: completions.streamSimple as (m: unknown, c: unknown, o?: unknown) => unknown,
			}),
		});
		const model = getSnapshotModels()[0]!;
		const run = async (status: number, body: unknown) => {
			const fetchImpl = (async () =>
				new Response(JSON.stringify(body), {
					status,
					headers: { "content-type": "application/json" },
				})) as typeof fetch;
			const events = provider.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
				{ apiKey: "tk_test", fetch: fetchImpl, maxRetries: 0 },
			) as { result(): Promise<{ stopReason: string; errorMessage?: string }> };
			return events.result();
		};

		const limited = await run(429, { error: { message: "Too many concurrent requests; limit is 2" } });
		assert.equal(limited.stopReason, "error");
		assert.match(limited.errorMessage ?? "", /simultaneous requests/);
		assert.match(limited.errorMessage ?? "", /Unlimited Lite: 2/);
		assert.match(limited.errorMessage ?? "", /subagent/);
		assert.match(limited.errorMessage ?? "", /background task/);
		assert.match(limited.errorMessage ?? "", /retry/i);

		const concurrent = await run(409, { message: "Too many concurrent requests" });
		assert.match(concurrent.errorMessage ?? "", /simultaneous requests/);

		const other = await run(400, { error: { message: "bad request" } });
		assert.equal(other.errorMessage, '400: {"message":"bad request"}');
	});

	// --- T1: deterministic request payload (sanitizer wiring) ---

	it("stream hands the api an onPayload hook that sanitizes every payload it sends", async () => {
		const captured: Array<Record<string, unknown>> = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: (_model: unknown, _context: unknown, options?: unknown) => {
					captured.push(options as Record<string, unknown>);
					return {} as never;
				},
				streamSimple: () => ({}) as never,
			}),
		});

		provider.stream({ id: "unlimited:fusion" }, { messages: [] }, { maxTokens: 99 });
		assert.equal(captured.length, 1);
		assert.equal(typeof captured[0]!.onPayload, "function", "the api must receive an onPayload hook");
		assert.equal(captured[0]!.maxTokens, 99, "other options must pass through untouched");

		const sanitized = (await (captured[0]!.onPayload as (p: unknown) => Promise<unknown>)({
			store: true,
			stream_options: { include_usage: true },
			tools: [],
			messages: [
				{ role: "assistant", content: "answer", reasoning_details: [{ text: "why" }] },
			],
		})) as Record<string, unknown>;
		assert.equal(Object.hasOwn(sanitized, "store"), false);
		assert.equal(Object.hasOwn(sanitized, "tools"), false);
		assert.deepEqual(sanitized.stream_options, { include_usage: true });
		assert.equal(Object.hasOwn((sanitized.messages as Array<Record<string, unknown>>)[0]!, "reasoning_details"), false);
	});

	it("streamSimple hands the api the same sanitizing onPayload hook", async () => {
		const captured: Array<Record<string, unknown>> = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: (_model: unknown, _context: unknown, options?: unknown) => {
					captured.push(options as Record<string, unknown>);
					return {} as never;
				},
			}),
		});

		provider.streamSimple({ id: "unlimited:fusion" }, { messages: [] });
		assert.equal(captured.length, 1);
		assert.equal(typeof captured[0]!.onPayload, "function");

		const sanitized = (await (captured[0]!.onPayload as (p: unknown) => Promise<unknown>)({
			store: true,
			messages: [],
		})) as Record<string, unknown>;
		assert.equal(Object.hasOwn(sanitized, "store"), false);
	});

	it("chains a caller-supplied onPayload after sanitization", async () => {
		const seen: Array<unknown> = [];
		const captured: Array<Record<string, unknown>> = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: (_model: unknown, _context: unknown, options?: unknown) => {
					captured.push(options as Record<string, unknown>);
					return {} as never;
				},
				streamSimple: () => ({}) as never,
			}),
		});

		provider.stream({ id: "unlimited:fusion" }, { messages: [] }, {
			onPayload: (payload: unknown) => {
				seen.push(payload);
				return undefined;
			},
		});

		const result = (await (captured[0]!.onPayload as (p: unknown) => Promise<unknown>)({
			store: true,
			messages: [],
		})) as Record<string, unknown>;
		assert.equal(seen.length, 1, "the caller hook runs after sanitization");
		assert.equal(Object.hasOwn(seen[0] as Record<string, unknown>, "store"), false, "the caller hook sees the sanitized payload");
		assert.equal(Object.hasOwn(result, "store"), false, "the sanitized payload is returned when the caller returns nothing");
	});

	it("passing no options still produces a working sanitizing onPayload hook", async () => {
		const captured: Array<Record<string, unknown>> = [];
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: (_model: unknown, _context: unknown, options?: unknown) => {
					captured.push((options ?? {}) as Record<string, unknown>);
					return {} as never;
				},
				streamSimple: () => ({}) as never,
			}),
		});

		provider.stream({ id: "unlimited:fusion" }, { messages: [] });
		const sanitized = (await (captured[0]!.onPayload as (p: unknown) => Promise<unknown>)({
			ghost: undefined,
			messages: [],
		})) as Record<string, unknown>;
		assert.equal(Object.hasOwn(sanitized, "ghost"), false, "undefined-valued keys are deleted");
	});

	// --- T2 Part C: the cache-read count reaches Pi ---

	it("surfaces streamed prompt_tokens_details.cached_tokens as usage.cacheRead and asks for usage", async () => {
		const requestBodies: Array<Record<string, unknown>> = [];
		const chunks = [
			{
				id: "chatcmpl-cache",
				object: "chat.completion.chunk",
				created: 1,
				model: "unlimited:fusion",
				choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
			},
			{
				id: "chatcmpl-cache",
				object: "chat.completion.chunk",
				created: 1,
				model: "unlimited:fusion",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			},
			{
				id: "chatcmpl-cache",
				object: "chat.completion.chunk",
				created: 1,
				model: "unlimited:fusion",
				choices: [],
				usage: {
					prompt_tokens: 1000,
					completion_tokens: 5,
					total_tokens: 1005,
					prompt_tokens_details: { cached_tokens: 900 },
				},
			},
		];
		const sse = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;

		// Real pi-ai openai-completions api: only the network is faked. Imported by subpath because
		// the installed pi-ai has no openAICompletionsApi export on its root.
		const completions = await import("@earendil-works/pi-ai/api/openai-completions");
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: completions.stream as (m: unknown, c: unknown, o?: unknown) => unknown,
				streamSimple: completions.streamSimple as (m: unknown, c: unknown, o?: unknown) => unknown,
			}),
		});
		const model = getSnapshotModels()[0]!;
		const events = provider.stream(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{ apiKey: "tk_test", fetch: fetchImpl },
		) as { result(): Promise<{ stopReason: string; errorMessage?: string; usage: Record<string, number> }> };
		const message = await events.result();

		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.equal(requestBodies.length, 1);
		assert.deepEqual(
			requestBodies[0]!.stream_options,
			{ include_usage: true },
			"the outgoing request must ask for streamed usage",
		);
		assert.equal(message.usage.cacheRead, 900, "cached_tokens must reach Pi as cacheRead");
		assert.equal(message.usage.input, 100, "cached tokens are not double-counted as input");
		assert.equal(message.usage.output, 5);
	});

	it("forwards maxTokens 65536 and reasoning_effort xhigh for Qwen 4 models through the real pi-ai request path and keeps other models at 16384", async () => {
		const requestBodies: Array<Record<string, unknown>> = [];
		const chunks = [
			{
				id: "chatcmpl-caps",
				object: "chat.completion.chunk",
				created: 1,
				model: "unlimited:qwen/qwen4-35b",
				choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
			},
			{
				id: "chatcmpl-caps",
				object: "chat.completion.chunk",
				created: 1,
				model: "unlimited:qwen/qwen4-35b",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			},
		];
		const sse = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;

		const completions = await import("@earendil-works/pi-ai/api/openai-completions");
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: completions.stream as (m: unknown, c: unknown, o?: unknown) => unknown,
				streamSimple: completions.streamSimple as (m: unknown, c: unknown, o?: unknown) => unknown,
			}),
		});
		if (!provider.getCatalogModels) {
			throw new Error("the provider must expose the unfiltered catalog");
		}
		const catalog = provider.getCatalogModels();
		const modelOf = (id: string) => {
			const model = catalog.find((candidate) => candidate.id === id);
			if (model === undefined) throw new Error(`${id} missing from the provider catalog`);
			return model;
		};
		const send = async (id: string, reasoning: string) => {
			const events = provider.streamSimple(
				modelOf(id),
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
				{ apiKey: "tk_test", fetch: fetchImpl, reasoning },
			) as { result(): Promise<{ stopReason: string; errorMessage?: string }> };
			const message = await events.result();
			assert.equal(message.stopReason, "stop", `${id} ${reasoning}: ${message.errorMessage}`);
			const body = requestBodies.at(-1);
			if (body === undefined) throw new Error(`${id}: no request body captured`);
			assert.equal(body.model, id);
			return { body, maxTokens: body.max_tokens ?? body.max_completion_tokens };
		};

		for (const id of ["unlimited:qwen/qwen4-35b", "unlimited:qwen/qwen4-35b-pi"]) {
			const { body, maxTokens } = await send(id, "xhigh");
			assert.equal(maxTokens, 65536, `${id} must send maxTokens 65536`);
			assert.equal(body.reasoning_effort, "xhigh", `${id} must send reasoning_effort xhigh`);
		}

		const qwen36 = await send("unlimited:qwen/qwen3.6-35b", "medium");
		assert.equal(qwen36.maxTokens, 16384, "non-Qwen4 models keep maxTokens 16384");
		assert.equal(qwen36.body.reasoning_effort, "high", "non-Qwen4 unlimited models keep the previous medium -> high mapping");

		const qwen36Xhigh = await send("unlimited:qwen/qwen3.6-35b", "xhigh");
		assert.equal(qwen36Xhigh.maxTokens, 16384);
		assert.equal(qwen36Xhigh.body.reasoning_effort, "xhigh", "all unlimited models expose the new xhigh mapping");

		const subscription = await send("subscription:z.ai/glm-5.3-flash", "xhigh");
		assert.equal(subscription.maxTokens, 16384, "subscription models keep maxTokens 16384");
		assert.equal(subscription.body.reasoning_effort, "high", "a model without xhigh mapped keeps the previous clamped high effort");
	});
});

describe("resolveOpenAICompletionsApiFrom", () => {
	const stream = () => "s";
	const streamSimple = () => "ss";

	it("uses the root openAICompletionsApi factory when present", async () => {
		const rootPair = { stream, streamSimple };
		let subpathLoaded = false;
		const api = await resolveOpenAICompletionsApiFrom({
			loadRoot: async () => ({ openAICompletionsApi: () => rootPair }),
			loadSubpath: async () => {
				subpathLoaded = true;
				return {};
			},
		});
		assert.equal(api, rootPair);
		assert.equal(subpathLoaded, false);
	});

	it("falls back to the subpath stream/streamSimple pair when the root export is absent", async () => {
		const api = await resolveOpenAICompletionsApiFrom({
			loadRoot: async () => ({}),
			loadSubpath: async () => ({ stream, streamSimple, convertMessages: () => [] }),
		});
		assert.equal(api.stream, stream);
		assert.equal(api.streamSimple, streamSimple);
		assert.deepEqual(Object.keys(api).sort(), ["stream", "streamSimple"]);
	});

	it("falls back to the subpath when loading the root module fails", async () => {
		const api = await resolveOpenAICompletionsApiFrom({
			loadRoot: async () => {
				throw new Error("boom");
			},
			loadSubpath: async () => ({ stream, streamSimple }),
		});
		assert.equal(api.stream, stream);
	});

	it("throws the documented error when neither path provides both functions", async () => {
		await assert.rejects(
			resolveOpenAICompletionsApiFrom({
				loadRoot: async () => ({}),
				loadSubpath: async () => ({ stream }),
			}),
			{ message: "openAICompletionsApi is not available on @earendil-works/pi-ai" },
		);
		await assert.rejects(
			resolveOpenAICompletionsApiFrom({
				loadRoot: async () => ({}),
				loadSubpath: async () => {
					throw new Error("ERR_PACKAGE_PATH_NOT_EXPORTED");
				},
			}),
			{ message: "openAICompletionsApi is not available on @earendil-works/pi-ai" },
		);
	});

	it("createQdiv0Provider() with no options resolves the real installed pi-ai", async () => {
		const provider = await createQdiv0Provider();
		assert.ok(provider);
	});
});
