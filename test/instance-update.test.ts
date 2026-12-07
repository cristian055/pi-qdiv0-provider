import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	qdiv0PreviewResult,
	qdiv0UpdateResult,
	registerInstanceUpdateCommands,
	registerInstanceUpdateTools,
	type InstanceUpdateOptions,
} from "../src/instance-update.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	type ApiKeyCredential,
} from "../src/provider.ts";

const fakeUserKey = "uk_dummy_do_not_leak_111";
const instanceId = "inst_abc";
const instanceUrl = `${QDIV0_BASE_URL}/instances/${instanceId}`;
const previewUrl = `${instanceUrl}/preview`;

interface Call {
	url: string;
	init: RequestInit;
}

function fakeFetch(status: number, body: unknown, calls: Call[] = []): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init: init ?? {} });
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
}

const personalCredential = {
	type: "api_key",
	env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey },
} as ApiKeyCredential;

interface FakeCtx {
	hasUI: boolean;
	modelRegistry: {
		getApiKeyForProvider: () => Promise<string | undefined>;
		getProviderAuth: () => Promise<undefined>;
	};
	ui: {
		confirm: (title: string, message: string) => Promise<boolean>;
		notify: (text: string, level: string) => void;
	};
	confirms: Array<{ title: string; message: string }>;
	notices: Array<{ text: string; level: string }>;
}

function makeCtx(hasUI = true, accept = true): FakeCtx {
	const confirms: FakeCtx["confirms"] = [];
	const notices: FakeCtx["notices"] = [];
	return {
		hasUI,
		modelRegistry: { getApiKeyForProvider: async () => undefined, getProviderAuth: async () => undefined },
		ui: {
			confirm: async (title, message) => {
				confirms.push({ title, message });
				return accept;
			},
			notify: (text, level) => {
				notices.push({ text, level });
			},
		},
		confirms,
		notices,
	};
}

function options(overrides: Partial<InstanceUpdateOptions> = {}): InstanceUpdateOptions {
	return { readStoredCredential: () => personalCredential, ...overrides };
}

const savedEnv = {
	user: process.env[QDIV0_USER_API_KEY_ENV],
	account: process.env[QDIV0_API_KEY_ENV],
};

