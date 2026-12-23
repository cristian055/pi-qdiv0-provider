import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { getSnapshotModels, QDIV0_USER_API_KEY_ENV, createQdiv0Provider } from "../src/provider.ts";
import {
	activeResets,
	buildResetOfferModal,
	formatCredits,
	formatShortLocalDateTime,
	insufficientCreditsHint,
	isInsufficientCreditsFailure,
	requiredCreditsFromError,
	ZERO_SPENT_LINE,
} from "../src/insufficient-credits.ts";
import { memoryAutoResetStore } from "../src/auto-reset.ts";
import {
	activeResetWaiters,
	ALWAYS_AUTO_OPTION,
	createResetOfferState,
	errorMessageWithResetHint,
	NOT_NOW_OPTION,
	registerResetOffer,
	RESET_LOOKUP_CACHE_TTL_MS,
	RESET_RESUME_MESSAGE,
	USE_RESET_OPTION,
	type ResetOfferContext,
	type ResetOfferHost,
	type ResetOfferOptions,
} from "../src/reset-offer.ts";

// Some paths here construct the provider or reset hint helpers without an autoReset
// store; isolate the agent directory so nothing reads the real qdiv0.json.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-insufficient-credits-agent-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const fakeUserKey = "uk_dummy_do_not_leak_901";
const accountKey = "tk_dummy_account_do_not_leak_902";
const subscriptionsUrl = `${QDIV0_BASE_URL}/billing/subscriptions`;
const redeemUrl = `${QDIV0_BASE_URL}/billing/subscriptions/credits/banked-resets/redeem`;
const NOW = Date.parse("2026-12-18T12:00:00Z");
const ERROR_402 = '402: {"message":"insufficient AI Credits"}';

interface Call {
	url: string;
	method: string;
}

function subscriptionsPayload(overrides: {
	resets?: Array<{ remaining: number; expires_at: string }>;
	allowance?: number;
	available?: number;
	reserved?: number;
	extra?: Record<string, unknown>;
} = {}): Record<string, unknown> {
	return {
		current: {
			model_credit: {
				allowance: overrides.allowance ?? 500,
				unit: "ai_credits",
				available: overrides.available ?? 380,
				reserved: overrides.reserved ?? 0,
				period_end: "2026-12-31T00:00:00Z",
				banked_resets: overrides.resets ?? [{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" }],
				...overrides.extra,
			},
		},
	};
}

function subscriptionsPayloadWithoutResets(): Record<string, unknown> {
	const payload = subscriptionsPayload() as {
		current: { model_credit: Record<string, unknown> };
	};
	delete payload.current.model_credit.banked_resets;
	return payload;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function router(routes: Record<string, { status: number; body?: unknown }>, calls: Call[]): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ url, method });
		const route = routes[`${method} ${url}`];
		if (!route) return new Response(null, { status: 404 });
		if (route.body === undefined) return new Response(null, { status: route.status });
		return json(route.body, route.status);
	}) as typeof fetch;
}

const noStoredCredential = async () => undefined;
const storedBothKeys = async () => ({
	type: "api_key" as const,
	key: accountKey,
	env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey },
});
const savedTz = process.env.TZ;
const savedUserKey = process.env[QDIV0_USER_API_KEY_ENV];
const savedAccountKey = process.env.QDIV0_API_KEY;

beforeEach(() => {
	delete process.env[QDIV0_USER_API_KEY_ENV];
	delete process.env.QDIV0_API_KEY;
	process.env.TZ = "UTC";
});

