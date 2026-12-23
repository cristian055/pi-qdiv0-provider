import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	DEFAULT_AUTO_RESET_COOLDOWN_SECONDS,
	DEFAULT_AUTO_RESET_MAX_PER_HOUR,
	fileAutoResetStore,
	memoryAutoResetStore,
	parseAutoResetConfig,
	type AutoResetConfig,
} from "../src/auto-reset.ts";
import { fileResetCoordination, RESET_LOCK_FILE, withResetLock } from "../src/reset-coordination.ts";
import {
	KEEP_ZERO_OPTION,
	MENU_DONE_OPTION,
	OTHER_AMOUNT_OPTION,
	TURN_OFF_OPTION,
	TURN_ON_OPTION,
	changeReserveOption,
	registerAutoResetCommand,
} from "../src/auto-reset-command.ts";
import {
	activeResetWaiters,
	ALWAYS_AUTO_OPTION,
	CREDITS_RESTORED_TEXT,
	NOT_NOW_OPTION,
	RESTORED_RESUME_MESSAGE,
	USE_RESET_OPTION,
	WAITING_STATUS_TEXT,
	createResetOfferState,
	errorMessageWithResetHint,
	registerResetOffer,
	type ResetOfferContext,
	type ResetOfferHost,
	type ResetOfferOptions,
} from "../src/reset-offer.ts";
import { qdiv0UseResetResult } from "../src/resets.ts";

const fakeUserKey = "uk_dummy_do_not_leak_auto_903";
const subscriptionsUrl = `${QDIV0_BASE_URL}/billing/subscriptions`;
const redeemUrl = `${QDIV0_BASE_URL}/billing/subscriptions/credits/banked-resets/redeem`;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const ERROR_402 = '402: {"message":"insufficient AI Credits"}';

interface ServerState {
	resets: number;
	available: number;
	allowance: number;
	postStatus: number;
	posts: number;
	gets: number;
	omitBankedResets: boolean;
}

/** A mocked gateway: a successful redeem uses one reset and restores the full allowance. */
function server(initial: Partial<ServerState> = {}) {
	const state: ServerState = {
		resets: 6,
		available: 0,
		allowance: 500,
		postStatus: 204,
		posts: 0,
		gets: 0,
		omitBankedResets: false,
		...initial,
	};
	const fetchImpl = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url === subscriptionsUrl && method === "GET") {
			state.gets += 1;
			const modelCredit: Record<string, unknown> = {
				allowance: state.allowance,
				unit: "ai_credits",
				available: state.available,
				reserved: 0,
				period_end: "2026-12-31T00:00:00Z",
			};
			if (!state.omitBankedResets) {
				modelCredit.banked_resets =
					state.resets > 0 ? [{ remaining: state.resets, expires_at: "2027-01-10T00:00:00Z" }] : [];
			}
			return json({ current: { model_credit: modelCredit } });
		}
		if (url === redeemUrl && method === "POST") {
			state.posts += 1;
			if (state.postStatus < 300) {
				state.resets -= 1;
				state.available = state.allowance;
			}
			return new Response(null, { status: state.postStatus });
		}
		if (url === `${QDIV0_BASE_URL}/billing/balance`) return json({ balance: 3.5 });
		return new Response(null, { status: 404 });
	}) as typeof fetch;
	return { state, fetchImpl };
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function uiCtx(opts: { hasUI?: boolean; selects?: Array<string | undefined>; inputs?: Array<string | undefined> } = {}) {
	const selectAnswers = [...(opts.selects ?? [])];
	const inputAnswers = [...(opts.inputs ?? [])];
	const selects: Array<{ title: string; options: string[] }> = [];
	const inputs: string[] = [];
	const confirms: string[] = [];
	const notifies: Array<{ text: string; level?: string }> = [];
	const ctx: ResetOfferContext & { ui: { input?: (title: string, placeholder?: string) => Promise<string | undefined> } } = {
		hasUI: opts.hasUI ?? true,
		model: { provider: "qdiv0", id: "subscription:openai/gpt-6.3-astra" },
		ui: {
			select: async (title: string, options: string[]) => {
				selects.push({ title, options });
				return selectAnswers.shift();
			},
			input: async (title: string) => {
				inputs.push(title);
				return inputAnswers.shift();
			},
			confirm: async (title: string) => {
				confirms.push(title);
				return true;
			},
			notify: (text: string, level?: "info" | "warning" | "error") => {
				notifies.push({ text, level });
			},
		},
		modelRegistry: {
			getApiKeyForProvider: async () => undefined as string | undefined,
			getProviderAuth: async () => ({ auth: { apiKey: fakeUserKey }, env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey } }),
		},
	};
	return { ctx, selects, inputs, confirms, notifies };
}

