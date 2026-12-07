import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import { Qdiv0HttpError as SharedQdiv0HttpError } from "../src/http.ts";
import type { CreditsContext } from "../src/credits.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import {
	QDIV0_USER_API_KEY_ENV,
	createQdiv0Provider,
	type ApiKeyCredential,
	type StoredCredentialReader,
} from "../src/provider.ts";
import {
	fetchQdiv0Deployments,
	fetchQdiv0Gpus,
	formatDeploymentsSummary,
	formatGpusSummary,
	parseGpusArgs,
	registerDeploymentsCommands,
	type Qdiv0GpuOffer,
} from "../src/deployments.ts";
import {
	createQdiv0GpuCache,
	resetQdiv0GpuCache,
	type Qdiv0GpuCache,
} from "../src/gpu-cache.ts";

const deploymentsUrl = `${QDIV0_BASE_URL}/instances`;
const gpusUrl = `${QDIV0_BASE_URL}/instance-config/gpus`;

const fakeUserKey = "uk_dummy_user_key_do_not_leak_111";
const fakeStoredKey = "stored-dummy-key-do-not-leak-222";
const fakeEnvKey = "env-dummy-key-do-not-leak-333";
const fakeStoredPersonalKey = "uk_stored_personal_do_not_leak_444";

const missingKeyWarning =
	"No qdiv0 API key configured. Run `/login qdiv0` (add your personal uk_ key) or set QDIV0_USER_API_KEY.";
const deploymentsAuthError =
	"qdiv0 deployments require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 401)";
const gpusAuthError =
	"qdiv0 GPUs require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 403)";

const deploymentsFixture = {
	instances: [
		{
			id: "inst_1",
			name: "qwen-prod",
			serving_name: "qwen3.8",
			state: "running",
			public_gpu_id: "RTX-PRO-6000",
			gpu_count: 2,
			public_price_per_hour_eur: 2.484,
			started_at: "2026-12-04T10:00:00Z",
		},
		{
			id: "inst_2",
			name: "glm-dev",
			serving_name: "glm5",
			state: "failed",
			gpu_count: 1,
			failure_reason: "GPU unavailable",
		},
	],
};

const gpusFixture = {
	gpus: [
		{
			display_name: "RTX PRO 6000",
			vram_gb: 96,
			gpu_count: 1,
			price_per_hour_eur: 2.73,
			provider_codename: "rt6000",
			capacity_tier: "secure",
			market_type: "on_demand",
			public_gpu_id: "gpu_rtx",
			country: "eu",
		},
		{
			display_name: "L40S",
			vram_gb: 48,
			gpu_count: 2,
			price_eur_per_hour: 1.5,
			provider_codename: "l40s",
			capacity_tier: "secure",
			market_type: "spot",
			region: "us",
		},
		{
			display_name: "H100",
			vram_gb: 80,
			gpu_count: 1,
			price_per_hour_eur: 0.9,
			provider_codename: "h100",
			capacity_tier: "preemptible",
			market_type: "spot",
		},
		{
			display_name: "A100",
			vram_gb: 40,
			gpu_count: 1,
			provider_codename: "a100",
			capacity_tier: "secure",
			market_type: "spot",
		},
		{
			display_name: "T4",
			vram_gb: 16,
			gpu_count: 1,
		},
	],
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

interface FetchCall {
	url: string;
	auth: string | null;
	account: string | null;
	signal: AbortSignal | null | undefined;
}

function makeFetch(respond: (call: FetchCall) => Response | Promise<Response>): {
	fetchImpl: typeof fetch;
	calls: FetchCall[];
} {
	const calls: FetchCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const call: FetchCall = {
			url: String(input),
			auth: new Headers(init?.headers).get("authorization"),
			account: new Headers(init?.headers).get("x-account-id"),
			signal: init?.signal,
		};
		calls.push(call);
		return await respond(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

interface Captured {
	description?: string;
	handler: (args: string, ctx: CreditsContext) => Promise<void> | void;
}

function required<T>(value: T | null | undefined, message: string): T {
	if (value === undefined || value === null) throw new Error(message);
	return value;
}

interface Harness {
	commands: Map<string, Captured>;
	notifications: Array<{ message: string; type?: string }>;
	ctx: {
		modelRegistry: {
			getApiKeyForProvider(provider: string): Promise<string | undefined>;
			getProviderAuth?(
				provider: string,
			): Promise<{ auth: { apiKey?: string }; env?: Record<string, string> } | undefined>;
		};
		ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
	};
}

async function setup(options: {
	storedKey?: string;
	providerAuth?: { auth: { apiKey?: string }; env?: Record<string, string> };
	getProviderAuth?: (
		provider: string,
	) => Promise<{ auth: { apiKey?: string }; env?: Record<string, string> } | undefined>;
	fetchImpl?: typeof fetch;
}): Promise<Harness> {
	const commands = new Map<string, Captured>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const provider: Qdiv0Provider = {
		id: QDIV0_PROVIDER_ID,
		name: QDIV0_PROVIDER_ID,
		baseUrl: QDIV0_BASE_URL,
		auth: {
			apiKey: {
				name: "qdiv0 API key",
				resolve: async () => undefined,
			},
		},
		getModels: () => [],
		refreshModels: async () => {},
		stream: () => ({}),
		streamSimple: () => ({}),
	};

	await qdiv0Extension(
		{
			registerProvider: () => {},
			registerCommand: (name: string, captured: Captured) => {
				commands.set(name, captured);
			},
		},
		{
			createProvider: async () => provider,
			fetchImpl: options.fetchImpl,
		},
	);

	const ctx = {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? options.storedKey : undefined,
			getProviderAuth: async (id: string) => {
				if (id !== QDIV0_PROVIDER_ID) return undefined;
				if (options.getProviderAuth) return options.getProviderAuth(id);
				return options.providerAuth;
			},
		},
		ui: {
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push({ message, type });
			},
		},
	};

	return { commands, notifications, ctx };
}

async function setupWithStore(options: {
	storedKey?: string;
	providerAuth?: { auth: { apiKey?: string }; env?: Record<string, string> };
	readStoredCredential?: StoredCredentialReader;
	fetchImpl?: typeof fetch;
	gpuCache?: Qdiv0GpuCache;
	accountId?: () => string | undefined;
}): Promise<Harness> {
	const commands = new Map<string, Captured>();
	const notifications: Array<{ message: string; type?: string }> = [];

	registerDeploymentsCommands(
		{
			registerCommand: (name: string, captured: Captured) => {
				commands.set(name, captured);
			},
		},
		{
			fetchImpl: options.fetchImpl,
			// Default to an empty store so tests never read Pi's real credential file.
			readStoredCredential: options.readStoredCredential ?? (() => undefined),
			gpuCache: options.gpuCache,
			accountId: options.accountId,
		},
	);

	const ctx = {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? options.storedKey : undefined,
			getProviderAuth: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? options.providerAuth : undefined,
		},
		ui: {
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push({ message, type });
			},
		},
	};

	return { commands, notifications, ctx };
}

