import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { MISSING_KEY_MESSAGE } from "../src/http.ts";
import {
	qdiv0BalanceResult,
	qdiv0PricingResult,
	registerBillingCommands,
	registerBillingTools,
} from "../src/billing.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const fakeKey = "uk_dummy_do_not_leak_111";
const UNKNOWN_RESETS_LINE = "\nBanked resets: unknown (the subscriptions lookup failed; this does not mean zero)";
const balanceUrl = `${QDIV0_BASE_URL}/billing/balance`;
const pricingUrl = `${QDIV0_BASE_URL}/public/pricing`;
const modelPricesUrl = `${QDIV0_BASE_URL}/public/model-prices`;

interface Call {
	url: string;
	init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function recordingFetch(respond: (url: string) => Response, calls: Call[]): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init: init ?? {} });
		return respond(String(input));
	}) as typeof fetch;
}

function callAt(calls: Call[], index: number): Call {
	const call = calls[index];
	if (!call) throw new Error(`no fetch call at index ${index}`);
	return call;
}

const noStoredCredential = async () => undefined;

function fakeCtx(): {
	modelRegistry: {
		getApiKeyForProvider(provider: string): Promise<string | undefined>;
		getProviderAuth?(provider: string): Promise<undefined>;
	};
} {
	return {
		modelRegistry: {
			getApiKeyForProvider: async () => undefined,
			getProviderAuth: async () => undefined,
		},
	};
}

const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];
const originalKey = process.env[QDIV0_API_KEY_ENV];

beforeEach(() => {
	delete process.env[QDIV0_USER_API_KEY_ENV];
	delete process.env[QDIV0_API_KEY_ENV];
});

afterEach(() => {
	if (originalUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = originalUserKey;
	if (originalKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = originalKey;
});

describe("qdiv0 balance", () => {
	it("renders the balance line with the account id", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const calls: Call[] = [];
		const result = await qdiv0BalanceResult("", fakeCtx(), {
			fetchImpl: recordingFetch(
				() => jsonResponse({ account_id: "acc_1", balance: 12.5 }),
				calls,
			),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.equal(
			result.text,
			"qdiv0 balance: 12.5 (euro balance) (account acc_1)" + UNKNOWN_RESETS_LINE,
		);
		assert.equal(calls.length, 2);
		assert.equal(callAt(calls, 0).url, balanceUrl);
		assert.equal(callAt(calls, 1).url, `${QDIV0_BASE_URL}/billing/subscriptions`);
		assert.equal(callAt(calls, 0).init.method, "GET");
		assert.equal(
			(callAt(calls, 0).init.headers as Record<string, string>).Authorization,
			`Bearer ${fakeKey}`,
		);
	});

	it("renders '-' when the balance is missing", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const result = await qdiv0BalanceResult("", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse({ account_id: "acc_1" }), []),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(
			result.text,
			"qdiv0 balance: - (euro balance) (account acc_1)" + UNKNOWN_RESETS_LINE,
		);
	});

	it("returns the missing-key message without calling the API", async () => {
		const calls: Call[] = [];
		const result = await qdiv0BalanceResult("", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse({}), calls),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "warning");
		assert.equal(result.text, MISSING_KEY_MESSAGE);
		assert.equal(calls.length, 0);
	});

	it("explains that a personal uk_ key is needed when the API answers 401", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const result = await qdiv0BalanceResult("", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse({ error: "unauthorized" }, 401), []),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
		assert.match(result.text, /HTTP 401/);
		assert.ok(!result.text.includes(fakeKey));
	});

	it("reports network failures without echoing the key", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const result = await qdiv0BalanceResult("", fakeCtx(), {
			fetchImpl: (async () => {
				throw new Error("socket hang up");
			}) as typeof fetch,
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.match(result.text, /^Could not fetch qdiv0 balance: socket hang up/);
		assert.ok(!result.text.includes(fakeKey));
	});

	it("sends the active account as X-Account-Id", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const calls: Call[] = [];
		await qdiv0BalanceResult("", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse({ account_id: "acc_9", balance: 1 }), calls),
			readStoredCredential: noStoredCredential,
			accountId: () => "acc_9",
		});

		assert.equal(
			(callAt(calls, 0).init.headers as Record<string, string>)["X-Account-Id"],
			"acc_9",
		);
	});

	it("prints valid JSON with --json, redacting secret fields and never the key", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const result = await qdiv0BalanceResult("--json", fakeCtx(), {
			fetchImpl: recordingFetch(
				() =>
					jsonResponse({
						account_id: "acc_1",
						balance: 3,
						plaintext_key: "uk_live_secret_value",
					}),
				[],
			),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		const parsed = JSON.parse(result.text) as Record<string, unknown>;
		assert.equal(parsed.account_id, "acc_1");
		assert.equal(parsed.balance, 3);
		assert.equal(parsed.plaintext_key, "[redacted]");
		assert.ok(!result.text.includes(fakeKey));
		assert.ok(!result.text.includes("uk_live_secret_value"));
	});
});