afterEach(() => {
	if (savedTz === undefined) delete process.env.TZ;
	else process.env.TZ = savedTz;
	if (savedUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = savedUserKey;
	if (savedAccountKey === undefined) delete process.env.QDIV0_API_KEY;
	else process.env.QDIV0_API_KEY = savedAccountKey;
});

describe("insufficient credits detection and text", () => {
	it("matches only 402 insufficient AI credits messages, JSON or plain text, case-insensitively", () => {
		assert.equal(isInsufficientCreditsFailure({ status: 402, message: "insufficient AI Credits" }), true);
		assert.equal(isInsufficientCreditsFailure({ message: ERROR_402 }), true);
		assert.equal(isInsufficientCreditsFailure({ message: "HTTP 402: INSUFFICIENT CREDITS" }), true);
		assert.equal(isInsufficientCreditsFailure({ status: 402, message: "insufficient euro balance" }), false);
		assert.equal(isInsufficientCreditsFailure({ message: "402: insufficient euro balance" }), false);
		assert.equal(isInsufficientCreditsFailure({ status: 400, message: "insufficient AI Credits" }), false);
		assert.equal(isInsufficientCreditsFailure({ message: "429: rate limit" }), false);
	});

	it("extracts a required amount from JSON or plain text when exposed", () => {
		assert.equal(requiredCreditsFromError('402: {"message":"insufficient AI Credits","required":42.5}'), 42.5);
		assert.equal(requiredCreditsFromError('402: {"error":{"required_credits":7}}'), 7);
		assert.equal(requiredCreditsFromError("402 plain text; needs 12 credits more"), 12);
		assert.equal(requiredCreditsFromError(ERROR_402), undefined);
	});

	it("formats credits in whole numbers with separators and under 100 with up to two decimals", () => {
		assert.equal(formatCredits(7234.03), "7,234");
		assert.equal(formatCredits(7500), "7,500");
		assert.equal(formatCredits(120), "120");
		assert.equal(formatCredits(100), "100");
		assert.equal(formatCredits(99.999), "100");
		assert.equal(formatCredits(42.5), "42.5");
		assert.equal(formatCredits(12.345), "12.35");
		assert.equal(formatCredits(1), "1");
		assert.equal(formatCredits(0), "0");
	});

	it("formats the nearest expiry in local time with zone and only adds the year outside the current year", () => {
		assert.equal(formatShortLocalDateTime("2026-12-21T00:00:00Z", NOW), "Dec 21, 12:00 AM UTC");
		assert.equal(formatShortLocalDateTime("2027-01-05T00:00:00Z", NOW), "Jan 5, 2027, 12:00 AM UTC");
		assert.equal(formatShortLocalDateTime("not-a-date", NOW), undefined);
		process.env.TZ = "America/Bogota";
		assert.equal(formatShortLocalDateTime("2026-12-21T00:00:00Z", NOW), "Dec 20, 7:00 PM GMT-5");
		process.env.TZ = "UTC";
	});

	it("builds the short modal: three lines at most, plural and rounding correct", () => {
		const summary = {
			resets: [
				{ remaining: 2, expiresAt: "2026-12-17T00:00:00Z" },
				{ remaining: 4, expiresAt: "2026-12-21T00:00:00Z" },
			],
			allowance: 500,
			available: 380,
			reserved: 0,
			unit: "ai_credits",
			periodEnd: "2026-12-31T00:00:00Z",
		};
		assert.equal(activeResets(summary, NOW).length, 1);
		assert.equal(
			buildResetOfferModal(summary, NOW),
			[
				"Out of AI credits — use a banked reset?",
				"4 resets available · next expires Dec 21, 12:00 AM UTC",
				"Restores up to 120 spent credits.",
			].join("\n"),
		);
		const one = buildResetOfferModal(
			{
				resets: [{ remaining: 1, expiresAt: "2026-12-21T00:00:00Z" }],
				allowance: 50,
				available: 48.5,
				reserved: 0,
			},
			NOW,
		);
		assert.equal(
			one,
			[
				"Out of AI credits — use a banked reset?",
				"1 reset available · next expires Dec 21, 12:00 AM UTC",
				"Restores up to 1.5 spent credits.",
			].join("\n"),
		);
		assert.match(
			buildResetOfferModal({ allowance: 10, available: 9, reserved: 0, resets: [{ remaining: 1, expiresAt: "2026-12-21T00:00:00Z" }] }, NOW) ?? "",
			/Restores up to 1 spent credit\./,
		);
		const big = buildResetOfferModal(
			{
				resets: [{ remaining: 6, expiresAt: "2026-12-20T23:00:00Z" }],
				allowance: 7500,
				available: 265.97,
				reserved: 0,
			},
			NOW,
		);
		assert.match(big ?? "", /6 resets available · next expires Dec 20, 11:00 PM UTC/);
		assert.match(big ?? "", /Restores up to 7,234 spent credits\./);
		assert.ok(!(big ?? "").includes("Period ends"));
		assert.ok(!(big ?? "").includes("what a reset restores"));
		assert.ok(!(big ?? "").includes("cannot tell"));
		assert.equal(
			buildResetOfferModal({ resets: [{ remaining: 4, expiresAt: "2026-12-21T00:00:00Z" }] }, NOW),
			[
				"Out of AI credits — use a banked reset?",
				"4 resets available · next expires Dec 21, 12:00 AM UTC",
			].join("\n"),
		);
		assert.equal(buildResetOfferModal({ ...summary, available: 500 }, NOW), undefined);
		assert.equal(
			buildResetOfferModal({ resets: [{ remaining: 0, expiresAt: "2026-12-21T00:00:00Z" }] }, NOW),
			undefined,
		);
		assert.equal(
			buildResetOfferModal({ resets: [{ remaining: 1, expiresAt: "2026-12-17T00:00:00Z" }] }, NOW),
			undefined,
		);
	});

	it("builds the one-line non-interactive error hint", () => {
		const summary = {
			resets: [
				{ remaining: 2, expiresAt: "2026-12-17T00:00:00Z" },
				{ remaining: 4, expiresAt: "2026-12-21T00:00:00Z" },
			],
			allowance: 500,
			available: 380,
			reserved: 0,
		};
		assert.equal(
			insufficientCreditsHint(summary, NOW),
			"You have 4 banked resets (next expires Dec 21, 12:00 AM UTC). Run /qdiv0:balance use-reset to restore spent credits.",
		);
		assert.equal(
			insufficientCreditsHint(
				{ resets: [{ remaining: 1, expiresAt: "2026-12-21T00:00:00Z" }] },
				NOW,
			),
			"You have 1 banked reset (next expires Dec 21, 12:00 AM UTC). Run /qdiv0:balance use-reset to restore spent credits.",
		);
		assert.equal(
			insufficientCreditsHint({ resets: [{ remaining: 0, expiresAt: "2026-12-21T00:00:00Z" }] }, NOW),
			undefined,
		);
		assert.equal(ZERO_SPENT_LINE, "A reset would not help: no credits were spent this period.");
	});
});

describe("402 chat error appends the reset hint", () => {
	async function runProvider(options: {
		lookupFetch: typeof fetch;
		storedCredential: () => Promise<{ type: "api_key"; key: string; env?: Record<string, string> } | undefined>;
		lookupTimeoutMs?: number;
	}) {
		const completions = await import("@earendil-works/pi-ai/api/openai-completions");
		const rewriteErrorMessage = (message: string) =>
			errorMessageWithResetHint(message, {
				fetchImpl: options.lookupFetch,
				readStoredCredential: options.storedCredential,
				now: () => NOW,
				lookupTimeoutMs: options.lookupTimeoutMs ?? 50,
			});
		const provider = await createQdiv0Provider({
			fetchImpl: options.lookupFetch,
			readStoredCredential: options.storedCredential,
			rewriteErrorMessage,
			resolveApi: async () => ({
				stream: completions.stream as (m: unknown, c: unknown, o?: unknown) => unknown,
				streamSimple: completions.streamSimple as (m: unknown, c: unknown, o?: unknown) => unknown,
			}),
		});
		const chatFetch = (async () =>
			new Response(JSON.stringify({ message: "insufficient AI Credits" }), {
				status: 402,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		const stream = provider.stream(
			getSnapshotModels()[0]!,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ apiKey: accountKey, fetch: chatFetch, maxRetries: 0 },
		) as { result(): Promise<{ stopReason: string; errorMessage?: string }> };
		return stream.result();
	}

	it("keeps the original gateway message and appends ONE short reset line without a UI", async () => {
		const calls: Call[] = [];
		const lookupFetch = router(
			{ [`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() } },
			calls,
		);
		const message = await runProvider({ lookupFetch, storedCredential: storedBothKeys });
		assert.equal(message.stopReason, "error");
		const text = message.errorMessage ?? "";
		assert.equal(
			text,
			`${ERROR_402}\nYou have 6 banked resets (next expires Dec 21, 12:00 AM UTC). Run /qdiv0:balance use-reset to restore spent credits.`,
		);
		assert.ok(!text.includes(fakeUserKey));
		assert.deepEqual(calls.map((c) => c.method), ["GET"]);
		assert.equal(calls[0]?.url, subscriptionsUrl);
	});

	it("appends the single 'no credits were spent' line when consumed credits are zero", async () => {
		const calls: Call[] = [];
		const lookupFetch = router(
			{
				[`GET ${subscriptionsUrl}`]: {
					status: 200,
					body: subscriptionsPayload({ available: 500, reserved: 0 }),
				},
			},
			calls,
		);
		const message = await runProvider({ lookupFetch, storedCredential: storedBothKeys });
		assert.equal(message.errorMessage, `${ERROR_402}\n${ZERO_SPENT_LINE}`);
		assert.equal(calls.length, 1);
	});

	it("adds the renewal date when there are zero resets and leaves the error unchanged on a real lookup failure", async () => {
		const renewal = `${ERROR_402}\nAI credits renew on Dec 31, 2026, 12:00 AM UTC.`;
		const cases: Array<{
			label: string;
			lookupFetch: typeof fetch;
			storedCredential: () => Promise<{ type: "api_key"; key: string; env?: Record<string, string> } | undefined>;
			expected: string;
		}> = [
			{
				label: "expired only",
				lookupFetch: router(
					{
						[`GET ${subscriptionsUrl}`]: {
							status: 200,
							body: subscriptionsPayload({ resets: [{ remaining: 1, expires_at: "2026-12-17T00:00:00Z" }] }),
						},
					},
					[],
				),
				storedCredential: storedBothKeys,
				expected: renewal,
			},
			{
				label: "missing banked_resets field means zero resets",
				lookupFetch: router({ [`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayloadWithoutResets() } }, []),
				storedCredential: storedBothKeys,
				expected: renewal,
			},
			{
				label: "account key only",
				lookupFetch: router({}, []),
				storedCredential: async () => ({ type: "api_key" as const, key: accountKey }),
				expected: ERROR_402,
			},
			{
				label: "lookup 500",
				lookupFetch: router({ [`GET ${subscriptionsUrl}`]: { status: 500, body: { message: "boom" } } }, []),
				storedCredential: storedBothKeys,
				expected: ERROR_402,
			},
		];
		for (const testCase of cases) {
			const message = await runProvider({
				lookupFetch: testCase.lookupFetch,
				storedCredential: testCase.storedCredential,
			});
			assert.equal(message.errorMessage, testCase.expected, testCase.label);
		}
	});

	it("returns the error when the reset lookup does not answer within the time bound", async () => {
		const hangingFetch = (() => new Promise<Response>(() => {})) as typeof fetch;
		const started = Date.now();
		const message = await runProvider({
			lookupFetch: hangingFetch,
			storedCredential: storedBothKeys,
			lookupTimeoutMs: 20,
		});
		assert.ok(Date.now() - started < 1500, "the error must not wait for a hanging lookup");
		assert.equal(message.errorMessage, ERROR_402);
	});
});

function redeemRouter(calls: Call[], opts: { postStatus?: number } = {}): typeof fetch {
	let redeemed = false;
	const postStatus = opts.postStatus ?? 204;
	return (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ url, method });
		if (url === subscriptionsUrl) {
			const resets = redeemed
				? [{ remaining: 5, expires_at: "2026-12-21T00:00:00Z" }]
				: [{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" }];
			return json(subscriptionsPayload({ resets }));
		}
		if (url === redeemUrl && method === "POST") {
			if (postStatus < 300) redeemed = true;
			return new Response(null, { status: postStatus });
		}
		if (url === `${QDIV0_BASE_URL}/billing/balance`) return json({ balance: 3.5 });
		return new Response(null, { status: 404 });
	}) as typeof fetch;
}

