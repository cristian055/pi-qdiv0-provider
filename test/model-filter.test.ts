import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import {
	MODEL_FILTER_FILE,
	applyModelFilter,
	matchesModelPattern,
	parseModelFilterConfig,
	readModelFilterConfig,
	registerModelFilterCommands,
} from "../src/model-filter.ts";
import { QDIV0_API_KEY_ENV, createQdiv0Provider, getSnapshotModels } from "../src/provider.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalApiKey = process.env[QDIV0_API_KEY_ENV];
let agentDir = "";
const tempDirs: string[] = [];

function configPath(): string {
	return join(agentDir, MODEL_FILTER_FILE);
}

function writeConfig(value: unknown): void {
	writeFileSync(configPath(), typeof value === "string" ? value : JSON.stringify(value));
}

function readConfigFile(): string {
	return readFileSync(configPath(), "utf-8");
}

const fakeApi = { stream: () => ({}) as never, streamSimple: () => ({}) as never };

const liveFixture = {
	data: [
		{ id: "unlimited:qwen/qwen-3.8-27b", context_length: 131072, capabilities: ["completion"] },
		{ id: "subscription:deepseek/deepseek-v4.1-flash", context_length: 131072, capabilities: ["completion"] },
		{ id: "subscription:moonshot/kimi-k3", context_length: 131072, capabilities: ["completion"] },
	],
};

function liveFetch(): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.endsWith("/models")) {
			return new Response(JSON.stringify(liveFixture), { status: 200 });
		}
		return new Response("Not Found", { status: 404 });
	}) as typeof fetch;
}

async function refresh(provider: Awaited<ReturnType<typeof createQdiv0Provider>>): Promise<void> {
	await provider.refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		credential: { type: "api_key", key: "tk_test_model_filter" },
		publish: async (publication) => {
			publication.update?.();
			return true;
		},
	});
}

type Notice = { message: string; type?: string };

function loadCommand(): { run(args: string): Promise<Notice[]> } {
	let handler: ((args: string, ctx: never) => Promise<void>) | undefined;
	registerModelFilterCommands({
		registerCommand(name, options) {
			assert.equal(name, "qdiv0:model-filter");
			assert.ok(options.description.length > 0);
			handler = options.handler as never;
		},
	});
	return {
		async run(args: string): Promise<Notice[]> {
			const notices: Notice[] = [];
			if (!handler) throw new Error("qdiv0:model-filter was not registered");
			await handler(args, {
				ui: { notify: (message: string, type?: string) => notices.push({ message, type }) },
			} as never);
			return notices;
		},
	};
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "qdiv0-model-filter-"));
	tempDirs.push(agentDir);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env[QDIV0_API_KEY_ENV];
});

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	if (originalApiKey === undefined) delete process.env[QDIV0_API_KEY_ENV];
	else process.env[QDIV0_API_KEY_ENV] = originalApiKey;
});

describe("model filter config", () => {
	it("treats a missing file as no filter", () => {
		const result = readModelFilterConfig();
		assert.equal(result.path, configPath());
		assert.equal(result.status, "missing");
		assert.deepEqual(result.config, { visibleModels: [], hiddenModels: [] });
	});

	it("treats malformed JSON as no filter and reports it as invalid", () => {
		writeConfig("{ not json");
		const result = readModelFilterConfig();
		assert.equal(result.status, "invalid");
		assert.deepEqual(result.config, { visibleModels: [], hiddenModels: [] });
	});

	it("treats a non-object document as invalid", () => {
		writeConfig("[1, 2]");
		assert.equal(readModelFilterConfig().status, "invalid");
	});

	it("ignores non-array lists, non-string and empty entries, and unknown keys", () => {
		assert.deepEqual(parseModelFilterConfig({ visibleModels: "kimi*", hiddenModels: 3, extra: true }), {
			visibleModels: [],
			hiddenModels: [],
		});
		assert.deepEqual(
			parseModelFilterConfig({ visibleModels: ["kimi*", 1, null, "", "  "], hiddenModels: [{}, "*glm*"] }),
			{ visibleModels: ["kimi*"], hiddenModels: ["*glm*"] },
		);
		assert.deepEqual(parseModelFilterConfig(null), { visibleModels: [], hiddenModels: [] });
	});

	it("reads a valid file", () => {
		writeConfig({ visibleModels: ["*qwen*"], hiddenModels: ["*flash*"] });
		const result = readModelFilterConfig();
		assert.equal(result.status, "ok");
		assert.deepEqual(result.config, { visibleModels: ["*qwen*"], hiddenModels: ["*flash*"] });
	});
});