describe("qdiv0 pricing", () => {
	const gpuPayload = {
		updated_at: "2026-12-01T00:00:00Z",
		version: 3,
		services: [
			{
				id: "storage",
				name: "Storage",
				currency: "EUR",
				status: "active",
				unit: "GB-hour",
				billing_model: "per_gb_hour",
				price_eur_per_gb_hour: 0.0002,
				gpus: [],
			},
			{
				id: "gpu",
				name: "GPU",
				currency: "EUR",
				status: "active",
				unit: "hour",
				billing_model: "per_hour",
				price_eur_per_gb_hour: 0.01,
				gpus: [
					{
						display_name: "H100",
						gpu_count: 1,
						vram_gb: 80,
						price_eur_per_hour: 2.5,
						capacity_tier: "secure",
						market_type: "on_demand",
						provider_codename: "alpha",
						public_gpu_id: "h100-1",
					},
					{
						display_name: "A100",
						gpu_count: 2,
						vram_gb: 40,
						price_eur_per_hour: 1.2,
						capacity_tier: "community",
						market_type: "spot",
						provider_codename: "beta",
						public_gpu_id: "a100-2",
					},
				],
			},
		],
	};

	it("works with no key configured and never asks for one", async () => {
		const calls: Call[] = [];
		const result = await qdiv0PricingResult("", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse(gpuPayload), calls),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		assert.notEqual(result.text, MISSING_KEY_MESSAGE);
		assert.equal(calls.length, 1);
		assert.equal(callAt(calls, 0).url, pricingUrl);
		assert.equal(
			(callAt(calls, 0).init.headers as Record<string, string>).Authorization,
			undefined,
		);
	});

	it("lists GPUs cheapest first with prices and tier", async () => {
		const result = await qdiv0PricingResult("gpus", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse(gpuPayload), []),
			readStoredCredential: noStoredCredential,
		});

		const lines = result.text.split("\n");
		assert.match(lines[0] ?? "", /^qdiv0 pricing: GPUs/);
		const a100 = lines.findIndex((line) => line.includes("A100"));
		const h100 = lines.findIndex((line) => line.includes("H100"));
		assert.ok(a100 > 0 && h100 > 0 && a100 < h100, "cheapest GPU should come first");
		assert.match(lines[a100] ?? "", /1\.2000 €\/h/);
		assert.match(lines[a100] ?? "", /community/);
	});

	it("queries model prices with the search term", async () => {
		const calls: Call[] = [];
		const result = await qdiv0PricingResult("models llama", fakeCtx(), {
			fetchImpl: recordingFetch(
				() =>
					jsonResponse({
						models: [
							{
								display_name: "Llama 3",
								repo_id: "meta/llama-3",
								price_eur_per_hour: 0.8,
								pricing_status: "estimated",
							},
						],
						updated_at: "2026-12-01T00:00:00Z",
					}),
				calls,
			),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(callAt(calls, 0).url, `${modelPricesUrl}?query=llama`);
		assert.match(result.text, /Llama 3/);
		assert.match(result.text, /meta\/llama-3/);
		assert.match(result.text, /0\.8000 €\/h/);
	});

	it("caps the list at 15 rows", async () => {
		const many = Array.from({ length: 30 }, (_, index) => ({
			display_name: `GPU ${index}`,
			gpu_count: 1,
			vram_gb: 16,
			price_eur_per_hour: index,
			capacity_tier: "secure",
			market_type: "on_demand",
		}));
		const result = await qdiv0PricingResult("gpus", fakeCtx(), {
			fetchImpl: recordingFetch(
				() => jsonResponse({ services: [{ id: "gpu", gpus: many }] }),
				[],
			),
			readStoredCredential: noStoredCredential,
		});

		const rows = result.text.split("\n").filter((line) => line.includes(" €/h"));
		assert.equal(rows.length, 15);
	});

	it("rejects an unknown kind with a usage hint", async () => {
		const calls: Call[] = [];
		const result = await qdiv0PricingResult("tokens", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse({}), calls),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "warning");
		assert.match(result.text, /\[gpus\|models\]/);
		assert.equal(calls.length, 0);
	});

	it("prints valid JSON with --json", async () => {
		const result = await qdiv0PricingResult("gpus --json", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse(gpuPayload), []),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "info");
		const parsed = JSON.parse(result.text) as { version?: number };
		assert.equal(parsed.version, 3);
	});

	it("caps --json output at 8000 characters", async () => {
		const huge = { services: [{ id: "x", name: "x".repeat(20_000) }] };
		const result = await qdiv0PricingResult("gpus --json", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse(huge), []),
			readStoredCredential: noStoredCredential,
		});

		assert.ok(result.text.endsWith("…(truncated)"));
		assert.ok(result.text.length <= 8000 + "…(truncated)".length);
	});

	it("reports API errors as pricing errors", async () => {
		const result = await qdiv0PricingResult("gpus", fakeCtx(), {
			fetchImpl: recordingFetch(() => jsonResponse({ error: "bad gateway" }, 502), []),
			readStoredCredential: noStoredCredential,
		});

		assert.equal(result.level, "error");
		assert.match(result.text, /^Could not fetch qdiv0 pricing: .*HTTP 502/);
	});
});

