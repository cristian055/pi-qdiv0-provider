import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	qdiv0DeleteResult,
	qdiv0StartResult,
	qdiv0StopResult,
	registerInstanceLifecycleCommands,
	registerInstanceLifecycleTools,
} from "../src/instance-lifecycle.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const fakeKey = "uk_dummy_do_not_leak_111";

interface Call {
	url: string;
	method: string;
}

function mockFetch(responses: Array<{ status: number; body?: unknown }>) {
	const calls: Call[] = [];
	let i = 0;
	const impl = (async (url: string, init: RequestInit) => {
		calls.push({ url: String(url), method: String(init.method) });
		const next = responses[Math.min(i++, responses.length - 1)]!;
		return new Response(next.body === undefined ? null : JSON.stringify(next.body), {
			status: next.status,
		});
	}) as unknown as typeof fetch;
	return { calls, impl };
}

function makeCtx(hasUI: boolean, accept = true) {
	const confirms: Array<{ title: string; message: string }> = [];
	const ctx = {
		hasUI,
		modelRegistry: { getApiKeyForProvider: async () => undefined },
		ui: {
			confirm: async (title: string, message: string) => {
				confirms.push({ title, message });
				return accept;
			},
			notify: () => {},
		},
	} as never;
	return { ctx, confirms };
}

const actions = [
	{ name: "start", fn: qdiv0StartResult, method: "POST", suffix: "/start", ok: { status: 200, body: { id: "i1", state: "pending" } } },
	{ name: "stop", fn: qdiv0StopResult, method: "POST", suffix: "/stop", ok: { status: 200, body: { id: "i1", state: "stopped" } } },
	{ name: "delete", fn: qdiv0DeleteResult, method: "DELETE", suffix: "", ok: { status: 204 } },
] as const;

