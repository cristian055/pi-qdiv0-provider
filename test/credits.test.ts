import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import qdiv0Extension from "../src/index.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import type { CreditsContext } from "../src/credits.ts";

const creditsUrl = `${QDIV0_BASE_URL}/billing/subscriptions/credits`;
const fakeKey = "qdiv0-credits-secret-key-abc123";

const creditsFixture = {
	allowance: 5000,
	unit: "ai_credits",
	available: 2531.608,
	reserved: 50.199,
	period_start: "2026-11-27T16:40:39Z",
	period_end: "2026-12-27T16:40:39Z",
	active: true,
	models: [],
};

interface Captured {
	description?: string;
	handler: (args: string, ctx: CreditsContext) => Promise<void> | void;
}

function required<T>(value: T | null | undefined, message: string): T {
	if (value === undefined || value === null) throw new Error(message);
	return value;
}

interface Harness {
	commands: Map<string, Captured>;
	notifications: Array<{ message: string; type?: string }>;
	ctx: {
		modelRegistry: {
			getApiKeyForProvider(provider: string): Promise<string | undefined>;
			getProviderAuth?(
				provider: string,
			): Promise<{ auth: { apiKey?: string }; env?: Record<string, string> } | undefined>;
		};
		ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
	};
}

async function setup(options: {
	storedKey?: string;
	providerAuth?: { auth: { apiKey?: string }; env?: Record<string, string> };
	fetchImpl?: typeof fetch;
}): Promise<Harness> {
	const commands = new Map<string, Captured>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const provider: Qdiv0Provider = {
		id: QDIV0_PROVIDER_ID,
		name: QDIV0_PROVIDER_ID,
		baseUrl: QDIV0_BASE_URL,
		auth: {
			apiKey: {
				name: "qdiv0 API key",
				resolve: async () => undefined,
			},
		},
		getModels: () => [],
		refreshModels: async () => {},
		stream: () => ({}),
		streamSimple: () => ({}),
	};

	await qdiv0Extension(
		{
			registerProvider: () => {},
			registerCommand: (name: string, captured: Captured) => {
				commands.set(name, captured);
			},
		},
		{
			createProvider: async () => provider,
			fetchImpl: options.fetchImpl,
		},
	);

	const ctx = {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? options.storedKey : undefined,
			getProviderAuth: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? options.providerAuth : undefined,
		},
		ui: {
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push({ message, type });
			},
		},
	};

	return { commands, notifications, ctx };
}

async function invoke(harness: Harness): Promise<string> {
	const command = required(
		harness.commands.get("qdiv0:credits"),
		"qdiv0:credits command should be registered",
	);
	await command.handler("", harness.ctx);
	assert.ok(harness.notifications.length > 0, "command should notify the user");
	return harness.notifications.map((n) => n.message).join("\n");
}

const originalEnv = process.env.QDIV0_API_KEY;

beforeEach(() => {
	delete process.env.QDIV0_API_KEY;
});

afterEach(() => {
	if (originalEnv === undefined) {
		delete process.env.QDIV0_API_KEY;
	} else {
		process.env.QDIV0_API_KEY = originalEnv;
	}
});