describe("model filter matching", () => {
	it("matches an exact id case-insensitively", () => {
		assert.ok(matchesModelPattern("unlimited:fusion", "unlimited:fusion"));
		assert.ok(matchesModelPattern("unlimited:fusion", "UNLIMITED:Fusion"));
		assert.ok(!matchesModelPattern("unlimited:fusion-2", "unlimited:fusion"));
		assert.ok(!matchesModelPattern("unlimited:fusion", "fusion"));
	});

	it("matches * wildcards anywhere", () => {
		assert.ok(matchesModelPattern("kimi-k3", "kimi*"));
		assert.ok(!matchesModelPattern("subscription:moonshot/kimi-k3", "kimi*"));
		assert.ok(matchesModelPattern("subscription:zai/GLM-5", "*glm*"));
		assert.ok(matchesModelPattern("subscription:deepseek/deepseek-v4.1-flash", "*deepseek*flash*"));
		assert.ok(!matchesModelPattern("subscription:deepseek/deepseek-v4.1-pro", "*deepseek*flash*"));
	});

	it("treats regular-expression characters literally", () => {
		assert.ok(matchesModelPattern("unlimited:qwen/qwen3.6-35b", "*qwen3.6*"));
		assert.ok(!matchesModelPattern("unlimited:qwen/qwen3x6-35b", "*qwen3.6*"));
	});
});

describe("model filter precedence", () => {
	const models = [{ id: "a:kimi" }, { id: "a:glm" }, { id: "b:kimi-flash" }];

	it("lists everything without filters", () => {
		assert.deepEqual(applyModelFilter(models, { visibleModels: [], hiddenModels: [] }), models);
	});

	it("hides matching models", () => {
		assert.deepEqual(
			applyModelFilter(models, { visibleModels: [], hiddenModels: ["*glm*"] }).map((m) => m.id),
			["a:kimi", "b:kimi-flash"],
		);
	});

	it("lists only visible models, and hidden always wins", () => {
		assert.deepEqual(
			applyModelFilter(models, { visibleModels: ["*kimi*"], hiddenModels: [] }).map((m) => m.id),
			["a:kimi", "b:kimi-flash"],
		);
		assert.deepEqual(
			applyModelFilter(models, { visibleModels: ["*kimi*"], hiddenModels: ["*flash*"] }).map((m) => m.id),
			["a:kimi"],
		);
	});
});

describe("model filter in the provider", () => {
	it("filters snapshot models and the provider's initial models", async () => {
		const all = getSnapshotModels();
		assert.ok(all.some((m) => m.id === "unlimited:fusion"));
		writeConfig({ hiddenModels: ["UNLIMITED:FUSION"] });
		const filtered = getSnapshotModels();
		assert.equal(filtered.length, all.length - 1);
		assert.ok(!filtered.some((m) => m.id === "unlimited:fusion"));

		const provider = await createQdiv0Provider({ resolveApi: async () => fakeApi });
		assert.ok(!provider.getModels().some((m) => m.id === "unlimited:fusion"));
	});

	it("lists only visible snapshot models", () => {
		writeConfig({ visibleModels: ["unlimited:*"] });
		const filtered = getSnapshotModels();
		assert.ok(filtered.length > 0);
		assert.ok(filtered.every((m) => m.id.startsWith("unlimited:")));
	});

	it("ignores invalid JSON and lists every snapshot model", () => {
		const all = getSnapshotModels();
		writeConfig("{ broken");
		assert.equal(getSnapshotModels().length, all.length);
	});

	it("filters refreshModels results and follows a later config change", async () => {
		const provider = await createQdiv0Provider({ resolveApi: async () => fakeApi, fetchImpl: liveFetch() });
		writeConfig({ hiddenModels: ["*deepseek*"] });
		await refresh(provider);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["unlimited:qwen/qwen-3.8-27b", "subscription:moonshot/kimi-k3"],
		);

		writeConfig({ visibleModels: ["*kimi*", "*deepseek*"], hiddenModels: ["*kimi*"] });
		await refresh(provider);
		assert.deepEqual(provider.getModels().map((m) => m.id), ["subscription:deepseek/deepseek-v4.1-flash"]);
	});

	it("filters the legacy fallback registration", async () => {
		writeConfig({ hiddenModels: ["unlimited:fusion"] });
		const registered: unknown[][] = [];
		const originalWarn = console.warn;
		console.warn = () => {};
		try {
			await qdiv0Extension({ registerProvider: (...args: unknown[]) => registered.push(args) } as never, {
				createProvider: async () => {
					throw new Error("pi-ai not available");
				},
			});
		} finally {
			console.warn = originalWarn;
		}
		const [, config] = registered[0] as [string, { models: { id: string }[] }];
		assert.ok(config.models.length > 0);
		assert.ok(!config.models.some((m) => m.id === "unlimited:fusion"));
	});
});

