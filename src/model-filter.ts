import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeQdiv0ConfigKeys } from "./qdiv0-config-file.ts";

/** File name of the per-user model filter, inside Pi's agent directory. */
export const MODEL_FILTER_FILE = "qdiv0.json" as const;

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const COMMAND_NAME = "qdiv0:model-filter";
const USAGE =
	"Usage: /qdiv0:model-filter [hide <pattern>... | show <pattern>... | only <pattern>... | all | clear]";
const APPLY_NOTE = "Changes apply the next time the model picker opens or after /reload.";
const SUBCOMMAND_HINT =
	"Subcommands: hide <pattern>... | show <pattern>... | only <pattern>... | all | clear. Run it with no arguments in Pi to pick models from a menu.";

/** Menu entry that closes the interactive menu. */
export const MODEL_FILTER_MENU_DONE = "Done" as const;
/** Menu entry that clears both lists so every qdiv0 model is listed. */
export const MODEL_FILTER_MENU_SHOW_ALL = "Show all models" as const;
const MENU_TITLE = "qdiv0 models: pick one to hide or show it";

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

/** Writes only the two filter lists; other qdiv0.json keys, such as `autoReset`, are kept. */
function saveModelFilterConfig(path: string, config: Qdiv0ModelFilterConfig): void {
	writeQdiv0ConfigKeys(path, {
		visibleModels: config.visibleModels,
		hiddenModels: config.hiddenModels,
	});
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
		lines.push(SUBCOMMAND_HINT);
		return { text: lines.join("\n"), level: "warning" };
	}
	lines.push(
		active === 0
			? "Effective: all qdiv0 models are listed."
			: `Effective: ${active} filter${active === 1 ? "" : "s"} active (${config.visibleModels.length} visible, ${config.hiddenModels.length} hidden).`,
	);
	lines.push(SUBCOMMAND_HINT);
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

export interface ModelFilterMenuEntry {
	id: string;
	label: string;
	/** Only `visible` and `hidden` entries change on a toggle; other states name their filter. */
	state: "visible" | "hidden" | "hidden-by-pattern" | "hidden-by-visible-list";
	pattern?: string;
}

/** The ids the menu offers: `modelIds` first, then hidden entries not already listed. */
export function modelFilterMenuIds(
	modelIds: readonly string[],
	config: Qdiv0ModelFilterConfig,
): string[] {
	return dedupe([...modelIds, ...config.hiddenModels]);
}

function exactHiddenIndex(config: Qdiv0ModelFilterConfig, id: string): number {
	const key = id.toLowerCase();
	return config.hiddenModels.findIndex((pattern) => pattern.toLowerCase() === key);
}

/** One labelled entry per id, showing its effective state under `config`. */
export function modelFilterMenuEntries(
	ids: readonly string[],
	config: Qdiv0ModelFilterConfig,
): ModelFilterMenuEntry[] {
	return ids.map((id) => {
		if (exactHiddenIndex(config, id) >= 0) return { id, label: `[hidden] ${id}`, state: "hidden" };
		const pattern = config.hiddenModels.find((candidate) => matchesModelPattern(id, candidate));
		if (pattern !== undefined) {
			return { id, label: `[hidden by ${pattern}] ${id}`, state: "hidden-by-pattern", pattern };
		}
		if (config.visibleModels.length > 0 && !matchesAny(id, config.visibleModels)) {
			return { id, label: `[hidden by visibleModels] ${id}`, state: "hidden-by-visible-list" };
		}
		return { id, label: `[visible] ${id}`, state: "visible" };
	});
}

/** Adds `id` to hiddenModels, or removes it when it is already there (case-insensitive). */
export function toggleHiddenModel(config: Qdiv0ModelFilterConfig, id: string): Qdiv0ModelFilterConfig {
	const index = exactHiddenIndex(config, id);
	const hiddenModels =
		index >= 0
			? config.hiddenModels.filter((_, position) => position !== index)
			: [...config.hiddenModels, id];
	return { visibleModels: [...config.visibleModels], hiddenModels };
}

/** The config that lists every qdiv0 model again. */
export function showAllModels(): Qdiv0ModelFilterConfig {
	return emptyConfig();
}

