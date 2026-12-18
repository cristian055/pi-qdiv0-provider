import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { qdiv0ActiveAccount } from "../src/accounts.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	createQdiv0Provider,
	type ApiKeyCredential,
	type AuthEvent,
	type AuthPrompt,
	type StoredCredentialReader,
} from "../src/provider.ts";
import { QDIV0_PERSONAL_KEYS_URL, defaultModelsKeyDescription } from "../src/login.ts";

const PERSONAL_KEY = "uk_personal_login_test_111";
const CREATED_KEY = "tk_created_models_key_222";
const STORED_ACCOUNT_KEY = "tk_stored_account_key_333";
const STORED_PERSONAL_KEY = "uk_stored_personal_key_444";

interface Call {
	method: string;
	path: string;
	headers: Record<string, string>;
	body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function text(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

function makeServer(routes: Record<string, Handler | Response | (() => Response)>) {
	const calls: Call[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = (init?.method ?? "GET").toUpperCase();
		const path = url.pathname.replace(/^\/v1/, "");
		const headers: Record<string, string> = {};
		for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
			headers[key.toLowerCase()] = value;
		}
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
		const call: Call = { method, path, headers, body };
		calls.push(call);
		const route = routes[`${method} ${path}`];
		if (route === undefined) throw new Error(`unexpected request ${method} ${path}`);
		if (typeof route === "function") return await route(call);
		return route.clone();
	}) as typeof fetch;
	return { fetchImpl, calls };
}

const singleAccount = {
	account_id: "acc_1",
	role: "owner",
	account: { id: "acc_1", name: "Ana Workspace" },
};

const twoAccounts = [
	singleAccount,
	{ account_id: "acc_2", role: "member", account: { id: "acc_2", name: "Beta Lab" } },
];

function happyRoutes(overrides: Record<string, Handler | Response | (() => Response)> = {}) {
	return {
		"GET /auth/me": json({ email: "ana@example.com", user_id: "user_1" }),
		"GET /accounts": json({ memberships: [singleAccount] }),
		"POST /api-keys": json(
			{ id: "key_1", key_prefix: "tk_abc123", plaintext_key: CREATED_KEY, created_at: "2026-12-18T10:00:00Z" },
			201,
		),
		...overrides,
	};
}

interface PromptRecord {
	type: string;
	message: string;
	placeholder?: string;
	options?: ReadonlyArray<{ id: string; label: string; description?: string }>;
}

function makeInteraction(responder: (prompt: AuthPrompt, index: number) => string | Promise<string>) {
	const prompts: PromptRecord[] = [];
	const notices: AuthEvent[] = [];
	const interaction = {
		signal: new AbortController().signal,
		async prompt(prompt: AuthPrompt): Promise<string> {
			prompts.push(prompt as PromptRecord);
			return responder(prompt, prompts.length - 1);
		},
		notify(event: AuthEvent): void {
			notices.push(event);
		},
	};
	return { interaction, prompts, notices };
}

async function makeProvider(input: {
	fetchImpl?: typeof fetch;
	stored?: ApiKeyCredential | undefined | (() => unknown);
	hostname?: string;
	now?: Date;
	selectAccount?: (id: string) => void;
}) {
	return createQdiv0Provider({
		resolveApi: async () => ({
			stream: () => ({}) as never,
			streamSimple: () => ({}) as never,
		}),
		fetchImpl: input.fetchImpl,
		readStoredCredential: (typeof input.stored === "function"
			? input.stored
			: () => input.stored) as StoredCredentialReader,
		hostname: () => input.hostname ?? "TestBook.local",
		now: () => input.now ?? new Date(2026, 11, 18, 12, 0, 0),
		...(input.selectAccount ? { selectAccount: input.selectAccount } : {}),
	});
}

function noticeText(notices: AuthEvent[]): string {
	return notices
		.map((event) => {
			if (event.type === "info") return event.message;
			if (event.type === "progress") return event.message;
			if (event.type === "auth_url") return event.url;
			return "";
		})
		.join("\n");
}

