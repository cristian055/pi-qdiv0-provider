import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	QDIV0_SOFT_BUDGET_ENV,
	checkAndConfirmSpend,
	createChatSpendGate,
	createSpendTracker,
	getActiveSpendTracker,
	parseSoftBudget,
	qdiv0BudgetResult,
	qdiv0SpendResult,
	registerSpendCommands,
	registerSpendTools,
	setActiveSpendTracker,
	type Qdiv0SpendToolDefinition,
} from "../src/spend.ts";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { QDIV0_USER_API_KEY_ENV, createQdiv0Provider } from "../src/provider.ts";
import { qdiv0ReadDocumentResult } from "../src/documents.ts";
import { qdiv0ImageResult } from "../src/image.ts";
import { qdiv0ScaleResult } from "../src/scale.ts";

const paidModel = "subscription:z.ai/glm-5.3-flash";

function budgetToolFor(tracker: ReturnType<typeof createSpendTracker>): Qdiv0SpendToolDefinition {
	const tools = new Map<string, Qdiv0SpendToolDefinition>();
	registerSpendTools({ registerTool: (tool) => void tools.set(tool.name, tool) }, { tracker });
	return tools.get("qdiv0_budget")!;
}
function toolCtx(confirm: (message: string) => Promise<boolean>, hasUI = true) {
	return { hasUI, ui: { confirm: async (_title: string, message: string) => confirm(message) } } as never;
}