function offerHost() {
	const handlers = new Map<string, Array<(event: any, ctx: ResetOfferContext) => unknown>>();
	const sent: Array<{ message: any; options?: any }> = [];
	const host: ResetOfferHost = {
		on(event, handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		sendMessage(message, options) {
			sent.push({ message, options });
		},
	};
	const emit = async (event: string, payload: unknown, ctx: ResetOfferContext) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	const failed = async (ctx: ResetOfferContext, errorMessage = ERROR_402) => {
		await emit("turn_start", { turnIndex: 0 }, ctx);
		await emit("after_provider_response", { status: 402 }, ctx);
		await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage }] }, ctx);
		await emit("agent_settled", { aborted: false }, ctx);
	};
	hostShutdowns.push(() => emit("session_shutdown", {}, {} as ResetOfferContext));
	return { host, failed, sent };
}

/** Every offer host a test created, so afterEach can end their waits. */
const hostShutdowns: Array<() => Promise<void>> = [];

let dir = "";
const savedUserKey = process.env[QDIV0_USER_API_KEY_ENV];
const savedTz = process.env.TZ;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "qdiv0-auto-reset-"));
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	process.env.TZ = "UTC";
});

afterEach(async () => {
	for (const shutdown of hostShutdowns.splice(0)) await shutdown();
	assert.equal(activeResetWaiters(), 0, "no wait timer survives a test");
	rmSync(dir, { recursive: true, force: true });
	if (savedUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = savedUserKey;
	if (savedTz === undefined) delete process.env.TZ;
	else process.env.TZ = savedTz;
});

function enabled(overrides: Partial<AutoResetConfig> = {}): Partial<AutoResetConfig> {
	return { enabled: true, keepResets: 0, ...overrides };
}

function options(
	fetchImpl: typeof fetch,
	now: () => number,
	store = memoryAutoResetStore(),
	extra: Partial<ResetOfferOptions> = {},
): ResetOfferOptions {
	return {
		fetchImpl,
		readStoredCredential: async () => undefined,
		now,
		lookupTimeoutMs: 500,
		autoReset: { store },
		coordination: fileResetCoordination(() => dir, { pollMs: 5 }),
		waitSignalPollMs: 5,
		waitBalancePollMs: 60_000,
		...extra,
	};
}

describe("autoReset config", () => {
	it("is off by default and treats a missing keepResets as 0", () => {
		assert.deepEqual(parseAutoResetConfig(undefined), {
			enabled: false,
			keepResets: 0,
			maxPerHour: DEFAULT_AUTO_RESET_MAX_PER_HOUR,
			cooldownSeconds: DEFAULT_AUTO_RESET_COOLDOWN_SECONDS,
		});
		assert.equal(parseAutoResetConfig({ enabled: true }).keepResets, 0);
		assert.equal(parseAutoResetConfig({ enabled: true }).enabled, true);
	});

	it("accepts only true as enabled and only whole non-negative numbers for the limits", () => {
		const parsed = parseAutoResetConfig({ enabled: "yes", keepResets: -1, maxPerHour: 0, cooldownSeconds: "x" });
		assert.equal(parsed.enabled, false);
		assert.equal(parsed.keepResets, 0);
		assert.equal(parsed.maxPerHour, DEFAULT_AUTO_RESET_MAX_PER_HOUR);
		assert.equal(parsed.cooldownSeconds, DEFAULT_AUTO_RESET_COOLDOWN_SECONDS);
		const custom = parseAutoResetConfig({ enabled: true, keepResets: 3, maxPerHour: 4, cooldownSeconds: 0 });
		assert.deepEqual(custom, { enabled: true, keepResets: 3, maxPerHour: 4, cooldownSeconds: 0 });
		assert.equal(parseAutoResetConfig({ keepResets: 2.5 }).keepResets, 0);
	});

	it("reads and saves the autoReset key of qdiv0.json while keeping the model filter keys", () => {
		const path = join(dir, "qdiv0.json");
		const store = fileAutoResetStore(() => path);
		assert.equal(store.read().status, "missing");
		assert.equal(store.read().config.enabled, false);

		writeFileSync(path, JSON.stringify({ hiddenModels: ["kimi*"], visibleModels: [] }));
		store.save({ enabled: true, keepResets: 2 });
		assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")), {
			hiddenModels: ["kimi*"],
			visibleModels: [],
			autoReset: { enabled: true, keepResets: 2 },
		});
		assert.deepEqual(store.read().config, parseAutoResetConfig({ enabled: true, keepResets: 2 }));

		writeFileSync(path, JSON.stringify({ autoReset: { enabled: true, keepResets: 2, maxPerHour: 7 } }));
		store.save({ enabled: false });
		assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")).autoReset, {
			enabled: false,
			keepResets: 2,
			maxPerHour: 7,
		});
	});

	it("never overwrites an invalid qdiv0.json and treats it as off", () => {
		const path = join(dir, "qdiv0.json");
		writeFileSync(path, "{ nope");
		const store = fileAutoResetStore(() => path);
		assert.equal(store.read().status, "invalid");
		assert.equal(store.read().config.enabled, false);
		assert.throws(() => store.save({ enabled: true, keepResets: 0 }), /not valid JSON/);
		assert.equal(readFileSync(path, "utf-8"), "{ nope");
	});
});

