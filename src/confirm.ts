export interface ConfirmContext {
	hasUI?: boolean;
	ui: {
		confirm(
			title: string,
			message: string,
			opts?: { signal?: AbortSignal; timeout?: number },
		): Promise<boolean>;
	};
}

export type ConfirmOutcome = { ok: true } | { ok: false; text: string; level: "warning" };

export interface ConfirmArgs {
	title: string;
	summary: string;
	consequence?: string;
	signal?: AbortSignal;
	/** "command" is typed by a human; "tool" is invoked by the agent and needs confirmed === true. */
	source: "command" | "tool";
	confirmed?: boolean;
	timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

function refuse(text: string): ConfirmOutcome {
	return { ok: false, text, level: "warning" };
}

/** Single gate for every action that spends money or cannot be undone. */
export async function confirmAction(ctx: ConfirmContext, a: ConfirmArgs): Promise<ConfirmOutcome> {
	if (ctx.hasUI !== true) {
		return refuse(`${a.title} needs an interactive Pi session to confirm; nothing was changed.`);
	}
	if (a.source === "tool" && a.confirmed !== true) {
		return refuse(
			`${a.title} requires explicit confirmation (confirmed=true) and the user's approval; nothing was changed.`,
		);
	}
	const message = a.consequence ? `${a.summary}\n\n${a.consequence}` : a.summary;
	let accepted = false;
	try {
		accepted = (await ctx.ui.confirm(a.title, message, {
			signal: a.signal,
			timeout: a.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		})) === true;
	} catch {
		accepted = false;
	}
	if (!accepted) return refuse(`${a.title} was cancelled by the user; nothing was changed.`);
	return { ok: true };
}