interface ModelFilterCommandContext {
	hasUI?: boolean;
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		select?(title: string, options: string[]): Promise<string | undefined>;
	};
	/** Pi's model registry; only an optional `getAll()` is read, defensively. */
	modelRegistry?: object;
}

export interface ModelFilterCommandOptions {
	/** The qdiv0 model ids to offer, before the user's filter is applied. */
	listModelIds?: () => readonly string[];
}

function liveRegistryIds(ctx: ModelFilterCommandContext): string[] {
	try {
		const registry = ctx.modelRegistry as
			| { getAll?: () => ReadonlyArray<{ provider?: unknown; id?: unknown }> }
			| undefined;
		const models = typeof registry?.getAll === "function" ? registry.getAll() : [];
		if (!Array.isArray(models)) return [];
		return models
			.filter((model) => model.provider === "qdiv0" && typeof model.id === "string")
			.map((model) => model.id as string);
	} catch {
		return [];
	}
}

/** Shows the menu until the user picks Done or dismisses it; saves after every change. */
async function runModelFilterMenu(
	ctx: ModelFilterCommandContext,
	select: (title: string, options: string[]) => Promise<string | undefined>,
	listModelIds: () => readonly string[],
): Promise<void> {
	let read = readModelFilterConfig();
	if (read.status === "invalid" || read.status === "unreadable") {
		const result = statusText(read);
		ctx.ui.notify(`${result.text}\nFix or delete the file before using the menu.`, "warning");
		return;
	}
	const modelIds = dedupe([...listModelIds(), ...liveRegistryIds(ctx)]);
	let changed = false;
	for (;;) {
		const entries = modelFilterMenuEntries(modelFilterMenuIds(modelIds, read.config), read.config);
		const choice = await select(MENU_TITLE, [
			MODEL_FILTER_MENU_DONE,
			MODEL_FILTER_MENU_SHOW_ALL,
			...entries.map((entry) => entry.label),
		]);
		if (choice === undefined || choice === MODEL_FILTER_MENU_DONE) break;
		let next: Qdiv0ModelFilterConfig | undefined;
		if (choice === MODEL_FILTER_MENU_SHOW_ALL) {
			next = showAllModels();
		} else {
			const entry = entries.find((candidate) => candidate.label === choice);
			if (!entry) continue;
			if (entry.state === "hidden-by-pattern") {
				ctx.ui.notify(
					`${entry.id} is hidden by the pattern ${entry.pattern}. Remove it with /qdiv0:model-filter show ${entry.pattern} or pick ${MODEL_FILTER_MENU_SHOW_ALL}.`,
					"warning",
				);
				continue;
			}
			if (entry.state === "hidden-by-visible-list") {
				ctx.ui.notify(
					`${entry.id} is outside visibleModels (${listText(read.config.visibleModels)}). Change it with /qdiv0:model-filter only <pattern>... or pick ${MODEL_FILTER_MENU_SHOW_ALL}.`,
					"warning",
				);
				continue;
			}
			next = toggleHiddenModel(read.config, entry.id);
		}
		saveModelFilterConfig(read.path, next);
		read = { ...read, config: next, status: "ok" };
		changed = true;
	}
	const result = statusText(read);
	ctx.ui.notify(changed ? `${APPLY_NOTE}\n${result.text}` : result.text, result.level);
}

export function registerModelFilterCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: ModelFilterCommandContext) => Promise<void>;
			},
		): void;
	},
	options: ModelFilterCommandOptions = {},
): void {
	pi.registerCommand(COMMAND_NAME, {
		description: "Choose which qdiv0 models Pi lists: menu with no arguments, or hide, show, only, all",
		handler: async (args, ctx) => {
			const select = ctx.ui.select?.bind(ctx.ui);
			if (args.trim().length === 0 && ctx.hasUI === true && select) {
				await runModelFilterMenu(ctx, select, options.listModelIds ?? (() => []));
				return;
			}
			const result = qdiv0ModelFilterResult(args);
			ctx.ui.notify(result.text, result.level);
		},
	});
}
