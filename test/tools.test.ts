import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import qdiv0Extension from "../src/index.ts";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import type { CreditsContext } from "../src/credits.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import { registerDeploymentsCommands } from "../src/deployments.ts";
import { registerDeploymentsTools } from "../src/tools.ts";
import { createQdiv0GpuCache, resetQdiv0GpuCache, type Qdiv0GpuCache } from "../src/gpu-cache.ts";

const deploymentsUrl = `${QDIV0_BASE_URL}/instances`;
const gpusUrl = `${QDIV0_BASE_URL}/instance-config/gpus`;

const fakeUserKey = "uk_dummy_user_key_do_not_leak_tools_111";
const fakeStoredKey = "stored-dummy-key-do-not-leak-tools-222";
const fakeEnvKey = "env-dummy-key-do-not-leak-tools-333";

const missingKeyWarning =
	"No qdiv0 API key configured. Run `/login qdiv0` (add your personal uk_ key) or set QDIV0_USER_API_KEY.";
const deploymentsAuthError =
	"qdiv0 deployments require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 401)";
const gpusAuthError =
	"qdiv0 GPUs require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 401)";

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
		};
		calls.push(call);
		return await respond(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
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

function required<T>(value: T | null | undefined, message: string): T {
	if (value === undefined || value === null) throw new Error(message);
	return value;
}

interface ToolResult {
	content: Array<{ type: string; text?: string }>;
	details?: unknown;
}

interface RegisteredTool {
	name: string;
	label?: string;
	description?: string;
	parameters?: {
		type?: string;
		properties?: Record<string, { type?: string; description?: string }>;
		required?: string[];
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: CreditsContext,
	): Promise<ToolResult>;
}

type CommandHandler = (args: string, ctx: CreditsContext) => Promise<void> | void;

interface Suite {
	tools: Map<string, RegisteredTool>;
	commands: Map<string, { description?: string; handler: CommandHandler }>;
	notifications: Array<{ message: string; type?: string }>;
	ctx: CreditsContext;
	calls: FetchCall[];
}

function createSuite(options: {
	storedKey?: string;
	gpuCache?: Qdiv0GpuCache;
	fetcher: ReturnType<typeof makeFetch>;
}): Suite {
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, { description?: string; handler: CommandHandler }>();
	const notifications: Array<{ message: string; type?: string }> = [];

	const ctx: CreditsContext = {
		modelRegistry: {
			getApiKeyForProvider: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? options.storedKey : undefined,
			getProviderAuth: async (id: string) =>
				id === QDIV0_PROVIDER_ID ? undefined : undefined,
		},
		ui: {
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push({ message, type });
			},
		},
	};

	// Default to an empty store so tests never read Pi's real credential file.
	const sharedOptions = {
		fetchImpl: options.fetcher.fetchImpl,
		readStoredCredential: () => undefined,
		gpuCache: options.gpuCache,
	};

	registerDeploymentsCommands(
		{
				registerCommand: (name: string, captured: { description?: string; handler: CommandHandler }) => {
				commands.set(name, captured);
			},
		},
		sharedOptions,
	);

	registerDeploymentsTools(
		{
			registerTool: (tool) => {
				tools.set(tool.name, tool);
			},
		},
		sharedOptions,
	);

	return { tools, commands, notifications, ctx, calls: options.fetcher.calls };
}

async function runCommand(
	suite: Suite,
	name: string,
	args = "",
): Promise<{ text: string; level?: string }> {
	const command = required(suite.commands.get(name), `${name} command should be registered`);
	suite.notifications.length = 0;
	await command.handler(args, suite.ctx);
	const notification = required(
		suite.notifications[0],
		`${name} should notify the user exactly once`,
	);
	assert.equal(suite.notifications.length, 1, `${name} should notify exactly once`);
	return { text: notification.message, level: notification.type };
}

async function runTool(
	suite: Suite,
	name: string,
	params: Record<string, unknown> = {},
): Promise<{ text: string; result: ToolResult }> {
	const tool = required(suite.tools.get(name), `${name} tool should be registered`);
	const result = await tool.execute(
		"call-1",
		params,
		new AbortController().signal,
		undefined,
		suite.ctx,
	);
	const texts = result.content.filter((part) => part.type === "text");
	assert.equal(texts.length, 1, `${name} should return exactly one text result`);
	return { text: required(texts[0], `${name} should return a text result`).text ?? "", result };
}

function assertNoSecrets(output: string, secrets: readonly string[]): void {
	for (const secret of secrets) {
		assert.ok(!output.includes(secret), "output must never contain an API key or its hash");
	}
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

const originalApiKey = process.env.QDIV0_API_KEY;
const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];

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