function infoMessages(notices: AuthEvent[]): string[] {
	return notices.flatMap((event) => (event.type === "info" ? [event.message] : []));
}

function selectPrompts(prompts: PromptRecord[]) {
	return prompts.filter((prompt) => prompt.type === "select");
}

const savedEnv = {
	user: process.env[QDIV0_USER_API_KEY_ENV],
	account: process.env[QDIV0_API_KEY_ENV],
};

beforeEach(() => {
	delete process.env[QDIV0_USER_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
	qdiv0ActiveAccount.set(undefined);
});

afterEach(() => {
	for (const [name, value] of [
		[QDIV0_USER_API_KEY_ENV, savedEnv.user],
		[QDIV0_API_KEY_ENV, savedEnv.account],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	qdiv0ActiveAccount.set(undefined);
});

describe("one-key login — S1 default flow", () => {
	it("opens the personal key page, shows its URL and asks for one key", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, prompts, notices } = makeInteraction((prompt, index) => {
			if (index === 0) return PERSONAL_KEY;
			if (prompt.type === "select" && prompt.message.includes("Create a models")) return "create";
			if (prompt.type === "text") return "";
			throw new Error(`unexpected prompt ${prompt.message}`);
		});

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.equal(QDIV0_PERSONAL_KEYS_URL, "https://platform.qdiv0.com/en/settings/user/api-keys");
		const authUrl = notices.find((event) => event.type === "auth_url");
		assert.ok(authUrl && authUrl.type === "auth_url", "the personal key page must be notified as auth_url");
		assert.equal(authUrl.url, QDIV0_PERSONAL_KEYS_URL);
		assert.equal(prompts[0]?.type, "secret");
		assert.ok(
			prompts[0]?.message.includes(QDIV0_PERSONAL_KEYS_URL),
			"the URL stays visible in the key prompt if the browser does not open",
		);
		assert.equal(
			prompts.filter((prompt) => prompt.type === "secret").length,
			1,
			"the default flow asks for one key only",
		);
		assert.deepEqual(credential, {
			type: "api_key",
			key: CREATED_KEY,
			env: { [QDIV0_USER_API_KEY_ENV]: PERSONAL_KEY },
		});
	});
});

describe("one-key login — S2 key detection by prefix", () => {
	it("accepts a pasted tk_ key as the account key and explains the personal key is missing", async () => {
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices } = makeInteraction(() => "  tk_pasted_models_555  ");

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.deepEqual(credential, { type: "api_key", key: "tk_pasted_models_555" });
		assert.equal(Object.hasOwn(credential, "env"), false, "no empty personal key is stored");
		assert.equal(server.calls.length, 0, "a pasted models key is accepted by prefix without a validation call");
		const text = noticeText(notices);
		assert.match(text, /personal key/i);
		assert.match(text, /tools and commands/i);
	});

	it("keeps an already stored personal key when a tk_ key is pasted", async () => {
		const per = makeServer({});
		const provider = await makeProvider({
			fetchImpl: per.fetchImpl,
			stored: { type: "api_key", env: { [QDIV0_USER_API_KEY_ENV]: STORED_PERSONAL_KEY } },
		});
		const { interaction } = makeInteraction(() => "tk_pasted_models_666");

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.deepEqual(credential, {
			type: "api_key",
			key: "tk_pasted_models_666",
			env: { [QDIV0_USER_API_KEY_ENV]: STORED_PERSONAL_KEY },
		});
	});

	it("rejects a value with no qdiv0 prefix and calls nothing", async () => {
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction(() => "sk_live_not_a_qdiv0_key_777");

		await assert.rejects(
			() => provider.auth.apiKey.login!(interaction),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.match(err.message, /does not look like a qdiv0 API key/i);
				assert.match(err.message, /uk_/);
				assert.match(err.message, /tk_/);
				assert.match(err.message, /Nothing was saved/i);
				assert.ok(!err.message.includes("sk_live_not_a_qdiv0_key_777"), "the entered value is not echoed");
				return true;
			},
		);
		assert.equal(server.calls.length, 0);
	});

	it("rejects an empty key without calling anything", async () => {
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction(() => "   ");

		await assert.rejects(() => provider.auth.apiKey.login!(interaction), /qdiv0 API key cannot be empty/);
		assert.equal(server.calls.length, 0);
	});
});