let saved: string | undefined;
beforeEach(() => {
	saved = process.env[QDIV0_USER_API_KEY_ENV];
	process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
});
afterEach(() => {
	if (saved === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = saved;
});

for (const a of actions) {
	describe(`qdiv0 ${a.name}`, () => {
		it("makes no request without a UI", async () => {
			const f = mockFetch([a.ok]);
			const { ctx } = makeCtx(false);
			const r = await a.fn("i1", {}, ctx, { source: "command", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined });
			assert.equal(f.calls.length, 0);
			assert.equal(r.level, "warning");
			assert.match(r.text, /interactive/);
		});

		it("tool without confirmed=true makes no request", async () => {
			const f = mockFetch([a.ok]);
			const { ctx, confirms } = makeCtx(true);
			const r = await a.fn("i1", {}, ctx, { source: "tool", confirmed: false, fetchImpl: f.impl, readStoredCredential: async () => undefined });
			assert.equal(f.calls.length, 0);
			assert.equal(confirms.length, 0);
			assert.equal(r.level, "warning");
		});

		it("confirmed=true but UI declines makes no request", async () => {
			const f = mockFetch([a.ok]);
			const { ctx, confirms } = makeCtx(true, false);
			const r = await a.fn("i1", {}, ctx, { source: "tool", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined });
			assert.equal(confirms.length, 1);
			assert.equal(f.calls.length, 0);
			assert.match(r.text, /cancelled/);
		});

		it("sends exactly one request with an encoded id", async () => {
			const f = mockFetch([a.ok]);
			const { ctx } = makeCtx(true);
			const r = await a.fn("a/b c", {}, ctx, { source: "tool", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined });
			assert.equal(f.calls.length, 1);
			assert.equal(f.calls[0]!.method, a.method);
			assert.equal(f.calls[0]!.url, `${QDIV0_BASE_URL}/instances/a%2Fb%20c${a.suffix}`);
			assert.equal(r.level, "info");
			assert.ok(!r.text.includes(fakeKey));
		});

		it("empty id gives a usage warning without confirm or fetch", async () => {
			const f = mockFetch([a.ok]);
			const { ctx, confirms } = makeCtx(true);
			const r = await a.fn("  ", {}, ctx, { source: "command", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined });
			assert.equal(f.calls.length, 0);
			assert.equal(confirms.length, 0);
			assert.equal(r.level, "warning");
			assert.match(r.text, /Usage/);
		});

		it("maps 402, 403 and 404 to readable messages without the key", async () => {
			for (const status of [402, 403, 404]) {
				const f = mockFetch([{ status, body: { error: "nope" } }]);
				const { ctx } = makeCtx(true);
				const r = await a.fn("i1", {}, ctx, { source: "command", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined });
				assert.equal(r.level, "error");
				assert.ok(!r.text.includes(fakeKey));
				if (status === 402) assert.match(r.text, /insufficient balance/);
				if (status === 404) assert.match(r.text, /not found/);
				if (status === 403) assert.match(r.text, /uk_/);
			}
		});
	});
}

describe("messages", () => {
	it("start mentions per-second billing and stop/delete texts", async () => {
		const f = mockFetch([{ status: 200, body: { id: "i1", state: "pending" } }]);
		const { ctx, confirms } = makeCtx(true);
		const r = await qdiv0StartResult("i1", {}, ctx, { source: "command", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined });
		assert.match(confirms[0]!.message, /billed per second/);
		assert.match(r.text, /Started deployment i1/);

		const g = mockFetch([{ status: 204 }]);
		const d = makeCtx(true);
		const rd = await qdiv0DeleteResult("i1", {}, d.ctx, { source: "command", confirmed: true, fetchImpl: g.impl, readStoredCredential: async () => undefined });
		assert.match(d.confirms[0]!.message, /cannot be undone/);
		assert.equal(rd.text, "Deleted deployment i1");
	});
});

describe("--wait", () => {
	it("polls only after a successful start", async () => {
		const f = mockFetch([
			{ status: 200, body: { id: "i1", state: "pending" } },
			{ status: 200, body: { id: "i1", state: "running" } },
		]);
		const { ctx } = makeCtx(true);
		const r = await qdiv0StartResult("i1", { wait: true }, ctx, {
			source: "command", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined, sleep: async () => {},
		});
		assert.deepEqual(f.calls.map((c) => c.method), ["POST", "GET"]);
		assert.match(r.text, /running/);
	});

	it("polls for stopped after stop and never after a failure", async () => {
		const f = mockFetch([
			{ status: 200, body: { id: "i1", state: "stopping" } },
			{ status: 200, body: { id: "i1", state: "stopped" } },
		]);
		const { ctx } = makeCtx(true);
		const r = await qdiv0StopResult("i1", { wait: true }, ctx, {
			source: "command", confirmed: true, fetchImpl: f.impl, readStoredCredential: async () => undefined, sleep: async () => {},
		});
		assert.match(r.text, /stopped/);

		const g = mockFetch([{ status: 402 }]);
		await qdiv0StartResult("i1", { wait: true }, ctx, {
			source: "command", confirmed: true, fetchImpl: g.impl, readStoredCredential: async () => undefined, sleep: async () => {},
		});
		assert.equal(g.calls.length, 1);
	});
});

describe("registration", () => {
	it("registers commands that parse --wait and notify", async () => {
		const handlers = new Map<string, (args: string, ctx: never) => Promise<void>>();
		const f = mockFetch([{ status: 200, body: { id: "i1", state: "running" } }, { status: 200, body: { id: "i1", state: "running" } }]);
		registerInstanceLifecycleCommands(
			{ registerCommand: (n: string, o: { handler: never }) => handlers.set(n, o.handler) } as never,
			{ fetchImpl: f.impl, readStoredCredential: async () => undefined, sleep: async () => {} },
		);
		assert.deepEqual([...handlers.keys()].sort(), ["qdiv0:delete", "qdiv0:start", "qdiv0:stop"]);
		const notes: string[] = [];
		const { ctx } = makeCtx(true);
		(ctx as { ui: { notify: (t: string) => void } }).ui.notify = (t) => notes.push(t);
		await handlers.get("qdiv0:start")!("i1 --wait", ctx);
		assert.equal(f.calls.length, 2);
		assert.equal(notes.length, 1);
	});

	it("registers tools that need confirmed=true", async () => {
		const tools = new Map<string, any>();
		const f = mockFetch([{ status: 204 }]);
		registerInstanceLifecycleTools(
			{ registerTool: (t: { name: string }) => tools.set(t.name, t) } as never,
			{ fetchImpl: f.impl, readStoredCredential: async () => undefined },
		);
		assert.deepEqual([...tools.keys()].sort(), ["qdiv0_delete", "qdiv0_start", "qdiv0_stop"]);
		const { ctx } = makeCtx(true);
		const refused = await tools.get("qdiv0_delete").execute("c", { id: "i1" }, undefined, undefined, ctx);
		assert.equal(f.calls.length, 0);
		assert.match(refused.content[0].text, /confirmed/);
		const done = await tools.get("qdiv0_delete").execute("c", { id: "i1", confirmed: true }, undefined, undefined, ctx);
		assert.equal(f.calls.length, 1);
		assert.equal(done.content[0].text, "Deleted deployment i1");
	});
});
