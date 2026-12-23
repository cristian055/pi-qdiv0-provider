import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import { qdiv0BalanceResult, registerBillingCommands, registerBillingTools } from "../src/billing.ts";
import { qdiv0UseResetResult, type ResetsOptions } from "../src/resets.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const fakeUserKey = "uk_dummy_do_not_leak_222";
const accountKey = "tk_dummy_account_do_not_leak_333";
const balanceUrl = `${QDIV0_BASE_URL}/billing/balance`;
const subscriptionsUrl = `${QDIV0_BASE_URL}/billing/subscriptions`;
const redeemUrl = `${QDIV0_BASE_URL}/billing/subscriptions/credits/banked-resets/redeem`;
const NOW = Date.parse("2026-12-18T12:00:00Z");
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface Call {
	url: string;
	init: RequestInit;
}

interface Route {
	status: number;
	body?: unknown;
}

interface ConfirmRecord {
	title: string;
	message: string;
}

function headersOf(call: Call): Record<string, string> {
	return (call.init.headers ?? {}) as Record<string, string>;
}

function subscriptionsPayload(overrides: {
	resets?: Array<{ remaining: number; expires_at: string }>;
	allowance?: number;
	available?: number;
	reserved?: number;
	unit?: string;
	period_end?: string;
} = {}): Record<string, unknown> {
	return {
		access_disabled: false,
		can_manage: true,
		account_id: "acc_from_subscriptions_must_not_leak",
		current: {
			plan_code: "unlimited_pro",
			status: "active",
			model: "unlimited",
			paid_through: "2026-12-31T00:00:00Z",
			cancel_at_period_end: false,
			model_credit: {
				allowance: overrides.allowance ?? 500,
				unit: overrides.unit ?? "ai_credits",
				models: [],
				available: overrides.available ?? 380,
				reserved: overrides.reserved ?? 0,
				period_start: "2026-12-01T00:00:00Z",
				period_end: overrides.period_end ?? "2026-12-31T00:00:00Z",
				usage: { models: [], unassigned_credits: 0 },
				banked_resets: overrides.resets ?? [{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" }],
			},
		},
		plans: [],
		stripe_portal_available: true,
	};
}

function subscriptionsPayloadWithoutResets(
	overrides: Parameters<typeof subscriptionsPayload>[0] = {},
): Record<string, unknown> {
	const payload = subscriptionsPayload(overrides) as {
		current: { model_credit: Record<string, unknown> };
	};
	delete payload.current.model_credit.banked_resets;
	return payload;
}

function subscriptionsPayloadWithMalformedResets(): Record<string, unknown> {
	const payload = subscriptionsPayload() as {
		current: { model_credit: Record<string, unknown> };
	};
	payload.current.model_credit.banked_resets = [{ remaining: "many", expires_at: "not-a-date" }];
	return payload;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { contentType: "application/json" },
	});
}

function router(routes: Record<string, Route>, calls: Call[]): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		calls.push({ url, init: init ?? {} });
		const route = routes[`${init?.method ?? "GET"} ${url}`] ?? { status: 404, body: {} };
		if (route.body === undefined) return new Response(null, { status: route.status });
		return jsonResponse(route.body, route.status);
	}) as typeof fetch;
}

const noStoredCredential = async () => undefined;

const savedTz = process.env.TZ;
const savedUserKey = process.env[QDIV0_USER_API_KEY_ENV];
const savedAccountKey = process.env[QDIV0_API_KEY_ENV];

