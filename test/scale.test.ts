import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	qdiv0ScaleResult,
	registerScaleCommands,
	registerScaleTools,
	type ScaleOptions,
} from "../src/scale.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	type ApiKeyCredential,
} from "../src/provider.ts";

const fakeUserKey = "uk_dummy_do_not_leak_111";
const instanceUrl = `${QDIV0_BASE_URL}/instances/inst_abc`;
const scaleUrl = `${QDIV0_BASE_URL}/replica-sets/rs_1/scale`;

interface Call {
	url: string;
	init: RequestInit;
}

function router(
	routes: Record<string, { status: number; body: unknown }>,
	calls: Call[],
): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		calls.push({ url, init: init ?? {} });
		const route = routes[`${init?.method ?? "GET"} ${url}`] ?? { status: 404, body: {} };
		return new Response(JSON.stringify(route.body), {
			status: route.status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
}

const instance = { id: "inst_abc", replica_set_id: "rs_1", public_price_per_hour_eur: 2.5 };

const personalCredential = {
	type: "api_key",
	env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey },
} as ApiKeyCredential;

function ctx(opts: { hasUI?: boolean; accept?: boolean; messages?: string[] } = {}) {
	return {
		hasUI: opts.hasUI ?? true,
		ui: {
			confirm: async (_title: string, message: string) => {
				opts.messages?.push(message);
				return opts.accept ?? true;
			},
			notify: () => {},
		},
		modelRegistry: {
			getApiKeyForProvider: async () => undefined,
			getProviderAuth: async () => undefined,
		},
	};
}

function options(fetchImpl: typeof fetch, extra: Partial<ScaleOptions> = {}): ScaleOptions {
	return { fetchImpl, readStoredCredential: () => personalCredential, ...extra };
}

const okRoutes = {
	[`GET ${instanceUrl}`]: { status: 200, body: instance },
	[`POST ${scaleUrl}`]: { status: 200, body: { desired_replicas: 3 } },
};