describe("redeem source auto", () => {
	it("refuses without the enabled autoReset consent and sends nothing", async () => {
		const gateway = server();
		const ui = uiCtx({ hasUI: false });
		const result = await qdiv0UseResetResult("", ui.ctx, {
			fetchImpl: gateway.fetchImpl,
			readStoredCredential: async () => undefined,
			source: "auto",
		});
		assert.equal(result.outcome, "cancelled");
		assert.match(result.text, /Automatic resets are off; nothing was changed\./);
		assert.equal(gateway.state.posts, 0);
	});

	it("redeems without any dialog and without a UI when the consent is set and the guard allows it", async () => {
		const gateway = server();
		const ui = uiCtx({ hasUI: false });
		const result = await qdiv0UseResetResult("", ui.ctx, {
			fetchImpl: gateway.fetchImpl,
			readStoredCredential: async () => undefined,
			source: "auto",
			autoResetEnabled: true,
		});
		assert.equal(result.outcome, "confirmed");
		assert.equal(result.resetsLeft, 5);
		assert.equal(gateway.state.posts, 1);
		assert.equal(ui.confirms.length, 0);
		assert.equal(ui.selects.length, 0);
	});
});

describe("automatic reset at the 402 settle point", () => {
	it("redeems with no click and resumes, with a UI, stating resets used and left", async () => {
		const gateway = server();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui = uiCtx();
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(ui.selects.length, 0, "no modal when the automatic reset worked");
		assert.equal(ui.confirms.length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic reset: used 1 banked reset · 5 left \(reserve 0\)\./);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.options?.triggerTurn, true);
		assert.equal(sent[0]?.message.customType, "qdiv0-banked-reset");
		assert.match(sent[0]?.message.content, /One qdiv0 banked reset was applied automatically \(5 left\)\. Continuing the interrupted task\./);
	});

	it("works without a UI (print, RPC, subagents): redeems and resumes", async () => {
		const gateway = server();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui = uiCtx({ hasUI: false });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.options?.triggerTurn, true);
	});

	for (const omitBankedResets of [true, false]) {
		for (const auto of [true, false]) {
			for (const hasUI of [true, false]) {
				for (const trigger of ["a new period", "another session's signal"] as const) {
					const label = `${omitBankedResets ? "a missing field" : "an empty list"}, automatic ${auto ? "on" : "off"}, ${hasUI ? "with" : "without"} UI`;
					it(`with zero resets (${label}) waits for credits and resumes after ${trigger}`, async () => {
						const gateway = server({ resets: 0, available: 0, omitBankedResets });
						const { host, failed, sent } = offerHost();
						const polls = trigger === "a new period";
						registerResetOffer(
							host,
							options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(auto ? enabled() : {}), {
								waitBalancePollMs: polls ? 5 : 60_000,
								waitMaxBalancePollMs: polls ? 10 : 60_000,
							}),
						);
						const ui = uiCtx({ hasUI });
						const statuses: Array<string | undefined> = [];
						ui.ctx.ui.setStatus = (_key, text) => void statuses.push(text);
						const keepAlive = setInterval(() => {}, 1_000);
						const until = async (done: () => boolean) => {
							const started = Date.now();
							while (!done() && Date.now() - started < 3_000) {
								await new Promise((resolve) => setTimeout(resolve, 5));
							}
							assert.ok(done(), "timed out");
						};
						try {
							await failed(ui.ctx);
							assert.deepEqual(statuses, [WAITING_STATUS_TEXT]);
							assert.equal(activeResetWaiters(), 1);
							if (polls) {
								const gets = gateway.state.gets;
								await until(() => gateway.state.gets >= gets + 3);
							}
							assert.equal(sent.length, 0, "still waiting without credits");
							gateway.state.available = gateway.state.allowance;
							if (!polls) fileResetCoordination(() => dir).signalRedeem(NOW);
							await until(() => sent.length > 0);
						} finally {
							clearInterval(keepAlive);
						}
						assert.equal(sent.length, 1);
						assert.equal(sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
						assert.equal(sent[0]?.options?.triggerTurn, true);
						assert.equal(statuses.at(-1), undefined, "the waiting status is cleared");
						assert.equal(gateway.state.posts, 0, "no redeem without resets");
						assert.equal(ui.selects.length, 0, "no modal");
						const paused = ui.notifies.filter((n) => /Automatic reset paused/.test(n.text));
						assert.equal(paused.length, auto ? 1 : 0, "said once per failure, not on every check");
						if (auto) {
							assert.match(paused[0]!.text, /no reset used · 0 left\. No banked resets are available\./);
						}
					});
				}
			}
		}
	}

	it("keeps today's modal, now with the third option, when automatic resets are off", async () => {
		const gateway = server();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW));
		const ui = uiCtx({ selects: [NOT_NOW_OPTION] });
		await failed(ui.ctx);
		assert.deepEqual(ui.selects[0]?.options, [USE_RESET_OPTION, ALWAYS_AUTO_OPTION, NOT_NOW_OPTION]);
		assert.equal(gateway.state.posts, 0);
		assert.equal(sent.length, 0);
	});

	it("stops at the reserve, says why, and falls back to the modal without the third option", async () => {
		const gateway = server({ resets: 2 });
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled({ keepResets: 2 }))));
		const ui = uiCtx({ selects: [NOT_NOW_OPTION] });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 0);
		assert.equal(sent.length, 0);
		const paused = ui.notifies.find((n) => /Automatic reset paused/.test(n.text));
		assert.match(paused?.text ?? "", /no reset used · 2 left, and your reserve is 2\. Change it with \/qdiv0:auto-reset\./);
		assert.equal(ui.selects.length, 1);
		assert.deepEqual(ui.selects[0]?.options, [USE_RESET_OPTION, NOT_NOW_OPTION]);
	});

	it("stops at the reserve without a UI and sends nothing", async () => {
		const gateway = server({ resets: 1 });
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled({ keepResets: 1 }))));
		const ui = uiCtx({ hasUI: false });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 0);
		assert.equal(sent.length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic reset paused: no reset used · 1 left/);
	});

	it("blocks a second 402 inside the cooldown as a possible loop, then allows it after", async () => {
		let clock = NOW;
		const gateway = server();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => clock, memoryAutoResetStore(enabled())));
		const ui = uiCtx({ selects: [NOT_NOW_OPTION] });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);

		gateway.state.available = 0;
		clock = NOW + 30_000;
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1, "nothing spent automatically inside the cooldown");
		const paused = ui.notifies.find((n) => /Automatic reset paused/.test(n.text));
		assert.match(paused?.text ?? "", /no reset used · 5 left\. Another out-of-AI-credits error arrived 30 s after the last automatic resume/);
		assert.equal(ui.selects.length, 1, "falls back to the modal");
		assert.equal(sent.length, 1);

		clock = NOW + (DEFAULT_AUTO_RESET_COOLDOWN_SECONDS + 1) * 1000;
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 2);
		assert.equal(sent.length, 2);
	});

	it("stops after maxPerHour automatic resets in one hour and names the safety cap", async () => {
		let clock = NOW;
		const gateway = server();
		const store = memoryAutoResetStore(enabled({ maxPerHour: 2, cooldownSeconds: 0 }));
		const { host, failed } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => clock, store));
		const ui = uiCtx({ selects: [NOT_NOW_OPTION] });
		for (let index = 0; index < 3; index += 1) {
			gateway.state.available = 0;
			clock = NOW + index * 60_000;
			await failed(ui.ctx);
		}
		assert.equal(gateway.state.posts, 2);
		assert.match(
			ui.notifies.find((n) => /Automatic reset paused/.test(n.text))?.text ?? "",
			/no reset used · 4 left\. 2 automatic resets already ran in the last hour \(safety cap autoReset\.maxPerHour\)/,
		);
	});

	it("skips the redeem and resumes when available credits already rose since the failure", async () => {
		const gateway = server();
		const state = createResetOfferState();
		const { host, failed, sent } = offerHost();
		const opts = options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled()), { state });
		registerResetOffer(host, opts);
		await errorMessageWithResetHint(ERROR_402, opts);
		gateway.state.resets = 5;
		gateway.state.available = 500;
		const ui = uiCtx();
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 0);
		// The shared re-read before any redeem finds the credits back, with or without auto resets.
		assert.equal(ui.notifies.at(-1)?.text, CREDITS_RESTORED_TEXT);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
	});

	it("skips the redeem when another Pi session redeemed moments before the failure and credits are back", async () => {
		fileResetCoordination(() => dir).signalRedeem(NOW - 10_000);
		const gateway = server({ resets: 5, available: 450 });
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui = uiCtx();
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 0);
		assert.equal(ui.notifies.at(-1)?.text, CREDITS_RESTORED_TEXT);
		assert.equal(sent.length, 1);
	});

	it("still redeems after another session's recent reset when this account's credits did not come back", async () => {
		fileResetCoordination(() => dir).signalRedeem(NOW - 10_000);
		const gateway = server({ available: 0 });
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui = uiCtx({ hasUI: false });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);
		assert.doesNotMatch(ui.notifies.at(-1)?.text ?? "", /already restored/);
		assert.equal(sent.length, 1);
	});

	it("uses exactly ONE reset when several sessions run out of credits at the same time", async () => {
		const gateway = server();
		const sessions = [0, 1, 2].map(() => {
			const state = createResetOfferState();
			const { host, failed, sent } = offerHost();
			const opts = options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled()), { state });
			registerResetOffer(host, opts);
			return { failed, sent, opts };
		});
		for (const session of sessions) await errorMessageWithResetHint(ERROR_402, session.opts);
		await Promise.all(sessions.map((session) => session.failed(uiCtx({ hasUI: false }).ctx)));
		assert.equal(gateway.state.posts, 1);
		for (const session of sessions) assert.equal(session.sent.length, 1, "every session resumes");
		assert.ok(!existsSync(join(dir, RESET_LOCK_FILE)), "the lock is released");
	});

	it("an automatic reset in one session releases waiting sessions that have automatic resets off", async () => {
		const gateway = server();
		const manual = [0, 1].map(() => {
			const { host, failed, sent } = offerHost();
			registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore()));
			return { failed, sent };
		});
		await manual[0]!.failed(uiCtx({ selects: [NOT_NOW_OPTION] }).ctx);
		await manual[1]!.failed(uiCtx({ hasUI: false }).ctx);
		assert.equal(gateway.state.posts, 0);

		const automatic = offerHost();
		registerResetOffer(automatic.host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		await automatic.failed(uiCtx({ hasUI: false }).ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(automatic.sent.length, 1);
		const keepAlive = setInterval(() => {}, 1_000);
		try {
			const started = Date.now();
			while (manual.some((session) => session.sent.length === 0) && Date.now() - started < 3_000) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		} finally {
			clearInterval(keepAlive);
		}
		for (const session of manual) {
			assert.equal(session.sent.length, 1, "every waiting session resumes on its own");
			assert.equal(session.sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
		}
		assert.equal(gateway.state.posts, 1, "still one reset");
	});

	it("does not spend a reset when nothing was spent or the request needs more than a full allowance", async () => {
		const zero = server({ available: 500 });
		const first = offerHost();
		registerResetOffer(first.host, options(zero.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui = uiCtx({ hasUI: false });
		await first.failed(ui.ctx);
		assert.equal(zero.state.posts, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic reset skipped: no reset used · 6 left\. A reset would not help: no credits were spent this period\./);

		const big = server();
		const second = offerHost();
		registerResetOffer(second.host, options(big.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui2 = uiCtx({ hasUI: false });
		await second.failed(ui2.ctx, '402: {"message":"insufficient AI Credits","required":900}');
		assert.equal(big.state.posts, 0);
		assert.match(ui2.notifies.at(-1)?.text ?? "", /needs 900 AI credits, more than a full period allowance \(500\)/);
		assert.equal(first.sent.length + second.sent.length, 0);
	});

	it("never resumes after an ambiguous redeem and counts it for the cooldown", async () => {
		let clock = NOW;
		const gateway = server({ postStatus: 500 });
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => clock, memoryAutoResetStore(enabled())));
		const ui = uiCtx({ hasUI: false });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(sent.length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic reset did not complete/);
		clock = NOW + 10_000;
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1, "no second automatic attempt inside the cooldown");
		assert.equal(sent.length, 0, "still no resume");
	});

	it("does not invite a manual redeem right after an ambiguous automatic redeem", async () => {
		const gateway = server({ postStatus: 500 });
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		const ui = uiCtx({ selects: [USE_RESET_OPTION] });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(ui.selects.length, 0, "no modal while the outcome is unknown");
		assert.equal(sent.length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic reset did not complete/);

		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(ui.selects.length, 0, "a second failure inside the two minutes offers no manual reset either");
	});

	it("waits for a lock held by another Pi process and spends nothing when it stays held", async () => {
		writeFileSync(join(dir, RESET_LOCK_FILE), "12345\n");
		const gateway = server();
		const { host, failed, sent } = offerHost();
		const store = memoryAutoResetStore(enabled());
		registerResetOffer(host, {
			...options(gateway.fetchImpl, () => NOW, store),
			coordination: fileResetCoordination(() => dir, { pollMs: 5, waitMs: 40 }),
		});
		const ui = uiCtx({ hasUI: false });
		await failed(ui.ctx);
		assert.equal(gateway.state.posts, 0);
		assert.equal(sent.length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Another Pi session is applying an automatic reset right now\./);
		assert.ok(existsSync(join(dir, RESET_LOCK_FILE)), "another process's lock is never removed while fresh");
	});

	it("gives up after the wait instead of spinning when a stale lock cannot be removed", async () => {
		const lock = join(dir, RESET_LOCK_FILE);
		mkdirSync(lock);
		const old = new Date(Date.now() - 5 * 60_000);
		utimesSync(lock, old, old);
		const started = Date.now();
		const result = await withResetLock(lock, async () => "ran", { waitMs: 60, pollMs: 5 });
		assert.deepEqual(result, { acquired: false });
		assert.ok(Date.now() - started < 2_000);
	});

	it("keeps a held lock fresh so a slow redeem is never taken over by another process", async () => {
		const lock = join(dir, RESET_LOCK_FILE);
		let releaseFirst: () => void = () => {};
		const firstHolds = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const order: string[] = [];
		const first = withResetLock(
			lock,
			async () => {
				order.push("first-start");
				await firstHolds;
				order.push("first-end");
			},
			{ waitMs: 10_000, pollMs: 5, staleMs: 400 },
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const second = withResetLock(
			lock,
			async () => {
				order.push("second");
			},
			{ waitMs: 10_000, pollMs: 5, staleMs: 400 },
		);
		// Held three times longer than the stale threshold; only the heartbeat keeps it.
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		releaseFirst();
		await Promise.all([first, second]);
		assert.deepEqual(order, ["first-start", "first-end", "second"]);
	});

	it("takes over a lock left behind by a crashed process", async () => {
		const lock = join(dir, RESET_LOCK_FILE);
		writeFileSync(lock, "12345\n");
		const old = new Date(Date.now() - 5 * 60_000);
		utimesSync(lock, old, old);
		const gateway = server();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, memoryAutoResetStore(enabled())));
		await failed(uiCtx({ hasUI: false }).ctx);
		assert.equal(gateway.state.posts, 1);
		assert.equal(sent.length, 1);
		assert.ok(!existsSync(lock));
	});
});

