import { after, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import type { Qdiv0Provider } from "../src/provider.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const commands = [
	"credits", "spend", "budget", "stats", "deployments", "gpus", "me", "accounts", "account-use", "models", "serving", "serving-create",
	"balance", "auto-reset", "pricing", "deployment", "usage", "create", "start", "stop", "delete", "update", "preview",
	"scale", "keys", "key-create", "key-revoke", "wait", "model-filter", "video", "image", "image-edit", "speech", "transcribe", "diagnostics",
];
const tools = [
	"qdiv0_deployments", "qdiv0_gpus", "qdiv0_spend", "qdiv0_budget", "qdiv0_stats", "qdiv0_me", "qdiv0_accounts", "qdiv0_models", "qdiv0_serving",
	"qdiv0_serving_create", "qdiv0_balance", "qdiv0_pricing", "qdiv0_deployment", "qdiv0_usage", "qdiv0_create",
	"qdiv0_start", "qdiv0_stop", "qdiv0_delete", "qdiv0_update", "qdiv0_preview", "qdiv0_scale", "qdiv0_keys",
	"qdiv0_key_create", "qdiv0_key_revoke", "qdiv0_wait", "qdiv0_use_reset", "qdiv0_video", "qdiv0_image", "qdiv0_image_edit", "qdiv0_speech", "qdiv0_transcribe",
];
const writeTools = [
	"qdiv0_create", "qdiv0_start", "qdiv0_stop", "qdiv0_delete", "qdiv0_update", "qdiv0_scale",
	"qdiv0_serving_create", "qdiv0_key_create", "qdiv0_key_revoke", "qdiv0_use_reset",
];

// The extension registers with Pi's default credential reader, which has no injection point, so
// point Pi's agent directory at an empty temp dir; nothing here can read the machine's real auth.json.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-agent-dir-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const toolParams: Record<string, Record<string, unknown>> = {
	qdiv0_create: { huggingface_repo_id: "a/b", gpu: "a100", serverless: true, confirmed: true },
	qdiv0_start: { id: "inst_1", confirmed: true },
	qdiv0_stop: { id: "inst_1", confirmed: true },
	qdiv0_delete: { id: "inst_1", confirmed: true },
	qdiv0_update: { id: "inst_1", serverless: true, confirmed: true },
	qdiv0_scale: { id: "inst_1", replicas: 1, confirmed: true },
	qdiv0_serving_create: { name: "n", instance_id: "inst_1", confirmed: true },
	qdiv0_key_create: { confirmed: true },
	qdiv0_key_revoke: { id: "key_1", confirmed: true },
	qdiv0_use_reset: { confirmed: true },
};

async function load(customFetchImpl?: typeof fetch) {
	const registeredCommands: string[] = [];
	const registeredTools = new Map<string, any>();
	const pi: any = {
		registerProvider() {},
		registerCommand(name: string) {
			registeredCommands.push(name);
		},
		registerTool(tool: any) {
			registeredTools.set(tool.name, tool);
		},
	};
	const calls: string[] = [];
	const fetchImpl =
		customFetchImpl ??
		((async (input: unknown, init?: { method?: string }) => {
			calls.push(`${init?.method ?? "GET"} ${String(input)}`);
			const body = String(input).includes("/instances/") ? { replica_set_id: "rs_1" } : {};
			return new Response(JSON.stringify(body), { status: 200 });
		}) as typeof fetch);
	await qdiv0Extension(pi, { createProvider: async () => ({}) as Qdiv0Provider, fetchImpl });
	return { registeredCommands, registeredTools, calls };
}

