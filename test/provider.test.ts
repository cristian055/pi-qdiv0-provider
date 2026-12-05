import { describe, it } from "node:test";
import assert from "node:assert/strict";
import qdiv0Extension from "../src/index.ts";
import {
	QDIV0_USER_API_KEY_ENV,
	createQdiv0Provider,
	getSnapshotModels,
	resolveQdiv0ApiKey,
} from "../src/provider.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";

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

const accountPrompt = {
	type: "secret",
	message: "Enter qdiv0 account API key (tk_…)",
};
const personalPrompt = {
	type: "secret",
	message:
		"Enter qdiv0 personal API key (uk_…) for deployments and GPUs — leave empty to skip",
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

describe("qdiv0 provider", () => {
	it("provides bundled snapshot models synchronously without network", () => {
		const snapshot = getSnapshotModels();
		assert.ok(snapshot.length > 0, "snapshot models should be non-empty");
		for (const model of snapshot) {
			assert.equal(model.provider, QDIV0_PROVIDER_ID);
			assert.equal(model.api, "openai-completions");
			assert.equal(model.baseUrl, QDIV0_BASE_URL);
		}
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
		await failingProvider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: secret },
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});
		assert.ok(failingProvider.getModels().some((m) => m.id === liveOnlyId));

		await failingProvider.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: secret },
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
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

	it("auth.apiKey.login prompts for the account and personal keys and stores both", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		assert.equal(typeof provider.auth.apiKey.login, "function");

		const prompts: Array<{ type: string; message: string }> = [];
		const cred = await provider.auth.apiKey.login!({
			signal: new AbortController().signal,
			prompt: async (opts) => {
				prompts.push(opts);
				return prompts.length === 1 ? "  tk-account-login-123  " : "  uk-personal-login-456  ";
			},
		});

		assert.deepEqual(prompts, [accountPrompt, personalPrompt]);
		assert.deepEqual(cred, {
			type: "api_key",
			key: "tk-account-login-123",
			env: { [QDIV0_USER_API_KEY_ENV]: "uk-personal-login-456" },
		});
	});

	it("auth.apiKey.login stores only the account key when the personal key is left empty", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		for (const skipped of ["", "   "]) {
			const prompts: Array<{ type: string; message: string }> = [];
			const cred = await provider.auth.apiKey.login!({
				signal: new AbortController().signal,
				prompt: async (opts) => {
					prompts.push(opts);
					return prompts.length === 1 ? "tk-account-login-123" : skipped;
				},
			});

			assert.deepEqual(prompts, [accountPrompt, personalPrompt]);
			assert.deepEqual(
				cred,
				{ type: "api_key", key: "tk-account-login-123" },
				"skipping the personal key must clear it from the credential",
			);
		}
	});

	it("auth.apiKey.login rejects an empty account key without storing or echoing it", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		const prompts: Array<{ type: string; message: string }> = [];
		await assert.rejects(
			() =>
				provider.auth.apiKey.login!({
					signal: new AbortController().signal,
					prompt: async (opts) => {
						prompts.push(opts);
						return "   ";
					},
				}),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.equal(err.message, "qdiv0 API key cannot be empty");
				return true;
			},
		);
		assert.deepEqual(prompts, [accountPrompt], "the account key is required before the personal prompt");
	});

	it("auth.apiKey.login honours AbortSignal before and after each prompt", async () => {
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});

		const cases = [
			{ label: "before the account prompt", abortOnCall: 0 },
			{ label: "after the account prompt", abortOnCall: 1 },
			{ label: "after the personal prompt", abortOnCall: 2 },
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
							return prompts.length === 1 ? "tk-abort-key" : "uk-abort-key";
						},
					}),
				`aborting ${label} must reject`,
			);
			assert.equal(prompts.length, Math.min(abortOnCall, 2), `aborting ${label}`);
		}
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

		assert.deepEqual(resolved, {
			auth: { apiKey: accountKey },
			env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
			source: "stored",
		});
		assert.equal(resolved?.auth.headers, undefined, "auth must not carry the personal key");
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
});