async function invoke(
	harness: Harness,
	name: string,
	args = "",
): Promise<{ output: string }> {
	const command = required(harness.commands.get(name), `${name} command should be registered`);
	await command.handler(args, harness.ctx);
	assert.ok(harness.notifications.length > 0, "command should notify the user");
	return { output: harness.notifications.map((n) => n.message).join("\n") };
}

function onlyNotification(harness: Harness): { message: string; type?: string } {
	assert.equal(harness.notifications.length, 1, "expected exactly one notification");
	return required(harness.notifications[0], "expected exactly one notification");
}

function assertNoSecrets(output: string, secrets: readonly string[]): void {
	for (const secret of secrets) {
		assert.ok(!output.includes(secret), "output must never contain an API key");
	}
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function createClock(start = 1_700_000_000_000): { now: () => number; advance(ms: number): void } {
	let current = start;
	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
		},
	};
}

function firstLineOf(harness: Harness, index = 0): string {
	const notification = required(harness.notifications[index], `notification ${index} is missing`);
	return notification.message.split("\n")[0] ?? "";
}

const originalApiKey = process.env.QDIV0_API_KEY;
const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];

// The extension registers its commands and tools with Pi's default credential reader, which has no
// injection point, so point Pi's agent directory at an empty temp dir. No test in this file can then
// read whatever the machine running the suite has stored.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-agent-dir-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	}
});

beforeEach(() => {
	delete process.env.QDIV0_API_KEY;
	delete process.env[QDIV0_USER_API_KEY_ENV];
	resetQdiv0GpuCache();
});

afterEach(() => {
	if (originalApiKey === undefined) {
		delete process.env.QDIV0_API_KEY;
	} else {
		process.env.QDIV0_API_KEY = originalApiKey;
	}
	if (originalUserKey === undefined) {
		delete process.env[QDIV0_USER_API_KEY_ENV];
	} else {
		process.env[QDIV0_USER_API_KEY_ENV] = originalUserKey;
	}
});

describe("qdiv0 deployments command", () => {
	it("registers the qdiv0:deployments and qdiv0:gpus commands with descriptions", async () => {
		const harness = await setup({});
		const deployments = required(
			harness.commands.get("qdiv0:deployments"),
			"qdiv0:deployments should be registered",
		);
		const gpus = required(harness.commands.get("qdiv0:gpus"), "qdiv0:gpus should be registered");
		assert.match(deployments.description ?? "", /deployment/i);
		assert.match(gpus.description ?? "", /gpu/i);
	});

	it("lists deployments with the exact line format and FAIL suffix", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:deployments");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "info");
		assert.equal(
			notification.message,
			[
				"qdiv0 deployments: 2",
				"qwen-prod · serving=qwen3.8 · running · gpu=RTX-PRO-6000x2 · 2.4840 €/h",
				"glm-dev · serving=glm5 · failed · gpu=-x1 · - €/h · FAIL: GPU unavailable",
			].join("\n"),
		);

		assert.equal(calls.length, 1);
		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.url, deploymentsUrl);
		assert.equal(call.auth, `Bearer ${fakeStoredKey}`);
		assert.ok(call.signal instanceof AbortSignal, "fetch should receive an abort signal");
	});

	it("renders exactly `qdiv0 deployments: 0` when there are no deployments", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ instances: [] }));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:deployments");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "info");
		assert.equal(notification.message, "qdiv0 deployments: 0");
	});

	it("formats prices with 4 decimals and falls back to - for missing or non-numeric prices", () => {
		const summary = formatDeploymentsSummary([
			{
				name: "cheap",
				serving_name: "cheap-1",
				state: "running",
				public_gpu_id: "gpu_a",
				gpu_count: 1,
				public_price_per_hour_eur: 0.5,
			},
			{
				name: "unknown-price",
				serving_name: "unknown-1",
				state: "running",
				public_gpu_id: "gpu_b",
				gpu_count: 1,
				public_price_per_hour_eur: "n/a" as unknown as number,
				failure_reason: "",
			},
		]);

		assert.equal(
			summary,
			[
				"qdiv0 deployments: 2",
				"cheap · serving=cheap-1 · running · gpu=gpu_ax1 · 0.5000 €/h",
				"unknown-price · serving=unknown-1 · running · gpu=gpu_bx1 · - €/h",
			].join("\n"),
		);
	});

	it("warns with the exact missing-key text and never calls the API", async () => {
		for (const name of ["qdiv0:deployments", "qdiv0:gpus"]) {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse({}));
			const harness = await setup({ fetchImpl });

			await invoke(harness, name);

			const notification = onlyNotification(harness);
			assert.equal(notification.type, "warning");
			assert.equal(notification.message, missingKeyWarning);
			assert.equal(calls.length, 0, `${name} should not call the API without a key`);
		}
	});

	it("notifies the exact 401 message for deployments", async () => {
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ message: "invalid access token" }, 401),
		);
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:deployments");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "error");
		assert.equal(notification.message, deploymentsAuthError);
		assert.equal(calls.length, 1);
		assertNoSecrets(notification.message, [fakeStoredKey]);
	});
});