describe("extension wiring", () => {
	it("registers every command and tool exactly once", async () => {
		const { registeredCommands, registeredTools } = await load();
		for (const c of commands) assert.ok(registeredCommands.includes(`qdiv0:${c}`), c);
		assert.equal(new Set(registeredCommands).size, registeredCommands.length);
		for (const t of tools) assert.ok(registeredTools.has(t), t);
	});

	it("write tools refuse without an interactive UI even when confirmed", async () => {
		const { registeredTools, calls } = await load();
		const ctx = {
			hasUI: false,
			ui: { confirm: async () => true },
			modelRegistry: { getApiKeyForProvider: async () => "uk_dummy_do_not_leak_wiring_111" },
		};
		for (const name of writeTools) {
			const tool = registeredTools.get(name);
			assert.ok(tool.parameters.properties.confirmed, `${name} has confirmed`);
			const out = await tool.execute("1", toolParams[name], undefined, undefined, ctx);
			const text = out.content[0].text;
			assert.match(text, /needs an interactive Pi session to confirm; nothing was changed\./, name);
			assert.doesNotMatch(text, /uk_dummy/, name);
		}
		assert.deepEqual(calls.filter((c) => !c.startsWith("GET ")), []);
	});

	it("wires qdiv0_read_document with QDIV0_DOCUMENT_TIMEOUT_MS from the environment", async () => {
		const savedTimeout = process.env.QDIV0_DOCUMENT_TIMEOUT_MS;
		const sampleDoc = join(emptyAgentDir, "wired.csv");
		writeFileSync(sampleDoc, "a,b\n1,2\n");
		process.env.QDIV0_DOCUMENT_TIMEOUT_MS = "1000";
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			let resolveCalled: (() => void) | undefined;
			const called = new Promise<void>((resolve) => {
				resolveCalled = resolve;
			});
			const hangingFetch = ((_input: unknown, init?: { signal?: AbortSignal }) =>
				new Promise<Response>((_resolve, reject) => {
					resolveCalled?.();
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				})) as typeof fetch;

			const { registeredTools } = await load(hangingFetch);
			const tool = registeredTools.get("qdiv0_read_document");
			assert.ok(tool, "qdiv0_read_document must be registered");
			assert.equal(tool.parameters.properties.timeoutMs?.minimum, 1000);
			assert.equal(tool.parameters.properties.timeoutMs?.maximum, 1800000);

			let settled = false;
			const pending = tool
				.execute(
					"wiring_doc_timeout",
					{ paths: [sampleDoc] },
					undefined,
					undefined,
					{
						cwd: emptyAgentDir,
						modelRegistry: { getApiKeyForProvider: async () => "tk_dummy_wiring_doc_111" },
					},
				)
				.finally(() => {
					settled = true;
				});

			await called;
			await new Promise<void>((resolve) => setImmediate(resolve));
			mock.timers.tick(999);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(settled, false, "must stay pending at 999 ms");

			mock.timers.tick(1);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(settled, true, "must time out at 1000 ms");

			const out = await pending;
			assert.match(out.content[0].text, /^qdiv0 document request timed out after 1s with 1 file sent,/);
		} finally {
			mock.timers.reset();
			if (savedTimeout === undefined) delete process.env.QDIV0_DOCUMENT_TIMEOUT_MS;
			else process.env.QDIV0_DOCUMENT_TIMEOUT_MS = savedTimeout;
		}
	});
});