function offerCtx(choice: string | undefined, opts: { hasUI?: boolean; provider?: string } = {}) {
	const selects: Array<{ title: string; options: string[] }> = [];
	const confirms: Array<{ title: string; message: string }> = [];
	const notifies: Array<{ text: string; level?: string }> = [];
	let observedChoice = choice;
	const ctx: ResetOfferContext = {
		hasUI: opts.hasUI ?? true,
		model: { provider: opts.provider ?? "qdiv0", id: "subscription:openai/gpt-6.3-astra" },
		ui: {
			select: async (title: string, options: string[]) => {
				selects.push({ title, options });
				return observedChoice;
			},
			confirm: async (title: string, message: string) => {
				confirms.push({ title, message });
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
	return {
		ctx,
		selects,
		confirms,
		notifies,
		setChoice: (next: string | undefined) => {
			observedChoice = next;
		},
	};
}

/** Every offer host a test created, so afterEach can end their waits. */
const offerHosts: Array<() => Promise<void>> = [];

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
	const failed = async (ctx: ResetOfferContext, errorMessage = ERROR_402, aborted = false) => {
		await emit("after_provider_response", { status: 402 }, ctx);
		await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage }] }, ctx);
		await emit("agent_settled", { aborted }, ctx);
	};
	const nextTurn = (ctx: ResetOfferContext) => emit("turn_start", { turnIndex: 1 }, ctx);
	offerHosts.push(() => emit("session_shutdown", {}, {} as ResetOfferContext));
	return { host, failed, nextTurn, sent };
}