describe("qdiv0 gpus command", () => {
	it("sorts cheapest first, keeps unpriced offers in order and applies field fallbacks", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "info");
		assert.equal(
			notification.message,
			[
				"qdiv0 GPUs: showing 5 of 5 (cheapest first) · fresh",
				"H100 x1 · 80 GB · 0.9000 €/h · h100 · preemptible · spot",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
				"RTX PRO 6000 x1 · 96 GB · 2.7300 €/h · rt6000 · secure · on_demand · id=gpu_rtx",
				"A100 x1 · 40 GB · - €/h · a100 · secure · spot",
				"T4 x1 · 16 GB · - €/h · - · - · -",
			].join("\n"),
		);

		assert.equal(calls.length, 1);
		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.url, gpusUrl);
	});

	it("reports an empty catalog with the exact header", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ gpus: [] }));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "info");
		assert.equal(notification.message, "qdiv0 GPUs: showing 0 of 0 (cheapest first) · fresh");
	});

	it("honors --limit and clamps it to 1..50", async () => {
		const cases = [
			{ args: "--limit 2", header: "qdiv0 GPUs: showing 2 of 5 (cheapest first) · fresh" },
			{ args: "--limit 0", header: "qdiv0 GPUs: showing 1 of 5 (cheapest first) · fresh" },
			{ args: "--limit -4", header: "qdiv0 GPUs: showing 1 of 5 (cheapest first) · fresh" },
			{ args: "--limit 99", header: "qdiv0 GPUs: showing 5 of 5 (cheapest first) · fresh" },
		];

		for (const testCase of cases) {
			resetQdiv0GpuCache();
			const { fetchImpl } = makeFetch(() => jsonResponse(gpusFixture));
			const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

			await invoke(harness, "qdiv0:gpus", testCase.args);

			const notification = onlyNotification(harness);
			assert.equal(notification.message.split("\n")[0], testCase.header, testCase.args);
		}
	});

	it("defaults to 15 lines when --limit is absent", () => {
		const offers: Qdiv0GpuOffer[] = Array.from({ length: 20 }, (_value, index) => ({
			display_name: `gpu-${index}`,
			vram_gb: 1,
			gpu_count: 1,
			price_per_hour_eur: index + 1,
		}));

		const header = formatGpusSummary(offers).split("\n")[0];
		assert.equal(header, "qdiv0 GPUs: showing 15 of 20 (cheapest first) · fresh");
	});

	it("clamps --limit to 50 when more offers are available", () => {
		const offers: Qdiv0GpuOffer[] = Array.from({ length: 60 }, (_value, index) => ({
			display_name: `gpu-${index}`,
			vram_gb: 1,
			gpu_count: 1,
			price_per_hour_eur: index + 1,
		}));

		const header = formatGpusSummary(offers, { limit: 99 }).split("\n")[0];
		assert.equal(header, "qdiv0 GPUs: showing 50 of 60 (cheapest first) · fresh");
	});

	it("appends the offer id to every line that has one and to no other line", () => {
		const summary = formatGpusSummary([
			{
				display_name: "with-id",
				vram_gb: 48,
				gpu_count: 1,
				price_per_hour_eur: 1,
				provider_codename: "p",
				capacity_tier: "secure",
				market_type: "spot",
				public_gpu_id: "gpu-v2-abc",
			},
			{
				display_name: "without-id",
				vram_gb: 24,
				gpu_count: 1,
				price_per_hour_eur: 2,
				provider_codename: "p",
				capacity_tier: "secure",
				market_type: "spot",
			},
			{ display_name: "empty-id", vram_gb: 12, gpu_count: 1, price_per_hour_eur: 3, public_gpu_id: "" },
		]);

		assert.equal(
			summary,
			[
				"qdiv0 GPUs: showing 3 of 3 (cheapest first) · fresh",
				"with-id x1 · 48 GB · 1.0000 €/h · p · secure · spot · id=gpu-v2-abc",
				"without-id x1 · 24 GB · 2.0000 €/h · p · secure · spot",
				"empty-id x1 · 12 GB · 3.0000 €/h · - · - · -",
			].join("\n"),
		);
	});

	it("filters with --tier before sorting and counting the total", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--tier secure");

		const notification = onlyNotification(harness);
		assert.equal(
			notification.message,
			[
				"qdiv0 GPUs: showing 3 of 3 (cheapest first) · fresh",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
				"RTX PRO 6000 x1 · 96 GB · 2.7300 €/h · rt6000 · secure · on_demand · id=gpu_rtx",
				"A100 x1 · 40 GB · - €/h · a100 · secure · spot",
			].join("\n"),
		);
	});

	it("filters with --min-vram using vram_gb * gpu_count", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--min-vram 96");

		const notification = onlyNotification(harness);
		assert.equal(
			notification.message,
			[
				"qdiv0 GPUs: showing 2 of 2 (cheapest first) · fresh",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
				"RTX PRO 6000 x1 · 96 GB · 2.7300 €/h · rt6000 · secure · on_demand · id=gpu_rtx",
			].join("\n"),
		);
	});

	it("accepts flags in any order and counts the total after filters", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--min-vram 90 --limit 1 --tier secure");

		const notification = onlyNotification(harness);
		assert.equal(
			notification.message,
			[
				"qdiv0 GPUs: showing 1 of 2 (cheapest first) · fresh",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
			].join("\n"),
		);
	});

	it("warns and skips the API call on an invalid --min-vram value", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--min-vram banana");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "warning");
		assert.equal(notification.message, "Invalid value for --min-vram: banana");
		assert.equal(calls.length, 0, "no API call should be made for invalid arguments");
	});

	it("warns and skips the API call on an invalid --limit value", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--limit 2.5");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "warning");
		assert.equal(notification.message, "Invalid value for --limit: 2.5");
		assert.equal(calls.length, 0, "no API call should be made for invalid arguments");
	});

	it("notifies the exact 403 message for GPUs", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ message: "invalid access token" }, 403),
		);
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus");

		const notification = onlyNotification(harness);
		assert.equal(notification.type, "error");
		assert.equal(notification.message, gpusAuthError);
		assertNoSecrets(notification.message, [fakeStoredKey]);
	});

	it("parses GPU arguments independently of order", () => {
		assert.deepEqual(parseGpusArgs(""), {});
		assert.deepEqual(parseGpusArgs("--min-vram 24 --tier secure"), {
			tier: "secure",
			minVram: 24,
		});
		assert.deepEqual(parseGpusArgs("--tier secure --limit 7 --min-vram 95.5"), {
			tier: "secure",
			limit: 7,
			minVram: 95.5,
		});
		assert.deepEqual(parseGpusArgs("--limit 3.5"), {
			error: { flag: "--limit", value: "3.5" },
		});
		assert.deepEqual(parseGpusArgs("--min-vram nope"), {
			error: { flag: "--min-vram", value: "nope" },
		});
		assert.deepEqual(parseGpusArgs("--refresh"), { refresh: true });
		assert.deepEqual(parseGpusArgs("--limit 3 --refresh"), { limit: 3, refresh: true });
		assert.deepEqual(parseGpusArgs("--refresh --tier secure --min-vram 24"), {
			tier: "secure",
			minVram: 24,
			refresh: true,
		});
	});

	it("treats a missing vram_gb or gpu_count as 0 for --min-vram", () => {
		const summary = formatGpusSummary(
			[
				{ display_name: "no-vram", gpu_count: 4 },
				{ display_name: "no-count", vram_gb: 48 },
				{ display_name: "small", vram_gb: 1, gpu_count: 1 },
			],
			{ minVram: 1 },
		);

		assert.equal(
			summary,
			[
				"qdiv0 GPUs: showing 1 of 1 (cheapest first) · fresh",
				"small x1 · 1 GB · - €/h · - · - · -",
			].join("\n"),
		);
	});

	it("renders missing numeric fields as -", () => {
		const summary = formatGpusSummary([{ display_name: "ghost" }]);
		assert.equal(
			summary,
			[
				"qdiv0 GPUs: showing 1 of 1 (cheapest first) · fresh",
				"ghost x- · - GB · - €/h · - · - · -",
			].join("\n"),
		);
	});

	it("resolves the GPU price field and the country/region fallback when parsing the catalog", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));

		const gpus = await fetchQdiv0Gpus({ apiKey: fakeUserKey, fetch: fetchImpl });

		assert.equal(calls.length, 1);
		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.url, gpusUrl);
		assert.equal(call.auth, `Bearer ${fakeUserKey}`);

		assert.equal(gpus.length, 5);
		const rtx = required(gpus[0], "RTX PRO 6000 offer should be present");
		const l40s = required(gpus[1], "L40S offer should be present");
		const t4 = required(gpus[4], "T4 offer should be present");
		assert.equal(rtx.price_per_hour_eur, 2.73);
		assert.equal(rtx.country, "eu");
		assert.equal(rtx.public_gpu_id, "gpu_rtx");
		assert.equal(l40s.price_per_hour_eur, 1.5);
		assert.equal(l40s.country, "us");
		assert.equal(t4.price_per_hour_eur, undefined);
	});
});