describe("turning automatic resets on from the 402 modal", () => {
	it("asks for the reserve with the current count, saves it, then resets and resumes", async () => {
		const gateway = server();
		const store = memoryAutoResetStore();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, store));
		const ui = uiCtx({ selects: [ALWAYS_AUTO_OPTION, "Keep 2"] });
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 2);
		assert.match(ui.selects[1]!.title, /Keep how many banked resets in reserve\?\nYou have 6 banked resets\./);
		assert.deepEqual(ui.selects[1]!.options, [
			KEEP_ZERO_OPTION,
			"Keep 1",
			"Keep 2",
			"Keep 3",
			"Keep 5",
			OTHER_AMOUNT_OPTION,
		]);
		assert.deepEqual(store.read().config, parseAutoResetConfig({ enabled: true, keepResets: 2 }));
		assert.equal(gateway.state.posts, 1);
		assert.equal(sent.length, 1);
		assert.ok(ui.notifies.some((n) => /Automatic resets are on · reserve 2/.test(n.text)));
	});

	it("leaves automatic resets off and spends nothing when the reserve question is dismissed", async () => {
		const gateway = server();
		const store = memoryAutoResetStore();
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, options(gateway.fetchImpl, () => NOW, store));
		const ui = uiCtx({ selects: [ALWAYS_AUTO_OPTION, undefined] });
		await failed(ui.ctx);
		assert.equal(store.read().config.enabled, false);
		assert.equal(gateway.state.posts, 0);
		assert.equal(sent.length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic resets stay off\. No reset was used here\./);
	});
});

