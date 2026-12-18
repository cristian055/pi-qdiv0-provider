import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	buildCreateBody,
	normalizeServingName,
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

const created = { id: "inst_new", name: "qwen-prod", state: "running" };
const noSchedulerMessage =
	"Choose a GPU with --gpu <public_gpu_id>[:count] (see /qdiv0:gpus) or cap the price with --max-price <eur/h> to let qdiv0 pick one.";
const ggufHint =
	"This is a GGUF repo: add --gguf-file <file> (for example a Q4_K_M .gguf from the repo).";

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
	it("defaults runtime_preset to balanced and the serving name to the repo's last segment", () => {
		const parsed = parseCreateArgs("Qwen/Qwen3-8B");
		assert.equal(parsed.error, undefined);
		assert.deepEqual(buildCreateBody(parsed), {
			huggingface_repo_id: "Qwen/Qwen3-8B",
			runtime_preset: "balanced",
			serving_name: "qwen3-8b",
		});
	});

	it("maps --gpu a100:2 to gpu_preferences and manual scheduling", () => {
		const body = buildCreateBody(parseCreateArgs("Qwen/Qwen3-8B --gpu a100:2 --gpu h100"));
		assert.deepEqual(body.gpu_preferences, [
			{ public_gpu_id: "a100", count: 2 },
			{ public_gpu_id: "h100", count: 1 },
		]);
		assert.equal(body.scheduling_mode, "manual");
	});

	it("maps --max-price without --gpu to smart scheduling and no preferences", () => {
		const body = buildCreateBody(parseCreateArgs("Qwen/Qwen3-8B --max-price 1.5"));
		assert.equal(body.scheduling_mode, "smart");
		assert.deepEqual(body.gpu_preferences, []);
		assert.equal(body.smart_max_price_per_hour_eur, 1.5);
	});

	it("sends no scheduling field when neither --gpu nor --max-price is given", () => {
		const body = buildCreateBody(parseCreateArgs("Qwen/Qwen3-8B"));
		assert.equal(body.scheduling_mode, undefined);
		assert.equal(body.gpu_preferences, undefined);
	});

	it("defaults serving_name to --name", () => {
		const body = buildCreateBody(parseCreateArgs("org/Repo_Name --name My-Prod --gpu a100"));
		assert.equal(body.serving_name, "my-prod");
	});

	it("normalizes the serving name to the console form", () => {
		const cases = [
			["Qwen3.6-27B-abliterated-GGUF", "qwen3.6-27b-abliterated-gguf"],
			["  Mixed Case  ", "mixed-case"],
			["Qwen:Qwen3", "qwen-qwen3"],
			["a___b", "a___b"],
			["x---y", "x-y"],
			["--trim-me--", "trim-me"],
			["!!!", ""],
		] as const;
		for (const [value, expected] of cases) {
			assert.equal(normalizeServingName(value), expected, value);
		}
	});

	it("maps --gguf-file to a top-level gguf_model_path only when given", () => {
		const withFile = buildCreateBody(
			parseCreateArgs("org/gguf --gpu a100 --gguf-file Model-Q4_K_M.gguf"),
		);
		assert.equal(withFile.gguf_model_path, "Model-Q4_K_M.gguf");
		assert.ok(!("gguf_model_path" in buildCreateBody(parseCreateArgs("org/gguf --gpu a100"))));
	});

	it("maps --context-size to runtime_config.context_size only when given", () => {
		const withContext = buildCreateBody(
			parseCreateArgs("org/model --gpu a100 --context-size 32768"),
		);
		assert.deepEqual(withContext.runtime_config, { context_size: 32768 });
		assert.ok(!("runtime_config" in buildCreateBody(parseCreateArgs("org/model --gpu a100"))));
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
			serving_name: "qwen3",
			name: "qwen-prod",
			scheduling_mode: "smart",
			gpu_preferences: [],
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
			["r --context-size 0", "--context-size"],
			["r --context-size 1.5", "--context-size"],
			["r --context-size abc", "--context-size"],
			["r --context-size", "--context-size"],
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

	it("warns with the exact message when neither --gpu nor --max-price is given", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("org/model", ctx, options(calls));
		assert.equal(result.level, "warning");
		assert.equal(result.text, noSchedulerMessage);
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	it("warns about a serving name that is empty after normalizing", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("org/model --serving-name ::: --gpu a100", ctx, options(calls));
		assert.equal(result.level, "warning");
		assert.equal(result.text, "Invalid value for --serving-name: :::");
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	it("documents the scheduler choice, --gguf-file and the serving name in the usage text", async () => {
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("--name x", ctx, options([]));
		assert.match(result.text, /^Usage: \/qdiv0:create <huggingface-repo-id> \[--gpu/m);
		assert.match(result.text, /one of the two is required/);
		assert.match(result.text, /GGUF repos need --gguf-file <file>/);
		assert.match(result.text, /serving_name defaults to --name/);
	});

	it("refuses without UI", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(false);
		const result = await qdiv0CreateResult("r --gpu a100", ctx, { ...options(calls), source: "command" });
		assert.equal(result.level, "warning");
		assert.equal(calls.length, 0);
	});

	it("refuses a tool call without confirmed", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("r --gpu a100", ctx, { ...options(calls), source: "tool" });
		assert.equal(result.level, "warning");
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	for (const answer of [false, new Error("boom")]) {
		it(`does not post when the UI answers ${String(answer)}`, async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true, answer);
			const result = await qdiv0CreateResult("r --gpu a100", ctx, {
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
			serving_name: "qwen-prod",
			name: "qwen-prod",
			scheduling_mode: "manual",
			gpu_preferences: [{ public_gpu_id: "a100", count: 2 }],
			smart_max_price_per_hour_eur: 2.5,
		});
		assert.equal(ui.confirms.length, 1);
		const message = ui.confirms[0]!.message;
		assert.match(message, /Qwen\/Qwen3-8B/);
		assert.match(message, /GPU: a100 x2/);
		assert.match(message, /a100/);
		assert.match(message, /2\.5/);
		assert.match(message, /billed per second while active/);
		assert.equal(result.level, "info");
		assert.match(result.text, /inst_new/);
		assert.match(result.text, /qwen-prod/);
		assert.match(result.text, /state=running/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("shows the serving name, GGUF file and context size in the confirmation", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		await qdiv0CreateResult(
			"Org/Model --gpu a100 --gguf-file Model-Q4_K_M.gguf --context-size 32768",
			ctx,
			{ ...options(calls), source: "command" },
		);
		const message = ui.confirms[0]!.message;
		assert.match(message, /^Serving name: model$/m);
		assert.match(message, /^GGUF file: Model-Q4_K_M\.gguf$/m);
		assert.match(message, /^Context size: 32768$/m);
	});

	it("omits the GGUF file and context size lines when they are not set", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		await qdiv0CreateResult("org/model --gpu a100", ctx, {
			...options(calls),
			source: "command",
		});
		const message = ui.confirms[0]!.message;
		assert.match(message, /^Serving name: model$/m);
		assert.doesNotMatch(message, /GGUF file/);
		assert.doesNotMatch(message, /Context size/);
	});

	it("shows the estimated VRAM on the created line when the response reports it", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("org/model --gpu a100", ctx, {
			...options(calls, 201, { ...created, estimated_required_vram_gb: 34.3 }),
			source: "command",
		});
		assert.equal(result.level, "info");
		assert.match(result.text, /^Created deployment inst_new · name=qwen-prod · state=running · est_vram=34\.3 GB$/);
	});

	it("omits est_vram when the response does not report it", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("org/model --gpu a100", ctx, {
			...options(calls),
			source: "command",
		});
		assert.ok(!result.text.includes("est_vram"));
	});

	describe("serverless follow-up", () => {
		const instanceUrl = `${QDIV0_BASE_URL}/instances/inst_new`;

		it("re-applies serverless and the idle timeout when the response does not show them", async () => {
			const calls: Call[] = [];
			const { ctx, ui } = makeCtx(true);
			const result = await qdiv0CreateResult(
				"org/model --gpu a100 --serverless --idle-timeout 600",
				ctx,
				{ ...options(calls), source: "command", accountId: () => "acc_1" },
			);
			assert.equal(calls.length, 2);
			assert.equal(calls[1]!.url, instanceUrl);
			assert.equal(calls[1]!.init.method, "PATCH");
			assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), {
				serverless_enabled: true,
				idle_timeout_seconds: 600,
			});
			const headers = calls[1]!.init.headers as Record<string, string>;
			assert.equal(headers.Authorization, `Bearer ${fakeUserKey}`);
			assert.equal(headers["X-Account-Id"], "acc_1");
			assert.equal(ui.confirms.length, 1, "the follow-up must not ask again");
			assert.equal(result.level, "info");
			assert.match(result.text, /^Created deployment inst_new/);
			assert.ok(result.text.endsWith("Serverless applied (idle timeout 600 s)."));
		});

		it("does not follow up when the response already shows the requested values", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult(
				"org/model --gpu a100 --serverless --idle-timeout 600",
				ctx,
				{
					...options(calls, 201, {
						...created,
						serverless_enabled: true,
						idle_timeout_seconds: 600,
					}),
					source: "command",
				},
			);
			assert.equal(calls.length, 1);
			assert.ok(!result.text.includes("Serverless applied"));
		});

		it("does not follow up when nothing was requested", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("org/model --gpu a100", ctx, {
				...options(calls),
				source: "command",
			});
			assert.equal(calls.length, 1);
			assert.ok(!result.text.includes("Serverless applied"));
		});

		it("warns and keeps the created deployment when the follow-up fails", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			let answer = 0;
			const fetchImpl = (async (input: unknown, init?: RequestInit) => {
				calls.push({ url: String(input), init: init ?? {} });
				answer += 1;
				const status = answer === 1 ? 201 : 500;
				const body = answer === 1 ? created : { message: "boom" };
				return new Response(JSON.stringify(body), {
					status,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch;
			const result = await qdiv0CreateResult(
				"org/model --gpu a100 --serverless --idle-timeout 600",
				ctx,
				{ readStoredCredential: () => personalCredential, fetchImpl, source: "command" },
			);
			assert.equal(result.level, "warning");
			assert.match(result.text, /^Created deployment inst_new/);
			assert.ok(!/may already exist/.test(result.text));
			assert.ok(
				result.text.endsWith(
					"Warning: qdiv0 did not apply serverless; run /qdiv0:update inst_new --serverless true --idle-timeout 600.",
				),
			);
		});

		it("follows up for a serverless-only request", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("org/model --gpu a100 --serverless", ctx, {
				...options(calls),
				source: "command",
			});
			assert.equal(calls.length, 2);
			assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { serverless_enabled: true });
			assert.ok(result.text.endsWith("Serverless applied."));
		});
	});

	it("posts scheduling_mode smart and empty gpu_preferences when only --max-price is given", async () => {
		const calls: Call[] = [];
		const { ctx, ui } = makeCtx(true);
		const result = await qdiv0CreateResult("org/model --max-price 1.5", ctx, {
			...options(calls),
			source: "command",
		});
		assert.equal(result.level, "info");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			huggingface_repo_id: "org/model",
			runtime_preset: "balanced",
			serving_name: "model",
			scheduling_mode: "smart",
			gpu_preferences: [],
			smart_max_price_per_hour_eur: 1.5,
		});
		assert.match(ui.confirms[0]!.message, /GPU: chosen by qdiv0 \(max 1\.5 €\/h\)/);
	});

	const keyOf = (c: Call) => (c.init.headers as Record<string, string>)["Idempotency-Key"];

	it("reuses the idempotency key for an identical create within 10 minutes", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		let now = 1_000_000;
		const opts = { ...options(calls, 503, { error: "x" }), source: "command" as const, now: () => now };
		await qdiv0CreateResult("reuse/a --gpu a100", ctx, opts);
		now += 9 * 60_000;
		await qdiv0CreateResult("reuse/a --gpu a100", ctx, opts);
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
			const { calls } = await run("life/created --gpu a100", [[201, ok], [201, ok]]);
			assert.notEqual(keyOf(calls[0]!), keyOf(calls[1]!));
		});

		it("sends a new key when retrying after a 402", async () => {
			const { calls } = await run("life/402 --gpu a100", [[402, "{}"], [201, ok]]);
			assert.notEqual(keyOf(calls[0]!), keyOf(calls[1]!));
		});

		it("reuses the key when retrying after a 503", async () => {
			const { calls } = await run("life/503 --gpu a100", [[503, "{}"], [201, ok]]);
			assert.equal(keyOf(calls[0]!), keyOf(calls[1]!));
		});

		it("warns and keeps the key after an invalid 2xx payload", async () => {
			const { calls, results } = await run("life/badjson --gpu a100", [[200, "not json"], [201, ok]]);
			assert.equal(results[0]!.level, "warning");
			assert.match(results[0]!.text, /may or may not exist/);
			assert.match(results[0]!.text, /\/qdiv0:deployments/);
			assert.equal(keyOf(calls[0]!), keyOf(calls[1]!));
		});
	});

	it("sends a new key for a different body or after 10 minutes", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		let now = 5_000_000;
		const opts = { ...options(calls, 503, { error: "x" }), source: "command" as const, now: () => now };
		await qdiv0CreateResult("fresh/a --gpu a100", ctx, opts);
		await qdiv0CreateResult("fresh/b --gpu a100", ctx, opts);
		now += 10 * 60_000 + 1;
		await qdiv0CreateResult("fresh/a --gpu a100", ctx, opts);
		assert.equal(new Set(calls.map(keyOf)).size, 3);
	});

	describe("ambiguous outcomes", () => {
		const check = (result: { text: string; level: string }) => {
			assert.equal(result.level, "warning");
			assert.match(result.text, /may or may not exist/);
			assert.match(result.text, /\/qdiv0:deployments/);
			assert.match(result.text, /confirm/i);
			assert.doesNotMatch(result.text, /may already exist/);
			assert.ok(!result.text.includes(fakeUserKey));
			assert.ok(!uuidPattern.test(result.text) && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(result.text));
		};
		for (const status of [500, 503, 408, 429]) {
			it(`warns on HTTP ${status}`, async () => {
				const calls: Call[] = [];
				const { ctx } = makeCtx(true);
				check(await qdiv0CreateResult("amb/r --gpu a100", ctx, { ...options(calls, status, { error: "x" }), source: "command" }));
			});
		}

		it("warns on a network error", async () => {
			const { ctx } = makeCtx(true);
			check(
				await qdiv0CreateResult("amb/r --gpu a100", ctx, {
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
				await qdiv0CreateResult("amb/r --gpu a100", ctx, {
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
			const result = await qdiv0CreateResult("amb/r --gpu a100", ctx, opts);
			assert.equal(calls.length, 0);
			assert.ok(!/may or may not exist/.test(result.text));
		});

		it("keeps the generic message for other 4xx", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("amb/r --gpu a100", ctx, { ...options(calls, 422, { error: "bad" }), source: "command" });
			assert.equal(result.level, "error");
			assert.match(result.text, /Could not create the deployment/);
		});

		it("adds the GGUF hint on a 400 that requires a GGUF model_path", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("amb/gguf --gpu a100", ctx, {
				...options(calls, 400, {
					message: 'invalid argument: GGUF model_path required for repo_id "amb/gguf"',
				}),
				source: "command",
			});
			assert.equal(result.level, "error");
			assert.ok(result.text.startsWith("Could not create the deployment: "));
			assert.ok(result.text.includes("GGUF model_path required"));
			assert.ok(result.text.endsWith(ggufHint));
		});

		it("does not add the GGUF hint to a 400 without that message", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("amb/other --gpu a100", ctx, {
				...options(calls, 400, { message: "invalid payload" }),
				source: "command",
			});
			assert.equal(result.level, "error");
			assert.ok(!result.text.includes(ggufHint));
		});

		it("adds a compatibility hint on a 400 invalid GPU selection", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("amb/video --max-price 0.25", ctx, {
				...options(calls, 400, { message: "invalid GPU selection" }),
				source: "command",
			});
			assert.equal(result.level, "error");
			assert.ok(result.text.includes("invalid GPU selection"));
			assert.match(result.text, /not compatible with this model/i);
			assert.match(result.text, /max[-_]price/);
			assert.match(result.text, /\/qdiv0:gpus/);
		});
	});

	describe("startup after create", () => {
		const instanceUrl = `${QDIV0_BASE_URL}/instances/inst_new`;

		it("starts a newly created deployment that is not starting or running, keeping one confirmation", async () => {
			const calls: Call[] = [];
			let answer = 0;
			const fetchImpl = (async (input: unknown, init?: RequestInit) => {
				calls.push({ url: String(input), init: init ?? {} });
				answer += 1;
				if (answer === 1) {
					return new Response(
						JSON.stringify({ id: "inst_new", name: "qwen-prod", state: "non_bootstrap", started_at: null }),
						{ status: 201, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ id: "inst_new", state: "starting" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch;
			const { ctx, ui } = makeCtx(true);
			const result = await qdiv0CreateResult("org/model --gpu a100", ctx, {
				readStoredCredential: () => personalCredential,
				fetchImpl,
				source: "command",
				accountId: () => "acc_1",
			});
			assert.equal(ui.confirms.length, 1, "create must keep the same single confirmation");
			assert.equal(calls.length, 2);
			assert.equal(calls[1]!.url, `${instanceUrl}/start`);
			assert.equal(calls[1]!.init.method, "POST");
			const headers = calls[1]!.init.headers as Record<string, string>;
			assert.equal(headers.Authorization, `Bearer ${fakeUserKey}`);
			assert.equal(headers["X-Account-Id"], "acc_1");
			assert.equal(result.level, "info");
			assert.match(result.text, /^Created deployment inst_new/);
			assert.match(result.text, /Started deployment inst_new/);
		});

		it("does not start a deployment that is already running or starting", async () => {
			for (const state of ["running", "starting"]) {
				const calls: Call[] = [];
				const { ctx } = makeCtx(true);
				await qdiv0CreateResult("org/model --gpu a100", ctx, {
					...options(calls, 201, { id: "inst_new", name: "qwen-prod", state }),
					source: "command",
				});
				assert.equal(calls.length, 1, `state ${state} must not trigger a start`);
			}
		});

		it("reports the exact start command when the automatic start fails", async () => {
			const calls: Call[] = [];
			let answer = 0;
			const fetchImpl = (async (input: unknown, init?: RequestInit) => {
				calls.push({ url: String(input), init: init ?? {} });
				answer += 1;
				if (answer === 1) return new Response(JSON.stringify({ id: "inst_new", name: "qwen-prod", state: "non_bootstrap" }), { status: 201 });
				return new Response(JSON.stringify({ message: "boom" }), { status: 500 });
			}) as typeof fetch;
			const { ctx } = makeCtx(true);
			const result = await qdiv0CreateResult("org/model --gpu a100", ctx, {
				readStoredCredential: () => personalCredential,
				fetchImpl,
				source: "command",
			});
			assert.equal(result.level, "warning");
			assert.match(result.text, /^Created deployment inst_new/);
			assert.ok(result.text.includes("/qdiv0:start inst_new"));
		});
	});

	describe("video workload idle timeout", () => {
		it("defaults the idle timeout to 3600 s for a video-generation model", async () => {
			const calls: Call[] = [];
			const { ctx, ui } = makeCtx(true);
			const result = await qdiv0CreateResult("Wan-AI/Wan2.2-T2V-A14B --gpu a100", ctx, {
				...options(calls, 201, { id: "inst_new", name: "wan", state: "running", idle_timeout_seconds: 3600 }),
				source: "command",
			});
			assert.equal(result.level, "info");
			assert.equal(calls.length, 1);
			const body = JSON.parse(String(calls[0]!.init.body));
			assert.ok(body.idle_timeout_seconds >= 3600, `expected >= 3600, got ${body.idle_timeout_seconds}`);
			assert.match(ui.confirms[0]!.message, /Idle timeout: 3600 s/);
		});

		it("keeps an explicit idle timeout for a video-generation model", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			await qdiv0CreateResult("Wan-AI/Wan2.2-T2V-A14B --gpu a100 --idle-timeout 600", ctx, {
				...options(calls, 201, { id: "inst_new", name: "wan", state: "running", idle_timeout_seconds: 600 }),
				source: "command",
			});
			assert.equal(JSON.parse(String(calls[0]!.init.body)).idle_timeout_seconds, 600);
		});

		it("does not add an idle timeout for a non-video model", async () => {
			const calls: Call[] = [];
			const { ctx } = makeCtx(true);
			await qdiv0CreateResult("Qwen/Qwen3-8B --gpu a100", ctx, {
				...options(calls),
				source: "command",
			});
			assert.equal("idle_timeout_seconds" in JSON.parse(String(calls[0]!.init.body)), false);
		});
	});

	it("explains a 402", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("r --gpu a100", ctx, {
			...options(calls, 402, { error: "payment required" }),
			source: "command",
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /Not enough balance to create this deployment/);
	});

	it("asks for a personal key on 401 without leaking the key", async () => {
		const calls: Call[] = [];
		const { ctx } = makeCtx(true);
		const result = await qdiv0CreateResult("r --gpu a100", ctx, {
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
		const result = await qdiv0CreateResult("r --gpu a100", ctx, {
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
		await qdiv0CreateResult("r --gpu a100", ctx, {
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
		await handlers.get("qdiv0:create")!("Qwen/Qwen3-8B --gpu a100", ctx);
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
		assert.ok("gguf_file" in tool.parameters.properties);
		assert.ok("context_size" in tool.parameters.properties);
		assert.deepEqual(tool.parameters.required, ["huggingface_repo_id"]);

		const { ctx } = makeCtx(true);
		const refused = await tool.execute(
			"1",
			{ huggingface_repo_id: "r", gpu: "a100" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(calls.length, 0);
		assert.match(refused.content[0].text, /confirm/i);

		const ok = await tool.execute(
			"2",
			{
				huggingface_repo_id: "r",
				confirmed: true,
				gpu: "a100:2",
				max_price_per_hour_eur: 3,
				gguf_file: "Model-Q4_K_M.gguf",
				context_size: 32768,
				serverless: true,
				idle_timeout_seconds: 600,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(calls.length, 2, "serverless is re-applied after the create");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			huggingface_repo_id: "r",
			runtime_preset: "balanced",
			serving_name: "r",
			scheduling_mode: "manual",
			gpu_preferences: [{ public_gpu_id: "a100", count: 2 }],
			smart_max_price_per_hour_eur: 3,
			serverless_enabled: true,
			idle_timeout_seconds: 600,
			gguf_model_path: "Model-Q4_K_M.gguf",
			runtime_config: { context_size: 32768 },
		});
		assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), {
			serverless_enabled: true,
			idle_timeout_seconds: 600,
		});
		assert.match(ok.content[0].text, /inst_new/);
		assert.match(ok.content[0].text, /Serverless applied \(idle timeout 600 s\)\./);
	});

	it("returns the required-scheduler warning from the tool", async () => {
		const calls: Call[] = [];
		const tools: any[] = [];
		registerInstanceCreateTools({ registerTool: (t) => void tools.push(t) }, options(calls));
		const { ctx, ui } = makeCtx(true);
		const out = await tools[0]!.execute(
			"1",
			{ huggingface_repo_id: "r", confirmed: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(out.content[0].text, noSchedulerMessage);
		assert.equal(calls.length, 0);
		assert.equal(ui.confirms.length, 0);
	});

	it("refuses the tool when there is no UI even with confirmed=true", async () => {
		const calls: Call[] = [];
		const tools: any[] = [];
		registerInstanceCreateTools({ registerTool: (t) => void tools.push(t) }, options(calls));
		const { ctx } = makeCtx(false);
		await tools[0]!.execute(
			"1",
			{ huggingface_repo_id: "r", confirmed: true, gpu: "a100" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(calls.length, 0);
	});
});