describe("qdiv0 key resolution", () => {
	it("prefers QDIV0_USER_API_KEY over the stored credential and QDIV0_API_KEY", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		process.env.QDIV0_API_KEY = fakeEnvKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeUserKey}`);
	});

	it("prefers QDIV0_USER_API_KEY over the stored credential for /qdiv0:gpus", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeUserKey}`);
	});

	it("prefers the stored credential over QDIV0_API_KEY when no user key is set", async () => {
		process.env.QDIV0_API_KEY = fakeEnvKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ instances: [] }));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredKey}`);
	});

	it("falls back to QDIV0_API_KEY when no user key or stored credential exists", async () => {
		process.env.QDIV0_API_KEY = fakeEnvKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse({ gpus: [] }));
		const harness = await setup({ fetchImpl });

		await invoke(harness, "qdiv0:gpus");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeEnvKey}`);
	});

	it("uses the personal key stored by /login qdiv0 for /qdiv0:deployments", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setup({
			storedKey: fakeStoredKey,
			providerAuth: {
				auth: { apiKey: fakeStoredKey },
				env: { [QDIV0_USER_API_KEY_ENV]: fakeStoredPersonalKey },
			},
			fetchImpl,
		});

		const { output } = await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredPersonalKey}`);
		assertNoSecrets(output, [fakeStoredPersonalKey, fakeStoredKey]);
	});

	it("uses the personal key stored by /login qdiv0 for /qdiv0:gpus", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({
			storedKey: fakeStoredKey,
			providerAuth: {
				auth: { apiKey: fakeStoredKey },
				env: { [QDIV0_USER_API_KEY_ENV]: fakeStoredPersonalKey },
			},
			fetchImpl,
		});

		const { output } = await invoke(harness, "qdiv0:gpus", "--tier secure --limit 1");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredPersonalKey}`);
		assert.equal(call.url, gpusUrl);
		assertNoSecrets(output, [fakeStoredPersonalKey, fakeStoredKey]);
	});

	it("prefers QDIV0_USER_API_KEY over the personal key stored by /login qdiv0", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setup({
			storedKey: fakeStoredKey,
			providerAuth: {
				auth: { apiKey: fakeStoredKey },
				env: { [QDIV0_USER_API_KEY_ENV]: fakeStoredPersonalKey },
			},
			fetchImpl,
		});

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeUserKey}`);
	});

	it("falls back to the account key for a credential saved before the personal key existed", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredKey}`);
	});

	it("resolves the stored personal key through the real provider auth for /qdiv0:deployments", async () => {
		const accountKey = "tk_roundtrip_account_do_not_leak_555";
		const personalKey = "uk_roundtrip_personal_do_not_leak_666";
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const provider = await createQdiv0Provider({
			resolveApi: async () => ({
				stream: () => ({}) as never,
				streamSimple: () => ({}) as never,
			}),
		});
		const credential = {
			type: "api_key" as const,
			key: accountKey,
			env: { [QDIV0_USER_API_KEY_ENV]: personalKey },
		};

		const harness = await setup({
			storedKey: accountKey,
			getProviderAuth: () =>
				provider.auth.apiKey.resolve({
					ctx: { env: async () => undefined, fileExists: async () => false },
					credential,
					signal: new AbortController().signal,
				}),
			fetchImpl,
		});

		const { output } = await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${personalKey}`);
		assertNoSecrets(output, [personalKey, accountKey]);
	});

	it("uses a personal-only stored credential for /qdiv0:deployments", async () => {
		const personalOnlyCredential: ApiKeyCredential = {
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: fakeStoredPersonalKey },
		};
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setupWithStore({
			readStoredCredential: () => personalOnlyCredential,
			fetchImpl,
		});

		const { output } = await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredPersonalKey}`);
		assertNoSecrets(output, [fakeStoredPersonalKey]);
	});

	it("uses a personal-only stored credential for /qdiv0:gpus", async () => {
		const personalOnlyCredential: ApiKeyCredential = {
			type: "api_key",
			env: { [QDIV0_USER_API_KEY_ENV]: fakeStoredPersonalKey },
		};
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({
			readStoredCredential: () => personalOnlyCredential,
			fetchImpl,
		});

		const { output } = await invoke(harness, "qdiv0:gpus");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredPersonalKey}`);
		assertNoSecrets(output, [fakeStoredPersonalKey]);
	});

	it("prefers the stored personal key over the stored account key", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setupWithStore({
			storedKey: fakeStoredKey,
			readStoredCredential: () => ({
				type: "api_key",
				key: fakeStoredKey,
				env: { [QDIV0_USER_API_KEY_ENV]: fakeStoredPersonalKey },
			}),
			fetchImpl,
		});

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredPersonalKey}`);
	});

	it("does not read the credential store when QDIV0_USER_API_KEY is set", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		let storeReads = 0;
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setupWithStore({
			readStoredCredential: () => {
				storeReads += 1;
				return undefined;
			},
			fetchImpl,
		});

		await invoke(harness, "qdiv0:deployments");

		assert.equal(storeReads, 0);
		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeUserKey}`);
	});

	it("falls back to the stored account key when the store holds no personal key", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setupWithStore({
			storedKey: fakeStoredKey,
			readStoredCredential: () => ({ type: "api_key", key: fakeStoredKey }),
			fetchImpl,
		});

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredKey}`);
	});

	it("falls back to the stored account key when the credential store cannot be read", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setupWithStore({
			storedKey: fakeStoredKey,
			readStoredCredential: () => {
				throw new Error("store unavailable");
			},
			fetchImpl,
		});

		await invoke(harness, "qdiv0:deployments");

		const call = required(calls[0], "fetch should have been called");
		assert.equal(call.auth, `Bearer ${fakeStoredKey}`);
	});
});