describe("qdiv0 credits command", () => {
	it("registers the qdiv0:credits command with a description", async () => {
		const harness = await setup({ storedKey: fakeKey });
		const command = required(
			harness.commands.get("qdiv0:credits"),
			"qdiv0:credits should be registered",
		);
		assert.match(command.description ?? "", /credit/i);
	});

	it("tells the user how to configure a key when none is available", async () => {
		let fetchCalls = 0;
		const harness = await setup({
			fetchImpl: (async () => {
				fetchCalls += 1;
				throw new Error("network should not be used");
			}) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.equal(fetchCalls, 0, "should not call the API without a key");
		assert.match(output, /\/login qdiv0/);
		assert.match(output, /QDIV0_API_KEY/);
	});

	it("renders available, allowance, unit, reserved, status and period end on success", async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
				calls.push({ url: String(input), init });
				return new Response(JSON.stringify(creditsFixture), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.equal(calls.length, 1);
		assert.equal(required(calls[0], "fetch should have been called").url, creditsUrl);
		assert.match(output, /2531\.61/);
		assert.match(output, /5000/);
		assert.match(output, /ai_credits/);
		assert.match(output, /50\.20/);
		assert.match(output, /active/i);
		assert.match(output, /2026-12-27/);
	});

	it("renders a summary when the payload reports only allowance and unit", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () =>
				new Response(JSON.stringify({ allowance: 5000, unit: "ai_credits" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.doesNotMatch(output, /invalid payload/);
		assert.doesNotMatch(output, /Could not fetch/);
		assert.match(output, /5000/);
		assert.match(output, /ai_credits/);
		assert.match(output, /allowance/);
		assert.match(output, /did not report available balance/);
		assert.doesNotMatch(output, /Reserved/);
		assert.doesNotMatch(output, /Status/);
		assert.doesNotMatch(output, /Period ends/);
	});

	it("defaults the unit to ai_credits when the payload omits it", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () =>
				new Response(JSON.stringify({ allowance: 1200 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /1200/);
		assert.match(output, /ai_credits/);
	});

	it("omits optional lines that the payload does not report", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						allowance: 5000,
						unit: "ai_credits",
						available: 1000,
						reserved: 25,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /1000\.00 \/ 5000\.00 ai_credits available/);
		assert.match(output, /Reserved: 25\.00 ai_credits/);
		assert.doesNotMatch(output, /Status/);
		assert.doesNotMatch(output, /Period ends/);
	});

	it("renders the status line only when active is a boolean", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({ allowance: 5000, unit: "ai_credits", available: 10, active: false }),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /Status: inactive/);
	});

	it("reports an invalid payload error when allowance is missing", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () =>
				new Response(JSON.stringify({ unit: "ai_credits", available: 10 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /invalid payload/);
		assert.doesNotMatch(output, /available"/);
	});

	it("reports the HTTP status on an error response without throwing", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () =>
				new Response("nope", { status: 503 })) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /503/);
		assert.match(output, /credit/i);
	});

	it("reports network failures without throwing", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async () => {
				throw new Error("socket hang up");
			}) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /socket hang up/);
	});

	it("never exposes the API key in the rendered output", async () => {
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
				const auth = new Headers(init?.headers).get("authorization");
				assert.equal(auth, `Bearer ${fakeKey}`);
				return new Response(JSON.stringify(creditsFixture), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.ok(!output.includes(fakeKey), "rendered output must not contain the API key");
	});

	it("sends the bearer token and an abort signal to the endpoint", async () => {
		let seenInit: RequestInit | undefined;
		const harness = await setup({
			storedKey: fakeKey,
			fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
				seenInit = init;
				return new Response(JSON.stringify(creditsFixture), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});

		await invoke(harness);
		assert.ok(seenInit, "fetch should receive init options");
		assert.ok(seenInit?.signal instanceof AbortSignal, "fetch should receive an abort signal");
		const auth = new Headers(seenInit?.headers).get("authorization");
		assert.equal(auth, `Bearer ${fakeKey}`);
	});

	it("uses QDIV0_API_KEY when no stored credential is available", async () => {
		process.env.QDIV0_API_KEY = fakeKey;
		const harness = await setup({
			storedKey: undefined,
			fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
				const auth = new Headers(init?.headers).get("authorization");
				assert.equal(auth, `Bearer ${fakeKey}`);
				return new Response(JSON.stringify(creditsFixture), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.match(output, /2531\.61/);
	});

	it("never sends or shows the personal key stored by /login qdiv0", async () => {
		const accountKey = "tk-credits-account-do-not-leak-777";
		const personalKey = "uk-credits-personal-do-not-leak-888";
		const harness = await setup({
			storedKey: accountKey,
			providerAuth: {
				auth: { apiKey: accountKey },
				env: { QDIV0_USER_API_KEY: personalKey },
			},
			fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
				assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${accountKey}`);
				return new Response(JSON.stringify(creditsFixture), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});

		const output = await invoke(harness);
		assert.equal(harness.notifications.length, 1);
		assert.ok(!output.includes(personalKey), "the personal key must never be sent or shown");
		assert.ok(!output.includes(accountKey), "the account key must never be shown");
	});
});