describe("one-key login — S3 validation and greeting", () => {
	it("validates the personal key with GET /v1/auth/me and greets with the email", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			return "skip";
		});

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.equal(server.calls[0]?.method, "GET");
		assert.equal(server.calls[0]?.path, "/auth/me");
		assert.equal(server.calls[0]?.headers.authorization, `Bearer ${PERSONAL_KEY}`);
		assert.ok(
			infoMessages(notices).some((message) => message.includes("Connected as ana@example.com")),
			"login greets the user by email",
		);
		assert.deepEqual(credential, {
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: PERSONAL_KEY },
		});
	});

	it("rejects on HTTP 401 from validation with a clear message and stores nothing", async () => {
		const server = makeServer({
			"GET /auth/me": text("missing credentials", 401),
			"GET /accounts/current": text("missing credentials", 401),
		});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction(() => PERSONAL_KEY);

		await assert.rejects(
			() => provider.auth.apiKey.login!(interaction),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.match(err.message, /401/);
				assert.match(err.message, /Nothing was saved/);
				assert.ok(!err.message.includes(PERSONAL_KEY));
				return true;
			},
		);
		assert.equal(server.calls.some((call) => call.method === "POST"), false, "no key is created");
	});

	it("rejects on HTTP 403 from validation with a clear message and stores nothing", async () => {
		const server = makeServer({
			"GET /auth/me": text("forbidden", 403),
			"GET /accounts/current": text("forbidden", 403),
		});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction(() => PERSONAL_KEY);

		await assert.rejects(() => provider.auth.apiKey.login!(interaction), /403.*Nothing was saved/s);
		assert.equal(server.calls.some((call) => call.method === "POST"), false);
	});

	it("reports a network error clearly and stores nothing", async () => {
		const server = makeServer({
			"GET /auth/me": () => {
				throw new Error("fetch failed");
			},
		});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction(() => PERSONAL_KEY);

		await assert.rejects(
			() => provider.auth.apiKey.login!(interaction),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.match(err.message, /Could not reach qDivZero/);
				assert.match(err.message, /Nothing was saved/);
				return true;
			},
		);
	});

	it("verifies through /accounts/current and greets from members when /auth/me rejects API keys", async () => {
		const server = makeServer({
			"GET /auth/me": text("missing credentials", 401),
			"GET /accounts": text("missing credentials", 401),
			"GET /accounts/current": json({ id: "acc_live", name: "Sapientia", created_at_unix: 1 }),
			"GET /accounts/current/members": json({
				members: [{ account_id: "acc_live", user_id: "u_1", email: "owner@example.com", role: "owner" }],
			}),
		});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices, prompts } = makeInteraction((prompt) =>
			prompt.type === "secret" ? PERSONAL_KEY : "skip",
		);

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.ok(
			infoMessages(notices).some((message) => message.includes("Connected as owner@example.com")),
			"the greeting uses the account owner email",
		);
		assert.equal(
			prompts.some((prompt) => prompt.type === "select" && prompt.message.includes("account")),
			false,
			"a single account is used without asking",
		);
		assert.deepEqual(credential, {
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: PERSONAL_KEY },
		});
	});
});

