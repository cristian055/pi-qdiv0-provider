import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import {
	qdiv0DeploymentResult,
	qdiv0UsageResult,
	registerInstanceReadCommands,
	registerInstanceReadTools,
	type InstanceReadOptions,
} from "../src/instance-read.ts";
import {
	QDIV0_API_KEY_ENV,
	QDIV0_USER_API_KEY_ENV,
	type ApiKeyCredential,
} from "../src/provider.ts";

const fakeUserKey = "uk_dummy_do_not_leak_111";
const fakeAccountKey = "tk_dummy_do_not_leak_222";
const instanceId = "inst_abc";
const instanceUrl = `${QDIV0_BASE_URL}/instances/${instanceId}`;

const instanceFixture = {
	id: instanceId,
	name: "qwen-prod",
	state: "running",
	failure_reason: null,
	public_gpu_id: "RTX-PRO-6000",
	gpu_count: 2,
	capacity_tier: "secure",
	public_price_per_hour_eur: 2.484,
	serving_name: "qwen3.8",
	serverless_enabled: false,
	idle_timeout_seconds: 900,
	scheduling_mode: "smart",
	smart_region: "eu-west",
	smart_max_price_per_hour_eur: 3.1,
	started_at: "2026-12-04T10:00:00Z",
	stopped_at: null,
	last_request_at: "2026-12-06T08:00:00Z",
	huggingface_repo_id: "Qwen/Qwen3-8B",
	runtime_preset: "balanced",
	estimated_required_vram_gb: 48,
	replica_set_id: "rs_1",
	created_at: "2026-12-01T09:00:00Z",
};

const usageFixture = {
	range: "24h",
	bucket_unit: "hour",
	series: [
		{ bucket: "2026-12-05T10:00:00Z", cost_eur: 0.1, billable_seconds: 1800 },
		{ bucket: "2026-12-05T11:00:00Z", cost_eur: 0.2, billable_seconds: 1800 },
		{ bucket: "2026-12-05T12:00:00Z", cost_eur: 0.3, billable_seconds: 0 },
	],
	summary: {
		month_total_cost_eur: 12.34567,
		month_daily_average_cost_eur: 0.4,
		month_billable_seconds: 7200,
	},
	resource_metrics: { gpu_utilization: 0.5 },
};

interface Call {
	url: string;
	init: RequestInit;
}

interface Respond {
	status: number;
	body: unknown;
}

function fakeFetch(respond: Respond, calls: Call[] = []): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init: init ?? {} });
		return new Response(JSON.stringify(respond.body), {
			status: respond.status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
}

function headersOf(call: Call | undefined): Record<string, string> {
	return call!.init.headers as Record<string, string>;
}

const personalCredential = {
	type: "api_key",
	env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey },
} as ApiKeyCredential;

function ctxWithAccountKey(key?: string) {
	return {
		modelRegistry: {
			getApiKeyForProvider: async () => key,
			getProviderAuth: async () => undefined,
		},
	};
}