function offerOptions(fetchImpl: typeof fetch, now: () => number): ResetOfferOptions {
	// Automatic resets stay off in memory, so these tests never read the user's qdiv0.json.
	return {
		fetchImpl,
		readStoredCredential: noStoredCredential,
		now,
		lookupTimeoutMs: 50,
		autoReset: { store: memoryAutoResetStore() },
	};
}

describe("interactive reset offer after a 402", () => {
	beforeEach(() => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	});

	afterEach(async () => {
		for (const shutdown of offerHosts.splice(0)) await shutdown();
		assert.equal(activeResetWaiters(), 0, "no wait timer survives a test");
	});

	it("shows ONE short modal and on selection runs the redeem with no second dialog, then resumes", async () => {
		const calls: Call[] = [];
		const fetchImpl = redeemRouter(calls);
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, offerOptions(fetchImpl, () => NOW));
		const { ctx, selects, confirms, notifies } = offerCtx(USE_RESET_OPTION);
		await failed(ctx);

		assert.equal(selects.length, 1);
		assert.equal(
			selects[0]?.title,
			[
				"Out of AI credits — use a banked reset?",
				"6 resets available · next expires Dec 21, 12:00 AM UTC",
				"Restores up to 120 spent credits.",
			].join("\n"),
		);
		assert.deepEqual(selects[0]?.options, [USE_RESET_OPTION, ALWAYS_AUTO_OPTION, NOT_NOW_OPTION]);
		assert.equal(confirms.length, 0, "the modal is the only confirmation");
		assert.equal(calls.filter((c) => c.method === "POST").length, 1);
		assert.equal(calls.find((c) => c.method === "POST")?.url, redeemUrl);
		assert.match(notifies.at(-1)?.text ?? "", /Banked reset redeemed\./);
		assert.equal(notifies.at(-1)?.level, "info");
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.message.content, RESET_RESUME_MESSAGE);
		assert.equal(sent[0]?.message.customType, "qdiv0-banked-reset");
		assert.equal(sent[0]?.options?.triggerTurn, true);
	});

	it("ignores new signals for two minutes after a confirmed reset", async () => {
		let clock = NOW;
		const calls: Call[] = [];
		const fetchImpl = redeemRouter(calls);
		const { host, failed, nextTurn } = offerHost();
		registerResetOffer(host, offerOptions(fetchImpl, () => clock));
		const ui = offerCtx(USE_RESET_OPTION);
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 1);

		ui.setChoice(NOT_NOW_OPTION);
		clock = NOW + 30_000;
		await nextTurn(ui.ctx);
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 1, "no prompt during the two-minute suppression");

		clock = NOW + 121_000;
		await nextTurn(ui.ctx);
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 2);
	});

	it("does not redeem or re-ask after a decline, and re-allows only after the cooldown", async () => {
		let clock = NOW;
		const calls: Call[] = [];
		const fetchImpl = router(
			{ [`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() } },
			calls,
		);
		const { host, failed, nextTurn } = offerHost();
		registerResetOffer(host, offerOptions(fetchImpl, () => clock));
		const ui = offerCtx(NOT_NOW_OPTION);
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 1);
		assert.equal(calls.filter((c) => c.method === "POST").length, 0);
		assert.match(ui.notifies.at(-1)?.text ?? "", /No reset was used/);

		clock = NOW + 30_000;
		await nextTurn(ui.ctx);
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 1, "no re-ask within the minute");

		clock = NOW + 61_000;
		await nextTurn(ui.ctx);
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 2);
	});

	it("never shows the modal with zero resets, zero spent credits, no UI or another provider", async () => {
		const scenarios: Array<{ label: string; payload: Record<string, unknown>; hasUI?: boolean; provider?: string; expectModal: boolean; expectWait?: boolean }> = [
			{ label: "consumed zero", payload: subscriptionsPayload({ available: 500 }), expectModal: false },
			{ label: "zero resets", payload: subscriptionsPayload({ resets: [] }), expectModal: false, expectWait: true },
			{ label: "missing resets field", payload: subscriptionsPayloadWithoutResets(), expectModal: false, expectWait: true },
			{ label: "other provider", payload: subscriptionsPayload(), provider: "other", expectModal: false },
			{ label: "no UI", payload: subscriptionsPayload(), hasUI: false, expectModal: false, expectWait: true },
		];
		for (const scenario of scenarios) {
			const calls: Call[] = [];
			const fetchImpl = router(
				{ [`GET ${subscriptionsUrl}`]: { status: 200, body: scenario.payload } },
				calls,
			);
			const { host, failed } = offerHost();
			registerResetOffer(host, offerOptions(fetchImpl, () => NOW));
			const ui = offerCtx(NOT_NOW_OPTION, { hasUI: scenario.hasUI, provider: scenario.provider });
			const waitersBefore = activeResetWaiters();
			await failed(ui.ctx);
			assert.equal(ui.selects.length, scenario.expectModal ? 1 : 0, scenario.label);
			assert.equal(ui.confirms.length, 0, scenario.label);
			assert.equal(calls.filter((c) => c.method === "POST").length, 0, scenario.label);
			assert.equal(activeResetWaiters() - waitersBefore, scenario.expectWait ? 1 : 0, scenario.label);
		}
	});

	it("shares the error-path lookup with the modal, re-reads the balance once before it, and leaves the error unchanged", async () => {
		const calls: Call[] = [];
		const fetchImpl = router(
			{ [`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() } },
			calls,
		);
		const state = createResetOfferState();
		const opts: ResetOfferOptions = { ...offerOptions(fetchImpl, () => NOW), state };
		const { host, failed, nextTurn } = offerHost();
		registerResetOffer(host, opts);
		const ui = offerCtx(NOT_NOW_OPTION);
		await nextTurn(ui.ctx);
		const rewritten = await errorMessageWithResetHint(ERROR_402, opts);
		assert.equal(rewritten, ERROR_402, "the modal says everything, so the error stays unchanged");
		await failed(ui.ctx);
		assert.equal(ui.selects.length, 1);
		assert.equal(
			calls.filter((c) => c.url === subscriptionsUrl).length,
			2,
			"the cached error-path lookup plus one fresh read before the modal",
		);
		await nextTurn(ui.ctx);
	});

	it("shares the error-path lookup for the zero-spent line and does not show the modal", async () => {
		const calls: Call[] = [];
		const fetchImpl = router(
			{
				[`GET ${subscriptionsUrl}`]: {
					status: 200,
					body: subscriptionsPayload({ available: 500, reserved: 0 }),
				},
			},
			calls,
		);
		const state = createResetOfferState();
		const opts: ResetOfferOptions = { ...offerOptions(fetchImpl, () => NOW), state };
		const { host, failed, nextTurn } = offerHost();
		registerResetOffer(host, opts);
		const ui = offerCtx(USE_RESET_OPTION);
		await nextTurn(ui.ctx);
		const rewritten = await errorMessageWithResetHint(ERROR_402, opts);
		assert.equal(rewritten, `${ERROR_402}\n${ZERO_SPENT_LINE}`);
		await failed(ui.ctx, rewritten);
		assert.equal(ui.selects.length, 0);
		assert.equal(
			calls.filter((c) => c.url === subscriptionsUrl).length,
			2,
			"the cached error-path lookup plus one fresh read",
		);
		assert.equal(calls.filter((c) => c.method === "POST").length, 0);
	});

	it("reuses the lookup cache for the same failed request within the TTL and refreshes after it", async () => {
		let clock = NOW;
		const calls: Call[] = [];
		const fetchImpl = router(
			{ [`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() } },
			calls,
		);
		const state = createResetOfferState();
		const opts: ResetOfferOptions = { ...offerOptions(fetchImpl, () => clock), state };
		assert.equal(RESET_LOOKUP_CACHE_TTL_MS, 30_000);
		await errorMessageWithResetHint(ERROR_402, opts);
		await errorMessageWithResetHint(ERROR_402, opts);
		assert.equal(calls.length, 1, "the second rewrite reuses the cached lookup");
		clock = NOW + 29_000;
		await errorMessageWithResetHint(ERROR_402, opts);
		assert.equal(calls.length, 1);
		clock = NOW + 31_000;
		await errorMessageWithResetHint(ERROR_402, opts);
		assert.equal(calls.length, 2, "the cache expires after its short TTL");
	});

	it("never prompts after an abort and never resumes on an ambiguous redeem", async () => {
		const calls: Call[] = [];
		let redeemStatus = 500;
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			if (url === subscriptionsUrl) return json(subscriptionsPayload());
			if (url === redeemUrl) return new Response(null, { status: redeemStatus });
			return json({ balance: 1 });
		}) as typeof fetch;
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, offerOptions(fetchImpl, () => NOW));

		const aborted = offerCtx(USE_RESET_OPTION);
		await failed(aborted.ctx, ERROR_402, true);
		assert.equal(aborted.selects.length, 0);

		redeemStatus = 500;
		const ui = offerCtx(USE_RESET_OPTION);
		await failed(ui.ctx);
		assert.equal(calls.filter((c) => c.method === "POST").length, 1, "still only one POST");
		assert.equal(sent.length, 0, "no resume on an ambiguous redeem");
		assert.match(ui.notifies.at(-1)?.text ?? "", /outcome is unknown/i);
	});
});