describe("one-key login — S4 account choice", () => {
	it("asks which account pays for models when there are several and stores it like /qdiv0:account-use", async () => {
		const selected: string[] = [];
		const server = makeServer(
			happyRoutes({
				"GET /accounts": json({ memberships: twoAccounts }),
			}),
		);
		const provider = await makeProvider({
			fetchImpl: server.fetchImpl,
			selectAccount: (id) => selected.push(id),
		});
		const { interaction, notices, prompts } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Which qdiv0 account")) return "acc_2";
			if (prompt.message.includes("Create a models")) return "create";
			if (prompt.type === "text") return "";
			throw new Error(`unexpected prompt ${prompt.message}`);
		});

		const credential = await provider.auth.apiKey.login!(interaction);

		const accountPrompt = selectPrompts(prompts).find((prompt) =>
			prompt.message.includes("Which qdiv0 account"),
		);
		assert.ok(accountPrompt, "the account question is shown");
		assert.deepEqual(
			accountPrompt.options?.map((option) => option.id),
			["acc_1", "acc_2"],
		);
		const labels = (accountPrompt.options ?? []).map((option) => option.label).join(" ");
		assert.match(labels, /Ana Workspace/);
		assert.match(labels, /Beta Lab/);
		assert.deepEqual(selected, ["acc_2"], "the chosen account is stored like /qdiv0:account-use");

		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.equal(createCall?.headers["x-account-id"], "acc_2");
		assert.deepEqual(credential, {
			type: "api_key",
			key: CREATED_KEY,
			env: { [QDIV0_USER_API_KEY_ENV]: PERSONAL_KEY },
		});
		assert.ok(
			infoMessages(notices).some((message) => message.includes("Beta Lab")),
			"the summary names the chosen account",
		);
	});

	it("stores the choice in the shared active account by default", async () => {
		const server = makeServer(happyRoutes({ "GET /accounts": json({ memberships: twoAccounts }) }));
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Which qdiv0 account")) return "acc_2";
			if (prompt.message.includes("Create a models")) return "skip";
			return "";
		});

		await provider.auth.apiKey.login!(interaction);

		assert.equal(qdiv0ActiveAccount.get(), "acc_2");
	});

	it("asks which account when /auth/me rejects API keys but the account list works", async () => {
		const selected: string[] = [];
		const server = makeServer({
			"GET /auth/me": text("missing credentials", 401),
			"GET /accounts": json({ memberships: twoAccounts }),
			"GET /accounts/current": json({ id: "acc_1", name: "Ana Workspace" }),
			"GET /accounts/current/members": json({
				members: [{ account_id: "acc_1", user_id: "u_1", email: "ana@example.com", role: "owner" }],
			}),
			"POST /api-keys": json(
				{ id: "key_1", key_prefix: "tk_abc123", plaintext_key: CREATED_KEY, created_at: "2026-12-18T10:00:00Z" },
				201,
			),
		});
		const provider = await makeProvider({
			fetchImpl: server.fetchImpl,
			selectAccount: (id) => selected.push(id),
		});
		const { interaction, notices, prompts } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Which qdiv0 account")) return "acc_2";
			if (prompt.message.includes("Create a models")) return "create";
			return "";
		});

		await provider.auth.apiKey.login!(interaction);

		const accountPrompt = selectPrompts(prompts).find((prompt) =>
			prompt.message.includes("Which qdiv0 account"),
		);
		assert.ok(accountPrompt, "the account question is shown on the fallback path too");
		assert.deepEqual(
			accountPrompt.options?.map((option) => option.id),
			["acc_1", "acc_2"],
		);
		assert.deepEqual(selected, ["acc_2"]);
		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.equal(createCall?.headers["x-account-id"], "acc_2");
		assert.ok(
			infoMessages(notices).some((message) => message.includes("Connected as ana@example.com")),
			"the greeting still uses the account owner email",
		);
	});

	it("falls back to the current account when listing accounts is rejected", async () => {
		const server = makeServer(
			happyRoutes({
				"GET /accounts": text("missing credentials", 401),
				"GET /accounts/current": json({ id: "acc_current", name: "Current Workspace" }),
			}),
		);
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, prompts } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "";
		});

		await provider.auth.apiKey.login!(interaction);

		assert.equal(
			prompts.some((prompt) => prompt.message.includes("Which qdiv0 account")),
			false,
			"the fallback current account is used without asking",
		);
		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.equal(createCall?.headers["x-account-id"], "acc_current");
	});

	it("creates the key for the default account and warns when accounts cannot be listed", async () => {
		const server = makeServer(
			happyRoutes({
				"GET /accounts": json({ message: "boom" }, 500),
			}),
		);
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "";
		});

		const credential = await provider.auth.apiKey.login!(interaction);

		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.equal(createCall?.headers["x-account-id"], undefined, "no account header when the account is unknown");
		assert.ok(
			infoMessages(notices).some((message) => message.includes("Could not list your qdiv0 accounts")),
			"the user is told the default account is used",
		);
		assert.deepEqual(credential, {
			type: "api_key",
			key: CREATED_KEY,
			env: { [QDIV0_USER_API_KEY_ENV]: PERSONAL_KEY },
		});
	});

	it("does not ask when the user has a single account and creates the key for it", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, prompts } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "";
		});

		await provider.auth.apiKey.login!(interaction);

		assert.equal(
			prompts.some((prompt) => prompt.message.includes("Which qdiv0 account")),
			false,
			"one account needs no question",
		);
		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.equal(createCall?.headers["x-account-id"], "acc_1");
		assert.equal(qdiv0ActiveAccount.get(), undefined, "no selection is stored without a choice");
	});
});

