import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	type Qdiv0KeyActionContext,
	qdiv0KeyCreateResult,
	qdiv0KeyRevokeResult,
	qdiv0KeysResult,
	registerApiKeysCommands,
	registerApiKeysTools,
} from "../src/api-keys.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const keysUrl = `${QDIV0_BASE_URL}/api-keys`;
const fakeUserKey = "uk_dummy_do_not_leak_keys_111";
const fakeAccountKey = "env-dummy-account-key-do-not-leak-222";
const fakePlaintext = "uk_dummy_new_plaintext_333";

interface FetchCall {
	url: string;
	method: string;
	body: string | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeFetch(respond: (call: FetchCall) => Response) {
	const calls: FetchCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const call = { url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined };
		calls.push(call);
		return respond(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

interface Notice {
	text: string;
	level: string;
}

function makeCtx(opts: { hasUI?: boolean; answer?: boolean } = {}) {
	const notices: Notice[] = [];
	const confirms: { title: string; message: string }[] = [];
	const ctx = {
		hasUI: opts.hasUI ?? true,
		modelRegistry: {
			getApiKeyForProvider: async () => undefined,
			getProviderAuth: async () => undefined,
		},
		ui: {
			notify: (text: string, level: string) => notices.push({ text, level }),
			confirm: async (title: string, message: string) => {
				confirms.push({ title, message });
				return opts.answer ?? true;
			},
		},
	};
	return { ctx: ctx as unknown as Qdiv0KeyActionContext, notices, confirms };
}

const listPayload = {
	api_keys: [
		{ id: "k1", key_prefix: "uk_abc", created_at: "2026-01-01T00:00:00Z" },
		{ id: "k2", key_prefix: "uk_def", created_at: "2026-01-02T00:00:00Z", revoked_at: "2026-02-01T00:00:00Z" },
	],
};
const createPayload = { id: "k3", key_prefix: "uk_ghi", plaintext_key: fakePlaintext, created_at: "2026-03-01T00:00:00Z" };
const noStored = () => undefined;

const savedEnv = { user: process.env[QDIV0_USER_API_KEY_ENV], account: process.env[QDIV0_API_KEY_ENV] };
beforeEach(() => {
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	process.env[QDIV0_API_KEY_ENV] = fakeAccountKey;
});
afterEach(() => {
	for (const [name, value] of [
		[QDIV0_USER_API_KEY_ENV, savedEnv.user],
		[QDIV0_API_KEY_ENV, savedEnv.account],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function assertNoKeys(...texts: string[]): void {
	for (const t of texts) {
		assert.ok(!t.includes(fakeUserKey), "personal key leaked");
		assert.ok(!t.includes(fakeAccountKey), "account key leaked");
	}
}

describe("qdiv0KeysResult", () => {
	it("lists id, prefix and state without any plaintext", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ api_keys: [{ ...listPayload.api_keys[0], plaintext_key: fakePlaintext }, listPayload.api_keys[1]] }));
		const { ctx } = makeCtx();
		const r = await qdiv0KeysResult("", ctx, { fetchImpl, readStoredCredential: noStored });
		assert.equal(calls[0]!.url, keysUrl);
		assert.equal(calls[0]!.method, "GET");
		assert.match(r.text, /k1 · uk_abc… · active/);
		assert.match(r.text, /k2 · uk_def… · revoked/);
		assert.ok(!r.text.includes(fakePlaintext));
		assertNoKeys(r.text);
	});

	it("redacts plaintext_key in JSON output", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ api_keys: [{ ...listPayload.api_keys[0], plaintext_key: fakePlaintext }] }));
		const r = await qdiv0KeysResult("--json", makeCtx().ctx, { fetchImpl, readStoredCredential: noStored });
		assert.match(r.text, /\[redacted\]/);
		assert.ok(!r.text.includes(fakePlaintext));
	});

	it("maps 401 to the personal key message and hides keys", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ error: "no" }, 401));
		const r = await qdiv0KeysResult("", makeCtx().ctx, { fetchImpl, readStoredCredential: noStored });
		assert.equal(r.level, "error");
		assert.match(r.text, /uk_/);
		assertNoKeys(r.text);
	});
});

