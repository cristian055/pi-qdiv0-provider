import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** File name of the per-user model filter, inside Pi's agent directory. */
export const MODEL_FILTER_FILE = "qdiv0.json" as const;

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const COMMAND_NAME = "qdiv0:model-filter";
const USAGE =
	"Usage: /qdiv0:model-filter [hide <pattern>... | show <pattern>... | only <pattern>... | all | clear]";
const APPLY_NOTE = "Changes apply the next time the model picker opens or after /reload.";

export interface Qdiv0ModelFilterConfig {
	visibleModels: string[];
	hiddenModels: string[];
}

export interface Qdiv0ModelFilterRead {
	path: string;
	config: Qdiv0ModelFilterConfig;
	/** `invalid` and `unreadable` files apply no filter, like a missing one. */
	status: "ok" | "missing" | "invalid" | "unreadable";
}

export interface Qdiv0ModelFilterResultText {
	text: string;
	level: "info" | "warning" | "error";
}

/** The slice of pi-coding-agent this module needs. */
interface AgentDirModule {
	getAgentDir?: () => string;
}

let piGetAgentDir: (() => string) | undefined;

/**
 * Captures Pi's `getAgentDir` so the filter file sits next to Pi's auth.json.
 * Model lists are built synchronously, so the async import happens once at load;
 * when it fails the same rule Pi uses is applied directly.
 */
export async function initModelFilterAgentDir(
	load: () => Promise<AgentDirModule> = async () =>
		(await import("@earendil-works/pi-coding-agent")) as AgentDirModule,
): Promise<void> {
	try {
		const module = await load();
		if (typeof module.getAgentDir === "function") piGetAgentDir = module.getAgentDir;
	} catch {
		// Keep the fallback below.
	}
}

/** Pi's agent directory: `PI_CODING_AGENT_DIR` (with `~` expanded) or `~/.pi/agent`. */
export function qdiv0AgentDir(): string {
	if (piGetAgentDir) return piGetAgentDir();
	const envDir = process.env[AGENT_DIR_ENV];
	if (envDir) {
		if (envDir === "~") return homedir();
		if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
		return envDir;
	}
	return join(homedir(), ".pi", "agent");
}

export function modelFilterPath(agentDir: string = qdiv0AgentDir()): string {
	return join(agentDir, MODEL_FILTER_FILE);
}

function emptyConfig(): Qdiv0ModelFilterConfig {
	return { visibleModels: [], hiddenModels: [] };
}

function patternList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

/** Keeps the two known lists; anything else, including invalid entries, is ignored. */
export function parseModelFilterConfig(value: unknown): Qdiv0ModelFilterConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) return emptyConfig();
	const candidate = value as { visibleModels?: unknown; hiddenModels?: unknown };
	return {
		visibleModels: patternList(candidate.visibleModels),
		hiddenModels: patternList(candidate.hiddenModels),
	};
}

/** Reads the filter file fresh on every call so a saved change applies without restarting Pi. */
export function readModelFilterConfig(agentDir: string = qdiv0AgentDir()): Qdiv0ModelFilterRead {
	const path = modelFilterPath(agentDir);
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (error) {
		const status = (error as { code?: unknown }).code === "ENOENT" ? "missing" : "unreadable";
		return { path, config: emptyConfig(), status };
	}
	let data: unknown;
	try {
		data = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		return { path, config: emptyConfig(), status: "invalid" };
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		return { path, config: emptyConfig(), status: "invalid" };
	}
	return { path, config: parseModelFilterConfig(data), status: "ok" };
}