function options(overrides: Partial<InstanceReadOptions> = {}): InstanceReadOptions {
	return {
		readStoredCredential: () => personalCredential,
		...overrides,
	};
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

describe("qdiv0DeploymentResult", () => {
	it("prints one field line per key field, with - for missing values", async () => {
		const calls: Call[] = [];
		const result = await qdiv0DeploymentResult(
			instanceId,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: instanceFixture }, calls) }),
		);
		assert.equal(result.level, "info");
		const lines = result.text.split("\n");
		assert.ok(lines.includes("id: inst_abc"));
		assert.ok(lines.includes("name: qwen-prod"));
		assert.ok(lines.includes("state: running"));
		assert.ok(lines.includes("public_gpu_id: RTX-PRO-6000"));
		assert.ok(lines.includes("gpu_count: 2"));
		assert.ok(lines.includes("public_price_per_hour_eur: 2.4840 €/h"));
		assert.ok(lines.includes("failure_reason: -"));
		assert.ok(lines.includes("stopped_at: -"));
		assert.ok(lines.includes("huggingface_repo_id: Qwen/Qwen3-8B"));
		assert.ok(lines.includes("serverless_enabled: false"));
		assert.ok(lines.includes("estimated_required_vram_gb: 48"));
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, instanceUrl);
		assert.equal(calls[0]!.init.method, "GET");
		assert.equal(headersOf(calls[0]).Authorization, `Bearer ${fakeUserKey}`);
	});

	it("prints - for every field the payload omits", async () => {
		const result = await qdiv0DeploymentResult(
			instanceId,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: { id: instanceId } }) }),
		);
		const lines = result.text.split("\n");
		assert.ok(lines.includes("id: inst_abc"));
		assert.ok(lines.includes("name: -"));
		assert.ok(lines.includes("public_gpu_id: -"));
		assert.ok(lines.includes("created_at: -"));
	});

	it("prints the raw payload as JSON with --json", async () => {
		const result = await qdiv0DeploymentResult(
			`${instanceId} --json`,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: instanceFixture }) }),
		);
		assert.equal(result.level, "info");
		assert.deepEqual(JSON.parse(result.text), instanceFixture);
	});

	it("warns without an HTTP call when the id is missing", async () => {
		const calls: Call[] = [];
		const result = await qdiv0DeploymentResult(
			"",
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: {} }, calls) }),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /\/qdiv0:deployment <id>/);
		assert.equal(calls.length, 0);
	});

	it("URL-encodes ids that contain a slash", async () => {
		const calls: Call[] = [];
		await qdiv0DeploymentResult(
			"a/b",
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: {} }, calls) }),
		);
		assert.equal(calls[0]!.url, `${QDIV0_BASE_URL}/instances/a%2Fb`);
	});

	it("reports a 404 as deployment not found", async () => {
		const result = await qdiv0DeploymentResult(
			instanceId,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 404, body: { error: "not found" } }) }),
		);
		assert.equal(result.level, "error");
		assert.equal(result.text, "Deployment not found: inst_abc");
	});

	it("asks for a personal uk_ key on 401 and 403", async () => {
		for (const status of [401, 403]) {
			const result = await qdiv0DeploymentResult(
				instanceId,
				ctxWithAccountKey(fakeAccountKey),
				options({
					readStoredCredential: () => undefined,
					fetchImpl: fakeFetch({ status, body: { error: "forbidden" } }),
				}),
			);
			assert.equal(result.level, "error");
			assert.match(result.text, /personal uk_ key/);
			assert.match(result.text, new RegExp(`HTTP ${status}`));
			assert.ok(!result.text.includes(fakeAccountKey));
		}
	});

	it("warns with the missing-key message when no key is configured", async () => {
		const calls: Call[] = [];
		const result = await qdiv0DeploymentResult(
			instanceId,
			ctxWithAccountKey(),
			options({ readStoredCredential: () => undefined, fetchImpl: fakeFetch({ status: 200, body: {} }, calls) }),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /No qdiv0 API key configured/);
		assert.equal(calls.length, 0);
	});

	it("sends X-Account-Id when the active account is set", async () => {
		const calls: Call[] = [];
		await qdiv0DeploymentResult(
			instanceId,
			ctxWithAccountKey(),
			options({
				accountId: () => "acc_42",
				fetchImpl: fakeFetch({ status: 200, body: {} }, calls),
			}),
		);
		assert.equal(headersOf(calls[0])["X-Account-Id"], "acc_42");
	});

	it("omits X-Account-Id when no account is active", async () => {
		const calls: Call[] = [];
		await qdiv0DeploymentResult(
			instanceId,
			ctxWithAccountKey(),
			options({
				accountId: () => undefined,
				fetchImpl: fakeFetch({ status: 200, body: {} }, calls),
			}),
		);
		assert.equal(headersOf(calls[0])["X-Account-Id"], undefined);
	});
});

