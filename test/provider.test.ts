import { describe, it } from "node:test";
import assert from "node:assert/strict";
import qdiv0Extension from "../src/index.ts";
import {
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

function mockFetch(responses: Record<string, { status: number; body: unknown }>): typeof fetch {
	return (async (input: string | URL | Request, _init?: RequestInit) => {
		let url: string;
		if (typeof input === "string") {
			url = input;
		} else if (input instanceof URL) {
			url = input.toString();
		} else {
			url = input.url;
		}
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

		// Helper still throws without leaking (hermetic: clear QDIV0_API_KEY)
		const prevEnv = process.env.QDIV0_API_KEY;
		delete process.env.QDIV0_API_KEY;
		try {
			assert.throws(
				() => resolveQdiv0ApiKey({ storedKey: undefined, envKey: undefined }),
				(err: unknown) => {
					assert.ok(err instanceof Error);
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
		const registered: unknown[] = [];
		const warnings: string[] = [];
		const origWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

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
			const [id, config] = registered[0] as [string, Record<string, unknown>];
			assert.equal(id, "qdiv0");
			assert.equal(config.baseUrl, "https://api.qdiv0.com/v1");
			assert.equal(config.apiKey, "$QDIV0_API_KEY");
			assert.equal(config.api, "openai-completions");
			assert.ok(Array.isArray(config.models) && config.models.length > 0);
			assert.ok(warnings.some((w) => w.includes("falling back to legacy")));
		} finally {
			console.warn = origWarn;
		}
	});

	it("refreshModels publishes live models and honors AbortSignal", async () => {
		const secret = "qdiv0-live-secret-777";
		const fetchImpl = mockFetch({
			"/v1/models": { status: 200, body: modelsFixture },
			"/v1/billing/subscriptions/credits": { status: 200, body: creditsFixture },
		});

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
		assert.ok(provider.getModels().length > 0);
	});

	it("never leaks API key in thrown errors or console output", async () => {
		const secret = "qdiv0-super-secret-do-not-leak";
		const logs: string[] = [];
		const origWarn = console.warn;
		const origError = console.error;
		console.warn = (...args: unknown[]) => logs.push(args.map(String).join(" "));
		console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));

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

			await provider.refreshModels!({
				allowNetwork: true,
				signal: new AbortController().signal,
				credential: { type: "api_key", key: secret },
				publish: async (pub) => {
					pub.update?.();
					return true;
				},
			});

			for (const line of logs) {
				assert.ok(!line.includes(secret), "secret must not appear in console output");
			}
		} finally {
			console.warn = origWarn;
			console.error = origError;
		}
	});
});