describe("one-key login — S5 models key creation", () => {
	it("offers the default key name and accepts it with Enter", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({
			fetchImpl: server.fetchImpl,
			hostname: "MacBook-de-Cristian.local",
			now: new Date(2026, 11, 18, 9, 30, 0),
		});
		const { interaction, prompts } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			if (prompt.type === "text") return "   ";
			throw new Error(`unexpected prompt ${prompt.message}`);
		});

		await provider.auth.apiKey.login!(interaction);

		const textPrompt = prompts.find((prompt) => prompt.type === "text");
		assert.ok(textPrompt);
		assert.equal(textPrompt.placeholder, "Pi · MacBook-de-Cristian · 2026-12-18");
		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.deepEqual(createCall?.body, { description: "Pi · MacBook-de-Cristian · 2026-12-18" });
	});

	it("uses an edited key name", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "My laptop key";
		});

		await provider.auth.apiKey.login!(interaction);

		const createCall = server.calls.find((call) => call.method === "POST" && call.path === "/api-keys");
		assert.deepEqual(createCall?.body, { description: "My laptop key" });
	});

	it("builds the default name from the hostname without .local and the local date", () => {
		assert.equal(
			defaultModelsKeyDescription("MacBook-de-Cristian.local", new Date(2026, 11, 18, 23, 59, 59)),
			"Pi · MacBook-de-Cristian · 2026-12-18",
		);
		assert.equal(
			defaultModelsKeyDescription("workstation", new Date(2026, 0, 5, 0, 0, 1)),
			"Pi · workstation · 2026-01-05",
		);
		assert.equal(
			defaultModelsKeyDescription("host.LOCAL", new Date(2026, 5, 1, 12, 0, 0)),
			"Pi · host · 2026-06-01",
		);
	});

	it("declining creation stores only the personal key and says chat needs a models key", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices, prompts } = makeInteraction((prompt) =>
			prompt.type === "secret" ? PERSONAL_KEY : "skip",
		);

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.deepEqual(credential, {
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: PERSONAL_KEY },
		});
		assert.equal(Object.hasOwn(credential, "key"), false, "no account key is stored");
		assert.equal(
			server.calls.some((call) => call.method === "POST"),
			false,
			"no key is created when the user declines",
		);
		assert.equal(prompts.filter((prompt) => prompt.type === "text").length, 0, "no name prompt on decline");
		const summary = infoMessages(notices).join("\n");
		assert.match(summary, /chat needs a models key/i);
	});

	it("stores the created key without ever printing it", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "";
		});

		await provider.auth.apiKey.login!(interaction);

		const rendered = JSON.stringify(notices);
		assert.ok(!rendered.includes(CREATED_KEY), "the created key is never printed");
		assert.ok(!rendered.includes(PERSONAL_KEY), "the personal key is never printed");
	});

	it("reports a failed creation without storing anything", async () => {
		const server = makeServer(
			happyRoutes({ "POST /api-keys": json({ message: `boom for ${PERSONAL_KEY}` }, 500) }),
		);
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "";
		});

		await assert.rejects(
			() => provider.auth.apiKey.login!(interaction),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.match(err.message, /Could not create the models key/);
				assert.match(err.message, /Nothing was saved/);
				assert.ok(!err.message.includes(PERSONAL_KEY), "the error never echoes the key");
				return true;
			},
		);
	});

	it("names the created key for revocation when the response has no secret", async () => {
		const server = makeServer(
			happyRoutes({ "POST /api-keys": json({ id: "key_1", key_prefix: "tk_abc123" }, 201) }),
		);
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "Laptop key";
		});

		await assert.rejects(
			() => provider.auth.apiKey.login!(interaction),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.match(err.message, /Laptop key/);
				assert.match(err.message, /revoke/i);
				assert.match(err.message, /Nothing was saved/);
				return true;
			},
		);
	});
});

