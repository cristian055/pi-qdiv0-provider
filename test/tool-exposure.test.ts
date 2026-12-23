import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import qdiv0Extension from "../src/index.ts";
import type { Qdiv0Provider } from "../src/provider.ts";

const allToolNames = [
	"qdiv0_deployments",
	"qdiv0_gpus",
	"qdiv0_read_document",
	"qdiv0_me",
	"qdiv0_accounts",
	"qdiv0_models",
	"qdiv0_serving",
	"qdiv0_serving_create",
	"qdiv0_balance",
	"qdiv0_use_reset",
	"qdiv0_pricing",
	"qdiv0_deployment",
	"qdiv0_usage",
	"qdiv0_create",
	"qdiv0_start",
	"qdiv0_stop",
	"qdiv0_delete",
	"qdiv0_update",
	"qdiv0_preview",
	"qdiv0_scale",
	"qdiv0_keys",
	"qdiv0_key_create",
	"qdiv0_key_revoke",
	"qdiv0_wait",
	"qdiv0_video",
	"qdiv0_image",
	"qdiv0_image_edit",
	"qdiv0_speech",
	"qdiv0_transcribe",
	"qdiv0_web_search",
	"qdiv0_spend",
	"qdiv0_budget",
	"qdiv0_stats",
];

const dailyToolNames = ["qdiv0_read_document", "qdiv0_web_search"];
const deferredToolNames = allToolNames.filter((name) => !dailyToolNames.includes(name));

// The extension registers with Pi's default credential reader, which has no injection point, so
// point Pi's agent directory at an empty temp dir; nothing here can read the machine's real auth.json.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-agent-dir-exposure-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const stubFetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;

interface FakeTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	promptSnippet?: string;
	promptGuidelines?: string[];
	exposure?: string;
	defaultActive?: boolean;
	reachesTools?: unknown;
	namespace?: { name: string; description?: string; instructions?: string };
	execute?: (...args: any[]) => Promise<any>;
}

/**
 * A small model of Pi 1.10's documented tool-exposure contract: registering a `direct` or
 * `model-only` tool without `defaultActive: false` activates it, another exposure does not,
 * `setActiveTools` keeps registered tools the caller names and ignores unknown and hidden ones,
 * and re-registering a name replaces its definition.
 */
class FakePi {
	tools = new Map<string, FakeTool>();
	commands = new Map<string, unknown>();
	handlers = new Map<string, Array<(...args: any[]) => unknown>>();
	active: string[];
	setActiveCalls: string[][] = [];
	setActiveError: Error | undefined;
	setActiveNoop = false;

	constructor() {
		this.active = ["read", "bash", "edit", "write"];
		for (const name of this.active) {
			this.tools.set(name, { name, description: name, parameters: { type: "object", properties: {} } });
		}
	}

	registerProvider() {}

	registerCommand(name: string) {
		this.commands.set(name, {});
	}

	registerTool(tool: FakeTool) {
		this.tools.set(tool.name, tool);
		if (this.activatesOnRegistration(tool) && !this.active.includes(tool.name)) {
			this.active = [...this.active, tool.name];
		}
	}

	activatesOnRegistration(tool: FakeTool): boolean {
		const exposure = tool.exposure ?? "direct";
		return (exposure === "direct" || exposure === "model-only") && tool.defaultActive !== false;
	}

	on(event: string, handler: (...args: any[]) => unknown) {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
	}

	getActiveTools(): string[] {
		return [...this.active];
	}

	getAllTools(): FakeTool[] {
		return [...this.tools.values()].map((tool) => ({ ...tool }));
	}

	setActiveTools(names: string[]) {
		this.setActiveCalls.push([...names]);
		if (this.setActiveError) throw this.setActiveError;
		if (this.setActiveNoop) return;
		const kept = this.active.filter((name) => names.includes(name));
		const added = [...new Set(names)].filter((name) => {
			if (kept.includes(name)) return false;
			const tool = this.tools.get(name);
			return tool !== undefined && (tool.exposure ?? "direct") !== "hidden";
		});
		this.active = [...kept, ...added];
	}

	fire(event: string) {
		for (const handler of this.handlers.get(event) ?? []) handler({}, {});
	}

	qdiv0Tools(): FakeTool[] {
		return this.getAllTools().filter((tool) => tool.name.startsWith("qdiv0_"));
	}