describe("qdiv0KeyCreateResult", () => {
	for (const [name, ctxOpts, call] of [
		["no UI", { hasUI: false }, { source: "command" as const }],
		["UI declines", { answer: false }, { source: "command" as const }],
		["tool unconfirmed", {}, { source: "tool" as const }],
	] as const) {
		it(`makes zero requests when gated (${name})`, async () => {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse(createPayload, 201));
			const { ctx } = makeCtx(ctxOpts);
			const r = await qdiv0KeyCreateResult(ctx, { fetchImpl, readStoredCredential: noStored }, call);
			assert.equal(calls.length, 0);
			assert.equal(r.level, "warning");
			assert.equal(r.secret, undefined);
		});
	}

	it("creates after confirm and returns the secret separately", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(createPayload, 201));
		const { ctx, confirms } = makeCtx();
		const r = await qdiv0KeyCreateResult(ctx, { fetchImpl, readStoredCredential: noStored }, { source: "command" });
		assert.equal(confirms.length, 1);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.url, keysUrl);
		assert.equal(r.secret, fakePlaintext);
		assert.ok(!r.text.includes(fakePlaintext));
		assert.match(r.text, /k3/);
		assertNoKeys(r.text);
	});
});

describe("qdiv0KeyRevokeResult", () => {
	it("requires an id and makes no request without one", async () => {
		const { fetchImpl, calls } = makeFetch(() => new Response(null, { status: 204 }));
		const r = await qdiv0KeyRevokeResult("", makeCtx().ctx, { fetchImpl, readStoredCredential: noStored }, { source: "command" });
		assert.equal(calls.length, 0);
		assert.match(r.text, /Usage/);
	});

	it("is gated: no UI, decline, unconfirmed tool", async () => {
		for (const [ctxOpts, call] of [
			[{ hasUI: false }, { source: "command" as const }],
			[{ answer: false }, { source: "command" as const }],
			[{}, { source: "tool" as const }],
		] as const) {
			const { fetchImpl, calls } = makeFetch(() => new Response(null, { status: 204 }));
			const r = await qdiv0KeyRevokeResult("k1", makeCtx(ctxOpts).ctx, { fetchImpl, readStoredCredential: noStored }, call);
			assert.equal(calls.length, 0);
			assert.equal(r.level, "warning");
		}
	});

	it("revokes after a confirm that says it cannot be undone", async () => {
		const { fetchImpl, calls } = makeFetch(() => new Response(null, { status: 204 }));
		const { ctx, confirms } = makeCtx();
		const r = await qdiv0KeyRevokeResult("k/1", ctx, { fetchImpl, readStoredCredential: noStored }, { source: "command" });
		assert.match(confirms[0]!.message, /cannot be undone/);
		assert.equal(calls[0]!.method, "POST");
		assert.equal(calls[0]!.url, `${keysUrl}/k%2F1/revoke`);
		assert.equal(r.text, "Revoked key k/1");
	});

	it("maps 404 to API key not found", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ error: "x" }, 404));
		const r = await qdiv0KeyRevokeResult("zz", makeCtx().ctx, { fetchImpl, readStoredCredential: noStored }, { source: "command" });
		assert.match(r.text, /API key not found/);
		assertNoKeys(r.text);
	});
});

describe("registration", () => {
	it("command create notifies the plaintext key once; tool create never returns it", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse(createPayload, 201));
		const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
		registerApiKeysCommands(
			{ registerCommand: (n, o) => void commands.set(n, o.handler) },
			{ fetchImpl, readStoredCredential: noStored },
		);
		assert.deepEqual([...commands.keys()].sort(), ["qdiv0:key-create", "qdiv0:key-revoke", "qdiv0:keys"]);
		const c = makeCtx();
		await commands.get("qdiv0:key-create")!("", c.ctx);
		assert.ok(c.notices.some((n) => n.text.includes(fakePlaintext)));

		const tools = new Map<string, any>();
		registerApiKeysTools({ registerTool: (t) => void tools.set(t.name, t) }, { fetchImpl, readStoredCredential: noStored });
		assert.deepEqual([...tools.keys()].sort(), ["qdiv0_key_create", "qdiv0_key_revoke", "qdiv0_keys"]);
		const t = makeCtx();
		const out = await tools.get("qdiv0_key_create").execute("id", { confirmed: true }, undefined, undefined, t.ctx);
		const body = JSON.stringify(out);
		assert.ok(!body.includes(fakePlaintext));
		assert.match(body, /k3/);
		assert.match(body, /uk_ghi/);
		assert.match(body, /The full key was shown to the user once and is not available to the agent/);
		assert.ok(t.notices.some((n) => n.text.includes(fakePlaintext)));
	});

	it("tool revoke refuses without confirmed", async () => {
		const { fetchImpl, calls } = makeFetch(() => new Response(null, { status: 204 }));
		const tools = new Map<string, any>();
		registerApiKeysTools({ registerTool: (t) => void tools.set(t.name, t) }, { fetchImpl, readStoredCredential: noStored });
		await tools.get("qdiv0_key_revoke").execute("id", { id: "k1" }, undefined, undefined, makeCtx().ctx);
		assert.equal(calls.length, 0);
	});
});