beforeEach(() => {
	delete process.env[QDIV0_USER_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
});

afterEach(() => {
	if (savedEnv.user === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = savedEnv.user;
	if (savedEnv.account === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = savedEnv.account;
});

describe("qdiv0UpdateResult", () => {
	it("warns 'nothing to update' with no confirm and no fetch", async () => {
		const calls: Call[] = [];
		const ctx = makeCtx();
		const result = await qdiv0UpdateResult(instanceId, ctx, options({ fetchImpl: fakeFetch(200, {}, calls) }));
		assert.equal(result.level, "warning");
		assert.match(result.text, /nothing to update/i);
		assert.equal(calls.length, 0);
		assert.equal(ctx.confirms.length, 0);
	});

	it("warns with usage when the id is missing", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UpdateResult("", makeCtx(), options({ fetchImpl: fakeFetch(200, {}, calls) }));
		assert.equal(result.level, "warning");
		assert.match(result.text, /\/qdiv0:update <id>/);
		assert.equal(calls.length, 0);
	});

	it("sends exactly one PATCH with only the provided fields after confirming", async () => {
		const calls: Call[] = [];
		const ctx = makeCtx();
		const result = await qdiv0UpdateResult(
			`${instanceId} --serverless true --idle-timeout 600 --max-price 2.5 --region eu-west --gpu RTX-PRO-6000:2`,
			ctx,
			options({ fetchImpl: fakeFetch(200, { id: instanceId }, calls), accountId: () => "acc_1" }),
		);
		assert.equal(result.level, "info");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, instanceUrl);
		assert.equal(calls[0]!.init.method, "PATCH");
		const headers = calls[0]!.init.headers as Record<string, string>;
		assert.equal(headers.Authorization, `Bearer ${fakeUserKey}`);
		assert.equal(headers["X-Account-Id"], "acc_1");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			serverless_enabled: true,
			idle_timeout_seconds: 600,
			smart_max_price_per_hour_eur: 2.5,
			smart_region: "eu-west",
			gpu_preferences: [{ public_gpu_id: "RTX-PRO-6000", count: 2 }],
		});
		assert.equal(ctx.confirms.length, 1);
		const message = ctx.confirms[0]!.message;
		assert.match(message, /serverless_enabled/);
		assert.match(message, /idle_timeout_seconds/);
		assert.match(message, /smart_region/);
		assert.match(message, /RTX-PRO-6000/);
		assert.match(message, /2\.5000 €\/h/);
		assert.match(message, /may change the hourly bill/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("defaults the gpu count to 1", async () => {
		const calls: Call[] = [];
		await qdiv0UpdateResult(
			`${instanceId} --gpu A100`,
			makeCtx(),
			options({ fetchImpl: fakeFetch(200, {}, calls) }),
		);
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			gpu_preferences: [{ public_gpu_id: "A100", count: 1 }],
		});
	});

	it("sends --gguf-file as gguf_model_path", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UpdateResult(
			`${instanceId} --gguf-file Model-Q4_K_M.gguf`,
			makeCtx(),
			options({ fetchImpl: fakeFetch(200, {}, calls) }),
		);
		assert.equal(result.level, "info");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			gguf_model_path: "Model-Q4_K_M.gguf",
		});
	});

	it("adds the GGUF hint on a 400 that requires a GGUF model_path", async () => {
		const result = await qdiv0UpdateResult(
			`${instanceId} --max-price 2`,
			makeCtx(),
			options({
				fetchImpl: fakeFetch(400, { message: "invalid argument: GGUF model_path required" }),
			}),
		);
		assert.equal(result.level, "error");
		assert.ok(result.text.startsWith("Could not update the deployment: "));
		assert.ok(result.text.endsWith(ggufHint));
	});

	it("does not add the GGUF hint on another 400", async () => {
		const result = await qdiv0UpdateResult(
			`${instanceId} --max-price 2`,
			makeCtx(),
			options({ fetchImpl: fakeFetch(400, { message: "invalid payload" }) }),
		);
		assert.equal(result.level, "error");
		assert.ok(!result.text.includes(ggufHint));
	});

	it("makes no request without an interactive UI", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UpdateResult(
			`${instanceId} --serverless false`,
			makeCtx(false),
			options({ fetchImpl: fakeFetch(200, {}, calls) }),
		);
		assert.equal(result.level, "warning");
		assert.equal(calls.length, 0);
	});

	it("makes no request when the user declines", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UpdateResult(
			`${instanceId} --serverless false`,
			makeCtx(true, false),
			options({ fetchImpl: fakeFetch(200, {}, calls) }),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /nothing was changed/);
		assert.equal(calls.length, 0);
	});

	it("tool source needs confirmed=true", async () => {
		const calls: Call[] = [];
		const ctx = makeCtx();
		const opts = options({ fetchImpl: fakeFetch(200, {}, calls) });
		const refused = await qdiv0UpdateResult(`${instanceId} --serverless false`, ctx, opts, { source: "tool" });
		assert.equal(refused.level, "warning");
		assert.equal(calls.length, 0);
		assert.equal(ctx.confirms.length, 0);
		const accepted = await qdiv0UpdateResult(`${instanceId} --serverless false`, ctx, opts, {
			source: "tool",
			confirmed: true,
		});
		assert.equal(accepted.level, "info");
		assert.equal(ctx.confirms.length, 1);
		assert.equal(calls.length, 1);
	});

	it("rejects invalid values without any request", async () => {
		const calls: Call[] = [];
		const opts = options({ fetchImpl: fakeFetch(200, {}, calls) });
		for (const args of [
			`${instanceId} --serverless maybe`,
			`${instanceId} --idle-timeout abc`,
			`${instanceId} --max-price -1`,
			`${instanceId} --bogus 1`,
			`${instanceId} --region`,
		]) {
			const result = await qdiv0UpdateResult(args, makeCtx(), opts);
			assert.equal(result.level, "warning", args);
		}
		assert.equal(calls.length, 0);
	});

	it("reports a 404 as deployment not found", async () => {
		const result = await qdiv0UpdateResult(
			`${instanceId} --serverless true`,
			makeCtx(),
			options({ fetchImpl: fakeFetch(404, { error: "nope" }) }),
		);
		assert.equal(result.level, "error");
		assert.match(result.text, /Deployment not found/);
	});

	it("maps 401 to the personal key message without leaking the key", async () => {
		const result = await qdiv0UpdateResult(
			`${instanceId} --serverless true`,
			makeCtx(),
			options({ fetchImpl: fakeFetch(401, { error: `bad ${fakeUserKey}`.slice(0, 5) }) }),
		);
		assert.equal(result.level, "error");
		assert.match(result.text, /uk_ key/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("warns when no key is configured, without confirming", async () => {
		const ctx = makeCtx();
		const result = await qdiv0UpdateResult(`${instanceId} --serverless true`, ctx, {
			readStoredCredential: () => undefined,
		});
		assert.equal(result.level, "warning");
		assert.match(result.text, /No qdiv0 API key/);
		assert.equal(ctx.confirms.length, 0);
	});
});

const previewFixture = {
	recommended_gpu: { public_gpu_id: "RTX-PRO-6000", display_name: "RTX Pro 6000", price_per_hour_eur: 2.484 },
	compatible_gpus: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
		public_gpu_id: `gpu-${n}`,
		display_name: `GPU ${n}`,
		price_per_hour_eur: n,
	})),
	smart_current_price_per_hour_eur: 2.1,
	smart_recommended_max_price_per_hour_eur: 3.2,
	warnings: ["w1", "w2"],
};