describe("qdiv0 billing commands and tools", () => {
	it("registers /qdiv0:balance and /qdiv0:pricing commands with descriptions", () => {
		const commands = new Map<string, { description: string }>();
		registerBillingCommands(
			{
				registerCommand: (name: string, options: { description: string }) => {
					commands.set(name, options);
				},
			},
			{ readStoredCredential: noStoredCredential },
		);

		assert.ok(commands.get("qdiv0:balance")?.description);
		assert.ok(commands.get("qdiv0:pricing")?.description);
	});

	it("registers qdiv0_balance and qdiv0_pricing tools that return the same text", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
		const tools = new Map<
			string,
			{
				execute(
					id: string,
					params: Record<string, unknown>,
					signal: undefined,
					onUpdate: unknown,
					ctx: ReturnType<typeof fakeCtx>,
				): Promise<{ content: Array<{ type: "text"; text: string }> }>;
			}
		>();
		const calls: Call[] = [];
		registerBillingTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as never);
				},
			},
			{
				fetchImpl: recordingFetch(
					(url) =>
						url.endsWith("/billing/balance")
							? jsonResponse({ account_id: "acc_2", balance: 7 })
							: jsonResponse({ services: [] }),
					calls,
				),
				readStoredCredential: noStoredCredential,
			},
		);

		const balance = tools.get("qdiv0_balance");
		const pricing = tools.get("qdiv0_pricing");
		if (!balance) throw new Error("qdiv0_balance should be registered");
		if (!pricing) throw new Error("qdiv0_pricing should be registered");

		const balanceOut = await balance.execute("1", {}, undefined, undefined, fakeCtx());
		assert.equal(
			balanceOut.content[0]?.text,
			"qdiv0 balance: 7 (euro balance) (account acc_2)" + UNKNOWN_RESETS_LINE,
		);

		const pricingOut = await pricing.execute(
			"2",
			{ kind: "models", query: "mistral" },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.match(pricingOut.content[0]?.text ?? "", /^qdiv0 pricing/);
		assert.equal(callAt(calls, calls.length - 1).url, `${modelPricesUrl}?query=mistral`);
	});
});