beforeEach(() => {
	delete process.env[QDIV0_USER_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
	process.env.TZ = "UTC";
});

afterEach(() => {
	if (savedTz === undefined) delete process.env.TZ;
	else process.env.TZ = savedTz;
	if (savedUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = savedUserKey;
	if (savedAccountKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = savedAccountKey;
});

function fakeCtx() {
	return {
		modelRegistry: {
			getApiKeyForProvider: async () => undefined as string | undefined,
			getProviderAuth: async () => undefined,
		},
	};
}

function confirmCtx(opts: { hasUI?: boolean; accept?: boolean; confirms?: ConfirmRecord[] } = {}) {
	return {
		hasUI: opts.hasUI ?? true,
		ui: {
			confirm: async (title: string, message: string) => {
				opts.confirms?.push({ title, message });
				return opts.accept ?? true;
			},
			notify: () => {},
		},
		modelRegistry: {
			getApiKeyForProvider: async () => undefined as string | undefined,
			getProviderAuth: async () => undefined,
		},
	};
}

function options(fetchImpl: typeof fetch, extra: Partial<ResetsOptions> = {}): ResetsOptions {
	return { fetchImpl, readStoredCredential: noStoredCredential, now: () => NOW, ...extra };
}

describe("qdiv0 balance banked resets", () => {
	it("shows banked resets, credits consumed, period end and the redeem hint by default", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const result = await qdiv0BalanceResult(
			"",
			fakeCtx(),
			options(
				router(
					{
						[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() },
					},
					calls,
				),
				{ accountId: () => "acc_9" },
			),
		);

		assert.equal(result.level, "info");
		const lines = result.text.split("\n");
		assert.equal(lines[0], "qdiv0 balance: 12.5 (euro balance) (account acc_1)");
		assert.ok(lines.includes("Banked resets: 6"));
		const expiryLine = lines.find((line) => line.includes("expiring"));
		assert.ok(expiryLine, "an expiry line is shown");
		assert.match(expiryLine ?? "", /Dec 21, 2026, 12:00 AM UTC/);
		assert.match(expiryLine ?? "", /expires in 2 days 12 hours/);
		const consumed = lines.find((line) => line.startsWith("Credits consumed this period:"));
		assert.match(consumed ?? "", /120\.00 of 500\.00 ai_credits/);
		assert.match(consumed ?? "", /period ends Dec 31, 2026, 12:00 AM UTC/);
		assert.ok(
			lines.some((line) => line.includes("/qdiv0:balance use-reset")),
			"the default call hints how to redeem",
		);
		assert.ok(!result.text.includes("acc_from_subscriptions_must_not_leak"));
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.url, balanceUrl);
		assert.equal(calls[1]?.url, subscriptionsUrl);
		assert.equal(headersOf(calls[1]!).Authorization, `Bearer ${fakeUserKey}`);
		assert.equal(headersOf(calls[1]!)["X-Account-Id"], "acc_9");
	});

	it("keeps the existing balance output when the subscriptions read fails", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const failures: Array<[string, typeof fetch]> = [
			["404", router({ [`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } } }, [])],
			[
				"401",
				router(
					{
						[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
						[`GET ${subscriptionsUrl}`]: { status: 401, body: { error: "invalid access token" } },
					},
					[],
				),
			],
			[
				"unexpected shape",
				router(
					{
						[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
						[`GET ${subscriptionsUrl}`]: { status: 200, body: { current: { model_credit: {} } } },
					},
					[],
				),
			],
			[
				"network error",
				(async (input: unknown) => {
					if (String(input) === balanceUrl) return jsonResponse({ account_id: "acc_1", balance: 12.5 });
					throw new Error("socket hang up");
				}) as typeof fetch,
			],
		];
		for (const [label, fetchImpl] of failures) {
			const result = await qdiv0BalanceResult("", fakeCtx(), options(fetchImpl));
			assert.equal(result.level, "info", label);
			assert.equal(
				result.text,
				"qdiv0 balance: 12.5 (euro balance) (account acc_1)\nBanked resets: unknown (the subscriptions lookup failed; this does not mean zero)",
				label,
			);
		}
	});

	it("omits the redeem hint when the account has zero resets", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const result = await qdiv0BalanceResult(
			"",
			fakeCtx(),
			options(
				router(
					{
						[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
						[`GET ${subscriptionsUrl}`]: {
							status: 200,
							body: subscriptionsPayload({ resets: [] }),
						},
					},
					[],
				),
			),
		);

		assert.match(result.text, /^qdiv0 balance: 12\.5 \(euro balance\) \(account acc_1\)\nBanked resets: 0/);
		assert.ok(!result.text.includes("use-reset"));
	});

	it("counts only active resets in the balance text, hint and JSON and lists expired ones separately", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const resets = [
			{ remaining: 2, expires_at: "2026-12-17T00:00:00Z" },
			{ remaining: 3, expires_at: "2026-12-21T00:00:00Z" },
		];
		const fetchImpl = router(
			{
				[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
				[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload({ resets }) },
			},
			[],
		);
		const text = await qdiv0BalanceResult("", fakeCtx(), options(fetchImpl));
		assert.equal(text.level, "info");
		assert.match(text.text, /Banked resets: 3/);
		assert.ok(!text.text.includes("Banked resets: 5"));
		assert.match(
			text.text,
			/3 resets expiring Dec 21, 2026, 12:00 AM UTC \(expires in 2 days 12 hours\)/,
		);
		assert.ok(!text.text.includes("Dec 17, 2026"));
		assert.match(text.text, /Expired resets: 2/);
		assert.ok(text.text.includes("/qdiv0:balance use-reset"));

		const json = await qdiv0BalanceResult("--json", fakeCtx(), options(fetchImpl));
		const parsed = JSON.parse(json.text) as Record<string, unknown>;
		assert.deepEqual(parsed.banked_resets, [{ remaining: 3, expires_at: "2026-12-21T00:00:00Z" }]);
	});

	it("shows no usable resets and omits the hint when every reset is expired, and use-reset refuses without sending anything", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const expired = [{ remaining: 4, expires_at: "2026-12-17T00:00:00Z" }];
		const fetchImpl = router(
			{
				[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
				[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload({ resets: expired }) },
			},
			[],
		);
		const balance = await qdiv0BalanceResult("", fakeCtx(), options(fetchImpl));
		assert.equal(balance.level, "info");
		assert.match(balance.text, /Banked resets: 0/);
		assert.ok(!balance.text.includes("use-reset"));
		assert.match(balance.text, /Expired resets: 4/);

		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		const redeem = await qdiv0UseResetResult(
			"",
			confirmCtx({ confirms }),
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload({ resets: expired }) },
					},
					calls,
				),
			),
		);
		assert.equal(redeem.level, "warning");
		assert.match(redeem.text, /No banked resets available/);
		assert.equal(confirms.length, 0);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
		assert.equal(calls.length, 1);
	});

	it("treats an omitted banked_resets field as zero resets in balance text and structured output", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const result = await qdiv0BalanceResult(
			"",
			fakeCtx(),
			options(
				router(
					{
						[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayloadWithoutResets() },
					},
					calls,
				),
			),
		);
		assert.equal(result.level, "info");
		assert.match(result.text, /Banked resets: 0/);
		assert.ok(!result.text.includes("unknown"), "an omitted field is zero resets, not unknown");
		assert.ok(!result.text.includes("use-reset"), "no redeem hint without resets");
		const structured = result.structured as {
			resets: unknown;
			resetsTotal: unknown;
			resetsUnknown: boolean;
		};
		assert.deepEqual(structured.resets, []);
		assert.equal(structured.resetsTotal, 0);
		assert.equal(structured.resetsUnknown, false);
	});

	it("keeps unknown resets only when banked_resets is present but malformed or the lookup fails", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		for (const [label, body] of [
			["malformed array entries", subscriptionsPayloadWithMalformedResets()],
			["null field", (() => {
				const payload = subscriptionsPayload() as { current: { model_credit: Record<string, unknown> } };
				payload.current.model_credit.banked_resets = null;
				return payload;
			})()],
		] as const) {
			const result = await qdiv0BalanceResult(
				"",
				fakeCtx(),
				options(
					router(
						{
							[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 12.5 } },
							[`GET ${subscriptionsUrl}`]: { status: 200, body },
						},
						[],
					),
				),
			);
			assert.match(result.text, /Banked resets: unknown/, label);
			const structured = result.structured as { resets: unknown; resetsTotal: unknown; resetsUnknown: boolean };
			assert.equal(structured.resets, null, label);
			assert.equal(structured.resetsTotal, null, label);
			assert.equal(structured.resetsUnknown, true, label);
		}
	});

	it("says there are no banked resets and changes nothing when banked_resets is omitted", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		for (const source of ["command", "tool"] as const) {
			const calls: Call[] = [];
			const confirms: ConfirmRecord[] = [];
			const result = await qdiv0UseResetResult(
				"",
				confirmCtx({ confirms }),
				options(
					router(
						{
							[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayloadWithoutResets() },
						},
						calls,
					),
					{ source, confirmed: source === "tool" ? true : undefined },
				),
				undefined,
			);
			assert.match(result.text, /No banked resets available for this account; nothing was changed\./, source);
			assert.equal(result.level, "warning", source);
			assert.equal(result.outcome, "cancelled", source);
			assert.equal(result.resetsLeft, 0, source);
			assert.equal(confirms.length, 0, `${source}: no confirmation needed when none exist`);
			assert.equal(calls.filter((call) => call.init.method === "POST").length, 0, source);
		}
	});

	it("includes the new fields in --json under the existing redaction and size cap", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const result = await qdiv0BalanceResult(
			"--json",
			fakeCtx(),
			options(
				router(
					{
						[`GET ${balanceUrl}`]: {
							status: 200,
							body: { account_id: "acc_1", balance: 3, plaintext_key: "uk_live_secret_value" },
						},
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() },
					},
					[],
				),
			),
		);

		assert.equal(result.level, "info");
		const parsed = JSON.parse(result.text) as Record<string, unknown>;
		assert.equal(parsed.account_id, "acc_1");
		assert.equal(parsed.balance, 3);
		assert.equal(parsed.plaintext_key, "[redacted]");
		assert.equal(parsed.credits_consumed, 120);
		assert.equal(parsed.period_end, "2026-12-31T00:00:00Z");
		assert.equal(parsed.allowance, 500);
		assert.deepEqual(parsed.banked_resets, [{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" }]);
		assert.ok(!result.text.includes(fakeUserKey));
		assert.ok(!result.text.includes("uk_live_secret_value"));
		assert.ok(!result.text.includes("acc_from_subscriptions_must_not_leak"));

		const huge = await qdiv0BalanceResult(
			"--json",
			fakeCtx(),
			options(
				router(
					{
						[`GET ${balanceUrl}`]: { status: 200, body: { account_id: "acc_1", balance: 3 } },
						[`GET ${subscriptionsUrl}`]: {
							status: 200,
							body: subscriptionsPayload({ unit: "x".repeat(20_000) }),
						},
					},
					[],
				),
			),
		);
		assert.ok(huge.text.endsWith("…(truncated)"));
		assert.ok(huge.text.length <= 8000 + "…(truncated)".length);
	});
});

describe("qdiv0UseResetResult", () => {
	it("refuses before any request without an interactive UI or confirmed=true", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const toolCalls: Call[] = [];
		const toolResult = await qdiv0UseResetResult(
			"",
			confirmCtx({ hasUI: true }),
			options(router({}, toolCalls), { source: "tool", confirmed: false }),
		);
		assert.equal(toolResult.level, "warning");
		assert.match(toolResult.text, /requires explicit confirmation \(confirmed=true\)/);
		assert.equal(toolCalls.length, 0);

		const uiCalls: Call[] = [];
		const uiResult = await qdiv0UseResetResult(
			"",
			confirmCtx({ hasUI: false }),
			options(router({}, uiCalls), { source: "command" }),
		);
		assert.equal(uiResult.level, "warning");
		assert.match(uiResult.text, /needs an interactive Pi session to confirm; nothing was changed\./);
		assert.equal(uiCalls.length, 0);
	});

	it("shows the missing-key message when only an account tk_ key is available", async () => {
		process.env[QDIV0_API_KEY_ENV] = accountKey;
		const calls: Call[] = [];
		const result = await qdiv0UseResetResult(
			"",
			confirmCtx(),
			options(router({}, calls)),
		);
		assert.equal(result.level, "warning");
		assert.equal(result.text, MISSING_KEY_MESSAGE);
		assert.equal(calls.length, 0);

		const none = await qdiv0UseResetResult("", confirmCtx(), options(router({}, [])));
		assert.equal(none.text, MISSING_KEY_MESSAGE);
	});

	it("never sends the redeem POST when the fresh read shows zero resets", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		const result = await qdiv0UseResetResult(
			"",
			confirmCtx({ confirms }),
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: {
							status: 200,
							body: subscriptionsPayload({ resets: [{ remaining: 0, expires_at: "2026-12-21T00:00:00Z" }] }),
						},
					},
					calls,
				),
			),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /No banked resets available/);
		assert.equal(confirms.length, 0);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
		assert.equal(calls.length, 1);
	});

	it("shows the fresh reset state in the confirmation and redeems once with account header and idempotency key", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		let subscriptionReads = 0;
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, init: init ?? {} });
			if (method === "GET" && url === subscriptionsUrl) {
				subscriptionReads += 1;
				return jsonResponse(
					subscriptionReads === 1
						? subscriptionsPayload()
						: subscriptionsPayload({
								resets: [{ remaining: 5, expires_at: "2026-12-21T00:00:00Z" }],
								available: 500,
								reserved: 0,
							}),
				);
			}
			if (method === "GET" && url === balanceUrl) {
				return jsonResponse({ account_id: "acc_1", balance: 42 });
			}
			if (method === "POST" && url === redeemUrl) return new Response("OK", { status: 200 });
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const result = await qdiv0UseResetResult(
			"",
			confirmCtx({ confirms }),
			options(fetchImpl, { accountId: () => "acc_9" }),
		);

		assert.equal(result.level, "info");
		assert.equal(confirms.length, 1);
		assert.equal(confirms[0]!.title, "Use 1 banked reset?");
		const message = confirms[0]!.message;
		assert.match(message, /^6 resets available · next expires Dec 21, 12:00 AM UTC$/m);
		assert.match(message, /^Restores up to 120 spent credits\.$/m);
		assert.match(message, /Redeeming uses one banked reset now and cannot be undone\./);
		assert.ok(!message.includes("Period ends"), message);
		assert.ok(!message.includes("what could be restored"), message);
		assert.ok(!message.includes("Nearest expiry"), message);

		const posts = calls.filter((c) => c.init.method === "POST");
		assert.equal(posts.length, 1);
		assert.equal(posts[0]!.url, redeemUrl);
		assert.deepEqual(JSON.parse(String(posts[0]!.init.body)), {});
		assert.equal(headersOf(posts[0]!).Authorization, `Bearer ${fakeUserKey}`);
		assert.equal(headersOf(posts[0]!)["X-Account-Id"], "acc_9");
		assert.match(headersOf(posts[0]!)["Idempotency-Key"] ?? "", UUID_V4);

		assert.equal(subscriptionReads, 2);
		assert.equal(calls.filter((c) => c.url === balanceUrl).length, 1);
		assert.match(result.text, /^Banked reset redeemed\./);
		assert.match(result.text, /Banked resets remaining: 5/);
		assert.match(result.text, /Available AI credits: 500\.00 of 500\.00 ai_credits/);
		assert.match(result.text, /Account balance: 42/);
		assert.ok(!result.text.includes(fakeUserKey));
		assert.ok(!result.text.includes(accountKey));
	});

	it("shows the full-allowance warning when credits consumed is zero", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		const result = await qdiv0UseResetResult(
			"",
			confirmCtx({ confirms, accept: false }),
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: {
							status: 200,
							body: subscriptionsPayload({ allowance: 500, available: 500, reserved: 0 }),
						},
					},
					calls,
				),
			),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /cancelled by the user; nothing was changed\./);
		assert.match(confirms[0]!.message, /^Nothing was spent this period; a reset would be wasted\.$/m);
		assert.ok(!confirms[0]!.message.includes("Restores up to"), confirms[0]!.message);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
	});

	it("uses the singular reset line and short credit formatting in the confirmation", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		const result = await qdiv0UseResetResult(
			"",
			confirmCtx({ confirms, accept: false }),
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: {
							status: 200,
							body: subscriptionsPayload({
								resets: [{ remaining: 1, expires_at: "2026-12-21T00:00:00Z" }],
								allowance: 50,
								available: 48.5,
								reserved: 0,
							}),
						},
					},
					calls,
				),
			),
		);
		assert.equal(result.level, "warning");
		assert.equal(confirms[0]!.title, "Use 1 banked reset?");
		assert.match(confirms[0]!.message, /^1 reset available · next expires Dec 21, 12:00 AM UTC$/m);
		assert.match(confirms[0]!.message, /^Restores up to 1\.5 spent credits\.$/m);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
	});

	it("maps 409 to the no banked resets message and does not retry", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const result = await qdiv0UseResetResult(
			"",
			confirmCtx(),
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() },
						[`POST ${redeemUrl}`]: { status: 409, body: { error: "no banked resets available" } },
					},
					calls,
				),
			),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /No banked resets available for this account \(HTTP 409\); nothing was changed\./);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 1);
	});

	it("explains that the key cannot redeem on 401 or 403 and points to the console button", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		for (const status of [401, 403]) {
			const calls: Call[] = [];
			const result = await qdiv0UseResetResult(
				"",
				confirmCtx(),
				options(
					router(
						{
							[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() },
							[`POST ${redeemUrl}`]: { status, body: { error: "forbidden" } },
						},
						calls,
					),
				),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /This key cannot redeem qdiv0 resets\./);
			assert.match(result.text, /QDivZero console with the "Use 1 reset" button/);
			assert.match(result.text, new RegExp(`HTTP ${status}`));
			assert.doesNotMatch(result.text, /Banked reset redeemed/);
		}
	});

	it("re-reads and reports the state after an ambiguous network error without retrying", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		let subscriptionReads = 0;
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, init: init ?? {} });
			if (method === "GET" && url === subscriptionsUrl) {
				subscriptionReads += 1;
				return jsonResponse(
					subscriptionReads === 1
						? subscriptionsPayload()
						: subscriptionsPayload({ resets: [{ remaining: 5, expires_at: "2026-12-21T00:00:00Z" }] }),
				);
			}
			if (method === "POST" && url === redeemUrl) throw new Error("socket hang up");
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const result = await qdiv0UseResetResult("", confirmCtx(), options(fetchImpl));

		assert.equal(result.level, "warning");
		const posts = calls.filter((c) => c.init.method === "POST");
		assert.equal(posts.length, 1);
		assert.match(headersOf(posts[0]!)["Idempotency-Key"] ?? "", UUID_V4);
		assert.match(result.text, /outcome is unknown \(socket hang up\)\. No automatic retry was sent\./);
		assert.match(result.text, /Active banked resets now: 5 \(before: 6\)\./);
		assert.match(result.text, /active reset count decreased by exactly one/i);
		assert.match(result.text, /consistent with this request being applied, but it is not proof/i);
		assert.match(result.text, /check the QDivZero console to confirm/i);
		assert.doesNotMatch(result.text, /one reset was used/i);
		assert.equal(subscriptionReads, 2);
	});

	it("reports only active resets and the nearest active expiry after redeeming", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		let subscriptionReads = 0;
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, init: init ?? {} });
			if (method === "GET" && url === subscriptionsUrl) {
				subscriptionReads += 1;
				return jsonResponse(
					subscriptionReads === 1
						? subscriptionsPayload()
						: subscriptionsPayload({
								resets: [
									{ remaining: 2, expires_at: "2026-12-17T00:00:00Z" },
									{ remaining: 4, expires_at: "2026-12-21T00:00:00Z" },
								],
							}),
				);
			}
			if (method === "GET" && url === balanceUrl) return jsonResponse({ account_id: "acc_1", balance: 42 });
			if (method === "POST" && url === redeemUrl) return new Response("OK", { status: 200 });
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const result = await qdiv0UseResetResult("", confirmCtx(), options(fetchImpl));

		assert.equal(result.level, "info");
		assert.match(
			result.text,
			/Banked resets remaining: 4 \(nearest expiry Dec 21, 2026, 12:00 AM UTC \(expires in 2 days 12 hours\)\)\./,
		);
		assert.ok(!result.text.includes("Dec 17, 2026"));
	});

	it("reports an unchanged active count after an ambiguous outcome as unchanged even when an expired entry disappeared", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		let subscriptionReads = 0;
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, init: init ?? {} });
			if (method === "GET" && url === subscriptionsUrl) {
				subscriptionReads += 1;
				return jsonResponse(
					subscriptionReads === 1
						? subscriptionsPayload({
								resets: [
									{ remaining: 3, expires_at: "2026-12-17T00:00:00Z" },
									{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" },
								],
							})
						: subscriptionsPayload({
								resets: [{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" }],
							}),
				);
			}
			if (method === "POST" && url === redeemUrl) throw new Error("socket hang up");
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const result = await qdiv0UseResetResult("", confirmCtx(), options(fetchImpl));

		assert.equal(result.level, "warning");
		assert.match(result.text, /Active banked resets now: 6 \(before: 6\)\./);
		assert.match(result.text, /active reset count is unchanged/i);
		assert.doesNotMatch(result.text, /decreased|one reset was used|succeeded/i);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 1);
	});

	it("reports an ambiguous change of more than one active reset as not attributable to this request", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		let subscriptionReads = 0;
		const calls: Call[] = [];
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, init: init ?? {} });
			if (method === "GET" && url === subscriptionsUrl) {
				subscriptionReads += 1;
				return jsonResponse(
					subscriptionReads === 1
						? subscriptionsPayload({ resets: [{ remaining: 6, expires_at: "2026-12-21T00:00:00Z" }] })
						: subscriptionsPayload({ resets: [{ remaining: 4, expires_at: "2026-12-21T00:00:00Z" }] }),
				);
			}
			if (method === "POST" && url === redeemUrl) return new Response(null, { status: 503 });
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const result = await qdiv0UseResetResult("", confirmCtx(), options(fetchImpl));

		assert.equal(result.level, "warning");
		assert.match(result.text, /Active banked resets now: 4 \(before: 6\)\./);
		assert.match(result.text, /cannot be attributed to this request/i);
		assert.doesNotMatch(result.text, /decreased by exactly one|one reset was used|succeeded/i);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 1);
	});

	it("refuses without sending the POST when the resets expire while confirming", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		let clock = NOW;
		const ctx = confirmCtx({ confirms });
		ctx.ui.confirm = async (title: string, message: string) => {
			confirms.push({ title, message });
			clock = Date.parse("2026-12-22T00:00:00Z");
			return true;
		};
		const result = await qdiv0UseResetResult(
			"",
			ctx,
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() },
					},
					calls,
				),
				{ now: () => clock },
			),
		);

		assert.equal(result.level, "warning");
		assert.equal(confirms.length, 1);
		assert.match(result.text, /expired while confirming/i);
		assert.match(result.text, /nothing was changed/);
		assert.equal(calls.filter((c) => c.init.method === "POST").length, 0);
		assert.equal(calls.length, 1);
	});

	it("uses a fresh clock for the expires-in text after redeeming", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const calls: Call[] = [];
		const confirms: ConfirmRecord[] = [];
		let clock = NOW;
		const ctx = confirmCtx({ confirms });
		ctx.ui.confirm = async (title: string, message: string) => {
			confirms.push({ title, message });
			clock = NOW + 24 * 60 * 60 * 1000;
			return true;
		};
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, init: init ?? {} });
			if (method === "GET" && url === subscriptionsUrl) return jsonResponse(subscriptionsPayload());
			if (method === "GET" && url === balanceUrl) return jsonResponse({ account_id: "acc_1", balance: 42 });
			if (method === "POST" && url === redeemUrl) return new Response("OK", { status: 200 });
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const result = await qdiv0UseResetResult("", ctx, options(fetchImpl, { now: () => clock }));

		assert.equal(result.level, "info");
		assert.match(confirms[0]!.message, /next expires Dec 21, 12:00 AM UTC/);
		assert.match(result.text, /expires in 1 day 12 hours/);
		assert.doesNotMatch(result.text, /expires in 2 days 12 hours/);
	});

	it("uses a fresh idempotency key for each separate user action", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const keys: string[] = [];
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url === subscriptionsUrl) return jsonResponse(subscriptionsPayload());
			if (method === "GET" && url === balanceUrl) return jsonResponse({ account_id: "acc_1", balance: 1 });
			if (method === "POST" && url === redeemUrl) {
				keys.push(headersOf({ url, init: init ?? {} })["Idempotency-Key"] ?? "");
				return jsonResponse({});
			}
			return jsonResponse({}, 404);
		}) as typeof fetch;

		await qdiv0UseResetResult("", confirmCtx(), options(fetchImpl));
		await qdiv0UseResetResult("", confirmCtx(), options(fetchImpl));

		assert.equal(keys.length, 2);
		assert.match(keys[0]!, UUID_V4);
		assert.match(keys[1]!, UUID_V4);
		assert.notEqual(keys[0], keys[1]);
	});
});

describe("qdiv0 balance use-reset command and tool wiring", () => {
	it("dispatches /qdiv0:balance use-reset to the redeem flow and rejects extra arguments", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
		registerBillingCommands(
			{
				registerCommand: (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => {
					handlers.set(name, options.handler);
				},
			},
			{ readStoredCredential: noStoredCredential, now: () => NOW },
		);
		const found = handlers.get("qdiv0:balance");
		assert.ok(found, "qdiv0:balance command is registered");
		const handler = found!;

		const notes: string[] = [];
		const fetchImpl = (async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url === subscriptionsUrl) return jsonResponse(subscriptionsPayload());
			if (method === "GET" && url === balanceUrl) return jsonResponse({ account_id: "acc_1", balance: 1 });
			if (method === "POST" && url === redeemUrl) return jsonResponse({});
			return jsonResponse({}, 404);
		}) as typeof fetch;
		const ctx = { ...confirmCtx(), modelRegistry: { getApiKeyForProvider: async () => undefined, getProviderAuth: async () => undefined } };
		// The command handler calls the imported result with the registration options; route it through a fake fetch.
		const originalFetch = globalThis.fetch;
		globalThis.fetch = fetchImpl;
		try {
			await handler("use-reset", { ...ctx, ui: { ...ctx.ui, notify: (message: string) => notes.push(message) } });
		} finally {
			globalThis.fetch = originalFetch;
		}
		assert.equal(notes.length, 1);
		assert.match(notes[0] ?? "", /Banked reset redeemed\./);

		await handler("use-reset extra", { ...ctx, ui: { ...ctx.ui, notify: (message: string) => notes.push(message) } });
		assert.match(notes[notes.length - 1] ?? "", /Usage: \/qdiv0:balance use-reset/);
	});

	it("registers qdiv0_use_reset with steering guidelines and refuses without confirmed=true", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const tools = new Map<string, any>();
		const calls: Call[] = [];
		registerBillingTools(
			{ registerTool: (tool) => tools.set(tool.name, tool) },
			options(
				router(
					{
						[`GET ${subscriptionsUrl}`]: { status: 200, body: subscriptionsPayload() },
					},
					calls,
				),
			),
		);
		const tool = tools.get("qdiv0_use_reset");
		assert.ok(tool, "qdiv0_use_reset is registered");
		assert.match(tool.description, /never call/i);
		assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0);
		const guidelines = (tool.promptGuidelines as string[]).join(" ");
		assert.match(guidelines, /never call/i);
		assert.match(guidelines, /user explicitly asks/i);
		assert.match(guidelines, /confirmed/i);

		const out = await tool.execute("1", { confirmed: false }, undefined, undefined, confirmCtx());
		assert.match(out.content[0].text, /requires explicit confirmation \(confirmed=true\)/);
		assert.equal(calls.length, 0);
	});
});