describe("one-key login — S6 summary", () => {
	it("closes with the user, the account and the created key name", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, notices } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			if (prompt.message.includes("Create a models")) return "create";
			return "My laptop key";
		});

		await provider.auth.apiKey.login!(interaction);

		const summary = infoMessages(notices).join("\n");
		assert.match(summary, /ana@example\.com/);
		assert.match(summary, /Ana Workspace/);
		assert.match(summary, /My laptop key/);
		assert.ok(!summary.includes(CREATED_KEY));
		assert.ok(!summary.includes(PERSONAL_KEY));
	});
});

describe("one-key login — S7 existing users", () => {
	const bothStored: ApiKeyCredential = {
		type: "api_key",
		key: STORED_ACCOUNT_KEY,
		env: { [QDIV0_USER_API_KEY_ENV]: STORED_PERSONAL_KEY },
	};

	it("shows the per-key status marks and replaces the personal key without losing the models key", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl, stored: () => bothStored });
		const { interaction, prompts, notices } = makeInteraction((prompt) => {
			if (prompt.type === "select" && prompt.message === "qdiv0 keys are already set up") return "personal";
			if (prompt.type === "secret") return "uk_new_personal_888";
			if (prompt.message.includes("Create a models")) return "skip";
			return "";
		});

		const credential = await provider.auth.apiKey.login!(interaction);

		const choice = selectPrompts(prompts)[0];
		assert.ok(choice, "the existing-user choice is shown");
		assert.deepEqual(
			choice.options?.map((option) => option.id),
			["personal", "account", "keep"],
		);
		const personalLabel = choice.options?.find((option) => option.id === "personal")?.label ?? "";
		const accountLabel = choice.options?.find((option) => option.id === "account")?.label ?? "";
		assert.match(personalLabel, /uk_/);
		assert.match(personalLabel, /✓ saved/);
		assert.match(accountLabel, /tk_/);
		assert.match(accountLabel, /✓ saved/);
		assert.match(accountLabel, /advanced/i);
		assert.ok(
			!JSON.stringify(choice).includes(STORED_ACCOUNT_KEY) &&
				!JSON.stringify(choice).includes(STORED_PERSONAL_KEY),
			"the choice labels never contain key material",
		);
		assert.deepEqual(credential, {
			type: "api_key",
			key: STORED_ACCOUNT_KEY,
			env: { [QDIV0_USER_API_KEY_ENV]: "uk_new_personal_888" },
		});
		assert.equal(
			server.calls.some((call) => call.method === "POST"),
			false,
			"the stored models key is kept, so no new key is created",
		);
		assert.ok(
			infoMessages(notices).some((message) => message.includes("ana@example.com")),
			"the summary names the user",
		);
	});

	it("replaces the models key by pasting it manually (advanced) without losing the personal key", async () => {
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl, stored: () => bothStored });
		const { interaction, prompts } = makeInteraction((prompt) => {
			if (prompt.type === "select" && prompt.message === "qdiv0 keys are already set up") return "account";
			if (prompt.type === "secret") return "tk_manual_models_999";
			throw new Error(`unexpected prompt ${prompt.message}`);
		});

		const credential = await provider.auth.apiKey.login!(interaction);

		const keyPrompt = prompts.find((prompt) => prompt.type === "secret");
		assert.match(keyPrompt?.message ?? "", /models API key|models key/i);
		assert.equal(server.calls.length, 0);
		assert.deepEqual(credential, {
			type: "api_key",
			key: "tk_manual_models_999",
			env: { [QDIV0_USER_API_KEY_ENV]: STORED_PERSONAL_KEY },
		});
	});

	it("rejects a personal key pasted in the advanced models-key option and changes nothing", async () => {
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl, stored: () => bothStored });
		const { interaction } = makeInteraction((prompt) =>
			prompt.type === "select" ? "account" : "uk_wrong_option_123",
		);

		await assert.rejects(
			() => provider.auth.apiKey.login!(interaction),
			(err: unknown) => {
				if (!(err instanceof Error)) throw new Error("expected an Error");
				assert.match(err.message, /expects a models key/i);
				assert.match(err.message, /Nothing was saved/);
				return true;
			},
		);
		assert.equal(server.calls.length, 0);
	});

	it("keeps both stored keys unchanged when the user chooses to keep them", async () => {
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl, stored: () => bothStored });
		const { interaction, notices } = makeInteraction((prompt) =>
			prompt.type === "select" ? "keep" : (() => { throw new Error("no more prompts"); })(),
		);

		const credential = await provider.auth.apiKey.login!(interaction);

		assert.deepEqual(credential, bothStored);
		assert.equal(server.calls.length, 0);
		assert.match(noticeText(notices), /unchanged/i);
	});

	it("shows the per-key status marks when a key is available from the environment", async () => {
		// Both keys stored still report ✓ saved even when the environment also holds one.
		process.env[QDIV0_API_KEY_ENV] = "tk_env_should_not_win";
		process.env[QDIV0_USER_API_KEY_ENV] = "uk_env_should_not_win";
		const server = makeServer({});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl, stored: () => bothStored });
		const { interaction, prompts } = makeInteraction((prompt) =>
			prompt.type === "select" ? "keep" : "",
		);

		await provider.auth.apiKey.login!(interaction);

		const labels = (selectPrompts(prompts)[0]?.options ?? []).map((option) => option.label).join(" ");
		assert.equal((labels.match(/✓ saved/g) ?? []).length, 2, "both keys show ✓ saved");
	});

	it("keeps environment fallbacks working for inference after the new login", async () => {
		process.env[QDIV0_API_KEY_ENV] = "tk_env_resolve_321";
		const provider = await makeProvider({ fetchImpl: makeServer({}).fetchImpl });
		const resolved = await provider.auth.apiKey.resolve({
			ctx: {
				env: async (name: string) => (name === QDIV0_API_KEY_ENV ? "tk_env_resolve_321" : undefined),
				fileExists: async () => false,
			},
			signal: new AbortController().signal,
		});
		assert.equal(resolved?.auth.apiKey, "tk_env_resolve_321");
		assert.equal(resolved?.source, QDIV0_API_KEY_ENV);
	});
});

