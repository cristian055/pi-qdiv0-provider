/**
 * Mid-session system notes for qdiv0.
 *
 * Pi appends a `system` message mid-transcript when the prompt is amended or tools
 * change. pi-ai either folds it into the leading system message or sends it in
 * place, and the qdiv0 models that were probed (glm, deepseek, kimi, inkling)
 * treat an in-place system message as part of the head anyway. Both shapes
 * therefore rewrite the start of the request, which is the prefix qdiv0's
 * automatic prompt cache keys on, so the turn that adds a note re-reads the
 * whole conversation at full input price.
 *
 * This module turns every system message that follows the first non-system
 * message into a user message marked with {@link SYSTEM_NOTE_PREFIX}, at the same
 * position, so the cached prefix before it stays byte-identical. The rewrite is
 * deliberately universal for every qdiv0 model: the gateway itself moves
 * mid-conversation system messages to the start for at least some models (the
 * Qwen family, per the gateway owner, 2026-12-13) for chat-template
 * compatibility, and a user message never depends on where the gateway places a
 * system message. The leading system message (base prompt, safety rules, tools)
 * is never touched: user-role text has lower authority, so only ephemeral notes move.
 *
 * Shape: the note is its own user message, not merged into the next one. A note
 * can be the last message or be followed by an assistant or tool result, where
 * merging is impossible, and qdiv0 accepts two consecutive user messages and a
 * user message after tool results. A note never lands between an assistant tool
 * call and its tool results: it waits until the results have been sent.
 *
 * Tool changes (`toolsAdded`, `toolsRemoved`) stay on a content-free system
 * message in place, so pi-ai still resolves the current tool list from the
 * transcript; with no text, pi-ai's collapse leaves the leading prompt text unchanged.
 */

export const SYSTEM_NOTE_PREFIX = "[System note]" as const;

interface MessageLike {
	role: string;
	[key: string]: unknown;
}

export interface ContextLike {
	messages: MessageLike[];
}

/**
 * Whether the provider rewrites mid-session system messages for a model. Every
 * qdiv0 model is included: on 2026-12-13 an in-place system message lost the
 * cache for every model measured, including OpenAI-family `gpt-6-luna`.
 */
export function rewritesMidSessionSystemMessages(_modelId: string): boolean {
	return true;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } =>
			Boolean(block) && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("\n");
}

/** Same framing as pi-ai's `renderSystemMessageUpdate`, so the model sees familiar wording. */
function renderNote(message: MessageLike): string {
	const parts: string[] = [];
	const text = contentText(message.content);
	if (text.length > 0) parts.push(text);
	const sections = (message.sections ?? {}) as Record<string, string | null>;
	for (const [name, value] of Object.entries(sections)) {
		parts.push(
			value === null
				? `Removed system prompt section "${name}".`
				: `Updated system prompt section "${name}":\n\n${value}`,
		);
	}
	return parts.join("\n\n");
}

function hasToolChanges(message: MessageLike): boolean {
	return (
		(Array.isArray(message.toolsAdded) && message.toolsAdded.length > 0) ||
		(Array.isArray(message.toolsRemoved) && message.toolsRemoved.length > 0)
	);
}

/**
 * Returns the same context object when there is nothing to rewrite, so a
 * transcript without mid-session system messages reaches pi-ai unchanged.
 */
export function rewriteMidSessionSystemMessages<T extends ContextLike>(context: T): T {
	const firstOther = context.messages.findIndex((message) => message.role !== "system");
	if (firstOther < 0 || !context.messages.slice(firstOther).some((m) => m.role === "system")) {
		return context;
	}

	const messages: MessageLike[] = context.messages.slice(0, firstOther);
	let pendingNotes: MessageLike[] = [];
	let awaitingToolResults = false;
	const flush = () => {
		messages.push(...pendingNotes);
		pendingNotes = [];
	};

	for (const message of context.messages.slice(firstOther)) {
		if (message.role === "system") {
			if (hasToolChanges(message)) {
				messages.push({
					role: "system",
					content: "",
					...(message.toolsAdded ? { toolsAdded: message.toolsAdded } : {}),
					...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved } : {}),
					timestamp: message.timestamp,
				});
			}
			const note = renderNote(message);
			if (note.length > 0) {
				pendingNotes.push({ role: "user", content: `${SYSTEM_NOTE_PREFIX}\n${note}`, timestamp: message.timestamp });
			}
			if (!awaitingToolResults) flush();
			continue;
		}
		if (message.role !== "toolResult") {
			flush();
		}
		messages.push(message);
		awaitingToolResults =
			message.role === "toolResult" ||
			(message.role === "assistant" &&
				Array.isArray(message.content) &&
				message.content.some((block) => (block as { type?: unknown })?.type === "toolCall"));
	}
	flush();

	return { ...context, messages };
}
