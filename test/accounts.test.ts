import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	qdiv0AccountUseResult,
	qdiv0AccountsResult,
	qdiv0ActiveAccount,
	qdiv0MeResult,
	registerAccountsCommands,
	registerAccountsTools,
} from "../src/accounts.ts";
import { MISSING_KEY_MESSAGE, personalKeyMessage } from "../src/http.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const meUrl = `${QDIV0_BASE_URL}/auth/me`;
const accountsUrl = `${QDIV0_BASE_URL}/accounts`;
const currentAccountUrl = `${QDIV0_BASE_URL}/accounts/current`;
const currentMembersUrl = `${QDIV0_BASE_URL}/accounts/current/members`;

const fakeUserKey = "uk_dummy_do_not_leak_accounts_111";
const fakeAccountKey = "env-dummy-account-key-do-not-leak-222";

const mePayload = { email: "dev@example.test", user_id: "usr_42" };
const accountsPayload = {
	memberships: [
		{
			account_id: "acc_1",
			role: "owner",
			user_id: "usr_42",
			created_at_unix: 1700000000,
			account: { id: "acc_1", name: "Alpha", description: "First" },
		},
		{
			account_id: "acc_2",
			role: "member",
			user_id: "usr_42",
			created_at_unix: 1700000001,
			account: { id: "acc_2", name: "Beta", description: "Second" },
			plaintext_key: fakeUserKey,
		},
	],
};
const currentAccountPayload = { id: "acc_1", name: "Alpha", created_at_unix: 1700000000 };
const currentMembersPayload = {
	members: [
		{ account_id: "acc_1", user_id: "usr_42", email: "owner@example.test", role: "owner" },
	],
};
const limitedAccountsHeader =
	"qdiv0 accounts: 1 · showing the current account only; the full list needs the web (https://platform.qdiv0.com)";
const limitedAccountsLine = "* Alpha · id=acc_1 · role=-";

