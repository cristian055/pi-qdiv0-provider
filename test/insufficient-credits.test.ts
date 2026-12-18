import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { getSnapshotModels, QDIV0_USER_API_KEY_ENV, createQdiv0Provider } from "../src/provider.ts";
import {
	activeResets,
	buildResetOfferModal,
	insufficientCreditsHint,
	isInsufficientCreditsFailure,
	requiredCreditsFromError,
} from "../src/insufficient-credits.ts";
import {
	errorMessageWithResetHint,
	NOT_NOW_OPTION,
	registerResetOffer,
	RESET_RESUME_MESSAGE,
	USE_RESET_OPTION,
	type ResetOfferContext,
	type ResetOfferHost,
	type ResetOfferOptions,
} from "../src/reset-offer.ts";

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

	it("builds an honest fallback hint with active reset count, nearest expiry and command", () => {
		const summary = {
			resets: [
				{ remaining: 2, expiresAt: "2026-12-17T00:00:00Z" },
				{ remaining: 4, expiresAt: "2026-12-21T00:00:00Z" },
			],
			allowance: 500,
			available: 380,
			reserved: 0,
			unit: "ai_credits",
		};
		assert.equal(activeResets(summary, NOW).length, 1);
		const hint = insufficientCreditsHint(summary, NOW, undefined) ?? "";
		assert.match(hint, /You have 4 banked resets, the nearest expires Dec 21, 2026, 12:00 AM UTC\./);
		assert.match(hint, /restores the credits spent this period \(120\.00 of 500\.00 ai_credits\)/);
		assert.match(hint, /cannot tell whether one would cover it/);
		assert.ok(hint.includes("Run /qdiv0:balance use-reset to restore spent credits, or pick an included unlimited: model."));

		const full = insufficientCreditsHint({ ...summary, available: 500 }, NOW, undefined) ?? "";
		assert.match(full, /A reset will not help: credits consumed this period is 0/);
		assert.match(full, /Pick another model/);

		const enough = insufficientCreditsHint(summary, NOW, 100) ?? "";
		assert.match(enough, /available plus spent \(500\.00\)/);
		assert.match(enough, /not a promise/i);
		const short = insufficientCreditsHint(summary, NOW, 900) ?? "";
		assert.match(short, /would not be enough/);

		assert.equal(insufficientCreditsHint({ resets: [{ remaining: 0, expiresAt: "2026-12-21T00:00:00Z" }] }, NOW, undefined), undefined);

		const modal = buildResetOfferModal({ ...summary, periodEnd: "2026-12-31T00:00:00Z" }, NOW, undefined);
		assert.equal(
			modal.split("\n")[0],
			"Insufficient AI credits — use a banked reset now?",
		);
		assert.match(modal, /Active banked resets: 4 \(nearest expires Dec 21, 2026, 12:00 AM UTC\)/);
		assert.match(modal, /Credits consumed this period: 120\.00 of 500\.00 ai_credits \(what a reset restores\)/);
		assert.match(modal, /Period ends: Dec 31, 2026, 12:00 AM UTC/);
		assert.match(modal, /cannot tell whether one would cover it/);
		const zeroModal = buildResetOfferModal({ ...summary, available: 500 }, NOW, undefined);
		assert.match(zeroModal, /A reset will not help: credits consumed this period is 0/);
		assert.match(buildResetOfferModal(summary, NOW, 100), /may cover the required 100\.00, but this is not a promise/);
		assert.match(buildResetOfferModal(summary, NOW, 900), /would not be enough/);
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

	it("keeps the original gateway message and appends resets, expiry, honesty and the command", async () => {
		const calls: Call[] = [];
		const lookupFetch = router(
			{ [`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() } },
			calls,
		);
		const message = await runProvider({ lookupFetch, storedCredential: storedBothKeys });
		assert.equal(message.stopReason, "error");
		const text = message.errorMessage ?? "";
		assert.ok(text.startsWith(ERROR_402), text);
		assert.match(text, /You have 6 banked resets, the nearest expires Dec 21, 2026, 12:00 AM UTC\./);
		assert.match(text, /120\.00 of 500\.00 ai_credits/);
		assert.ok(text.includes("Run /qdiv0:balance use-reset to restore spent credits, or pick an included unlimited: model."));
		assert.ok(!text.includes(fakeUserKey));
		assert.deepEqual(calls.map((c) => c.method), ["GET"]);
		assert.equal(calls[0]?.url, subscriptionsUrl);
	});

	it("leaves the error unchanged with zero active resets, no personal key, or a lookup failure", async () => {
		const cases: Array<{
			label: string;
			lookupFetch: typeof fetch;
			storedCredential: () => Promise<{ type: "api_key"; key: string; env?: Record<string, string> } | undefined>;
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
			},
			{
				label: "account key only",
				lookupFetch: router({}, []),
				storedCredential: async () => ({ type: "api_key" as const, key: accountKey }),
			},
			{
				label: "lookup 500",
				lookupFetch: router({ [`GET ${subscriptionsUrl}`]: { status: 500, body: { message: "boom" } } }, []),
				storedCredential: storedBothKeys,
			},
		];
		for (const testCase of cases) {
			const message = await runProvider({
				lookupFetch: testCase.lookupFetch,
				storedCredential: testCase.storedCredential,
			});
			assert.equal(message.errorMessage, ERROR_402, testCase.label);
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
	return { host, failed, nextTurn, sent };
}

function offerOptions(fetchImpl: typeof fetch, now: () => number): ResetOfferOptions {
	return { fetchImpl, readStoredCredential: noStoredCredential, now, lookupTimeoutMs: 50 };
}

describe("interactive reset offer after a 402", () => {
	beforeEach(() => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
	});

	it("shows ONE modal and on selection runs the redeem with no second dialog, then resumes", async () => {
		const calls: Call[] = [];
		const fetchImpl = redeemRouter(calls);
		const { host, failed, sent } = offerHost();
		registerResetOffer(host, offerOptions(fetchImpl, () => NOW));
		const { ctx, selects, confirms, notifies } = offerCtx(USE_RESET_OPTION);
		await failed(ctx);

		assert.equal(selects.length, 1);
		assert.equal(selects[0]?.title.split("\n")[0], "Insufficient AI credits — use a banked reset now?");
		assert.match(selects[0]?.title ?? "", /Active banked resets: 6 \(nearest expires Dec 21, 2026, 12:00 AM UTC\)/);
		assert.match(selects[0]?.title ?? "", /Credits consumed this period: 120\.00 of 500\.00 ai_credits \(what a reset restores\)/);
		assert.deepEqual(selects[0]?.options, [USE_RESET_OPTION, NOT_NOW_OPTION]);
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

	it("shows the honest line in the modal when consumed credits are zero, and never asks with zero resets or no UI", async () => {
		const scenarios: Array<{ label: string; payload: Record<string, unknown>; hasUI?: boolean; provider?: string; expectModal: boolean }> = [
			{ label: "consumed zero", payload: subscriptionsPayload({ available: 500 }), expectModal: true },
			{ label: "zero resets", payload: subscriptionsPayload({ resets: [] }), expectModal: false },
			{ label: "no UI", payload: subscriptionsPayload(), hasUI: false, expectModal: false },
			{ label: "other provider", payload: subscriptionsPayload(), provider: "other", expectModal: false },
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
			await failed(ui.ctx);
			assert.equal(ui.selects.length, scenario.expectModal ? 1 : 0, scenario.label);
			if (scenario.expectModal) {
				assert.match(ui.selects[0]?.title ?? "", /A reset will not help: credits consumed this period is 0/, scenario.label);
			}
			assert.equal(ui.confirms.length, 0, scenario.label);
			assert.equal(calls.filter((c) => c.method === "POST").length, 0, scenario.label);
		}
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
