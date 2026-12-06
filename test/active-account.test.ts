import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import { qdiv0ActiveAccount } from "../src/accounts.ts";
import { resetQdiv0GpuCache } from "../src/gpu-cache.ts";
import type { Qdiv0Provider } from "../src/provider.ts";

// Point Pi's agent directory at an empty temp dir so no real credential can be read.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-agent-dir-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

beforeEach(() => {
	qdiv0ActiveAccount.set(undefined);
	resetQdiv0GpuCache();
});
afterEach(() => {
	qdiv0ActiveAccount.set(undefined);
});

const fakeKey = "uk_dummy_do_not_leak_active_account_111";

async function load() {
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const headers: Array<{ url: string; account: string | null }> = [];
	const pi: any = {
		registerProvider() {},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
	};
	const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
		const h = new Headers(init?.headers);
		headers.push({ url: String(input), account: h.get("X-Account-Id") });
		const url = String(input);
		const body = url.includes("/gpus") ? { gpus: [] } : { instances: [] };
		return new Response(JSON.stringify(body), { status: 200 });
	}) as typeof fetch;
	await qdiv0Extension(pi, { createProvider: async () => ({}) as Qdiv0Provider, fetchImpl });
	const ctx = {
		hasUI: false,
		ui: { notify() {}, confirm: async () => true },
		modelRegistry: { getApiKeyForProvider: async () => fakeKey },
	};
	return { commands, tools, headers, ctx };
}

describe("active account reaches deployments and gpus", () => {
	it("sends X-Account-Id from the command and tool when an account is active", async () => {
		const { commands, tools, headers, ctx } = await load();
		qdiv0ActiveAccount.set("acc_42");
		await commands.get("qdiv0:deployments").handler("", ctx);
		await tools.get("qdiv0_deployments").execute("1", {}, undefined, undefined, ctx);
		await commands.get("qdiv0:gpus").handler("", ctx);
		await tools.get("qdiv0_gpus").execute("1", {}, undefined, undefined, ctx);
		assert.equal(headers.length, 3); // the second gpus call is served from the catalog cache
		for (const h of headers) assert.equal(h.account, "acc_42", h.url);
	});

	it("omits X-Account-Id when no account is active", async () => {
		const { commands, tools, headers, ctx } = await load();
		await commands.get("qdiv0:deployments").handler("", ctx);
		await tools.get("qdiv0_deployments").execute("1", {}, undefined, undefined, ctx);
		await commands.get("qdiv0:gpus").handler("", ctx);
		await tools.get("qdiv0_gpus").execute("1", {}, undefined, undefined, ctx);
		assert.equal(headers.length, 3); // the second gpus call is served from the catalog cache
		for (const h of headers) assert.equal(h.account, null, h.url);
	});
});