const ggufHint = "This is a GGUF repo: add --gguf-file <file>.";

describe("qdiv0PreviewResult", () => {
	it("posts only the provided fields, needs no confirm and prints the summary", async () => {
		const calls: Call[] = [];
		const ctx = makeCtx(false);
		const result = await qdiv0PreviewResult(
			`${instanceId} --max-price 3 --region eu-west --spot true`,
			ctx,
			options({ fetchImpl: fakeFetch(200, previewFixture, calls) }),
		);
		assert.equal(result.level, "info");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, previewUrl);
		assert.equal(calls[0]!.init.method, "POST");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			smart_max_price_per_hour_eur: 3,
			smart_region: "eu-west",
			smart_allow_spot: true,
		});
		assert.equal(ctx.confirms.length, 0);
		assert.match(result.text, /RTX-PRO-6000/);
		assert.match(result.text, /2\.4840 €\/h/);
		assert.match(result.text, /warnings=2/);
		assert.match(result.text, /gpu-5/);
		assert.ok(!result.text.includes("gpu-6"));
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("sends an empty object when no fields are given", async () => {
		const calls: Call[] = [];
		await qdiv0PreviewResult(instanceId, makeCtx(false), options({ fetchImpl: fakeFetch(200, {}, calls) }));
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {});
	});

	it("sends --gguf-file as gguf_model_path", async () => {
		const calls: Call[] = [];
		const result = await qdiv0PreviewResult(
			`${instanceId} --gguf-file Model-Q4_K_M.gguf`,
			makeCtx(false),
			options({ fetchImpl: fakeFetch(200, previewFixture, calls) }),
		);
		assert.equal(result.level, "info");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			gguf_model_path: "Model-Q4_K_M.gguf",
		});
	});

	it("adds the GGUF hint on a 400 that requires a GGUF model_path", async () => {
		const result = await qdiv0PreviewResult(
			instanceId,
			makeCtx(false),
			options({
				fetchImpl: fakeFetch(400, { message: "invalid argument: GGUF model_path required" }),
			}),
		);
		assert.equal(result.level, "error");
		assert.ok(result.text.startsWith("Could not preview the update: "));
		assert.ok(result.text.endsWith(ggufHint));
	});

	it("does not add the GGUF hint on another 400", async () => {
		const result = await qdiv0PreviewResult(
			instanceId,
			makeCtx(false),
			options({ fetchImpl: fakeFetch(400, { message: "invalid payload" }) }),
		);
		assert.equal(result.level, "error");
		assert.ok(!result.text.includes(ggufHint));
	});

	it("reports a 404 as deployment not found", async () => {
		const result = await qdiv0PreviewResult(
			instanceId,
			makeCtx(false),
			options({ fetchImpl: fakeFetch(404, {}) }),
		);
		assert.match(result.text, /Deployment not found/);
	});

	it("warns on a missing id and an invalid flag value", async () => {
		const calls: Call[] = [];
		const opts = options({ fetchImpl: fakeFetch(200, {}, calls) });
		assert.equal((await qdiv0PreviewResult("", makeCtx(), opts)).level, "warning");
		assert.equal((await qdiv0PreviewResult(`${instanceId} --spot x`, makeCtx(), opts)).level, "warning");
		assert.equal(calls.length, 0);
	});
});