describe("qdiv0 deployments error safety", () => {
	it("reports the HTTP status and a JSON message without exposing the key", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: "upstream exploded" }, 500));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		const { output } = await invoke(harness, "qdiv0:deployments");

		assert.match(output, /500/);
		assert.match(output, /upstream exploded/);
		assertNoSecrets(output, [fakeStoredKey, fakeUserKey, fakeEnvKey]);
	});

	it("truncates a JSON message to 200 characters", async () => {
		const longMessage = "x".repeat(250);
		const { fetchImpl } = makeFetch(() => jsonResponse({ message: longMessage }, 502));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		const { output } = await invoke(harness, "qdiv0:deployments");

		assert.match(output, /502/);
		assert.ok(output.includes(longMessage.slice(0, 200)), "first 200 chars should be reported");
		assert.ok(!output.includes(longMessage), "the full message should be truncated");
	});

	it("reports network failures without throwing or exposing the key", async () => {
		const { fetchImpl } = makeFetch(() => {
			throw new Error("socket hang up");
		});
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		const { output } = await invoke(harness, "qdiv0:gpus");

		assert.match(output, /socket hang up/);
		assertNoSecrets(output, [fakeStoredKey]);
	});

	it("throws HTTP errors that carry the status and never the key", async () => {
		const { fetchImpl } = makeFetch(() =>
			jsonResponse({ message: "invalid access token" }, 401),
		);

		await assert.rejects(
			fetchQdiv0Deployments({ apiKey: fakeUserKey, fetch: fetchImpl }),
			(error: unknown) => {
				if (!(error instanceof Error)) throw new Error("expected an Error");
				assert.match(error.message, /HTTP 401/);
				assertNoSecrets(error.message, [fakeUserKey]);
				return true;
			},
		);
	});

	it("aborts the request when the outer signal aborts", async () => {
		let seenSignal: AbortSignal | null | undefined;
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			seenSignal = init?.signal;
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
			});
		}) as typeof fetch;
		const controller = new AbortController();

		const pending = fetchQdiv0Gpus({
			apiKey: fakeUserKey,
			fetch: fetchImpl,
			signal: controller.signal,
		});
		controller.abort();

		await assert.rejects(pending);
		const observed = required(seenSignal, "fetch should receive a signal");
		assert.equal(observed.aborted, true);
	});

	it("does not dispatch deployments when the outer signal is already aborted", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		let message = "";

		await assert.rejects(
			fetchQdiv0Deployments({ apiKey: fakeUserKey, fetch: fetchImpl, signal: AbortSignal.abort() }),
			(error: unknown) => {
				message = error instanceof Error ? error.message : String(error);
				return true;
			},
		);
		assert.equal(calls.length, 0, "an already-aborted signal must not reach fetch");
		assertNoSecrets(message, [fakeUserKey]);
	});

	it("does not dispatch GPUs when the outer signal is already aborted", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		let message = "";

		await assert.rejects(
			fetchQdiv0Gpus({ apiKey: fakeUserKey, fetch: fetchImpl, signal: AbortSignal.abort() }),
			(error: unknown) => {
				message = error instanceof Error ? error.message : String(error);
				return true;
			},
		);
		assert.equal(calls.length, 0, "an already-aborted signal must not reach fetch");
		assertNoSecrets(message, [fakeUserKey]);
	});

	it("aborts the request after the configured timeout", async () => {
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
			});
		}) as typeof fetch;

		await assert.rejects(
			fetchQdiv0Deployments({ apiKey: fakeUserKey, fetch: fetchImpl, timeoutMs: 10 }),
		);
	});

	it("schedules a 60 s default timeout for the GPU catalog and keeps 10 s for deployments", async () => {
		const realSetTimeout = globalThis.setTimeout;
		const scheduledDelays: number[] = [];
		globalThis.setTimeout = ((
			handler: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			scheduledDelays.push(delay ?? 0);
			return realSetTimeout(handler, 2_147_483_647, ...args);
		}) as typeof setTimeout;

		try {
			const gpus = makeFetch(() => jsonResponse(gpusFixture));
			await fetchQdiv0Gpus({ apiKey: fakeUserKey, fetch: gpus.fetchImpl });
			assert.deepEqual(scheduledDelays, [60_000], "the GPU catalog defaults to a 60 s timeout");

			scheduledDelays.length = 0;
			const deployments = makeFetch(() => jsonResponse(deploymentsFixture));
			await fetchQdiv0Deployments({ apiKey: fakeUserKey, fetch: deployments.fetchImpl });
			assert.deepEqual(scheduledDelays, [10_000], "deployments keep the 10 s timeout");

			scheduledDelays.length = 0;
			const overridden = makeFetch(() => jsonResponse(gpusFixture));
			await fetchQdiv0Gpus({
				apiKey: fakeUserKey,
				fetch: overridden.fetchImpl,
				timeoutMs: 25,
			});
			assert.deepEqual(scheduledDelays, [25], "an explicit timeoutMs still overrides the default");
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
	});

	it("never leaks the key through notifications, thrown errors or console output", async () => {
		const logs: string[] = [];
		const originalConsole = {
			log: console.log,
			info: console.info,
			debug: console.debug,
			warn: console.warn,
			error: console.error,
		};
		const capture = (...args: unknown[]) => {
			logs.push(args.map((value) => String(value)).join(" "));
		};
		console.log = capture;
		console.info = capture;
		console.debug = capture;
		console.warn = capture;
		console.error = capture;

		try {
			process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;

			const success = makeFetch(() => jsonResponse(deploymentsFixture));
			const successHarness = await setup({ storedKey: fakeStoredKey, fetchImpl: success.fetchImpl });
			const successResult = await invoke(successHarness, "qdiv0:deployments");
			const successCall = required(success.calls[0], "fetch should have been called");
			assert.equal(successCall.auth, `Bearer ${fakeUserKey}`);

			delete process.env[QDIV0_USER_API_KEY_ENV];

			const unauthorized = makeFetch(() =>
				jsonResponse({ message: "invalid access token" }, 401),
			);
			const unauthorizedHarness = await setup({
				storedKey: fakeStoredKey,
				fetchImpl: unauthorized.fetchImpl,
			});
			const unauthorizedResult = await invoke(unauthorizedHarness, "qdiv0:gpus");

			const network = makeFetch(() => {
				throw new Error("socket hang up");
			});
			const networkHarness = await setup({
				storedKey: fakeStoredKey,
				fetchImpl: network.fetchImpl,
			});
			const networkResult = await invoke(networkHarness, "qdiv0:deployments");

			let thrownMessage = "";
			await assert.rejects(
				fetchQdiv0Gpus({ apiKey: fakeStoredKey, fetch: unauthorized.fetchImpl }),
				(error: unknown) => {
					thrownMessage = error instanceof Error ? error.message : String(error);
					return true;
				},
			);

			const combined = [
				successResult.output,
				unauthorizedResult.output,
				networkResult.output,
				thrownMessage,
				logs.join("\n"),
			].join("\n");

			assertNoSecrets(combined, [fakeUserKey, fakeStoredKey, fakeEnvKey]);
			assert.equal(logs.length, 0, "the commands must not log");
		} finally {
			console.log = originalConsole.log;
			console.info = originalConsole.info;
			console.debug = originalConsole.debug;
			console.warn = originalConsole.warn;
			console.error = originalConsole.error;
		}
	});
});