function fakeProvider(): Qdiv0Provider {
	return {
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
}

function extensionPi(options: { withRegisterTool: boolean }): {
	pi: Record<string, unknown>;
	tools: Map<string, RegisteredTool>;
	commands: string[];
	providers: string[];
} {
	const tools = new Map<string, RegisteredTool>();
	const commands: string[] = [];
	const providers: string[] = [];

	const pi: Record<string, unknown> = {
		registerProvider: () => {
			providers.push("provider");
		},
		registerCommand: (name: string) => {
			commands.push(name);
		},
	};
	if (options.withRegisterTool) {
		pi.registerTool = (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
		};
	}

	return { pi, tools, commands, providers };
}

describe("qdiv0 agent tools registration", () => {
	it("registers qdiv0_deployments and qdiv0_gpus through pi.registerTool with the parameters the commands accept", async () => {
		const { pi, tools } = extensionPi({ withRegisterTool: true });

		await qdiv0Extension(pi as never, { createProvider: async () => fakeProvider() });

		for (const name of ["qdiv0_deployments", "qdiv0_gpus"]) assert.ok(tools.has(name), name);

		const deployments = required(
			tools.get("qdiv0_deployments"),
			"qdiv0_deployments should be registered",
		);
		const gpus = required(tools.get("qdiv0_gpus"), "qdiv0_gpus should be registered");

		assert.equal(deployments.parameters?.type, "object");
		assert.deepEqual(deployments.parameters?.properties ?? {}, {}, "deployments takes no parameters");

		assert.equal(gpus.parameters?.type, "object");
		const properties = required(gpus.parameters?.properties, "qdiv0_gpus should declare parameters");
		assert.deepEqual(Object.keys(properties).sort(), ["limit", "minVram", "refresh", "tier"]);
		assert.equal(properties.tier?.type, "string");
		assert.equal(properties.minVram?.type, "number");
		assert.equal(properties.limit?.type, "integer");
		assert.equal(properties.refresh?.type, "boolean");
		assert.deepEqual(gpus.parameters?.required ?? [], [], "every qdiv0_gpus parameter is optional");
		for (const [name, property] of Object.entries(properties)) {
			assert.ok(
				typeof property.description === "string" && property.description.length > 0,
				`${name} should be documented`,
			);
		}

		for (const tool of [deployments, gpus]) {
			assert.ok((tool.label ?? "").length > 0, `${tool.name} should have a label`);
			assert.match(tool.description ?? "", /read-only/i);
		}
		assert.match(gpus.description ?? "", /10 minutes/);
	});

	it("registers no tools and does not throw when pi.registerTool is missing", async () => {
		for (const pi of [{}, { registerTool: undefined }, { registerTool: "not a function" }]) {
			const { pi: extension, tools, commands, providers } = extensionPi({
				withRegisterTool: false,
			});
			Object.assign(extension, pi);

			await qdiv0Extension(extension as never, { createProvider: async () => fakeProvider() });

			assert.equal(tools.size, 0, "no tool may be registered without pi.registerTool");
			for (const name of ["qdiv0:credits", "qdiv0:deployments", "qdiv0:gpus"]) assert.ok(commands.includes(name), name);
			assert.equal(providers.length, 1, "the provider registration must still happen");
		}
	});
});

describe("qdiv0_deployments tool", () => {
	it("returns exactly the text /qdiv0:deployments notifies for zero and two instances", async () => {
		const fixtures = [{ instances: [] }, deploymentsFixture];
		const expectedTexts = [
			"qdiv0 deployments: 0",
			[
				"qdiv0 deployments: 2",
				"qwen-prod · serving=qwen3.8 · running · gpu=RTX-PRO-6000x2 · 2.4840 €/h",
				"glm-dev · serving=glm5 · failed · gpu=-x1 · - €/h · FAIL: GPU unavailable",
			].join("\n"),
		];

		for (const [index, fixture] of fixtures.entries()) {
			const fetcher = makeFetch(() => jsonResponse(fixture));
			const suite = createSuite({ storedKey: fakeStoredKey, fetcher });

			const command = await runCommand(suite, "qdiv0:deployments");
			const tool = await runTool(suite, "qdiv0_deployments");

			assert.equal(tool.text, command.text);
			assert.equal(tool.text, expectedTexts[index]);
			assert.equal(command.level, "info");
			assert.equal(fetcher.calls.length, 2, "deployments are never cached");
			assert.equal(fetcher.calls[0]?.url, deploymentsUrl);
			assert.equal(fetcher.calls[1]?.url, deploymentsUrl);
		}
	});

	it("reports a fetch error exactly as the command does", async () => {
		const fetcher = makeFetch(() => jsonResponse({ message: "boom" }, 500));
		const suite = createSuite({ storedKey: fakeStoredKey, fetcher });

		const command = await runCommand(suite, "qdiv0:deployments");
		const tool = await runTool(suite, "qdiv0_deployments");

		assert.equal(command.level, "error");
		assert.equal(
			command.text,
			"Could not fetch qdiv0 deployments: qdiv0 deployments request returned HTTP 500: boom",
		);
		assert.equal(tool.text, command.text);
	});

	it("warns with the exact missing-key text and never calls the API", async () => {
		const fetcher = makeFetch(() => jsonResponse(deploymentsFixture));
		const suite = createSuite({ fetcher });

		const command = await runCommand(suite, "qdiv0:deployments");
		const tool = await runTool(suite, "qdiv0_deployments");

		assert.equal(command.level, "warning");
		assert.equal(command.text, missingKeyWarning);
		assert.equal(tool.text, missingKeyWarning);
		assert.equal(fetcher.calls.length, 0, "no key means no API call");
	});

	it("reports HTTP 401 with the exact personal-key text", async () => {
		const fetcher = makeFetch(() => jsonResponse({ message: "invalid access token" }, 401));
		const suite = createSuite({ storedKey: fakeStoredKey, fetcher });

		const command = await runCommand(suite, "qdiv0:deployments");
		const tool = await runTool(suite, "qdiv0_deployments");

		assert.equal(command.level, "error");
		assert.equal(command.text, deploymentsAuthError);
		assert.equal(tool.text, deploymentsAuthError);
		assertNoSecrets(tool.text, [fakeStoredKey, sha256(fakeStoredKey)]);
	});

	it("resolves the key like the command does, preferring QDIV0_USER_API_KEY", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		process.env.QDIV0_API_KEY = fakeEnvKey;
		const fetcher = makeFetch(() => jsonResponse({ instances: [] }));
		const suite = createSuite({ storedKey: fakeStoredKey, fetcher });

		await runTool(suite, "qdiv0_deployments");

		assert.equal(fetcher.calls[0]?.auth, `Bearer ${fakeUserKey}`);
	});
});