function usage(input: number, cacheRead: number, output: number, reasoning?: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		...(reasoning === undefined ? {} : { reasoning }),
		totalTokens: input + cacheRead + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("spend tracker breakdown", () => {
	it("reports consistent per-turn and session totals, distinguishing tokens, auxiliary, media, deployments and unknown prices", () => {
		const tracker = createSpendTracker({ budgetAiCredits: 10 });
		tracker.beginTurn();

		assert.equal(
			tracker.recordChatUsage({
				model: paidModel,
				timestamp: 1000,
				stopReason: "stop",
				usage: usage(1000, 2000, 500, 100),
			}),
			true,
		);
		assert.equal(
			tracker.recordAuxiliaryUsage({
				requestId: "resp_doc_1",
				kind: "tool",
				provider: "qdiv0",
				model: paidModel,
				note: "qdiv0_read_document",
				usage: {
					input: 2000,
					output: 1000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
			true,
		);
		// Duplicate retry/report of the same auxiliary response is not counted twice.
		assert.equal(
			tracker.recordAuxiliaryUsage({
				requestId: "resp_doc_1",
				kind: "tool",
				provider: "qdiv0",
				model: paidModel,
				note: "qdiv0_read_document",
				usage: {
					input: 2000,
					output: 1000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
			false,
		);
		assert.equal(
			tracker.recordMediaAttempt({
				requestId: "img_1",
				kind: "qdiv0_image",
				model: "subscription:minimax/h3-image",
			}),
			true,
		);
		assert.equal(
			tracker.recordDeploymentAction({
				requestId: "scale_1",
				kind: "qdiv0_scale",
				model: "deployment inst_1",
				priceInfo: "0.8000 €/h",
			}),
			true,
		);

		const result = qdiv0SpendResult("", tracker);
		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			[
				"qdiv0 spend · turn 1 · 1 turn",
				"Turn 1:",
				"  chat: requests=1 input=1000 cached=2000 output=500 reasoning=100 AI credits=0.374000 unpriced=0",
				"  auxiliary: requests=1 input=2000 cached=0 output=1000 AI credits=0.660000 unpriced=0",
				"  media: requests=1 unpriced=1",
				"  deployments: actions=1 unpriced=1 hourly_price=0.8000 €/h",
				"  unpriced: media subscription:minimax/h3-image (price not reported by gateway)",
				"  unpriced: deployment deployment inst_1 (not measured usage)",
				"Session total:",
				"  requests=4 turns=1 input=3000 cached=2000 output=1500 reasoning=100",
				"  AI credits: known=1.034000 unpriced=1",
				"  EUR: known=0.0000 unpriced=1",
				"  cost breakdown AI credits: input=0.330000 cached=0.044000 output=0.660000",
				"Soft budget: 10 AI credits · remaining=8.966000",
			].join("\n"),
		);

		const parsed = JSON.parse(qdiv0SpendResult("--json", tracker).text) as {
			budget: { aiCredits: number };
			session: { requests: number; aiCredits: { known: number; unpriced: number } };
		};
		assert.equal(parsed.budget.aiCredits, 10);
		assert.equal(parsed.session.requests, 4);
		assert.equal(parsed.session.aiCredits.known, 1.034);
		assert.equal(parsed.session.aiCredits.unpriced, 1);
	});

	it("marks unpriced models unknown and never fabricates a cost", () => {
		const tracker = createSpendTracker();
		tracker.beginTurn();
		tracker.recordChatUsage({
			model: "subscription:missing/model-without-price",
			timestamp: 1,
			stopReason: "stop",
			usage: usage(1000, 0, 500),
		});
		const result = qdiv0SpendResult("", tracker);
		assert.match(result.text, /AI credits: known=0\.000000 unpriced=1/);
		assert.match(result.text, /unpriced: chat subscription:missing\/model-without-price \(price not published\)/);
		assert.doesNotMatch(result.text, /AI credits=0\.\d*[1-9]/);
	});

	it("counts free unlimited models as priced zero and dedupes duplicate retries", () => {
		const tracker = createSpendTracker({ budgetAiCredits: 0 });
		tracker.beginTurn();
		const record = {
			requestId: "chat_retry_1",
			model: "unlimited:qwen/qwen4-35b",
			timestamp: 7,
			stopReason: "stop",
			usage: usage(5000, 0, 1000),
		};
		assert.equal(tracker.recordChatUsage(record), true);
		assert.equal(tracker.recordChatUsage(record), false);
		const report = qdiv0SpendResult("", tracker);
		assert.match(report.text, /requests=1 turns=1/);
		assert.match(report.text, /AI credits=0\.000000 unpriced=0/);
		// A zero budget never blocks free usage.
		assert.deepEqual(
			tracker.checkBudget({ model: "unlimited:qwen/qwen4-35b", estimatedCredits: 0 }),
			{ allowed: true },
		);
	});

	it("counts failed and cancelled requests once when they report usage", () => {
		const tracker = createSpendTracker();
		tracker.beginTurn();
		tracker.recordChatUsage({
			requestId: "failed_1",
			model: paidModel,
			timestamp: 2,
			stopReason: "error",
			usage: usage(1000, 0, 100),
		});
		tracker.recordChatUsage({
			requestId: "failed_1",
			model: paidModel,
			timestamp: 2,
			stopReason: "error",
			usage: usage(1000, 0, 100),
		});
		tracker.recordChatUsage({
			requestId: "aborted_1",
			model: paidModel,
			timestamp: 3,
			stopReason: "aborted",
			usage: usage(100, 0, 0),
		});
		const report = qdiv0SpendResult("", tracker);
		assert.match(report.text, /requests=2 turns=1 input=1100 cached=0 output=100/);
	});
});

describe("soft budget", () => {
	it("asks before a paid request that would exceed the budget, and declining sends nothing or changes counters", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 0.4 });
		tracker.beginTurn();
		tracker.recordChatUsage({
			model: paidModel,
			timestamp: 10,
			stopReason: "stop",
			usage: usage(1000, 2000, 500, 100),
		});
		const before = tracker.entries().length;
		const confirmations: { title: string; message: string }[] = [];
		let paidCalls = 0;
		const ctx = {
			hasUI: true,
			ui: {
				confirm: async (title: string, message: string) => {
					confirmations.push({ title, message });
					return false;
				},
			},
		};
		const gate = await checkAndConfirmSpend(ctx, tracker, {
			title: "Run paid request",
			intent: "Send a paid chat request with glm-5.3-flash.",
			estimatedCredits: 0.1,
			source: "command",
		});
		assert.equal(gate.ok, false);
		if (!gate.ok) {
			assert.equal(gate.level, "warning");
			assert.match(gate.text, /was cancelled by the user; nothing was changed\./);
		}
		// Simulate the caller: only send when the gate is ok.
		if (gate.ok) paidCalls += 1;
		assert.equal(paidCalls, 0);
		assert.equal(tracker.entries().length, before);
		assert.equal(confirmations.length, 1);
		assert.match(confirmations[0]!.message, /known spend 0\.374000 \+ estimate 0\.100000 AI credits exceeds 0\.400000/);
	});

	it("accepts when the user confirms and when the estimate stays within budget", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 1 });
		tracker.beginTurn();
		tracker.recordChatUsage({
			model: paidModel,
			timestamp: 11,
			stopReason: "stop",
			usage: usage(1000, 2000, 500, 100),
		});
		let calls = 0;
		const ctx = {
			hasUI: true,
			ui: {
				confirm: async () => {
					calls += 1;
					return true;
				},
			},
		};
		const within = await checkAndConfirmSpend(ctx, tracker, {
			title: "Run paid request",
			intent: "within budget",
			estimatedCredits: 0.1,
			source: "command",
		});
		assert.deepEqual(within, { ok: true });
		assert.equal(calls, 0);

		tracker.setBudget(0.4);
		const over = await checkAndConfirmSpend(ctx, tracker, {
			title: "Run paid request",
			intent: "over budget",
			estimatedCredits: 0.1,
			source: "command",
		});
		assert.deepEqual(over, { ok: true });
		assert.equal(calls, 1);
	});

	it("asks again after prior unpriced AI-credit usage so unknown exposure cannot disappear from the gate", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 10 });
		tracker.beginTurn();
		tracker.recordMediaAttempt({ requestId: "img_unknown", kind: "qdiv0_image", model: "subscription:minimax/h3-image" });
		const direct = tracker.checkBudget({ model: paidModel, estimatedCredits: 0.01 });
		assert.equal(direct.allowed, false);
		if (!direct.allowed) {
			assert.equal(direct.reason, "unpriced-exposure");
			assert.match(direct.message, /prior unpriced AI-credit usage/i);
		}
		assert.deepEqual(tracker.checkBudget({ model: "unlimited:qwen/qwen4-35b", estimatedCredits: 99 }), { allowed: true });
		let confirms = 0;
		const gate = await checkAndConfirmSpend(
			toolCtx((message) => { confirms += 1; assert.match(message, /prior unpriced AI-credit usage/i); return Promise.resolve(false); }),
			tracker,
			{ title: "Run paid request", intent: "paid chat after unknown-cost image", model: paidModel, estimatedCredits: 0.01, source: "command" },
		);
		assert.equal(gate.ok, false);
		assert.equal(confirms, 1);
	});

	it("never blocks free models with zero or exhausted budget", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 0 });
		tracker.beginTurn();
		const ctx = {
			hasUI: true,
			ui: {
				confirm: async () => {
					throw new Error("free usage must not ask");
				},
			},
		};
		const gate = await checkAndConfirmSpend(ctx, tracker, {
			title: "Run free request",
			intent: "free model",
			model: "unlimited:qwen/qwen4-35b",
			estimatedCredits: 0,
			source: "command",
		});
		assert.deepEqual(gate, { ok: true });
		assert.deepEqual(
			tracker.checkBudget({ model: "unlimited:qwen/qwen4-35b", estimatedCredits: 99 }),
			{ allowed: true },
		);
	});

	it("blocks a paid chat request when no interactive UI can confirm", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 0 });
		const gate = await createChatSpendGate(tracker, () => ({
			hasUI: false,
			ui: { confirm: async () => true },
		}))(
			{ id: paidModel },
			{ messages: [{ role: "user", content: "hello" }], max_tokens: 10 },
		);
		assert.equal(gate.ok, false);
	});

	it("parses the soft budget environment variable and updates it with the command and tool", async () => {
		assert.equal(parseSoftBudget("12.5"), 12.5);
		assert.equal(parseSoftBudget("0"), 0);
		assert.equal(parseSoftBudget("off"), undefined);
		assert.equal(parseSoftBudget("not-a-number"), undefined);
		assert.equal(typeof QDIV0_SOFT_BUDGET_ENV, "string");

		const tracker = createSpendTracker();
		assert.equal(qdiv0BudgetResult("", tracker).text, "qdiv0 soft budget: off");
		assert.equal(qdiv0BudgetResult("5", tracker).text, "qdiv0 soft budget: 5 AI credits");
		assert.equal(tracker.budgetStatus().aiCredits, 5);
		const invalid = qdiv0BudgetResult("-1", tracker);
		assert.equal(invalid.level, "warning");
		assert.match(invalid.text, /Usage: \/qdiv0:budget \[<ai credits>|off\]/);
		assert.equal(tracker.budgetStatus().aiCredits, 5);
		assert.equal(qdiv0BudgetResult("off", tracker).text, "qdiv0 soft budget: off");

		const commands = new Map<string, { handler: Function }>();
		registerSpendCommands({
			registerCommand: (name, opts) => void commands.set(name, opts as never),
		});
		assert.ok(commands.has("qdiv0:spend"));
		assert.ok(commands.has("qdiv0:budget"));

		const tools = new Map<string, Qdiv0SpendToolDefinition>();
		registerSpendTools({ registerTool: (tool) => void tools.set(tool.name, tool) }, { tracker });
		assert.ok(tools.has("qdiv0_spend"));
		assert.ok(tools.has("qdiv0_budget"));
		const ctx = toolCtx(async () => true);
		const budgetTool = tools.get("qdiv0_budget")!;
		const out = await budgetTool.execute("1", { limit: 7, confirmed: true }, undefined, undefined, ctx);
		assert.match(out.content[0]!.text, /qdiv0 soft budget: 7 AI credits/);
		const spendTool = tools.get("qdiv0_spend")!;
		const shown = await spendTool.execute("2", {}, undefined, undefined, ctx);
		assert.match(shown.content[0]!.text, /^qdiv0 spend · turn 1 · 1 turn/);
		assert.equal(getActiveSpendTracker(), getActiveSpendTracker());
		setActiveSpendTracker(createSpendTracker());
		assert.notEqual(getActiveSpendTracker(), undefined);
	});

	it("refuses model-facing budget changes without explicit confirmation and interactive approval", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 5 });
		const tool = budgetToolFor(tracker);
		const messages: string[] = [];
		const noConfirmed = await tool.execute("r1-a", { off: true }, undefined, undefined, toolCtx(async (m) => { messages.push(m); return true; }));
		assert.match(noConfirmed.content[0]!.text, /requires explicit confirmation \(confirmed=true\)/);
		assert.match(noConfirmed.content[0]!.text, /nothing was changed/i);
		assert.equal(tracker.budgetStatus().aiCredits, 5);
		assert.equal(messages.length, 0);
		const cancelled = await tool.execute("r1-b", { off: true, confirmed: true }, undefined, undefined, toolCtx(async (m) => { messages.push(m); return false; }));
		assert.match(cancelled.content[0]!.text, /was cancelled by the user; nothing was changed\./);
		assert.equal(tracker.budgetStatus().aiCredits, 5);
		assert.match(messages[0]!, /Turn off the qdiv0 AI-credit soft budget/);
		const noUi = await tool.execute("r1-c", { limit: 50, confirmed: true }, undefined, undefined, toolCtx(async () => true, false));
		assert.match(noUi.content[0]!.text, /needs an interactive Pi session to confirm; nothing was changed\./);
		assert.equal(tracker.budgetStatus().aiCredits, 5);
		const approved = await tool.execute("r1-d", { off: true, confirmed: true }, undefined, undefined, toolCtx(async () => true));
		assert.match(approved.content[0]!.text, /qdiv0 soft budget: off/);
		assert.equal(tracker.budgetStatus().aiCredits, undefined);
	});

	it("rejects contradictory budget tool input with a clear error and no state change", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 5 });
		let confirms = 0;
		const result = await budgetToolFor(tracker).execute(
			"r2",
			{ limit: 7, off: true, confirmed: true },
			undefined,
			undefined,
			toolCtx(async () => { confirms += 1; return true; }),
		);
		assert.match(result.content[0]!.text, /either limit or off: true, not both/i);
		assert.match(result.content[0]!.text, /Nothing was changed/i);
		assert.equal(tracker.budgetStatus().aiCredits, 5);
		assert.equal(confirms, 0);
	});
});