describe("qdiv0UsageResult", () => {
	it("prints the cost summary, billable hours and series length with the default 24h range", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UsageResult(
			instanceId,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }, calls) }),
		);
		assert.equal(result.level, "info");
		assert.equal(calls[0]!.url, `${instanceUrl}/usage?range=24h`);
		assert.match(result.text, /month_total_cost_eur: 12\.3457 €/);
		assert.match(result.text, /month_billable_hours: 2\.00/);
		assert.match(result.text, /series: 3 points/);
		assert.match(result.text, /range: 24h/);
	});

	it("passes --range through to the query string", async () => {
		const calls: Call[] = [];
		await qdiv0UsageResult(
			`${instanceId} --range 7d`,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }, calls) }),
		);
		assert.equal(calls[0]!.url, `${instanceUrl}/usage?range=7d`);
	});

	it("warns listing the valid ranges without an HTTP call when the range is invalid", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UsageResult(
			`${instanceId} --range 1y`,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }, calls) }),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /24h, 7d, 30d/);
		assert.equal(calls.length, 0);
	});

	it("warns without an HTTP call when the id is missing", async () => {
		const calls: Call[] = [];
		const result = await qdiv0UsageResult(
			"--range 7d",
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }, calls) }),
		);
		assert.equal(result.level, "warning");
		assert.match(result.text, /\/qdiv0:usage <id>/);
		assert.equal(calls.length, 0);
	});

	it("URL-encodes ids that contain a slash", async () => {
		const calls: Call[] = [];
		await qdiv0UsageResult(
			"a/b",
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }, calls) }),
		);
		assert.equal(calls[0]!.url, `${QDIV0_BASE_URL}/instances/a%2Fb/usage?range=24h`);
	});

	it("reports a 404 as deployment not found", async () => {
		const result = await qdiv0UsageResult(
			instanceId,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 404, body: { error: "not found" } }) }),
		);
		assert.equal(result.level, "error");
		assert.equal(result.text, "Deployment not found: inst_abc");
	});

	it("prints the raw payload as JSON with --json", async () => {
		const result = await qdiv0UsageResult(
			`${instanceId} --json`,
			ctxWithAccountKey(),
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }) }),
		);
		assert.deepEqual(JSON.parse(result.text), usageFixture);
	});

	it("never prints the fake key", async () => {
		const result = await qdiv0UsageResult(
			instanceId,
			ctxWithAccountKey(fakeAccountKey),
			options({ fetchImpl: fakeFetch({ status: 500, body: { error: "boom" } }) }),
		);
		assert.equal(result.level, "error");
		assert.ok(!result.text.includes(fakeUserKey));
		assert.ok(!result.text.includes(fakeAccountKey));
	});
});

describe("registerInstanceReadCommands", () => {
	it("registers /qdiv0:deployment and /qdiv0:usage and notifies their results", async () => {
		const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
		const notifications: Array<{ message: string; level: string }> = [];
		registerInstanceReadCommands(
			{
				registerCommand: (name, captured) => {
					commands.set(name, captured.handler as (args: string, ctx: unknown) => Promise<void>);
				},
			},
			options({ fetchImpl: fakeFetch({ status: 200, body: instanceFixture }) }),
		);
		assert.ok(commands.has("qdiv0:deployment"));
		assert.ok(commands.has("qdiv0:usage"));

		const ctx = {
			...ctxWithAccountKey(),
			ui: {
				notify: (message: string, level: string) => notifications.push({ message, level }),
			},
		};
		await commands.get("qdiv0:deployment")!(instanceId, ctx);
		assert.equal(notifications[0]!.level, "info");
		assert.match(notifications[0]!.message, /name: qwen-prod/);
	});
});

describe("registerInstanceReadTools", () => {
	it("registers qdiv0_deployment and qdiv0_usage and returns their text", async () => {
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown>; parameters: unknown }>();
		registerInstanceReadTools(
			{
				registerTool: (tool) => {
					tools.set(tool.name, tool as unknown as (typeof tools extends Map<string, infer V> ? V : never));
				},
			},
			options({ fetchImpl: fakeFetch({ status: 200, body: usageFixture }) }),
		);
		assert.ok(tools.has("qdiv0_deployment"));
		assert.ok(tools.has("qdiv0_usage"));

		const usage = tools.get("qdiv0_usage")!;
		const response = (await usage.execute(
			"call_1",
			{ id: instanceId, range: "30d" },
			undefined,
			undefined,
			ctxWithAccountKey(),
		)) as { content: Array<{ text: string }> };
		assert.match(response.content[0]!.text, /month_total_cost_eur: 12\.3457 €/);
	});

	it("refuses a tool id that contains whitespace without an HTTP call", async () => {
		const calls: Call[] = [];
		let execute: ((...args: unknown[]) => Promise<unknown>) | undefined;
		registerInstanceReadTools(
			{
				registerTool: (tool) => {
					if (tool.name === "qdiv0_deployment") execute = tool.execute as never;
				},
			},
			options({ fetchImpl: fakeFetch({ status: 200, body: {} }, calls) }),
		);
		const response = (await execute!(
			"call_2",
			{ id: "inst_1 inst_2" },
			undefined,
			undefined,
			ctxWithAccountKey(),
		)) as { content: Array<{ text: string }> };
		assert.match(response.content[0]!.text, /deployment id/);
		assert.equal(calls.length, 0);
	});
});