describe("qdiv0_gpus tool", () => {
	it("returns exactly the text /qdiv0:gpus notifies for the same filters", async () => {
		const cases = [
			{ args: "", params: {} },
			{ args: "--tier secure", params: { tier: "secure" } },
			{ args: "--limit 1 --tier secure", params: { tier: "secure", limit: 1 } },
			{ args: "--min-vram 96 --limit 2", params: { minVram: 96, limit: 2 } },
		];

		for (const testCase of cases) {
			const fetcher = makeFetch(() => jsonResponse(gpusFixture));
			const commandSuite = createSuite({
				storedKey: fakeStoredKey,
				fetcher,
				gpuCache: createQdiv0GpuCache(),
			});
			const toolSuite = createSuite({
				storedKey: fakeStoredKey,
				fetcher,
				gpuCache: createQdiv0GpuCache(),
			});

			const command = await runCommand(commandSuite, "qdiv0:gpus", testCase.args);
			const tool = await runTool(toolSuite, "qdiv0_gpus", testCase.params);

			assert.equal(tool.text, command.text, testCase.args);
			assert.match(tool.text, /\(cheapest first\) · fresh$/m, testCase.args);
			assert.equal(command.level, "info");
			assert.equal(fetcher.calls.length, 2, "each side downloaded once");
			assert.equal(fetcher.calls[0]?.url, gpusUrl);
		}
	});

	it("reuses the cached catalog within 10 minutes and reports its age", async () => {
		const clock = createClock();
		const fetcher = makeFetch(() => jsonResponse(gpusFixture));
		const suite = createSuite({
			storedKey: fakeStoredKey,
			fetcher,
			gpuCache: createQdiv0GpuCache({ now: clock.now }),
		});

		const first = await runTool(suite, "qdiv0_gpus", { limit: 2 });
		assert.match(first.text, /· fresh$/m);

		clock.advance(30_000);
		const second = await runTool(suite, "qdiv0_gpus", { limit: 2 });

		assert.equal(fetcher.calls.length, 1, "a cached catalog must not be downloaded again");
		assert.equal(
			second.text.split("\n")[0],
			"qdiv0 GPUs: showing 2 of 5 (cheapest first) · cached 0 min ago",
		);
		assert.equal(second.text, first.text.replace("· fresh", "· cached 0 min ago"));

		clock.advance(8 * 60_000 + 30_000);
		const third = await runTool(suite, "qdiv0_gpus", { limit: 2 });

		assert.equal(fetcher.calls.length, 1, "9 minutes later the catalog is still cached");
		assert.equal(
			third.text.split("\n")[0],
			"qdiv0 GPUs: showing 2 of 5 (cheapest first) · cached 9 min ago",
		);

		clock.advance(60_000);
		await runTool(suite, "qdiv0_gpus", { limit: 2 });

		assert.equal(fetcher.calls.length, 2, "a 10-minute-old catalog is downloaded again");
	});

	it("refresh: true downloads the catalog again and replaces the cached copy", async () => {
		const clock = createClock();
		const fetcher = makeFetch(() => jsonResponse(gpusFixture));
		const suite = createSuite({
			storedKey: fakeStoredKey,
			fetcher,
			gpuCache: createQdiv0GpuCache({ now: clock.now }),
		});

		await runTool(suite, "qdiv0_gpus");
		clock.advance(60_000);
		const refreshed = await runTool(suite, "qdiv0_gpus", { refresh: true });
		const cached = await runTool(suite, "qdiv0_gpus");

		assert.equal(fetcher.calls.length, 2, "refresh downloads once and the next call reuses it");
		assert.match(refreshed.text, /\(cheapest first\) · fresh$/m);
		assert.equal(
			cached.text.split("\n")[0],
			"qdiv0 GPUs: showing 5 of 5 (cheapest first) · cached 0 min ago",
		);

		const filtered = await runTool(suite, "qdiv0_gpus", { tier: "secure", limit: 1, refresh: true });

		assert.equal(fetcher.calls.length, 3, "refresh combined with filters still downloads");
		assert.equal(
			filtered.text,
			[
				"qdiv0 GPUs: showing 1 of 3 (cheapest first) · fresh",
				"L40S x2 · 48 GB · 1.5000 €/h · l40s · secure · spot",
			].join("\n"),
		);
	});

	it("shares the process-wide cache with /qdiv0:gpus when no cache is injected", async () => {
		const fetcher = makeFetch(() => jsonResponse(gpusFixture));
		const suite = createSuite({ storedKey: fakeStoredKey, fetcher });

		await runTool(suite, "qdiv0_gpus");
		const command = await runCommand(suite, "qdiv0:gpus");

		assert.equal(fetcher.calls.length, 1, "the command must read the tool's cached catalog");
		assert.equal(
			command.text.split("\n")[0],
			"qdiv0 GPUs: showing 5 of 5 (cheapest first) · cached 0 min ago",
		);
	});

	it("rejects invalid parameters exactly like the command flags and makes no API call", async () => {
		const cases = [
			{ args: "--limit 3.5", params: { limit: 3.5 }, expected: "Invalid value for --limit: 3.5" },
			{
				args: "--min-vram nope",
				params: { minVram: "nope" },
				expected: "Invalid value for --min-vram: nope",
			},
			{
				args: "--limit abc",
				params: { limit: "abc" },
				expected: "Invalid value for --limit: abc",
			},
			{
				args: "--min-vram Infinity",
				params: { minVram: Number.POSITIVE_INFINITY },
				expected: "Invalid value for --min-vram: Infinity",
			},
		];

		for (const testCase of cases) {
			const fetcher = makeFetch(() => jsonResponse(gpusFixture));
			const commandSuite = createSuite({
				storedKey: fakeStoredKey,
				fetcher,
				gpuCache: createQdiv0GpuCache(),
			});
			const toolSuite = createSuite({
				storedKey: fakeStoredKey,
				fetcher,
				gpuCache: createQdiv0GpuCache(),
			});

			const command = await runCommand(commandSuite, "qdiv0:gpus", testCase.args);
			const tool = await runTool(toolSuite, "qdiv0_gpus", testCase.params);

			assert.equal(command.level, "warning");
			assert.equal(command.text, testCase.expected);
			assert.equal(tool.text, testCase.expected);
			assert.equal(fetcher.calls.length, 0, "invalid parameters must never reach the API");
		}
	});

	it("clamps a negative limit like the --limit flag", async () => {
		const fetcher = makeFetch(() => jsonResponse(gpusFixture));
		const suite = createSuite({
			storedKey: fakeStoredKey,
			fetcher,
			gpuCache: createQdiv0GpuCache(),
		});

		const tool = await runTool(suite, "qdiv0_gpus", { limit: -4 });

		assert.equal(
			tool.text.split("\n")[0],
			"qdiv0 GPUs: showing 1 of 5 (cheapest first) · fresh",
		);
		assert.equal(fetcher.calls.length, 1);
	});

	it("reports HTTP 401 with the exact personal-key text and caches nothing", async () => {
		const fetcher = makeFetch(() => jsonResponse({ message: "invalid access token" }, 401));
		const suite = createSuite({
			storedKey: fakeStoredKey,
			fetcher,
			gpuCache: createQdiv0GpuCache(),
		});

		const command = await runCommand(suite, "qdiv0:gpus");
		const tool = await runTool(suite, "qdiv0_gpus");
		const again = await runTool(suite, "qdiv0_gpus");

		assert.equal(command.level, "error");
		assert.equal(command.text, gpusAuthError);
		assert.equal(tool.text, gpusAuthError);
		assert.equal(again.text, gpusAuthError);
		assert.equal(fetcher.calls.length, 3, "a failed download is never reused");
	});

	it("warns with the exact missing-key text and never calls the API", async () => {
		const fetcher = makeFetch(() => jsonResponse(gpusFixture));
		const suite = createSuite({ fetcher, gpuCache: createQdiv0GpuCache() });

		const command = await runCommand(suite, "qdiv0:gpus");
		const tool = await runTool(suite, "qdiv0_gpus");

		assert.equal(command.level, "warning");
		assert.equal(command.text, missingKeyWarning);
		assert.equal(tool.text, missingKeyWarning);
		assert.equal(fetcher.calls.length, 0);
	});

	it("reports a fetch error exactly as the command does", async () => {
		const fetcher = makeFetch(() => jsonResponse({ message: "catalog exploded" }, 500));
		const suite = createSuite({
			storedKey: fakeStoredKey,
			fetcher,
			gpuCache: createQdiv0GpuCache(),
		});

		const command = await runCommand(suite, "qdiv0:gpus");
		const tool = await runTool(suite, "qdiv0_gpus");

		assert.equal(
			command.text,
			"Could not fetch qdiv0 GPUs: qdiv0 GPUs request returned HTTP 500: catalog exploded",
		);
		assert.equal(tool.text, command.text);
	});
});