describe("tool error signalling", () => {
	it("marks every tool failure with isError", async () => {
		const savedAccount = process.env[QDIV0_API_KEY_ENV];
		const savedUser = process.env[QDIV0_USER_API_KEY_ENV];
		delete process.env[QDIV0_API_KEY_ENV];
		delete process.env[QDIV0_USER_API_KEY_ENV];
		try {
			const { registeredTools } = await load();
			const noKeyCtx = {
				hasUI: false,
				ui: { confirm: async () => true },
				modelRegistry: {
					getApiKeyForProvider: async () => undefined,
					getProviderAuth: async () => undefined,
				},
			};
			const withKeyCtx = {
				hasUI: false,
				ui: { confirm: async () => true },
				modelRegistry: {
					getApiKeyForProvider: async () => "uk_dummy_do_not_leak_wiring_111",
					getProviderAuth: async () => undefined,
				},
			};
			const failing: Array<[string, Record<string, unknown>, unknown]> = [
				["qdiv0_deployments", {}, noKeyCtx],
				["qdiv0_gpus", { limit: "abc" }, withKeyCtx],
				["qdiv0_read_document", {}, withKeyCtx],
				["qdiv0_web_search", {}, withKeyCtx],
				["qdiv0_budget", { limit: 1, off: true }, withKeyCtx],
				["qdiv0_stats", { query: "model /etc/passwd" }, withKeyCtx],
				["qdiv0_me", {}, noKeyCtx],
				["qdiv0_accounts", {}, noKeyCtx],
				["qdiv0_models", { public: true, catalog: true }, noKeyCtx],
				["qdiv0_serving", {}, noKeyCtx],
				["qdiv0_serving_create", { name: "n", instance_id: "inst_1" }, withKeyCtx],
				["qdiv0_balance", {}, noKeyCtx],
				["qdiv0_pricing", { kind: "bogus" }, withKeyCtx],
				["qdiv0_deployment", { id: "" }, withKeyCtx],
				["qdiv0_usage", { id: "" }, withKeyCtx],
				["qdiv0_create", {}, withKeyCtx],
				["qdiv0_start", {}, withKeyCtx],
				["qdiv0_stop", {}, withKeyCtx],
				["qdiv0_delete", {}, withKeyCtx],
				["qdiv0_update", { id: "" }, withKeyCtx],
				["qdiv0_preview", { id: "" }, withKeyCtx],
				["qdiv0_scale", { id: "inst_1", replicas: 99 }, withKeyCtx],
				["qdiv0_keys", {}, noKeyCtx],
				["qdiv0_key_create", {}, withKeyCtx],
				["qdiv0_key_revoke", {}, withKeyCtx],
				["qdiv0_wait", { id: "" }, withKeyCtx],
				["qdiv0_use_reset", {}, withKeyCtx],
				["qdiv0_video", {}, withKeyCtx],
				["qdiv0_image", {}, withKeyCtx],
				["qdiv0_image_edit", {}, withKeyCtx],
				["qdiv0_speech", {}, withKeyCtx],
				["qdiv0_transcribe", {}, withKeyCtx],
			];
			const expected = [...tools, "qdiv0_read_document", "qdiv0_web_search"].filter((name) => name !== "qdiv0_spend");
			assert.deepEqual(
				failing.map(([name]) => name).sort(),
				expected.sort(),
				"every tool except qdiv0_spend (which has no failure path) is listed",
			);
			for (const [name, params, ctx] of failing) {
				const tool = registeredTools.get(name);
				assert.ok(tool, `${name} registered`);
				const out = await tool.execute("fail_1", params, undefined, undefined, ctx);
				assert.equal(out.isError, true, `${name} must set isError: true (got ${JSON.stringify(out.content?.[0]?.text)})`);
			}
		} finally {
			if (savedAccount === undefined) delete process.env[QDIV0_API_KEY_ENV];
			else process.env[QDIV0_API_KEY_ENV] = savedAccount;
			if (savedUser === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
			else process.env[QDIV0_USER_API_KEY_ENV] = savedUser;
		}
	});

	it("marks a declined confirmation with isError and changes nothing", async () => {
		const { registeredTools, calls } = await load();
		const ctx = {
			hasUI: true,
			ui: { confirm: async () => false },
			modelRegistry: {
				getApiKeyForProvider: async () => "uk_dummy_do_not_leak_wiring_111",
				getProviderAuth: async () => undefined,
			},
		};
		const out = await registeredTools.get("qdiv0_delete").execute(
			"declined_1",
			{ id: "inst_1", confirmed: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(out.isError, true);
		assert.doesNotMatch(out.content[0].text, /Deleted deployment/);
		assert.deepEqual(calls.filter((c) => !c.startsWith("GET ")), []);
	});

	it("marks HTTP and network failures with isError", async () => {
		const ctx = {
			hasUI: false,
			ui: { confirm: async () => true },
			modelRegistry: {
				getApiKeyForProvider: async () => "uk_dummy_do_not_leak_wiring_111",
				getProviderAuth: async () => undefined,
			},
		};
		const httpError = await load((async () => new Response("boom", { status: 500 })) as typeof fetch);
		const httpOut = await httpError.registeredTools.get("qdiv0_deployments").execute("http_1", {}, undefined, undefined, ctx);
		assert.equal(httpOut.isError, true, "HTTP 500 must set isError");

		const network = await load((async () => {
			throw new Error("network down");
		}) as typeof fetch);
		const netOut = await network.registeredTools.get("qdiv0_deployments").execute("net_1", {}, undefined, undefined, ctx);
		assert.equal(netOut.isError, true, "network error must set isError");
	});

	it("does not set isError on a successful local report", async () => {
		const { registeredTools } = await load();
		const spend = await registeredTools.get("qdiv0_spend").execute("ok_1", {}, undefined, undefined, {
			modelRegistry: {},
		});
		assert.notEqual(spend.isError, true);
		const budget = await registeredTools.get("qdiv0_budget").execute("ok_2", {}, undefined, undefined, {
			modelRegistry: {},
		});
		assert.notEqual(budget.isError, true);
	});
});