describe("qdiv0 gpus catalog cache", () => {
	it("caches the catalog for 10 minutes and reports the age of the cached copy", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--limit 2");
		clock.advance(30_000);
		await invoke(harness, "qdiv0:gpus", "--limit 2");
		clock.advance(9 * 60_000 + 29_000);
		await invoke(harness, "qdiv0:gpus", "--limit 2");

		assert.equal(calls.length, 1, "calls within 10 minutes must not download again");
		assert.equal(firstLineOf(harness, 0), "qdiv0 GPUs: showing 2 of 5 (cheapest first) · fresh");
		assert.equal(firstLineOf(harness, 1), "qdiv0 GPUs: showing 2 of 5 (cheapest first) · cached 0 min ago");
		assert.equal(firstLineOf(harness, 2), "qdiv0 GPUs: showing 2 of 5 (cheapest first) · cached 9 min ago");
		assert.equal(harness.notifications[1]?.type, "info");
	});

	it("downloads the catalog again once the cached copy is 10 minutes old", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus");
		clock.advance(10 * 60_000);
		await invoke(harness, "qdiv0:gpus");

		assert.equal(calls.length, 2, "a 10-minute-old catalog must be downloaded again");
		assert.equal(firstLineOf(harness, 1), "qdiv0 GPUs: showing 5 of 5 (cheapest first) · fresh");
	});

	it("--refresh ignores the cached copy and replaces it", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus");
		clock.advance(60_000);
		await invoke(harness, "qdiv0:gpus", "--refresh");
		await invoke(harness, "qdiv0:gpus");

		assert.equal(calls.length, 2, "--refresh must download once and the plain call must reuse it");
		assert.equal(firstLineOf(harness, 1), "qdiv0 GPUs: showing 5 of 5 (cheapest first) · fresh");
		assert.equal(
			firstLineOf(harness, 2),
			"qdiv0 GPUs: showing 5 of 5 (cheapest first) · cached 0 min ago",
		);
	});

	it("accepts --refresh in any position and combines it with the filters", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus");
		await invoke(harness, "qdiv0:gpus", "--refresh --tier secure");
		await invoke(harness, "qdiv0:gpus", "--tier preemptible --refresh");
		await invoke(harness, "qdiv0:gpus", "--limit 1 --tier secure --refresh");

		assert.equal(calls.length, 4, "every --refresh must download again");
		assert.equal(
			harness.notifications[1]?.message,
			[
				"qdiv0 GPUs: showing 3 of 3 (cheapest first) · fresh",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
				"RTX PRO 6000 x1 · 96 GB · 2.7300 €/h · rt6000 · secure · on_demand · id=gpu_rtx",
				"A100 x1 · 40 GB · - €/h · a100 · secure · spot",
			].join("\n"),
		);
		assert.equal(firstLineOf(harness, 2), "qdiv0 GPUs: showing 1 of 1 (cheapest first) · fresh");
		assert.equal(firstLineOf(harness, 3), "qdiv0 GPUs: showing 1 of 3 (cheapest first) · fresh");
	});

	it("applies the filters to the cached catalog without another download", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--tier secure");
		await invoke(harness, "qdiv0:gpus", "--tier preemptible --limit 1");
		await invoke(harness, "qdiv0:gpus", "--min-vram 96 --limit 2");

		assert.equal(calls.length, 1, "filters must not download the catalog again");
		assert.equal(
			firstLineOf(harness, 1),
			"qdiv0 GPUs: showing 1 of 1 (cheapest first) · cached 0 min ago",
		);
		assert.equal(
			harness.notifications[2]?.message,
			[
				"qdiv0 GPUs: showing 2 of 2 (cheapest first) · cached 0 min ago",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
				"RTX PRO 6000 x1 · 96 GB · 2.7300 €/h · rt6000 · secure · on_demand · id=gpu_rtx",
			].join("\n"),
		);
	});

	it("reports a failed download as today and downloads again on the next call", async () => {
		const gpuCache = createQdiv0GpuCache();
		const { fetchImpl, calls } = makeFetch(() =>
			jsonResponse({ message: "catalog exploded" }, 500),
		);
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus");
		await invoke(harness, "qdiv0:gpus");

		assert.equal(calls.length, 2, "a failed download must not be reused on the next call");
		assert.equal(
			harness.notifications[0]?.message,
			"Could not fetch qdiv0 GPUs: qdiv0 GPUs request returned HTTP 500: catalog exploded",
		);
		assert.equal(harness.notifications[0]?.type, "error");
		assert.equal(harness.notifications[1]?.type, "error");
	});

	it("still warns about invalid values with --refresh and makes no API call", async () => {
		const gpuCache = createQdiv0GpuCache();
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:gpus", "--refresh --limit abc");
		await invoke(harness, "qdiv0:gpus", "--min-vram nope --refresh");

		assert.equal(calls.length, 0, "invalid arguments must never reach the API");
		assert.deepEqual(
			harness.notifications.map((notification) => [notification.message, notification.type]),
			[
				["Invalid value for --limit: abc", "warning"],
				["Invalid value for --min-vram: nope", "warning"],
			],
		);
	});

	it("calls the API on every /qdiv0:deployments invocation", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(deploymentsFixture));
		const harness = await setupWithStore({ storedKey: fakeStoredKey, gpuCache, fetchImpl });

		await invoke(harness, "qdiv0:deployments");
		clock.advance(30_000);
		await invoke(harness, "qdiv0:deployments");

		assert.equal(calls.length, 2, "deployments are never cached");
		assert.equal(harness.notifications[0]?.message, harness.notifications[1]?.message);
	});

	it("uses the process-wide cache when no cache instance is injected", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });

		await invoke(harness, "qdiv0:gpus");
		await invoke(harness, "qdiv0:gpus");

		assert.equal(calls.length, 1, "the command must share the process-wide cache");
		assert.equal(
			firstLineOf(harness, 1),
			"qdiv0 GPUs: showing 5 of 5 (cheapest first) · cached 0 min ago",
		);
	});

	it("never exposes the key or its hash in cache-backed output", async () => {
		const clock = createClock();
		const gpuCache = createQdiv0GpuCache({ now: clock.now });
		const outputs: string[] = [];

		const success = makeFetch(() => jsonResponse(gpusFixture));
		const successHarness = await setupWithStore({
			storedKey: fakeStoredKey,
			gpuCache,
			fetchImpl: success.fetchImpl,
		});
		outputs.push((await invoke(successHarness, "qdiv0:gpus")).output);
		clock.advance(60_000);
		outputs.push((await invoke(successHarness, "qdiv0:gpus", "--refresh")).output);

		const unauthorized = makeFetch(() =>
			jsonResponse({ message: "invalid access token" }, 401),
		);
		const unauthorizedHarness = await setupWithStore({
			storedKey: fakeUserKey,
			gpuCache,
			fetchImpl: unauthorized.fetchImpl,
		});
		outputs.push((await invoke(unauthorizedHarness, "qdiv0:gpus")).output);
		outputs.push((await invoke(unauthorizedHarness, "qdiv0:gpus", "--refresh")).output);

		const combined = outputs.join("\n");
		assertNoSecrets(combined, [
			fakeStoredKey,
			fakeUserKey,
			sha256(fakeStoredKey),
			sha256(fakeUserKey),
		]);
	});
});