describe("qdiv0 agent tools secrets", () => {
	it("never exposes the API key or its hash in any tool result or thrown error", async () => {
		const outcomes: string[] = [];

		async function record(
			run: () => Promise<{ text: string; result: ToolResult }>,
		): Promise<void> {
			try {
				const outcome = await run();
				// Everything the tool hands back, not just the text the model reads.
				outcomes.push(
					JSON.stringify({ content: outcome.result.content, details: outcome.result.details }),
				);
			} catch (error) {
				outcomes.push(`threw: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		const success = makeFetch(() => jsonResponse(gpusFixture));
		const successSuite = createSuite({
			storedKey: fakeStoredKey,
			fetcher: success,
			gpuCache: createQdiv0GpuCache(),
		});
		await record(() => runTool(successSuite, "qdiv0_gpus"));
		await record(() => runTool(successSuite, "qdiv0_gpus"));
		await record(() => runTool(successSuite, "qdiv0_gpus", { refresh: true }));
		await record(() => runTool(successSuite, "qdiv0_gpus", { limit: 3.5 }));

		const deployments = makeFetch(() => jsonResponse(deploymentsFixture));
		const deploymentsSuite = createSuite({ storedKey: fakeStoredKey, fetcher: deployments });
		await record(() => runTool(deploymentsSuite, "qdiv0_deployments"));

		process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
		const envSuite = createSuite({ fetcher: deployments });
		await record(() => runTool(envSuite, "qdiv0_deployments"));

		const unauthorized = makeFetch(() =>
			jsonResponse({ message: "invalid access token" }, 401),
		);
		await record(() =>
			runTool(
				createSuite({
					storedKey: fakeUserKey,
					fetcher: unauthorized,
					gpuCache: createQdiv0GpuCache(),
				}),
				"qdiv0_gpus",
			),
		);
		await record(() =>
			runTool(createSuite({ storedKey: fakeUserKey, fetcher: unauthorized }), "qdiv0_deployments"),
		);

		const noKey = makeFetch(() => jsonResponse(deploymentsFixture));
		const noKeySuite = createSuite({ fetcher: noKey });
		await record(() => runTool(noKeySuite, "qdiv0_deployments"));
		await record(() => runTool(noKeySuite, "qdiv0_gpus"));

		assert.equal(outcomes.length, 10);
		assertNoSecrets(outcomes.join("\n"), [
			fakeStoredKey,
			fakeUserKey,
			fakeEnvKey,
			sha256(fakeStoredKey),
			sha256(fakeUserKey),
			sha256(fakeEnvKey),
		]);
	});
});
