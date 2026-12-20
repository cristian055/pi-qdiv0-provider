import type { Qdiv0ToolDefinition } from "./tools.ts";

/**
 * Tool exposure for the qdiv0 agent tools, following Pi's documented `exposure` contract
 * (docs/extensions.md, "Tool Exposure"): a `direct` tool is declared to the model while active,
 * and a `deferred` tool is declared only after Pi's built-in `tool_search` tool loads it.
 */

/** Tools for ordinary work: declared to the model from the first request. */
export const QDIV0_DAILY_TOOL_NAMES: readonly string[] = ["qdiv0_read_document", "qdiv0_web_search"];

const DAILY_TOOLS = new Set(QDIV0_DAILY_TOOL_NAMES);

/** Pi's built-in discovery tool. It reaches non-direct tools, so it declares `reachesTools`. */
export const QDIV0_TOOL_SEARCH_NAME = "tool_search";

/** The part of Pi's `ToolInfo` this module reads. */
export interface Qdiv0ToolInfo {
	name: string;
	reachesTools?: unknown;
}

/** The slice of Pi's `ExtensionAPI` that tool exposure uses. */
export interface Qdiv0ExposureHost {
	registerTool(tool: Qdiv0ToolDefinition): void;
	on?(event: string, handler: (...args: any[]) => unknown): void;
	getAllTools?(): Qdiv0ToolInfo[];
	getActiveTools?(): string[];
	setActiveTools?(names: string[]): void;
}

export interface Qdiv0ToolSurface {
	/** The exposure a qdiv0 tool gets on this host, after registration. */
	register(tool: Qdiv0ToolDefinition): Qdiv0ToolDefinition;
	/**
	 * Makes the deferred tools reachable on this session: activates `tool_search`, or re-registers
	 * the deferred tools directly when Pi's discovery tool is missing or cannot be activated.
	 */
	ensureDiscovery(): "active" | "direct-fallback" | "none";
	/** Names registered as deferred so far. */
	deferredNames(): string[];
}

/** Daily-use tools stay direct; every other qdiv0 tool is deferred. */
export function qdiv0ToolExposure(name: string): "direct" | "deferred" {
	return DAILY_TOOLS.has(name) ? "direct" : "deferred";
}

/**
 * A host can defer tools only when it exposes Pi's discovery surface: the `session_start` event
 * and the active-tool accessors. Without them a deferred tool could never be declared again, so
 * every tool stays direct there.
 */
function canDeferTools(pi: Qdiv0ExposureHost): boolean {
	return (
		typeof pi.on === "function" &&
		typeof pi.getAllTools === "function" &&
		typeof pi.getActiveTools === "function" &&
		typeof pi.setActiveTools === "function"
	);
}

export function createToolSurface(pi: Qdiv0ExposureHost): Qdiv0ToolSurface {
	const canDefer = canDeferTools(pi);
	const deferred = new Map<string, Qdiv0ToolDefinition>();

	return {
		register(tool) {
			if (!canDefer || qdiv0ToolExposure(tool.name) === "direct") {
				pi.registerTool(tool);
				return tool;
			}
			const definition: Qdiv0ToolDefinition = { ...tool, exposure: "deferred" };
			deferred.set(tool.name, definition);
			pi.registerTool(definition);
			return definition;
		},

		ensureDiscovery() {
			if (deferred.size === 0) return "none";
			let hasToolSearch = false;
			let active: string[] = [];
			try {
				const tools = pi.getAllTools?.() ?? [];
				// Another extension may register `tool_search` without Pi's reach declaration; only Pi's
				// own tool declares `reachesTools` and can load deferred tools.
				hasToolSearch = tools.some(
					(tool) => tool.name === QDIV0_TOOL_SEARCH_NAME && Boolean(tool.reachesTools),
				);
				active = pi.getActiveTools?.() ?? [];
				if (hasToolSearch && !active.includes(QDIV0_TOOL_SEARCH_NAME)) {
					pi.setActiveTools?.([...active, QDIV0_TOOL_SEARCH_NAME]);
				}
				active = pi.getActiveTools?.() ?? active;
			} catch {
				// A failing host call leaves discovery unusable; the direct fallback below still works.
				hasToolSearch = false;
			}
			if (hasToolSearch && active.includes(QDIV0_TOOL_SEARCH_NAME)) return "active";
			// Without an active tool_search the model cannot reach a deferred tool, so declare the
			// same definitions directly: no capability is lost on Pi without the discovery tool.
			for (const definition of deferred.values()) {
				pi.registerTool({ ...definition, exposure: "direct", defaultActive: true });
			}
			return "direct-fallback";
		},

		deferredNames() {
			return [...deferred.keys()];
		},
	};
}