function commandHost() {
	let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
	const names: string[] = [];
	const pi = {
		registerCommand(name: string, opts: { handler: (args: string, ctx: any) => Promise<void> }) {
			names.push(name);
			handler = opts.handler;
		},
	};
	return { pi, names, run: (args: string, ctx: unknown) => handler!(args, ctx) };
}

describe("/qdiv0:auto-reset", () => {
	it("with no arguments shows a menu with the state and count, and turns it on with a chosen reserve", async () => {
		const gateway = server();
		const store = memoryAutoResetStore();
		const command = commandHost();
		registerAutoResetCommand(command.pi, { store, fetchImpl: gateway.fetchImpl, readStoredCredential: async () => undefined });
		assert.deepEqual(command.names, ["qdiv0:auto-reset"]);
		const ui = uiCtx({ selects: [TURN_ON_OPTION, OTHER_AMOUNT_OPTION], inputs: ["4"] });
		await command.run("", ui.ctx);
		assert.equal(ui.selects[0]!.title, "Automatic resets: OFF · 6 banked resets available");
		assert.deepEqual(ui.selects[0]!.options, [TURN_ON_OPTION, MENU_DONE_OPTION]);
		assert.deepEqual(store.read().config, parseAutoResetConfig({ enabled: true, keepResets: 4 }));
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic resets are on · reserve 4 · 6 banked resets available\./);
		assert.equal(gateway.state.posts, 0, "turning it on never redeems by itself");
	});

	it("changes the reserve or turns it off in one step from the same menu", async () => {
		const gateway = server();
		const store = memoryAutoResetStore(enabled({ keepResets: 4 }));
		const command = commandHost();
		registerAutoResetCommand(command.pi, { store, fetchImpl: gateway.fetchImpl, readStoredCredential: async () => undefined });

		const change = uiCtx({ selects: [changeReserveOption(4), KEEP_ZERO_OPTION] });
		await command.run("", change.ctx);
		assert.equal(change.selects[0]!.title, "Automatic resets: ON · reserve 4 · 6 banked resets available");
		assert.deepEqual(change.selects[0]!.options, [changeReserveOption(4), TURN_OFF_OPTION, MENU_DONE_OPTION]);
		assert.equal(store.read().config.keepResets, 0);
		assert.match(change.notifies.at(-1)?.text ?? "", /reserve 0 \(use as many as needed\)/);

		const off = uiCtx({ selects: [TURN_OFF_OPTION] });
		await command.run("", off.ctx);
		assert.equal(store.read().config.enabled, false);
		assert.match(off.notifies.at(-1)?.text ?? "", /Automatic resets are off\. Pi asks before using a banked reset\./);
	});

	it("accepts typed arguments without a UI and requires an explicit reserve to turn it on", async () => {
		const gateway = server();
		const store = memoryAutoResetStore();
		const command = commandHost();
		registerAutoResetCommand(command.pi, { store, fetchImpl: gateway.fetchImpl, readStoredCredential: async () => undefined });
		const ui = uiCtx({ hasUI: false });

		await command.run("on", ui.ctx);
		assert.equal(store.read().config.enabled, false);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Usage: \/qdiv0:auto-reset/);

		await command.run("on 0", ui.ctx);
		assert.deepEqual(store.read().config, parseAutoResetConfig({ enabled: true, keepResets: 0 }));
		await command.run("keep 3", ui.ctx);
		assert.equal(store.read().config.keepResets, 3);
		await command.run("off", ui.ctx);
		assert.equal(store.read().config.enabled, false);
		await command.run("", ui.ctx);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Automatic resets: OFF · reserve 3/);
		assert.match(ui.notifies.at(-1)?.text ?? "", /Usage: \/qdiv0:auto-reset/);
		assert.equal(gateway.state.posts, 0);
	});

	it("does not change an invalid qdiv0.json", async () => {
		const path = join(dir, "qdiv0.json");
		writeFileSync(path, "{ nope");
		const command = commandHost();
		registerAutoResetCommand(command.pi, { store: fileAutoResetStore(() => path), fetchImpl: server().fetchImpl });
		const ui = uiCtx({ selects: [TURN_ON_OPTION, KEEP_ZERO_OPTION] });
		await command.run("", ui.ctx);
		assert.equal(readFileSync(path, "utf-8"), "{ nope");
		assert.match(ui.notifies.at(-1)?.text ?? "", /not valid JSON; fix or delete it first\. Nothing was changed\./);
	});
});