const saved = {
	user: process.env[QDIV0_USER_API_KEY_ENV],
	account: process.env[QDIV0_API_KEY_ENV],
};
beforeEach(() => {
	delete process.env[QDIV0_USER_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
});
afterEach(() => {
	if (saved.user === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = saved.user;
	if (saved.account === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = saved.account;
});

describe("qdiv0ScaleResult", () => {
	it("posts exactly once with desired_replicas after confirmation", async () => {
		const calls: Call[] = [];
		const messages: string[] = [];
		const result = await qdiv0ScaleResult("inst_abc 3", ctx({ messages }), options(router(okRoutes, calls)));
		assert.equal(result.level, "info");
		const posts = calls.filter((c) => c.init.method === "POST");
		assert.equal(posts.length, 1);
		assert.equal(posts[0]!.url, scaleUrl);
		assert.deepEqual(JSON.parse(String(posts[0]!.init.body)), { desired_replicas: 3 });
		assert.match(messages[0]!, /billed per second/);
		assert.match(messages[0]!, /2\.5000 €\/h/);
		assert.match(messages[0]!, /7\.5000 €\/h/);
		assert.ok(!JSON.stringify([result, messages]).includes(fakeUserKey));
	});

	it("rejects invalid replicas and missing args without fetching", async () => {
		for (const args of ["inst_abc 21", "inst_abc -1", "inst_abc 1.5", "inst_abc x", "inst_abc", ""]) {
			const calls: Call[] = [];
			const result = await qdiv0ScaleResult(args, ctx(), options(router(okRoutes, calls)));
			assert.equal(result.level, "warning", args);
			assert.equal(calls.length, 0, args);
		}
	});

	it("warns and does not write when the instance has no replica set", async () => {
		const calls: Call[] = [];
		const routes = { [`GET ${instanceUrl}`]: { status: 200, body: { id: "inst_abc" } } };
		const result = await qdiv0ScaleResult("inst_abc 2", ctx(), options(router(routes, calls)));
		assert.equal(result.level, "warning");
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
	});

	it("only reads when there is no UI or the user declines", async () => {
		for (const c of [ctx({ hasUI: false }), ctx({ accept: false })]) {
			const calls: Call[] = [];
			const result = await qdiv0ScaleResult("inst_abc 2", c, options(router(okRoutes, calls)));
			assert.equal(result.level, "warning");
			assert.deepEqual(calls.map((x) => x.init.method ?? "GET"), ["GET"]);
		}
	});

	it("scaling to 0 also confirms", async () => {
		const calls: Call[] = [];
		const result = await qdiv0ScaleResult("inst_abc 0", ctx({ accept: false }), options(router(okRoutes, calls)));
		assert.equal(result.level, "warning");
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
	});

	it("tool source requires confirmed=true", async () => {
		const calls: Call[] = [];
		const result = await qdiv0ScaleResult(
			"inst_abc 2",
			ctx(),
			options(router(okRoutes, calls), { source: "tool", confirmed: false }),
		);
		assert.equal(result.level, "warning");
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
	});

	it("reports API failures without leaking the key", async () => {
		const calls: Call[] = [];
		const routes = {
			...okRoutes,
			[`POST ${scaleUrl}`]: { status: 402, body: { error: "insufficient balance" } },
		};
		const result = await qdiv0ScaleResult("inst_abc 2", ctx(), options(router(routes, calls)));
		assert.equal(result.level, "error");
		assert.match(result.text, /402/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("maps 401 and 403 to the personal key message without leaking the key", async () => {
		for (const [method, status] of [["GET", 401], ["POST", 403]] as const) {
			const calls: Call[] = [];
			const url = method === "GET" ? instanceUrl : scaleUrl;
			const routes = { ...okRoutes, [`${method} ${url}`]: { status, body: { error: "denied" } } };
			const result = await qdiv0ScaleResult("inst_abc 2", ctx(), options(router(routes, calls)));
			assert.equal(result.level, "error", `${method} ${status}`);
			assert.match(result.text, /uk_/, `${method} ${status}`);
			assert.ok(!result.text.includes(fakeUserKey));
		}
	});

	it("reports 404 on the lookup without writing", async () => {
		const calls: Call[] = [];
		const routes = { [`GET ${instanceUrl}`]: { status: 404, body: { error: "not found" } } };
		const result = await qdiv0ScaleResult("inst_abc 2", ctx(), options(router(routes, calls)));
		assert.equal(result.level, "error");
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("reports a 5xx on the scale call with the status", async () => {
		const calls: Call[] = [];
		const routes = { ...okRoutes, [`POST ${scaleUrl}`]: { status: 503, body: { error: "unavailable" } } };
		const result = await qdiv0ScaleResult("inst_abc 2", ctx(), options(router(routes, calls)));
		assert.equal(result.level, "error");
		assert.match(result.text, /503/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("does not write and does not throw when the signal is aborted", async () => {
		const calls: Call[] = [];
		const controller = new AbortController();
		controller.abort();
		const inner = router(okRoutes, calls);
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
			return inner(input as RequestInfo, init);
		}) as typeof fetch;
		const result = await qdiv0ScaleResult("inst_abc 2", ctx(), options(fetchImpl), controller.signal);
		assert.ok(result.level === "error" || result.level === "warning");
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
		assert.ok(!result.text.includes(fakeUserKey));
	});
});

describe("registration", () => {
	it("registers the command and the tool", async () => {
		const commands: string[] = [];
		registerScaleCommands({ registerCommand: (name) => void commands.push(name) }, {});
		assert.deepEqual(commands, ["qdiv0:scale"]);

		const calls: Call[] = [];
		let tool: any;
		registerScaleTools({ registerTool: (t) => void (tool = t) }, options(router(okRoutes, calls)));
		assert.equal(tool.name, "qdiv0_scale");
		assert.deepEqual(tool.parameters.required, ["id", "replicas", "confirmed"]);
		const out = await tool.execute("c", { id: "inst_abc", replicas: 3, confirmed: true }, undefined, undefined, ctx());
		assert.match(out.content[0].text, /3/);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 1);
		const bad = await tool.execute("c", { id: "inst_abc", replicas: "3", confirmed: true }, undefined, undefined, ctx());
		assert.match(bad.content[0].text, /replicas/i);
	});
});