interface FetchCall {
	url: string;
	method: string;
	auth: string | null;
	accountHeader: string | null;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeFetch(respond: (call: FetchCall) => Response): { fetchImpl: typeof fetch; calls: FetchCall[] } {
	const calls: FetchCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const call: FetchCall = {
			url: String(input),
			method: init?.method ?? "GET",
			auth: headers.get("authorization"),
			accountHeader: headers.get("x-account-id"),
		};
		calls.push(call);
		return respond(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

/** Routes the me and accounts endpoints to fixtures; anything else is a test failure. */
function routedFetch(
	overrides: { me?: Response; accounts?: Response; current?: Response; members?: Response } = {},
) {
	return makeFetch((call) => {
		if (call.url === meUrl) return overrides.me ?? jsonResponse(mePayload);
		if (call.url === accountsUrl) return overrides.accounts ?? jsonResponse(accountsPayload);
		if (call.url === currentAccountUrl) return overrides.current ?? jsonResponse(currentAccountPayload);
		if (call.url === currentMembersUrl) return overrides.members ?? jsonResponse(currentMembersPayload);
		return jsonResponse({ error: "unexpected route" }, 404);
	});
}

type Ctx = Parameters<typeof qdiv0MeResult>[1];

function makeCtx(): Ctx {
	return {
		modelRegistry: {
			getApiKeyForProvider: async () => undefined,
			getProviderAuth: async () => undefined,
		},
		ui: { notify: () => {} },
	} as unknown as Ctx;
}

const noStoredCredential = () => undefined;

const savedEnv = {
	user: process.env[QDIV0_USER_API_KEY_ENV],
	account: process.env[QDIV0_API_KEY_ENV],
};

beforeEach(() => {
	qdiv0ActiveAccount.set(undefined);
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	process.env[QDIV0_API_KEY_ENV] = fakeAccountKey;
});

afterEach(() => {
	qdiv0ActiveAccount.set(undefined);
	restoreEnv(QDIV0_USER_API_KEY_ENV, savedEnv.user);
	restoreEnv(QDIV0_API_KEY_ENV, savedEnv.account);
});

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function assertNoKeys(...texts: string[]): void {
	for (const text of texts) {
		assert.ok(!text.includes(fakeUserKey), "personal key leaked");
		assert.ok(!text.includes(fakeAccountKey), "account key leaked");
	}
}

describe("qdiv0 accounts store", () => {
	it("starts empty, keeps the id in memory and clears on undefined or blank", () => {
		assert.equal(qdiv0ActiveAccount.get(), undefined);
		qdiv0ActiveAccount.set("acc_1");
		assert.equal(qdiv0ActiveAccount.get(), "acc_1");
		qdiv0ActiveAccount.set("");
		assert.equal(qdiv0ActiveAccount.get(), undefined);
		qdiv0ActiveAccount.set("acc_2");
		qdiv0ActiveAccount.set(undefined);
		assert.equal(qdiv0ActiveAccount.get(), undefined);
	});
});

describe("/qdiv0:me", () => {
	it("prints the user line and the current account with no account header", async () => {
		const { fetchImpl, calls } = routedFetch();
		const result = await qdiv0MeResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, {
			text: [
				"qdiv0 user: dev@example.test · id=usr_42",
				"qdiv0 account: Alpha · id=acc_1",
			].join("\n"),
			level: "info",
		});
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.url, meUrl);
		assert.equal(calls[0]?.method, "GET");
		assert.equal(calls[0]?.auth, `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]?.accountHeader, null);
		assert.equal(calls[1]?.url, currentAccountUrl);
		assert.equal(calls[1]?.auth, `Bearer ${fakeUserKey}`);
		assert.equal(calls[1]?.accountHeader, null);
		assertNoKeys(result.text);
	});

	it("still prints the user line when the current account cannot be fetched", async () => {
		const { fetchImpl } = routedFetch({ current: jsonResponse({ error: "boom" }, 500) });
		const result = await qdiv0MeResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "qdiv0 user: dev@example.test · id=usr_42", level: "info" });
	});

	it("returns the raw payload as JSON with the key redacted when json is requested", async () => {
		const { fetchImpl } = routedFetch({
			me: jsonResponse({ ...mePayload, plaintext_key: fakeUserKey }),
		});
		const result = await qdiv0MeResult("--json", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.ok(result.text.includes('"user_id": "usr_42"'));
		assert.ok(result.text.includes('"acc_1"'));
		assert.ok(result.text.includes("[redacted]"));
		assertNoKeys(result.text);
	});

	it("warns with the missing key message and makes no request when no key is configured", async () => {
		delete process.env[QDIV0_USER_API_KEY_ENV];
		delete process.env[QDIV0_API_KEY_ENV];
		const { fetchImpl, calls } = routedFetch();
		const result = await qdiv0MeResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: MISSING_KEY_MESSAGE, level: "warning" });
		assert.equal(calls.length, 0);
	});

	it("falls back to the current account and members when /auth/me rejects the API key", async () => {
		const { fetchImpl, calls } = routedFetch({ me: jsonResponse({ error: "unauthorized" }, 401) });
		const result = await qdiv0MeResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			["qdiv0 user: owner@example.test · id=usr_42", "qdiv0 account: Alpha · id=acc_1"].join("\n"),
		);
		assert.deepEqual(calls.map((call) => call.url), [meUrl, currentAccountUrl, currentMembersUrl]);
		assert.equal(calls[1]?.accountHeader, null);
		assert.equal(calls[2]?.accountHeader, "acc_1");
		assertNoKeys(result.text);
	});

	it("returns the fallback identity and account as JSON when json is requested", async () => {
		const { fetchImpl } = routedFetch({ me: jsonResponse({ error: "unauthorized" }, 401) });
		const result = await qdiv0MeResult("--json", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.ok(result.text.includes('"email": "owner@example.test"'));
		assert.ok(result.text.includes('"id": "acc_1"'));
		assertNoKeys(result.text);
	});

	it("explains that a personal key is needed when both /auth/me and the current account reject it with 401", async () => {
		const { fetchImpl, calls } = routedFetch({
			me: jsonResponse({ error: "unauthorized" }, 401),
			current: jsonResponse({ error: "unauthorized" }, 401),
		});
		const result = await qdiv0MeResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: personalKeyMessage("accounts", 401), level: "error" });
		assert.deepEqual(calls.map((call) => call.url), [meUrl, currentAccountUrl]);
		assertNoKeys(result.text);
	});

	it("reports other failures with the HTTP status and no key", async () => {
		const { fetchImpl } = routedFetch({ me: jsonResponse({ error: `boom ${fakeUserKey}` }, 500) });
		const result = await qdiv0MeResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.match(result.text, /HTTP 500/);
		assertNoKeys(result.text);
	});

	it("qdiv0_me tool uses the key-compatible fallback when /auth/me rejects the API key", async () => {
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
		const { fetchImpl } = routedFetch({ me: jsonResponse({ error: "unauthorized" }, 401) });
		registerAccountsTools(
			{
				registerTool(tool) {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);

		const out = await tools.get("qdiv0_me")?.execute("call-1", {}, undefined, undefined, makeCtx());
		assert.equal(
			out?.content[0]?.text,
			["qdiv0 user: owner@example.test · id=usr_42", "qdiv0 account: Alpha · id=acc_1"].join("\n"),
		);
		assertNoKeys(out?.content[0]?.text ?? "");
	});
});

describe("/qdiv0:accounts", () => {
	it("lists memberships and marks the active account with an asterisk", async () => {
		qdiv0ActiveAccount.set("acc_2");
		const { fetchImpl, calls } = routedFetch();
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			[
				"qdiv0 accounts: 2",
				"  Alpha · id=acc_1 · role=owner",
				"* Beta · id=acc_2 · role=member",
			].join("\n"),
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.url, accountsUrl);
		assert.equal(calls[0]?.accountHeader, "acc_2");
		assertNoKeys(result.text);
	});

	it("sends the active account as X-Account-Id from the qdiv0_accounts tool", async () => {
		const tools = new Map<string, { execute: Function }>();
		const { fetchImpl, calls } = routedFetch();
		registerAccountsTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential, accountId: () => "acc_7" },
		);

		const out = await tools.get("qdiv0_accounts")?.execute("call-1", {}, undefined, undefined, makeCtx());
		assert.equal(out.content[0].text.includes("qdiv0 accounts: 2"), true);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.url, accountsUrl);
		assert.equal(calls[0]?.auth, `Bearer ${fakeUserKey}`);
		assert.equal(calls[0]?.accountHeader, "acc_7");
		assertNoKeys(out.content[0].text);
	});

	it("uses the accountId option to mark the active account when the store is empty", async () => {
		const { fetchImpl } = routedFetch();
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
			accountId: () => "acc_1",
		});

		assert.ok(result.text.includes("* Alpha · id=acc_1 · role=owner"));
		assert.ok(result.text.includes("  Beta · id=acc_2 · role=member"));
	});

	it("shows the current account and says the full list needs the web when the list rejects the API key", async () => {
		const { fetchImpl, calls } = routedFetch({
			accounts: jsonResponse({ error: "missing credentials" }, 401),
		});
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.equal(result.text, [limitedAccountsHeader, limitedAccountsLine].join("\n"));
		assert.deepEqual(calls.map((call) => call.url), [accountsUrl, currentAccountUrl]);
		assert.equal(calls[1]?.auth, `Bearer ${fakeUserKey}`);
		assertNoKeys(result.text);
	});

	it("qdiv0_accounts tool falls back to the current account when the list rejects the API key", async () => {
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ error: "missing credentials" }, 401),
		});
		registerAccountsTools(
			{
				registerTool(tool) {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);

		const out = await tools.get("qdiv0_accounts")?.execute("call-1", {}, undefined, undefined, makeCtx());
		assert.equal(out?.content[0]?.text, [limitedAccountsHeader, limitedAccountsLine].join("\n"));
		assertNoKeys(out?.content[0]?.text ?? "");
	});

	it("treats an empty account list as a valid answer, not a tool error", async () => {
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>();
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ memberships: [] }),
			current: jsonResponse({ error: "not found" }, 404),
		});
		registerAccountsTools(
			{
				registerTool(tool) {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl, readStoredCredential: noStoredCredential },
		);
		const out = await tools.get("qdiv0_accounts")?.execute("call-1", {}, undefined, undefined, makeCtx());
		assert.equal(out?.content[0]?.text, "No qdiv0 accounts were found for this personal key.");
		assert.notEqual(out?.isError, true);
	});

	it("returns the limited fallback as JSON when json is requested", async () => {
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ error: "missing credentials" }, 401),
		});
		const result = await qdiv0AccountsResult("--json", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.ok(result.text.includes('"limited": true'));
		assert.ok(result.text.includes('"id": "acc_1"'));
		assert.ok(result.text.includes("full list needs the web"));
		assertNoKeys(result.text);
	});

	it("falls back to the current account when the list is empty", async () => {
		const { fetchImpl } = routedFetch({ accounts: jsonResponse({ memberships: [] }) });
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.equal(result.text, [limitedAccountsHeader, limitedAccountsLine].join("\n"));
	});

	it("warns instead of returning an empty success when no account can be found", async () => {
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ memberships: [] }),
			current: jsonResponse({ error: "not found" }, 404),
		});
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "warning");
		assert.match(result.text, /No qdiv0 accounts were found/);
		assert.ok(!result.text.startsWith("qdiv0 accounts: 0"));
	});

	it("returns the payload as JSON with the key redacted when json is requested", async () => {
		const { fetchImpl } = routedFetch();
		const result = await qdiv0AccountsResult("--json", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.ok(result.text.includes('"memberships"'));
		assert.ok(result.text.includes("[redacted]"));
		assertNoKeys(result.text);
	});

	it("caps JSON output at 8000 characters with a truncation suffix", async () => {
		const longName = "x".repeat(9000);
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({
				memberships: [{ account_id: "acc_1", role: "owner", account: { name: longName } }],
			}),
		});
		const result = await qdiv0AccountsResult("--json", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.ok(result.text.endsWith("…(truncated)"));
		assert.equal(result.text.length, 8000 + "…(truncated)".length);
	});

	it("explains that a personal key is needed when both the list and current account reject it with 401", async () => {
		const { fetchImpl, calls } = routedFetch({
			accounts: jsonResponse({ error: "unauthorized" }, 401),
			current: jsonResponse({ error: "unauthorized" }, 401),
		});
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: personalKeyMessage("accounts", 401), level: "error" });
		assert.deepEqual(calls.map((call) => call.url), [accountsUrl, currentAccountUrl]);
		assertNoKeys(result.text);
	});

	it("reports other failures with the HTTP status and no key", async () => {
		const { fetchImpl } = routedFetch({ accounts: jsonResponse({ error: "boom" }, 500) });
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.equal(result.text, "Could not fetch qdiv0 accounts: qdiv0 accounts request returned HTTP 500: boom");
		assertNoKeys(result.text);
	});

	it("redacts the personal key from other failure messages", async () => {
		const { fetchImpl } = routedFetch({ accounts: jsonResponse({ error: `boom ${fakeUserKey}` }, 500) });
		const result = await qdiv0AccountsResult("", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.match(result.text, /HTTP 500/);
		assertNoKeys(result.text);
	});
});

describe("/qdiv0:account-use", () => {
	it("sets the active account when the id is one of the memberships", async () => {
		const { fetchImpl, calls } = routedFetch();
		const result = await qdiv0AccountUseResult("acc_2", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "qdiv0 active account: Beta · id=acc_2", level: "info" });
		assert.equal(qdiv0ActiveAccount.get(), "acc_2");
		assert.equal(calls[0]?.url, accountsUrl);
		assert.equal(calls[0]?.accountHeader, null);
	});

	it("warns and leaves the store unchanged when the id is not a membership", async () => {
		qdiv0ActiveAccount.set("acc_1");
		const { fetchImpl } = routedFetch();
		const result = await qdiv0AccountUseResult("acc_999", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "warning");
		assert.ok(result.text.startsWith("Unknown account id"));
		assert.equal(qdiv0ActiveAccount.get(), "acc_1");
		assert.ok(!result.text.includes("acc_999"));
	});

	it("selects the current account by id when the list rejects the API key", async () => {
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ error: "unauthorized" }, 401),
		});
		const result = await qdiv0AccountUseResult("acc_1", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "qdiv0 active account: Alpha · id=acc_1", level: "info" });
		assert.equal(qdiv0ActiveAccount.get(), "acc_1");
	});

	it("warns and explains the limited list when another id is requested with an API key", async () => {
		qdiv0ActiveAccount.set("acc_existing");
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ error: "unauthorized" }, 401),
		});
		const result = await qdiv0AccountUseResult("acc_999", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "warning");
		assert.ok(result.text.startsWith("Unknown account id"));
		assert.ok(result.text.includes("full list needs the web"));
		assert.equal(qdiv0ActiveAccount.get(), "acc_existing");
		assert.ok(!result.text.includes("acc_999"));
	});

	it("returns the usage warning without any request when no id is given", async () => {
		const { fetchImpl, calls } = routedFetch();
		const result = await qdiv0AccountUseResult("   ", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: "Usage: /qdiv0:account-use <account_id>", level: "warning" });
		assert.equal(calls.length, 0);
		assert.equal(qdiv0ActiveAccount.get(), undefined);
	});

	it("warns with the missing key message and keeps the store unchanged without a key", async () => {
		delete process.env[QDIV0_USER_API_KEY_ENV];
		delete process.env[QDIV0_API_KEY_ENV];
		const { fetchImpl, calls } = routedFetch();
		const result = await qdiv0AccountUseResult("acc_1", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: MISSING_KEY_MESSAGE, level: "warning" });
		assert.equal(calls.length, 0);
		assert.equal(qdiv0ActiveAccount.get(), undefined);
	});

	it("explains that a personal key is needed on 403 and leaves the store unchanged", async () => {
		const { fetchImpl } = routedFetch({
			accounts: jsonResponse({ error: "forbidden" }, 403),
			current: jsonResponse({ error: "forbidden" }, 403),
		});
		const result = await qdiv0AccountUseResult("acc_1", makeCtx(), {
			fetchImpl,
			readStoredCredential: noStoredCredential,
		});

		assert.deepEqual(result, { text: personalKeyMessage("accounts", 403), level: "error" });
		assert.equal(qdiv0ActiveAccount.get(), undefined);
	});
});

describe("accounts registration", () => {
	it("registers the three commands with their descriptions", async () => {
		const commands = new Map<string, { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }>();
		const notifications: Array<{ text: string; level: string }> = [];
		registerAccountsCommands(
			{
				registerCommand(name, options) {
					commands.set(name, options as never);
				},
			},
			{ fetchImpl: routedFetch().fetchImpl, readStoredCredential: noStoredCredential },
		);

		assert.deepEqual([...commands.keys()].sort(), ["qdiv0:account-use", "qdiv0:accounts", "qdiv0:me"]);
		const ctx = {
			...makeCtx(),
			ui: { notify: (text: string, level: string) => notifications.push({ text, level }) },
		} as unknown as Ctx;
		await commands.get("qdiv0:me")?.handler("", ctx);
		assert.deepEqual(notifications.at(-1), {
			text: [
				"qdiv0 user: dev@example.test · id=usr_42",
				"qdiv0 account: Alpha · id=acc_1",
			].join("\n"),
			level: "info",
		});
	});

	it("registers qdiv0_me and qdiv0_accounts tools that return the same text as the commands", async () => {
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
		registerAccountsTools(
			{
				registerTool(tool) {
					tools.set(tool.name, tool as never);
				},
			},
			{ fetchImpl: routedFetch().fetchImpl, readStoredCredential: noStoredCredential },
		);

		assert.deepEqual([...tools.keys()].sort(), ["qdiv0_accounts", "qdiv0_me"]);
		assert.equal(tools.has("qdiv0_account_use"), false);

		const me = await tools.get("qdiv0_me")?.execute("call-1", {}, undefined, undefined, makeCtx());
		assert.equal(
			me?.content[0]?.text,
			["qdiv0 user: dev@example.test · id=usr_42", "qdiv0 account: Alpha · id=acc_1"].join("\n"),
		);

		const accounts = await tools.get("qdiv0_accounts")?.execute(
			"call-2",
			{ json: true },
			undefined,
			undefined,
			makeCtx(),
		);
		assert.ok(accounts?.content[0]?.text.includes('"memberships"'));
		assertNoKeys(accounts?.content[0]?.text ?? "");
	});
});