describe("media and deployment spend preflight", () => {
	it("declines a billable image request before any fetch when the soft budget needs confirmation", async () => {
		const savedUserKey = process.env[QDIV0_USER_API_KEY_ENV];
		process.env[QDIV0_USER_API_KEY_ENV] = "uk_dummy_spend_test_111";
		try {
			const tracker = createSpendTracker({ budgetAiCredits: 0 });
			tracker.beginTurn();
			let fetchCalls = 0;
			const fetchImpl = (async () => {
				fetchCalls += 1;
				return jsonResponse({ data: [] });
			}) as typeof fetch;
			const ctx = {
				hasUI: true,
				modelRegistry: { getApiKeyForProvider: async () => undefined },
				ui: {
					confirm: async () => false,
					notify: () => {},
				},
			};
			const declined = await qdiv0ImageResult(
				'subscription:minimax/h3-image "a cat"',
				ctx,
				{ fetchImpl, spend: tracker, readStoredCredential: () => undefined },
			);
			assert.equal(declined.level, "warning");
			assert.match(declined.text, /was cancelled by the user; nothing was changed\./);
			assert.equal(fetchCalls, 0);
			assert.equal(tracker.entries().length, 0);

			const accepted = await qdiv0ImageResult(
				'subscription:minimax/h3-image "a cat"',
				{
					hasUI: true,
					modelRegistry: { getApiKeyForProvider: async () => undefined },
					ui: { confirm: async () => true, notify: () => {} },
				},
				{
					fetchImpl: (async () => jsonResponse({ data: [{ b64_json: Buffer.alloc(8).toString("base64"), content_type: "image/png" }] })) as typeof fetch,
					spend: tracker,
					readStoredCredential: () => undefined,
					tempDir: "/tmp/qdiv0-spend-test",
					fsOps: {
						mkdir: async () => {},
						writeFile: async () => {},
					},
				},
			);
			assert.equal(accepted.level, "info");
			const entries = tracker.entries();
			assert.equal(entries.length, 1);
			assert.equal(entries[0]!.category, "media");
			assert.equal(entries[0]!.priced, false);
		} finally {
			if (savedUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
			else process.env[QDIV0_USER_API_KEY_ENV] = savedUserKey;
		}
	});


	it("blocks a paid chat provider request in onPayload before fetch and keeps counters unchanged", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 0 });
		tracker.beginTurn();
		let sent = 0;
		let confirmCalls = 0;
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: (_model: unknown, _context: unknown, options: unknown) => {
					let pending: Promise<unknown> | undefined;
					return {
						result: () => {
							pending ??= (async () => {
								const onPayload = (
									options as { onPayload?: (p: unknown, m: unknown) => Promise<unknown> }
								).onPayload;
								await onPayload?.(
									{ messages: [{ role: "user", content: "hello" }], max_tokens: 100 },
									{ id: paidModel },
								);
								sent += 1;
								return { role: "assistant", stopReason: "stop", usage: usage(1, 0, 1) };
							})();
							return pending;
						},
					};
				},
				streamSimple: () => ({}) as never,
			}),
			spendGate: createChatSpendGate(tracker, () => ({
				hasUI: true,
				ui: {
					confirm: async () => {
						confirmCalls += 1;
						return false;
					},
				},
			})),
		});
		const stream = provider.stream({ id: paidModel }, { messages: [] }, {}) as { result(): Promise<unknown> };
		await assert.rejects(() => stream.result(), /was cancelled by the user; nothing was changed\./);
		assert.equal(sent, 0);
		assert.equal(confirmCalls, 1);
		assert.equal(tracker.entries().length, 0);
	});

	it("declines a paid document auxiliary call before any fetch when the soft budget needs confirmation", async () => {
		const tracker = createSpendTracker({ budgetAiCredits: 0 });
		tracker.beginTurn();
		let fetchCalls = 0;
		const result = await qdiv0ReadDocumentResult(
			{ paths: ["/doc.txt"], model: paidModel, prompt: "read it" },
			{
				hasUI: true,
				modelRegistry: { getApiKeyForProvider: async () => "tk_dummy_spend_doc_111" },
				ui: {
					confirm: async () => false,
					notify: () => {},
				},
			} as never,
			{
				fetchImpl: (async () => {
					fetchCalls += 1;
					return jsonResponse({});
				}) as typeof fetch,
				spend: tracker,
				fsOps: {
					stat: async () => ({
						isFile: () => true,
						isDirectory: () => false,
						size: 4,
					}),
					readFile: async () => Buffer.from("data"),
				} as never,
			},
		);
		assert.equal(result.ok, false);
		assert.match(result.text, /was cancelled by the user; nothing was changed\./);
		assert.equal(fetchCalls, 0);
		assert.equal(tracker.entries().length, 0);
	});

	it("shows the known deployment scale price and records the deployment action", async () => {
		const savedUserKey = process.env[QDIV0_USER_API_KEY_ENV];
		const savedAccountKey = process.env.QDIV0_API_KEY;
		process.env[QDIV0_USER_API_KEY_ENV] = "uk_dummy_spend_test_222";
		delete process.env.QDIV0_API_KEY;
		try {
			const tracker = createSpendTracker();
			tracker.beginTurn();
			const calls: string[] = [];
			const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				calls.push(`${init?.method ?? "GET"} ${url}`);
				if (url === `${QDIV0_BASE_URL}/instances/inst_1`) {
					return jsonResponse({ replica_set_id: "rs_1", public_price_per_hour_eur: 0.8 });
				}
				if (url === `${QDIV0_BASE_URL}/replica-sets/rs_1/scale`) {
					return jsonResponse({ ok: true });
				}
				return jsonResponse({}, 404);
			}) as typeof fetch;
			const messages: string[] = [];
			const result = await qdiv0ScaleResult("inst_1 2", {
				hasUI: true,
				ui: {
					confirm: async (_title: string, message: string) => {
						messages.push(message);
						return true;
					},
					notify: () => {},
				},
				modelRegistry: { getApiKeyForProvider: async () => undefined },
			} as never, {
				fetchImpl,
				source: "command",
				spend: tracker,
				readStoredCredential: () => undefined,
			});
			assert.equal(result.level, "info");
			assert.equal(calls[1], `POST ${QDIV0_BASE_URL}/replica-sets/rs_1/scale`);
			assert.match(messages[0]!, /Current price 0\.8000 €\/h per replica; at 2 replica\(s\) that is 1\.6000 €\/h\./);
			const entries = tracker.entries();
			assert.equal(entries.length, 1);
			assert.equal(entries[0]!.category, "deployment");
			assert.equal(entries[0]!.priceInfo, "1.6000 €/h");
			const report = qdiv0SpendResult("", tracker);
			assert.match(report.text, /deployments: actions=1 unpriced=1 hourly_price=1\.6000 €\/h/);
		} finally {
			if (savedUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
			else process.env[QDIV0_USER_API_KEY_ENV] = savedUserKey;
			if (savedAccountKey === undefined) delete process.env.QDIV0_API_KEY;
			else process.env.QDIV0_API_KEY = savedAccountKey;
		}
	});
});
