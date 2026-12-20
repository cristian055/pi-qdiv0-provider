import { fileAutoResetStore, type AutoResetConfig, type AutoResetStore } from "./auto-reset.ts";
import { resolveQdiv0UserKey, type Qdiv0KeyContext } from "./http.ts";
import { activeResets } from "./insufficient-credits.ts";
import { brokenConfigFileText } from "./qdiv0-config-file.ts";
import type { StoredCredentialReader } from "./provider.ts";
import { fetchSubscriptions } from "./resets.ts";

export const AUTO_RESET_COMMAND = "qdiv0:auto-reset";
export const KEEP_ZERO_OPTION = "Keep 0 — use as many as needed";
export const OTHER_AMOUNT_OPTION = "Other amount…";
export const TURN_ON_OPTION = "Turn on automatic resets";
export const TURN_OFF_OPTION = "Turn off automatic resets";
export const MENU_DONE_OPTION = "Done";
export const AUTO_RESET_USAGE =
	"Usage: /qdiv0:auto-reset [on <resets to keep> | off | keep <resets to keep>]. Run it with no arguments in Pi to choose from a menu.";

const RESERVE_PRESETS = [1, 2, 3, 5, 10];
const COUNT_TIMEOUT_MS = 3_000;

export function changeReserveOption(keepResets: number): string {
	return `Change the reserve (now ${keepResets})`;
}

export interface AutoResetUiContext extends Qdiv0KeyContext {
	hasUI?: boolean;
	ui: {
		notify?(message: string, type?: "info" | "warning" | "error"): void;
		select?(title: string, options: string[]): Promise<string | undefined>;
		input?(title: string, placeholder?: string): Promise<string | undefined>;
	};
}

function notify(ctx: AutoResetUiContext, text: string, level: "info" | "warning" | "error"): void {
	if (typeof ctx.ui.notify === "function") ctx.ui.notify(text, level);
}

function resetsWord(count: number): string {
	return `${count} banked ${count === 1 ? "reset" : "resets"}`;
}

export function countText(count: number | undefined): string {
	return count === undefined ? "banked reset count unavailable" : `${resetsWord(count)} available`;
}

export function reserveLabel(keepResets: number): string {
	return keepResets === 0 ? "reserve 0 (use as many as needed)" : `reserve ${keepResets}`;
}

/** `Automatic resets: ON · reserve 2 · 6 banked resets available`. */
export function statusLine(config: AutoResetConfig, count: number | undefined, showReserveWhenOff: boolean): string {
	if (config.enabled) return `Automatic resets: ON · reserve ${config.keepResets} · ${countText(count)}`;
	const reserve = showReserveWhenOff ? ` · reserve ${config.keepResets}` : "";
	return `Automatic resets: OFF${reserve} · ${countText(count)}`;
}

export function enabledText(keepResets: number, count: number | undefined): string {
	return `Automatic resets are on · ${reserveLabel(keepResets)} · ${countText(count)}. When a qdiv0 request runs out of AI credits, Pi uses one banked reset and continues on its own.`;
}

export const DISABLED_TEXT = "Automatic resets are off. Pi asks before using a banked reset.";

/**
 * Asks how many banked resets to keep, showing the current count. Returns undefined
 * when the question is dismissed or the typed amount is not a whole number.
 */
export async function pickReserve(
	ctx: AutoResetUiContext,
	count: number | undefined,
	current?: number,
): Promise<number | undefined> {
	if (typeof ctx.ui.select !== "function") return undefined;
	const have = count === undefined ? "Your banked reset count is unavailable right now." : `You have ${resetsWord(count)}.`;
	const now = current === undefined ? "" : ` Current reserve: ${current}.`;
	const title = `Keep how many banked resets in reserve?\n${have} Automatic resets stop when only this many are left.${now}`;
	const presets = RESERVE_PRESETS.filter((value) => count === undefined || value <= count);
	const options = [KEEP_ZERO_OPTION, ...presets.map((value) => `Keep ${value}`), OTHER_AMOUNT_OPTION];
	const choice = await ctx.ui.select(title, options);
	if (choice === undefined) return undefined;
	if (choice === KEEP_ZERO_OPTION) return 0;
	if (choice === OTHER_AMOUNT_OPTION) {
		if (typeof ctx.ui.input !== "function") return undefined;
		const typed = (await ctx.ui.input("Banked resets to keep in reserve (a whole number, 0 or more)", "0"))?.trim();
		if (typed === undefined || typed.length === 0) return undefined;
		if (!/^\d+$/.test(typed)) {
			notify(ctx, `"${typed}" is not a whole number of resets; nothing was changed.`, "warning");
			return undefined;
		}
		return Number(typed);
	}
	const match = /^Keep (\d+)$/.exec(choice);
	return match ? Number(match[1]) : undefined;
}

