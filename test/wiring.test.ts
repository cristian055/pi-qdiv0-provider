import { describe, it } from "node:test";
import assert from "node:assert/strict";
import qdiv0Extension from "../src/index.ts";
import type { Qdiv0Provider } from "../src/provider.ts";

const commands = [
	"credits", "deployments", "gpus", "me", "accounts", "account-use", "models", "serving", "serving-create",
	"balance", "pricing", "deployment", "usage", "create", "start", "stop", "delete", "update", "preview",
	"scale", "keys", "key-create", "key-revoke", "wait",
];
const tools = [
	"qdiv0_deployments", "qdiv0_gpus", "qdiv0_me", "qdiv0_accounts", "qdiv0_models", "qdiv0_serving",
	"qdiv0_serving_create", "qdiv0_balance", "qdiv0_pricing", "qdiv0_deployment", "qdiv0_usage", "qdiv0_create",
	"qdiv0_start", "qdiv0_stop", "qdiv0_delete", "qdiv0_update", "qdiv0_preview", "qdiv0_scale", "qdiv0_keys",
	"qdiv0_key_create", "qdiv0_key_revoke", "qdiv0_wait",
];
const writeTools = [
	"qdiv0_create", "qdiv0_start", "qdiv0_stop", "qdiv0_delete", "qdiv0_update", "qdiv0_scale",
	"qdiv0_serving_create", "qdiv0_key_create", "qdiv0_key_revoke",
];

async function load() {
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
	const fetchImpl = (async (input: unknown, init?: { method?: string }) => {
		calls.push(`${init?.method ?? "GET"} ${String(input)}`);
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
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
			const params = { id: "inst_1", confirmed: true, name: "n", instance_id: "i", replicas: 1, hf_repo_id: "a/b", repo: "a/b" };
			const out = await tool.execute("1", params, undefined, undefined, ctx);
			assert.doesNotMatch(out.content[0].text, /uk_dummy/, name);
		}
		assert.deepEqual(calls.filter((c) => !c.startsWith("GET ")), []);
	});
});