describe("qdiv0 deployments shared HTTP helper", () => {
	it("throws the shared Qdiv0HttpError on 401 and still yields the personal-key warning", async () => {
		const { fetchImpl } = makeFetch(() => jsonResponse({ error: "unauthorized" }, 401));
		await assert.rejects(
			fetchQdiv0Deployments({ apiKey: fakeUserKey, fetch: fetchImpl }),
			(error: unknown) => {
				assert.ok(error instanceof SharedQdiv0HttpError);
				assert.equal(error.status, 401);
				return true;
			},
		);

		const harness = await setup({ storedKey: fakeStoredKey, fetchImpl });
		await invoke(harness, "qdiv0:deployments");
		const notification = onlyNotification(harness);
		assert.equal(notification.type, "error");
		assert.equal(notification.message, deploymentsAuthError);
	});

	it("does not keep private copies of the HTTP error or key resolution", () => {
		const source = readFileSync(new URL("../src/deployments.ts", import.meta.url), "utf8");
		assert.doesNotMatch(source, /class Qdiv0HttpError/);
		assert.doesNotMatch(source, /function errorDetail/);
		assert.doesNotMatch(source, /function resolveUserApiKey/);
	});
});

describe("qdiv0 listings honor the active account", () => {
	for (const [name, fixture] of [
		["qdiv0:deployments", deploymentsFixture],
		["qdiv0:gpus", gpusFixture],
	] as const) {
		it(`/${name} sends X-Account-Id when an account is set`, async () => {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse(fixture));
			const harness = await setupWithStore({
				storedKey: fakeStoredKey,
				fetchImpl,
				accountId: () => "acct_1",
			});
			await invoke(harness, name);
			assert.equal(required(calls[0], "fetch should have been called").account, "acct_1");
		});

		it(`/${name} omits X-Account-Id when no account is set`, async () => {
			const { fetchImpl, calls } = makeFetch(() => jsonResponse(fixture));
			const harness = await setupWithStore({
				storedKey: fakeStoredKey,
				fetchImpl,
				accountId: () => undefined,
			});
			await invoke(harness, name);
			assert.equal(required(calls[0], "fetch should have been called").account, null);
		});
	}

	it("does not serve one account's GPU catalog to another account", async () => {
		const { fetchImpl, calls } = makeFetch(() => jsonResponse(gpusFixture));
		let account: string | undefined = "acct_a";
		const harness = await setupWithStore({
			storedKey: fakeStoredKey,
			fetchImpl,
			gpuCache: createQdiv0GpuCache(),
			accountId: () => account,
		});
		await invoke(harness, "qdiv0:gpus");
		account = "acct_b";
		await invoke(harness, "qdiv0:gpus");
		assert.equal(calls.length, 2);
		assert.equal(calls[1]?.account, "acct_b");
	});
});