describe("registration", () => {
	it("registers the commands and notifies results", async () => {
		const handlers = new Map<string, (args: string, ctx: FakeCtx) => Promise<void>>();
		registerInstanceUpdateCommands(
			{ registerCommand: (name, o) => void handlers.set(name, o.handler as never) },
			options({ fetchImpl: fakeFetch(200, previewFixture) }),
		);
		assert.deepEqual([...handlers.keys()].sort(), ["qdiv0:preview", "qdiv0:update"]);
		const ctx = makeCtx();
		await handlers.get("qdiv0:preview")!(instanceId, ctx);
		assert.equal(ctx.notices[0]!.level, "info");
	});

	it("registers the tools; qdiv0_update refuses without confirmed", async () => {
		const tools = new Map<string, { parameters: { properties: Record<string, unknown> }; execute: Function }>();
		const calls: Call[] = [];
		registerInstanceUpdateTools(
			{ registerTool: (tool) => void tools.set(tool.name, tool as never) },
			options({ fetchImpl: fakeFetch(200, {}, calls) }),
		);
		assert.deepEqual([...tools.keys()].sort(), ["qdiv0_preview", "qdiv0_update"]);
		assert.ok("confirmed" in tools.get("qdiv0_update")!.parameters.properties);
		assert.ok("gguf_file" in tools.get("qdiv0_update")!.parameters.properties);
		assert.ok("gguf_file" in tools.get("qdiv0_preview")!.parameters.properties);
		const ctx = makeCtx();
		const refused = await tools.get("qdiv0_update")!.execute(
			"1",
			{ id: instanceId, serverless: false },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(calls.length, 0);
		assert.match(refused.content[0].text, /confirmed=true/);
		const ok = await tools.get("qdiv0_update")!.execute(
			"2",
			{ id: instanceId, serverless: false, gpu: ["A100:2"], confirmed: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(calls.length, 1);
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			serverless_enabled: false,
			gpu_preferences: [{ public_gpu_id: "A100", count: 2 }],
		});
		assert.ok(ok.content[0].text.length > 0);
		const preview = await tools.get("qdiv0_preview")!.execute("3", { id: instanceId, spot: false }, undefined, undefined, ctx);
		assert.equal(calls[1]!.url, previewUrl);
		assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { smart_allow_spot: false });
		assert.ok(preview.content[0].text.length > 0);
		const ggufPreview = await tools.get("qdiv0_preview")!.execute(
			"4",
			{ id: instanceId, gguf_file: "Model-Q4_K_M.gguf" },
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(JSON.parse(String(calls[2]!.init.body)), {
			gguf_model_path: "Model-Q4_K_M.gguf",
		});
		assert.ok(ggufPreview.content[0].text.length > 0);
	});
});