describe("one-key login — S8 fail closed and cancel", () => {
	it("honours the abort signal before the first prompt and after each prompt", async () => {
		for (const abortOnCall of [0, 1, 2]) {
			const controller = new AbortController();
			const server = makeServer(happyRoutes());
			const provider = await makeProvider({ fetchImpl: server.fetchImpl });
			const prompts: AuthPrompt[] = [];
			if (abortOnCall === 0) controller.abort();

			await assert.rejects(
				() =>
					provider.auth.apiKey.login!({
						signal: controller.signal,
						async prompt(prompt) {
							prompts.push(prompt);
							if (prompts.length === abortOnCall) controller.abort();
							if (prompt.type === "secret") return PERSONAL_KEY;
							if (prompt.type === "select") return "create";
							return "";
						},
						notify() {},
					}),
				`aborting on call ${abortOnCall} must reject`,
			);
			assert.equal(prompts.length, Math.min(abortOnCall, 2), `aborting on call ${abortOnCall}`);
			if (abortOnCall === 0) assert.equal(server.calls.length, 0, "nothing is sent when already aborted");
		}
	});

	it("leaves everything unchanged when the user cancels the key prompt", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction(() => {
			throw new Error("Login cancelled");
		});

		await assert.rejects(() => provider.auth.apiKey.login!(interaction), /Login cancelled/);
		assert.equal(server.calls.length, 0);
	});

	it("names the created key for revocation when login is aborted during key creation", async () => {
		const controller = new AbortController();
		const server = makeServer(
			happyRoutes({
				"POST /api-keys": () => {
					controller.abort(new Error("Login cancelled"));
					throw new Error("aborted");
				},
			}),
		);
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const notices: AuthEvent[] = [];
		const prompts: AuthPrompt[] = [];
		await assert.rejects(
			() =>
				provider.auth.apiKey.login!({
					signal: controller.signal,
					async prompt(prompt) {
						prompts.push(prompt);
						if (prompt.type === "secret") return PERSONAL_KEY;
						if (prompt.message.includes("Create a models")) return "create";
						return "Aborted key";
					},
					notify(event) {
						notices.push(event);
					},
				}),
			/Login cancelled|aborted/,
		);
		const rendered = infoMessages(notices).join("\n");
		assert.match(rendered, /Aborted key/);
		assert.match(rendered, /revoke/i);
		assert.ok(!rendered.includes(PERSONAL_KEY));
	});

	it("leaves everything unchanged when the user cancels after the key was validated", async () => {
		const server = makeServer(happyRoutes());
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction } = makeInteraction((prompt) => {
			if (prompt.type === "secret") return PERSONAL_KEY;
			throw new Error("Login cancelled");
		});

		await assert.rejects(() => provider.auth.apiKey.login!(interaction), /Login cancelled/);
		assert.equal(server.calls.some((call) => call.method === "POST"), false, "no key is created");
	});

	it("never leaks a key in logs, prompts, notices or error messages", async () => {
		const secretError = new Error(`upstream rejected ${PERSONAL_KEY}`);
		const server = makeServer({
			"GET /auth/me": () => {
				throw secretError;
			},
		});
		const provider = await makeProvider({ fetchImpl: server.fetchImpl });
		const { interaction, prompts, notices } = makeInteraction(() => PERSONAL_KEY);

		const logged: string[] = [];
		const originals = { log: console.log, warn: console.warn, error: console.error };
		console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
		console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
		console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
		let errorMessage = "";
		try {
			await assert.rejects(
				() => provider.auth.apiKey.login!(interaction),
				(err: unknown) => {
					errorMessage = err instanceof Error ? err.message : String(err);
					return true;
				},
			);
		} finally {
			console.log = originals.log;
			console.warn = originals.warn;
			console.error = originals.error;
		}

		const rendered = [errorMessage, JSON.stringify(prompts), JSON.stringify(notices), ...logged].join("\n");
		assert.ok(!rendered.includes(PERSONAL_KEY), "the personal key never appears");
	});
});