describe("/qdiv0:model-filter", () => {
	it("shows the path and that every model is listed when no file exists", async () => {
		const [notice] = await loadCommand().run("");
		assert.equal(notice?.type, "info");
		assert.match(notice!.message, new RegExp(configPath().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(notice!.message, /visibleModels: \(none\)/);
		assert.match(notice!.message, /hiddenModels: \(none\)/);
		assert.match(notice!.message, /all qdiv0 models are listed/);
		assert.ok(!existsSync(configPath()));
	});

	it("warns about invalid JSON", async () => {
		writeConfig("{ nope");
		const [notice] = await loadCommand().run("");
		assert.equal(notice?.type, "warning");
		assert.match(notice!.message, /not valid JSON/);
	});

	it("hides, shows, restricts and clears with a persistence round-trip", async () => {
		const command = loadCommand();

		await command.run("hide kimi* *glm* kimi*");
		assert.equal(readConfigFile(), `${JSON.stringify({ visibleModels: [], hiddenModels: ["kimi*", "*glm*"] }, null, 2)}\n`);

		await command.run("hide *flash* *glm*");
		assert.deepEqual(JSON.parse(readConfigFile()).hiddenModels, ["kimi*", "*glm*", "*flash*"]);

		await command.run("show *glm*");
		assert.deepEqual(JSON.parse(readConfigFile()).hiddenModels, ["kimi*", "*flash*"]);

		await command.run("only *qwen* unlimited:fusion");
		assert.deepEqual(JSON.parse(readConfigFile()).visibleModels, ["*qwen*", "unlimited:fusion"]);

		const [status] = await command.run("");
		assert.match(status!.message, /visibleModels: \*qwen\*, unlimited:fusion/);
		assert.match(status!.message, /hiddenModels: kimi\*, \*flash\*/);
		assert.match(status!.message, /4 filters active/);

		await command.run("all");
		assert.deepEqual(JSON.parse(readConfigFile()), { visibleModels: [], hiddenModels: [] });
		const [cleared] = await command.run("");
		assert.match(cleared!.message, /all qdiv0 models are listed/);

		await command.run("hide x");
		await command.run("clear");
		assert.deepEqual(JSON.parse(readConfigFile()), { visibleModels: [], hiddenModels: [] });
	});

	it("reports when show matches no hidden pattern and writes nothing", async () => {
		writeConfig({ hiddenModels: ["kimi*"] });
		const before = readConfigFile();
		const [notice] = await loadCommand().run("show *glm*");
		assert.match(notice!.message, /No hidden pattern matched/);
		assert.equal(readConfigFile(), before);
	});

	it("creates the agent directory when it is missing", async () => {
		const nested = join(agentDir, "nested", "agent");
		process.env.PI_CODING_AGENT_DIR = nested;
		await loadCommand().run("hide kimi*");
		assert.deepEqual(JSON.parse(readFileSync(join(nested, MODEL_FILTER_FILE), "utf-8")).hiddenModels, ["kimi*"]);
	});

	for (const args of ["bogus", "hide", "show", "only", "hide   "]) {
		it(`rejects "${args}" with a usage error and writes nothing`, async () => {
			const [notice] = await loadCommand().run(args);
			assert.equal(notice?.type, "warning");
			assert.match(notice!.message, /Usage: \/qdiv0:model-filter/);
			assert.ok(!existsSync(configPath()));
		});
	}

	it("does not overwrite an invalid config file", async () => {
		mkdirSync(agentDir, { recursive: true });
		writeConfig("{ nope");
		const [notice] = await loadCommand().run("hide kimi*");
		assert.equal(notice?.type, "warning");
		assert.equal(readConfigFile(), "{ nope");
	});
});
