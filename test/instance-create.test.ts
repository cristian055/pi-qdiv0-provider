import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	buildCreateBody,
	parseCreateArgs,
	qdiv0CreateResult,
	registerInstanceCreateCommands,
	registerInstanceCreateTools,
	type InstanceCreateOptions,
} from "../src/instance-create.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	type ApiKeyCredential,
} from "../src/provider.ts";

const fakeUserKey = "uk_dummy_do_not_leak_111";
const createUrl = `${QDIV0_BASE_URL}/instances`;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Call {
	url: string;
	init: RequestInit;
}

function fakeFetch(status: number, body: unknown, calls: Call[]): typeof fetch {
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

interface Ui {
	confirms: Array<{ title: string; message: string }>;
	notices: Array<{ message: string; type?: string }>;
}

function makeCtx(hasUI: boolean, answer: boolean | Error = true) {
	const ui: Ui = { confirms: [], notices: [] };
	const ctx = {
		hasUI,
		modelRegistry: {
			getApiKeyForProvider: async () => undefined,
			getProviderAuth: async () => undefined,
		},
		ui: {
			notify(message: string, type?: string) {
				ui.notices.push({ message, type });
			},
			async confirm(title: string, message: string) {
				ui.confirms.push({ title, message });
				if (answer instanceof Error) throw answer;
				return answer;
			},
		},
	};
	return { ctx, ui };
}

function options(calls: Call[], status = 201, body: unknown = created): InstanceCreateOptions {
	return {
		readStoredCredential: () => personalCredential,
		fetchImpl: fakeFetch(status, body, calls),
	};
}

const created = { id: "inst_new", name: "qwen-prod", state: "pending" };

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

describe("parseCreateArgs and buildCreateBody", () => {
	it("defaults runtime_preset to balanced", () => {
		const parsed = parseCreateArgs("Qwen/Qwen3-8B");
		assert.equal(parsed.error, undefined);
		assert.deepEqual(buildCreateBody(parsed), {
			huggingface_repo_id: "Qwen/Qwen3-8B",
			runtime_preset: "balanced",
		});
	});

	it("maps --gpu a100:2 to gpu_preferences", () => {
		const body = buildCreateBody(parseCreateArgs("Qwen/Qwen3-8B --gpu a100:2 --gpu h100"));
		assert.deepEqual(body.gpu_preferences, [
			{ public_gpu_id: "a100", count: 2 },
			{ public_gpu_id: "h100", count: 1 },
		]);
	});

	it("maps the remaining flags to spec fields", () => {
		const body = buildCreateBody(
			parseCreateArgs(
				"Qwen/Qwen3-8B --name qwen-prod --serving-name qwen3 --serverless --idle-timeout 900 --region eu-west --max-price 2.5 --min-tflops 100 --min-gpu-class pro",
			),
		);
		assert.deepEqual(body, {
			huggingface_repo_id: "Qwen/Qwen3-8B",
			runtime_preset: "balanced",
			name: "qwen-prod",
			serving_name: "qwen3",
			serverless_enabled: true,
			idle_timeout_seconds: 900,
			smart_region: "eu-west",
			smart_max_price_per_hour_eur: 2.5,
			smart_min_total_tflops: 100,
			smart_min_gpu_class: "pro",
		});
	});

	it("names the flag of an invalid number", () => {
		for (const [args, flag] of [
			["r --idle-timeout abc", "--idle-timeout"],
			["r --max-price x", "--max-price"],
			["r --gpu a100:zero", "--gpu"],
			["r --gpu a100:0", "--gpu"],
			["r --min-tflops nope", "--min-tflops"],
			["r --max-price", "--max-price"],
		] as const) {
			assert.equal(parseCreateArgs(args).error?.flag, flag, args);
		}
	});
});

describe("qdiv0CreateResult", () => {
	it("warns with usage and does nothing when the repo id is missing", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("--name x", ctx, options(calls));
		assert.equal(result.level, "warning");
		assert.match(result.text, /Usage: \/qdiv0:create <huggingface-repo-id>/);
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	it("warns naming the flag for an invalid value, without confirming", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("r --idle-timeout abc", ctx, options(calls));
		assert.equal(result.level, "warning");
		assert.match(result.text, /--idle-timeout/);
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	it("refuses without UI", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(false);
		const result = await qdiv0CreateResult("r", ctx, { ...options(calls), source: "command" });
		assert.equal(result.level, "warning");
		assert.equal(calls.length, 0);
	});

	it("refuses a tool call without confirmed", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("r", ctx, { ...options(calls), source: "tool" });
		assert.equal(result.level, "warning");
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	for (const answer of [false, new Error("boom")]) {
		it(`does not post when the UI answers ${String(answer)}`, async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true, answer);
			const result = await qdiv0CreateResult("r", ctx, {
				...options(calls),
				source: "tool",
				confirmed: true,
			});
			assert.equal(result.level, "warning");
			assert.equal(calls.length, 0);
		});
	}

	it("posts once with an idempotency key and the expected body after confirming", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult(
			"Qwen/Qwen3-8B --gpu a100:2 --max-price 2.5 --name qwen-prod",
			ctx,
			{ ...options(calls), source: "command" },
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, createUrl);
		assert.equal(calls[0]!.init.method, "POST");
		const headers = calls[0]!.init.headers as Record<string, string>;
		assert.match(headers["Idempotency-Key"]!, uuidPattern);
		assert.equal(headers.Authorization, `Bearer ${fakeUserKey}`);
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			huggingface_repo_id: "Qwen/Qwen3-8B",
			runtime_preset: "balanced",
			name: "qwen-prod",
			gpu_preferences: [{ public_gpu_id: "a100", count: 2 }],
			smart_max_price_per_hour_eur: 2.5,
		});
		assert.equal(ui.confirms.length, 1);
		const message = ui.confirms[0]!.message;
		assert.match(message, /Qwen\/Qwen3-8B/);
		assert.match(message, /a100/);
		assert.match(message, /2\.5/);
		assert.match(message, /billed per second while active/);
		assert.equal(result.level, "info");
		assert.match(result.text, /inst_new/);
		assert.match(result.text, /qwen-prod/);
		assert.match(result.text, /pending/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	const keyOf = (c: Call) => (c.init.headers as Record<string, string>)["Idempotency-Key"];

	it("reuses the idempotency key for an identical create within 10 minutes", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		let now = 1_000_000;
		const opts = { ...options(calls, 503, { error: "x" }), source: "command" as const, now: () => now };
		await qdiv0CreateResult("reuse/a", ctx, opts);
		now += 9 * 60_000;
		await qdiv0CreateResult("reuse/a", ctx, opts);
		assert.equal(keyOf(calls[0]!), keyOf(calls[1]!));
	});

	describe("key lifecycle after the answer", () => {
		const run = async (repo: string, statuses: Array<[number, string]>) => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const results = [];
			for (const [status, raw] of statuses) {
				const opts = {
					readStoredCredential: () => personalCredential,
					fetchImpl: (async (input: unknown, init?: RequestInit) => {
						calls.push({ url: String(input), init: init ?? {} });
						return new Response(raw, { status, headers: { "content-type": "application/json" } });
					}) as typeof fetch,
					source: "command" as const,
					now: () => 1_000,
				};
				results.push(await qdiv0CreateResult(repo, ctx, opts));
			}
			return { calls, results };
		};
		const ok = JSON.stringify(created);

		it("sends a new key for a second identical create after a 201", async () => {
			const { calls } = await run("life/created", [[201, ok], [201, ok]]);
			assert.notEqual(keyOf(calls[0]!), keyOf(calls[1]!));
		});

		it("sends a new key when retrying after a 402", async () => {
			const { calls } = await run("life/402", [[402, "{}"], [201, ok]]);
			assert.notEqual(keyOf(calls[0]!), keyOf(calls[1]!));
		});

		it("reuses the key when retrying after a 503", async () => {
			const { calls } = await run("life/503", [[503, "{}"], [201, ok]]);
			assert.equal(keyOf(calls[0]!), keyOf(calls[1]!));
		});

		it("warns and keeps the key after an invalid 2xx payload", async () => {
			const { calls, results } = await run("life/badjson", [[200, "not json"], [201, ok]]);
			assert.equal(results[0]!.level, "warning");
			assert.match(results[0]!.text, /may already exist and be billing/);
			assert.equal(keyOf(calls[0]!), keyOf(calls[1]!));
		});
	});

	it("sends a new key for a different body or after 10 minutes", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		let now = 5_000_000;
		const opts = { ...options(calls, 503, { error: "x" }), source: "command" as const, now: () => now };
		await qdiv0CreateResult("fresh/a", ctx, opts);
		await qdiv0CreateResult("fresh/b", ctx, opts);
		now += 10 * 60_000 + 1;
		await qdiv0CreateResult("fresh/a", ctx, opts);
		assert.equal(new Set(calls.map(keyOf)).size, 3);
	});

	describe("ambiguous outcomes", () => {
		const check = (result: { text: string; level: string }) => {
			assert.equal(result.level, "warning");
			assert.match(result.text, /may already exist and be billing/);
			assert.match(result.text, /\/qdiv0:deployments/);
			assert.ok(!result.text.includes(fakeUserKey));
			assert.ok(!uuidPattern.test(result.text) && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(result.text));
		};
		for (const status of [500, 503, 408, 429]) {
			it(`warns on HTTP ${status}`, async () => {
				const calls: Call[] = [];
				const { ctx } = makeCtx(true);
				check(await qdiv0CreateResult("amb/r", ctx, { ...options(calls, status, { error: "x" }), source: "command" }));
			});
		}

		it("warns on a network error", async () => {
			const { ctx } = makeCtx(true);
			check(
				await qdiv0CreateResult("amb/r", ctx, {
					readStoredCredential: () => personalCredential,
					fetchImpl: (async () => {
						throw new TypeError("fetch failed");
					}) as typeof fetch,
					source: "command",
				}),
			);
		});

		it("warns when aborted after the request was sent", async () => {
			const { ctx } = makeCtx(true);
			const controller = new AbortController();
			check(
				await qdiv0CreateResult("amb/r", ctx, {
					readStoredCredential: () => personalCredential,
					fetchImpl: ((_u: unknown, init?: RequestInit) =>
						new Promise((_res, rej) => {
							init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason));
							controller.abort();
						})) as typeof fetch,
					signal: controller.signal,
					source: "command",
				}),
			);
		});

		it("keeps a plain cancellation when aborted before sending", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const controller = new AbortController();
			const opts = { ...options(calls), signal: controller.signal, source: "command" as const };
			const ui = ctx.ui;
			ui.confirm = async () => {
				controller.abort();
				return true;
			};
			const result = await qdiv0CreateResult("amb/r", ctx, opts);
			assert.equal(calls.length, 0);
			assert.ok(!/may already exist/.test(result.text));
		});

		it("keeps the generic message for other 4xx", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("amb/r", ctx, { ...options(calls, 422, { error: "bad" }), source: "command" });
			assert.equal(result.level, "error");
			assert.match(result.text, /Could not create the deployment/);
		});
	});

	it("explains a 402", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("r", ctx, {
			...options(calls, 402, { error: "payment required" }),
			source: "command",
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /Not enough balance to create this deployment/);
	});

	it("asks for a personal key on 401 without leaking the key", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("r", ctx, {
			...options(calls, 401, { error: "no" }),
			source: "command",
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("warns about a missing key without confirming or fetching", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("r", ctx, {
			fetchImpl: fakeFetch(201, created, calls),
			readStoredCredential: () => undefined,
			source: "command",
		});
		assert.equal(result.level, "warning");
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	it("sends X-Account-Id when an active account is set", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		await qdiv0CreateResult("r", ctx, {
			...options(calls),
			accountId: () => "acc_1",
			source: "command",
		});
		assert.equal((calls[0]!.init.headers as Record<string, string>)["X-Account-Id"], "acc_1");
	});
});

describe("registration", () => {
	it("registers /qdiv0:create that notifies the result", async () => {
		const calls: Call[] = [];
		const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
		registerInstanceCreateCommands(
			{ registerCommand: (name, o) => void handlers.set(name, o.handler) },
			options(calls),
		);
		const { ctx, ui } = makeCtx(true);
		await handlers.get("qdiv0:create")!("Qwen/Qwen3-8B", ctx);
		assert.equal(calls.length, 1);
		assert.equal(ui.notices[0]!.type, "info");
	});

	it("registers qdiv0_create that needs confirmed=true", async () => {
		const calls: Call[] = [];
		const tools: any[] = [];
		registerInstanceCreateTools({ registerTool: (t) => void tools.push(t) }, options(calls));
		const tool = tools.find((t) => t.name === "qdiv0_create");
		assert.ok(tool);
		assert.ok("confirmed" in tool.parameters.properties);
		assert.deepEqual(tool.parameters.required, ["huggingface_repo_id"]);

		const { ctx } = makeCtx(true);
		const refused = await tool.execute("1", { huggingface_repo_id: "r" }, undefined, undefined, ctx);
		assert.equal(calls.length, 0);
		assert.match(refused.content[0].text, /confirm/i);

		const ok = await tool.execute(
			"2",
			{
				huggingface_repo_id: "r",
				confirmed: true,
				gpu: "a100:2",
				max_price_per_hour_eur: 3,
				serverless: true,
				idle_timeout_seconds: 600,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(calls.length, 1);
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			huggingface_repo_id: "r",
			runtime_preset: "balanced",
			gpu_preferences: [{ public_gpu_id: "a100", count: 2 }],
			smart_max_price_per_hour_eur: 3,
			serverless_enabled: true,
			idle_timeout_seconds: 600,
		});
		assert.match(ok.content[0].text, /inst_new/);
	});

	it("refuses the tool when there is no UI even with confirmed=true", async () => {
		const calls: Call[] = [];
		const tools: any[] = [];
		registerInstanceCreateTools({ registerTool: (t) => void tools.push(t) }, options(calls));
		const { ctx } = makeCtx(false);
		await tools[0]!.execute("1", { huggingface_repo_id: "r", confirmed: true }, undefined, undefined, ctx);
		assert.equal(calls.length, 0);
	});
});