export interface AutoResetCommandOptions {
	store?: AutoResetStore;
	fetchImpl?: typeof fetch;
	accountId?: () => string | undefined;
	readStoredCredential?: StoredCredentialReader;
	now?: () => number;
}

/** Active banked resets for the menu and messages; undefined when they cannot be read. */
export async function readResetCount(
	ctx: Qdiv0KeyContext,
	options: AutoResetCommandOptions,
): Promise<number | undefined> {
	try {
		const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
		if (!apiKey || apiKey.startsWith("tk_")) return undefined;
		const summary = await fetchSubscriptions({
			apiKey,
			fetch: options.fetchImpl,
			accountId: options.accountId?.(),
			timeoutMs: COUNT_TIMEOUT_MS,
		});
		const nowMs = (options.now ?? Date.now)();
		return activeResets(summary, nowMs).reduce((sum, reset) => sum + reset.remaining, 0);
	} catch {
		return undefined;
	}
}

function save(ctx: AutoResetUiContext, store: AutoResetStore, patch: Partial<AutoResetConfig>): boolean {
	try {
		store.save(patch);
		return true;
	} catch (error) {
		notify(ctx, error instanceof Error ? error.message : String(error), "warning");
		return false;
	}
}

async function runMenu(ctx: AutoResetUiContext, store: AutoResetStore, options: AutoResetCommandOptions): Promise<void> {
	const { config } = store.read();
	const count = await readResetCount(ctx, options);
	const choices = config.enabled
		? [changeReserveOption(config.keepResets), TURN_OFF_OPTION, MENU_DONE_OPTION]
		: [TURN_ON_OPTION, MENU_DONE_OPTION];
	const choice = await ctx.ui.select!(statusLine(config, count, false), choices);
	if (choice === TURN_OFF_OPTION) {
		if (save(ctx, store, { enabled: false })) notify(ctx, DISABLED_TEXT, "info");
		return;
	}
	if (choice !== TURN_ON_OPTION && choice !== changeReserveOption(config.keepResets)) return;
	const keepResets = await pickReserve(ctx, count, config.enabled ? config.keepResets : undefined);
	if (keepResets === undefined) {
		notify(ctx, config.enabled ? "The reserve was not changed." : "Automatic resets stay off.", "info");
		return;
	}
	if (save(ctx, store, { enabled: true, keepResets })) notify(ctx, enabledText(keepResets, count), "info");
}

async function runText(
	args: string[],
	ctx: AutoResetUiContext,
	store: AutoResetStore,
	options: AutoResetCommandOptions,
): Promise<void> {
	const [action, amount, ...rest] = args;
	const config = store.read().config;
	if (action === undefined) {
		const count = await readResetCount(ctx, options);
		notify(ctx, `${statusLine(config, count, true)}\n${AUTO_RESET_USAGE}`, "info");
		return;
	}
	const verb = action.toLowerCase();
	const keepResets = amount !== undefined && /^\d+$/.test(amount) ? Number(amount) : undefined;
	if (rest.length > 0) {
		notify(ctx, AUTO_RESET_USAGE, "warning");
		return;
	}
	if (verb === "off" && amount === undefined) {
		if (save(ctx, store, { enabled: false })) notify(ctx, DISABLED_TEXT, "info");
		return;
	}
	if ((verb === "on" || verb === "keep") && keepResets !== undefined) {
		const patch: Partial<AutoResetConfig> = verb === "on" ? { enabled: true, keepResets } : { keepResets };
		if (!save(ctx, store, patch)) return;
		const enabled = verb === "on" || config.enabled;
		const count = await readResetCount(ctx, options);
		notify(
			ctx,
			enabled
				? enabledText(keepResets, count)
				: `Reserve set to ${keepResets}. Automatic resets are off; turn them on with /qdiv0:auto-reset.`,
			"info",
		);
		return;
	}
	notify(ctx, AUTO_RESET_USAGE, "warning");
}

export function registerAutoResetCommand(
	pi: {
		registerCommand(
			name: string,
			options: { description: string; handler: (args: string, ctx: AutoResetUiContext) => Promise<void> },
		): void;
	},
	options: AutoResetCommandOptions = {},
): void {
	pi.registerCommand(AUTO_RESET_COMMAND, {
		description:
			"Use banked resets automatically when AI credits run out: menu with no arguments (turn on or off, choose the reserve), or on <keep>, off, keep <n>",
		handler: async (args, ctx) => {
			const store = options.store ?? fileAutoResetStore();
			const read = store.read();
			if (read.status === "invalid" || read.status === "unreadable") {
				notify(ctx, brokenConfigFileText({ path: read.path, data: {}, status: read.status }), "warning");
				return;
			}
			const tokens = args.split(/\s+/).filter((token) => token.length > 0);
			if (tokens.length === 0 && ctx.hasUI === true && typeof ctx.ui.select === "function") {
				await runMenu(ctx, store, options);
				return;
			}
			await runText(tokens, ctx, store, options);
		},
	});
}