function patternRegExp(pattern: string): RegExp {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`, "i");
}

/** Case-insensitive exact match; `*` matches any run of characters. */
export function matchesModelPattern(id: string, pattern: string): boolean {
	return patternRegExp(pattern).test(id);
}

function matchesAny(id: string, patterns: readonly string[]): boolean {
	return patterns.some((pattern) => matchesModelPattern(id, pattern));
}

/** Hidden patterns always win; a non-empty visible list keeps only the models it matches. */
export function applyModelFilter<T extends { id: string }>(
	models: readonly T[],
	config: Qdiv0ModelFilterConfig,
): T[] {
	return models.filter((model) => {
		if (matchesAny(model.id, config.hiddenModels)) return false;
		return config.visibleModels.length === 0 || matchesAny(model.id, config.visibleModels);
	});
}

/** Applies the user's current filter file to `models`. */
export function filterQdiv0Models<T extends { id: string }>(models: readonly T[]): T[] {
	return applyModelFilter(models, readModelFilterConfig().config);
}

function saveModelFilterConfig(path: string, config: Qdiv0ModelFilterConfig): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

function dedupe(patterns: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const pattern of patterns) {
		const key = pattern.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(pattern);
	}
	return out;
}

function listText(patterns: readonly string[]): string {
	return patterns.length > 0 ? patterns.join(", ") : "(none)";
}

function statusText(read: Qdiv0ModelFilterRead): Qdiv0ModelFilterResultText {
	const { config } = read;
	const active = config.visibleModels.length + config.hiddenModels.length;
	const lines = [
		`qdiv0 model filter: ${read.path}`,
		`visibleModels: ${listText(config.visibleModels)}`,
		`hiddenModels: ${listText(config.hiddenModels)}`,
	];
	if (read.status === "invalid" || read.status === "unreadable") {
		const problem = read.status === "invalid" ? "is not valid JSON" : "could not be read";
		lines.push(`Warning: the filter file ${problem}; all qdiv0 models are listed.`);
		return { text: lines.join("\n"), level: "warning" };
	}
	lines.push(
		active === 0
			? "Effective: all qdiv0 models are listed."
			: `Effective: ${active} filter${active === 1 ? "" : "s"} active (${config.visibleModels.length} visible, ${config.hiddenModels.length} hidden).`,
	);
	return { text: lines.join("\n"), level: "info" };
}

/** The text `/qdiv0:model-filter` notifies for `args`; writes the file only for a valid change. */
export function qdiv0ModelFilterResult(args: string): Qdiv0ModelFilterResultText {
	const [subcommand, ...patterns] = args.split(/\s+/).filter((token) => token.length > 0);
	const read = readModelFilterConfig();
	if (subcommand === undefined) return statusText(read);

	const action = subcommand.toLowerCase();
	const needsPatterns = action === "hide" || action === "show" || action === "only";
	const known = needsPatterns || action === "all" || action === "clear";
	if (!known || (needsPatterns && patterns.length === 0)) {
		return { text: USAGE, level: "warning" };
	}
	if (read.status === "invalid" || read.status === "unreadable") {
		const problem = read.status === "invalid" ? "is not valid JSON" : "could not be read";
		return {
			text: `The filter file ${read.path} ${problem}; fix or delete it first. Nothing was changed.`,
			level: "warning",
		};
	}

	const { config } = read;
	let next: Qdiv0ModelFilterConfig;
	let summary: string;
	if (action === "hide") {
		next = { ...config, hiddenModels: dedupe([...config.hiddenModels, ...patterns]) };
		summary = `Hidden: ${patterns.join(", ")}.`;
	} else if (action === "show") {
		const removed = new Set(patterns.map((pattern) => pattern.toLowerCase()));
		const hiddenModels = config.hiddenModels.filter((pattern) => !removed.has(pattern.toLowerCase()));
		if (hiddenModels.length === config.hiddenModels.length) {
			return {
				text: `No hidden pattern matched: ${patterns.join(", ")}. Nothing was changed.`,
				level: "warning",
			};
		}
		next = { ...config, hiddenModels };
		summary = `No longer hidden: ${patterns.join(", ")}.`;
	} else if (action === "only") {
		next = { ...config, visibleModels: dedupe(patterns) };
		summary = `Only listing: ${next.visibleModels.join(", ")}.`;
	} else {
		next = emptyConfig();
		summary = "Cleared: all qdiv0 models are listed.";
	}

	saveModelFilterConfig(read.path, next);
	return { text: `${summary} ${APPLY_NOTE}\n${statusText({ ...read, config: next, status: "ok" }).text}`, level: "info" };
}

export function registerModelFilterCommands(pi: {
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (
				args: string,
				ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
			) => Promise<void>;
		},
	): void;
}): void {
	pi.registerCommand(COMMAND_NAME, {
		description: "Choose which qdiv0 models Pi lists (hide, show, only, all)",
		handler: async (args, ctx) => {
			const result = qdiv0ModelFilterResult(args);
			ctx.ui.notify(result.text, result.level);
		},
	});
}