	activateCodemode() {
		this.tools.set("codemode", { name: "codemode", description: "codemode", parameters: { type: "object", properties: {} } });
		if (!this.active.includes("codemode")) this.active = [...this.active, "codemode"];
	}

	deactivateCodemode() {
		this.active = this.active.filter((name) => name !== "codemode");
	}

	activeQdiv0Tools(): string[] {
		return this.active.filter((name) => name.startsWith("qdiv0_"));
	}
}

async function installBuiltInToolSearch(pi: FakePi): Promise<void> {
	const piModule = (await import("@earendil-works/pi-coding-agent")) as {
		createToolSearchExtension?: () => (host: unknown) => void;
	};
	if (typeof piModule.createToolSearchExtension !== "function") {
		throw new Error("installed @earendil-works/pi-coding-agent does not export createToolSearchExtension");
	}
	piModule.createToolSearchExtension()(pi);
}

async function load(pi: FakePi): Promise<void> {
	await qdiv0Extension(pi as any, {
		createProvider: async () => ({}) as Qdiv0Provider,
		fetchImpl: stubFetch,
	});
}

describe("qdiv0 tool exposure", () => {
	it("registers every qdiv0 tool once and keeps all 32 names stable", async () => {
		const pi = new FakePi();
		await load(pi);
		const names = pi.qdiv0Tools().map((tool) => tool.name);
		assert.equal(names.length, allToolNames.length);
		assert.deepEqual([...names].sort(), [...allToolNames].sort());
		assert.equal(new Set(names).size, names.length);
	});

	it("keeps daily-use tools direct and registers every other qdiv0 tool deferred", async () => {
		const pi = new FakePi();
		await load(pi);
		const tools = pi.qdiv0Tools();
		const direct = tools.filter((tool) => (tool.exposure ?? "direct") === "direct").map((tool) => tool.name);
		const deferred = tools.filter((tool) => tool.exposure === "deferred").map((tool) => tool.name);
		assert.deepEqual(direct.sort(), [...dailyToolNames].sort());
		assert.deepEqual(deferred.sort(), [...deferredToolNames].sort());
		assert.deepEqual(pi.activeQdiv0Tools().sort(), [...dailyToolNames].sort());
		for (const name of deferred) {
			assert.equal(pi.getActiveTools().includes(name), false, `${name} must not be active on registration`);
		}
	});

	it("gives the 31 deferred tools the qdiv0 namespace and leaves the two direct tools without one", async () => {
		const pi = new FakePi();
		await load(pi);
		for (const tool of pi.qdiv0Tools()) {
			if (dailyToolNames.includes(tool.name)) {
				assert.equal(tool.namespace, undefined, `${tool.name} must have no namespace`);
			} else {
				assert.equal(tool.namespace?.name, "qdiv0", `${tool.name} must belong to namespace qdiv0`);
				assert.ok((tool.namespace?.description ?? "").length > 0, `${tool.name} has a namespace description`);
			}
		}
	});

	it("does not activate tool_search while codemode is active", async () => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		pi.activateCodemode();
		await load(pi);
		const activeBefore = pi.getActiveTools();
		pi.fire("session_start");
		pi.fire("before_agent_start");
		pi.fire("before_agent_start");
		assert.deepEqual(pi.setActiveCalls, [], "no setActiveTools call while codemode is active");
		assert.deepEqual(pi.getActiveTools(), activeBefore);
		assert.equal(pi.getActiveTools().includes("tool_search"), false, "tool_search stays inactive");
		for (const name of deferredToolNames) {
			assert.equal(pi.tools.get(name)?.exposure, "deferred", `${name} stays deferred for codemode`);
			assert.equal(pi.tools.get(name)?.namespace?.name, "qdiv0");
		}
	});

	it("turns discovery on when codemode is turned off mid-session", async () => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		pi.activateCodemode();
		await load(pi);
		pi.fire("session_start");
		assert.deepEqual(pi.setActiveCalls, []);
		pi.deactivateCodemode();
		pi.fire("before_agent_start");
		assert.equal(pi.setActiveCalls.length, 1);
		assert.equal(pi.getActiveTools().includes("tool_search"), true);
		pi.fire("before_agent_start");
		pi.fire("before_agent_start");
		assert.equal(pi.setActiveCalls.length, 1, "never calls setActiveTools when the state is already right");
	});

	it("re-checks discovery idempotently on before_agent_start when codemode is off", async () => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		await load(pi);
		pi.fire("session_start");
		assert.equal(pi.setActiveCalls.length, 1);
		const afterStart = pi.getActiveTools();
		pi.fire("before_agent_start");
		pi.fire("before_agent_start");
		assert.equal(pi.setActiveCalls.length, 1);
		assert.deepEqual(pi.getActiveTools(), afterStart);
	});

	it("keeps the active set stable across requests and changes it only once at session_start", async () => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		await load(pi);
		const afterLoad = pi.getActiveTools();
		assert.deepEqual(pi.setActiveCalls, []);

		const snapshot = (pi.qdiv0Tools() as FakeTool[]).map((tool) => `${tool.name}:${tool.exposure ?? "direct"}`);
		pi.fire("session_start");
		const afterStart = pi.getActiveTools();
		assert.deepEqual(afterStart, [...afterLoad, "tool_search"]);
		assert.equal(pi.setActiveCalls.length, 1);

		// Later starts and ordinary requests keep the same active set and the same exposure map.
		pi.fire("session_start");
		pi.fire("turn_start");
		pi.fire("agent_end");
		assert.deepEqual(pi.getActiveTools(), afterStart);
		assert.equal(pi.setActiveCalls.length, 1);
		assert.deepEqual(
			(pi.qdiv0Tools() as FakeTool[]).map((tool) => `${tool.name}:${tool.exposure ?? "direct"}`),
			snapshot,
		);
	});

	it("activates Pi's tool_search and discovers every deferred tool through it", async () => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		await load(pi);
		pi.fire("session_start");
		const toolSearch = pi.tools.get("tool_search");
		assert.ok(toolSearch, "built-in tool_search must be registered");
		assert.equal(pi.getActiveTools().includes("tool_search"), true, "tool_search must be active after session_start");
		assert.equal(typeof toolSearch.execute, "function");

		const baseActive = pi.getActiveTools().filter((name) => !deferredToolNames.includes(name));
		for (const name of deferredToolNames) {
			pi.setActiveTools(baseActive);
			const query = name.replace(/^qdiv0_/, "").replace(/_/g, " ");
			const result = await toolSearch.execute!("1", { query, limit: 8 }, undefined, undefined, {});
			assert.ok(result.details?.loaded.includes(name), `tool_search must find ${name} for "${query}"`);
			assert.equal(pi.getActiveTools().includes(name), true, `${name} must be declared after discovery`);
		}
	});

	it("finds qdiv0_models for deepseek price and model cost queries", async () => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		await load(pi);
		pi.fire("session_start");
		const toolSearch = pi.tools.get("tool_search");
		assert.ok(toolSearch, "built-in tool_search must be registered");

		for (const query of ["deepseek price", "model cost"]) {
			const baseActive = pi.getActiveTools().filter((name) => !deferredToolNames.includes(name));
			pi.setActiveTools(baseActive);
			const result = await toolSearch.execute!("1", { query, limit: 8 }, undefined, undefined, {});
			assert.ok(
				result.details?.loaded.includes("qdiv0_models"),
				`tool_search must find qdiv0_models for "${query}", loaded ${JSON.stringify(result.details?.loaded)}`,
			);
		}
	});

	it("falls back to direct tools when the host has no tool_search", async () => {
		const pi = new FakePi();
		await load(pi);
		assert.deepEqual(pi.activeQdiv0Tools().sort(), [...dailyToolNames].sort(), "deferred before session_start");
		pi.fire("session_start");
		const direct = pi.qdiv0Tools();
		assert.equal(direct.length, allToolNames.length);
		assert.deepEqual(
			direct.map((tool) => tool.name).sort(),
			[...allToolNames].sort(),
		);
		for (const tool of direct) {
			assert.equal(tool.exposure ?? "direct", "direct", `${tool.name} must be direct in the fallback`);
			assert.equal(pi.getActiveTools().includes(tool.name), true, `${tool.name} must be active in the fallback`);
		}
	});

	it("falls back to direct tools when activating tool_search fails or is ignored", async () => {
		for (const failure of ["throws", "noop"] as const) {
			const pi = new FakePi();
			await installBuiltInToolSearch(pi);
			if (failure === "throws") pi.setActiveError = new Error("runtime not initialized");
			else pi.setActiveNoop = true;
			await load(pi);
			assert.doesNotThrow(() => pi.fire("session_start"), `${failure}: session_start must not throw`);
			for (const name of allToolNames) {
				const tool = pi.tools.get(name);
				assert.equal(tool?.exposure ?? "direct", "direct", `${failure}: ${name} must fall back to direct`);
				assert.equal(pi.getActiveTools().includes(name), true, `${failure}: ${name} must be active`);
			}
		}
	});

	it("keeps every tool direct on a host without the discovery hooks", async () => {
		const registered: FakeTool[] = [];
		const legacyPi = {
			registerProvider() {},
			registerCommand() {},
			registerTool(tool: FakeTool) {
				registered.push(tool);
			},
		};
		await qdiv0Extension(legacyPi as any, {
			createProvider: async () => ({}) as Qdiv0Provider,
			fetchImpl: stubFetch,
		});
		assert.equal(registered.length, allToolNames.length);
		for (const tool of registered) {
			assert.equal(tool.exposure, undefined, `${tool.name} must stay on Pi's default direct exposure`);
		}
	});

	it("reports a deterministic before/after measurement of the default qdiv0 tool surface", async (t) => {
		const pi = new FakePi();
		await installBuiltInToolSearch(pi);
		await load(pi);
		pi.fire("session_start");

		const definitionBytes = (tool: FakeTool) =>
			Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));
		const snippetBytes = (tool: FakeTool) =>
			tool.promptSnippet === undefined ? 0 : Buffer.byteLength(JSON.stringify(tool.promptSnippet));
		const guidelineBytes = (tool: FakeTool) =>
			tool.promptGuidelines === undefined ? 0 : Buffer.byteLength(JSON.stringify(tool.promptGuidelines));

		const all = pi.qdiv0Tools();
		const activeQdiv0 = all.filter((tool) => pi.getActiveTools().includes(tool.name));

		const before = {
			tools: all.length,
			schemaBytes: all.reduce((sum, tool) => sum + definitionBytes(tool), 0),
			promptBytes: all.reduce((sum, tool) => sum + snippetBytes(tool) + guidelineBytes(tool), 0),
		};
		const after = {
			tools: activeQdiv0.length,
			schemaBytes: activeQdiv0.reduce((sum, tool) => sum + definitionBytes(tool), 0),
			promptBytes: activeQdiv0.reduce((sum, tool) => sum + snippetBytes(tool) + guidelineBytes(tool), 0),
		};
		const estimateTokens = (bytes: number) => Math.round(bytes / 4);

		t.diagnostic(
			`before: tools=${before.tools} schemaBytes=${before.schemaBytes} promptBytes=${before.promptBytes} estTokens=${estimateTokens(before.schemaBytes + before.promptBytes)}`,
		);
		t.diagnostic(
			`after: tools=${after.tools} schemaBytes=${after.schemaBytes} promptBytes=${after.promptBytes} estTokens=${estimateTokens(after.schemaBytes + after.promptBytes)} active=[${activeQdiv0.map((tool) => tool.name).join(", ")}]`,
		);

		assert.deepEqual(after.tools, 2);
		assert.deepEqual(activeQdiv0.map((tool) => tool.name).sort(), [...dailyToolNames].sort());
		const schemaReduction = before.schemaBytes / after.schemaBytes;
		const combinedReduction =
			(before.schemaBytes + before.promptBytes) / (after.schemaBytes + after.promptBytes);
		t.diagnostic(`reduction: schema=${schemaReduction.toFixed(2)}x combined=${combinedReduction.toFixed(2)}x`);
		assert.ok(schemaReduction >= 5, `expected at least a 5x schema reduction, got ${schemaReduction.toFixed(2)}x`);
		assert.ok(
			combinedReduction >= 4.5,
			`expected a roughly 5x schema and prompt reduction, got ${combinedReduction.toFixed(2)}x`,
		);

		// Cache-head budget: the two direct tools stay in every request prefix. Trim their
		// definitions, snippets and guidelines rather than letting the fixed head grow.
		const activeSurfaceBytes = after.schemaBytes + after.promptBytes;
		t.diagnostic(`activeSurfaceBytes=${activeSurfaceBytes}`);
		assert.ok(
			activeSurfaceBytes <= 6500,
			`expected the direct qdiv0 surface under 6500 bytes, got ${activeSurfaceBytes}`,
		);
	});
});
