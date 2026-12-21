/**
 * Deterministic payload sanitizer for the qdiv0 OpenAI-compatible gateway.
 *
 * The qdiv0 gateway keeps a server-side prefix cache keyed on the exact request
 * bytes: a JSON body that differs between two replays of the same conversation
 * re-trains the prefix from scratch and every token is billed uncached. This
 * module rewrites the outgoing `/chat/completions` payload so that the body
 * pi-ai builds is byte-identical on every replay of an unchanged conversation.
 *
 * What is normalized (each rule traced to what pi-ai emits):
 *
 *  1. The top-level `store` field is deleted when present. It is a
 *     model-behaviour switch, not data; its presence or absence must not vary
 *     the body.
 *  2. `reasoning_details` on assistant messages is stripped. It is replay
 *     metadata pi-ai emits on same-model reasoning replays and its serialized
 *     form can differ between replays.
 *  3. Any content part whose `type` the OpenAI chat-completions schema does
 *     not know is folded into a plain text part, so an unknown part can never
 *     change the body shape. Known types (text, image_url) pass through; a
 *     `toolCall` block inside assistant content is moved into the top-level
 *     `tool_calls` field where the schema wants it, not folded into text.
 *  4. A top-level `tools` field that is an empty array is removed; pi-ai emits
 *     `tools: []` when the history has tool-call results but no active tools.
 *  5. Empty or missing tool-call ids are repaired with a position-derived id
 *     `call_<sanitised function name>_<message index>_<call index>`. On
 *     collision with any id the transcript already carries, the smallest free
 *     numeric suffix is appended. NEVER a counter, never randomness, never a
 *     timestamp: a counter mints a different id on every replay of the same
 *     history, and that alone invalidates the gateway prefix cache.
 *  6. `stream_options` is preserved untouched — the gateway reports streamed
 *     usage (which we need for cache-read accounting). Exported as
 *     `KEEP_STREAM_OPTIONS` so a later probe can flip the behaviour in one
 *     place.
 *  7. Top-level keys whose value is `undefined` are deleted, so
 *     `JSON.stringify` cannot differ on how an absent field is represented.
 *  8. The `tools` list is sorted by function name (code-unit order, stable
 *     for equal or missing names). Pi sends tools in registration order,
 *     which follows extension load and MCP connection timing, so the same
 *     tool set can arrive in a different order after a restart or resume.
 *     Chat templates render tools at the head of the prompt, so a different
 *     order misses the whole cached prefix. Each definition is unchanged.
 *  9. The `<cwd>` system-prompt section is moved verbatim from the leading
 *     system message to the end of the first user message. Pi puts the
 *     working directory in the leading prompt, so two sessions with the same
 *     configuration but different directories (for example one worktree per
 *     worker) sent different head bytes and could not share a cached head.
 *     The model still reads the exact working directory; only its position
 *     in the request changes. Other system-prompt differences (model name,
 *     config, injected notes, MCP connection state) are left untouched.
 * 10. The output cap is normalized to `max_tokens`. The qdiv0 gateway honors
 *     `max_tokens` and ignores `max_completion_tokens` (measured on every
 *     tested model, stream and non-stream; when both are sent, `max_tokens`
 *     wins). A payload with only `max_completion_tokens` is rewritten to
 *     `max_tokens`; when both are present `max_tokens` is kept and the ignored
 *     field is dropped, so the two fields can never disagree.
 *
 * The sanitizer is a pure function over a plain payload object, exported for
 * direct testing. The provider applies it to every payload it sends through
 * pi-ai's `onPayload` request-body hook (StreamOptions.onPayload), which the
 * bundled pi-ai exposes and awaits on both `stream` and `streamSimple`
 * (dist/api/openai-completions.js: `await options?.onPayload?.(params, model)`;
 * streamSimple forwards it through `buildBaseOptions` in dist/api/simple-options.js).
 */

/** Name used when a tool call carries no usable function name. */
const FALLBACK_TOOL_NAME = "function";

/**
 * `stream_options` is kept so the gateway reports usage in the stream. Flip
 * this single constant if a probe shows the gateway rejects the field.
 */
export const KEEP_STREAM_OPTIONS = true;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

/** Fold any content part into a schema-known text part (or drop empty thinking). */
function foldContentPart(part: unknown): Record<string, unknown> | undefined {
	if (!isPlainObject(part)) return undefined;
	if (part.type === "text") {
		return { type: "text", text: isString(part.text) ? part.text : String(part.text ?? "") };
	}
	if (part.type === "image_url") {
		return { type: "image_url", image_url: part.image_url };
	}
	if (part.type === "thinking") {
		// pi-ai's thinking block: keep readable reasoning as text, drop empties.
		const thinking = isString(part.thinking) ? part.thinking : "";
		if (thinking.trim().length === 0) return undefined;
		return { type: "text", text: thinking };
	}
	// Unknown type: fold to a deterministic text rendering so the body shape
	// cannot vary with what pi-ai puts in a content array.
	return { type: "text", text: JSON.stringify(part) };
}

/** Convert a pi-ai `toolCall` content block into a schema `tool_calls` entry. */
function toToolCall(block: Record<string, unknown>): Record<string, unknown> {
	const rawArgs = block.arguments;
	let argsJson: string;
	if (isString(rawArgs)) {
		argsJson = rawArgs;
	} else {
		try {
			argsJson = JSON.stringify(rawArgs ?? {});
		} catch {
			argsJson = "{}";
		}
	}
	const name = isString(block.name) && block.name.length > 0 ? block.name : FALLBACK_TOOL_NAME;
	return {
		id: isString(block.id) ? block.id : "",
		type: "function",
		function: { name, arguments: argsJson },
	};
}

/** Sanitize one message: strip reasoning_details and fold unknown content parts. */
function sanitizeMessage(message: unknown): Record<string, unknown> {
	if (!isPlainObject(message)) {
		return message as Record<string, unknown>;
	}
	if (message.role !== "assistant") {
		// Non-assistant messages can still carry unknown-typed parts (user).
		if (Array.isArray(message.content)) {
			const parts = message.content
				.map(foldContentPart)
				.filter((part): part is Record<string, unknown> => part !== undefined);
			return { ...message, content: parts };
		}
		return message;
	}

	const out: Record<string, unknown> = { ...message };
	delete out.reasoning_details;

	if (Array.isArray(out.content)) {
		const parts: Array<Record<string, unknown>> = [];
		const toolCalls: Array<Record<string, unknown>> = [];
		for (const part of out.content) {
			if (isPlainObject(part) && part.type === "toolCall") {
				toolCalls.push(toToolCall(part));
				continue;
			}
			const folded = foldContentPart(part);
			if (folded !== undefined) parts.push(folded);
		}
		// Normalize assistant content to the OpenAI convention: a plain string
		// when only text remains, an array when images are present, null when
		// nothing is left.
		if (parts.length === 0) {
			out.content = null;
		} else if (parts.every((p) => p.type === "text")) {
			const text = parts.map((p) => (isString(p.text) ? p.text : "")).join("");
			out.content = text.length > 0 ? text : null;
		} else {
			out.content = parts;
		}
		if (toolCalls.length > 0) {
			const existing = Array.isArray(out.tool_calls) ? out.tool_calls : [];
			out.tool_calls = [...existing, ...toolCalls];
		} else if (!Array.isArray(out.tool_calls)) {
			delete out.tool_calls;
		}
	}
	return out;
}

/**
 * Resolve a minted-id collision: the smallest free numeric suffix is appended
 * (`…_2`, `…_3`, …). The suffix is always appended, never folded into a
 * trailing number: the trailing `_1` in `call_lookup_0_1` is call position,
 * not a suffix, and rewriting it would corrupt the documented shape.
 * Deterministic and append-stable — never a counter, never randomness, never
 * a timestamp.
 */
function foldToFreeSuffix(id: string, blocked: Set<string>): string {
	if (!blocked.has(id)) return id;
	let n = 2;
	let candidate = `${id}_${n}`;
	while (blocked.has(candidate)) {
		n += 1;
		candidate = `${id}_${n}`;
	}
	return candidate;
}

/** Sort key of one `tools` entry: its function (or custom) name, else "". */
function toolSortKey(tool: unknown): string {
	if (!isPlainObject(tool)) return "";
	for (const field of ["function", "custom"]) {
		const spec = tool[field];
		if (isPlainObject(spec) && isString(spec.name)) return spec.name;
	}
	return "";
}

/** Canonical tool order: by name in code-unit order, never locale-dependent. */
function sortTools(tools: unknown[]): unknown[] {
	return tools
		.map((tool, index) => ({ tool, index, key: toolSortKey(tool) }))
		.sort((a, b) => {
			if (a.key === b.key) return a.index - b.index;
			return a.key < b.key ? -1 : 1;
		})
		.map((entry) => entry.tool);
}

function sanitizeToolName(name: unknown): string {
	if (!isString(name) || name.length === 0) return FALLBACK_TOOL_NAME;
	return name.replace(/[^a-zA-Z0-9_-]/g, "_") || FALLBACK_TOOL_NAME;
}

/**
 * Reconcile announced tool calls with the results that answer them, in one
 * ordered pass: empty ids are filled from the answering `tool` message when
 * that carries a real id, else minted from positions; a result with nothing
 * to bind to is dropped. Real ids are never rewritten. A minted id is
 * unique across the whole transcript: any id already carried by the payload
 * blocks it, resolved with the smallest free numeric suffix.
 */
function reconcileToolCalls(messages: unknown[]): unknown[] {
	// Transcript-wide id inventory: every id the payload already carries blocks
	// a future mint. Seeded once before the walk, so a mint can never collide.
	const seenIds = new Set<string>();
	for (const message of messages) {
		if (!isPlainObject(message)) continue;
		if (Array.isArray(message.tool_calls)) {
			for (const call of message.tool_calls) {
				if (isPlainObject(call) && isString(call.id) && call.id.length > 0) seenIds.add(call.id);
			}
		}
		if (message.role === "tool" && isString(message.tool_call_id) && message.tool_call_id.length > 0) {
			seenIds.add(message.tool_call_id);
		}
	}

	const reconciled: unknown[] = [];
	let announced: string[] = [];
	let cursor = 0;

	messages.forEach((message, index) => {
		if (!isPlainObject(message)) {
			announced = [];
			cursor = 0;
			reconciled.push(message);
			return;
		}

		if (message.role === "assistant") {
			const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
			if (calls.length === 0) {
				announced = [];
				cursor = 0;
				reconciled.push(message);
				return;
			}
			// The answers immediately follow in announcement order; a real result
			// id is preferred over inventing one.
			const resultIds: unknown[] = [];
			for (let j = index + 1; j < messages.length; j++) {
				const next = messages[j];
				if (!isPlainObject(next) || next.role !== "tool") break;
				resultIds.push(next.tool_call_id);
			}
			const normalized = calls.map((raw, callIndex) => {
				if (!isPlainObject(raw)) return raw;
				if (isString(raw.type) && raw.type !== "function") return raw;
				const fn = isPlainObject(raw.function) ? { ...raw.function } : {};
				const name = sanitizeToolName(fn.name);
				const resultId = resultIds[callIndex];
				const rawId = isString(raw.id) ? raw.id : "";
				const minted = rawId.length === 0 && !(isString(resultId) && resultId.length > 0);
				let id = rawId;
				if (id.length === 0 && isString(resultId) && resultId.length > 0) {
					// Adopt the answering result's real id.
					id = resultId;
				} else if (id.length === 0) {
					id = `call_${name}_${index}_${callIndex}`;
				}
				if (minted) {
					id = foldToFreeSuffix(id, seenIds);
				}
				seenIds.add(id);
				announced.push(id);
				return { ...raw, id, type: "function", function: { ...fn, name } };
			});
			cursor = 0;
			reconciled.push({ ...message, tool_calls: normalized });
			return;
		}

		if (message.role === "tool") {
			const target = announced[cursor];
			cursor += 1;
			if (isString(message.tool_call_id) && message.tool_call_id.length > 0) {
				reconciled.push(message);
				return;
			}
			if (target !== undefined && target.length > 0) {
				reconciled.push({ ...message, tool_call_id: target });
				return;
			}
			return; // Nothing to bind to: an empty id naming no call is dropped.
		}

		announced = [];
		cursor = 0;
		reconciled.push(message);
	});

	return reconciled;
}

const CWD_SECTION = /<cwd>\n[\s\S]*?\n<\/cwd>/g;

interface StandaloneSection {
	block: string;
	start: number;
	end: number;
}

/** Find a `<cwd>…</cwd>` block that occupies a whole `\n\n`-separated section. */
function findStandaloneCwdSection(text: string): StandaloneSection | undefined {
	CWD_SECTION.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = CWD_SECTION.exec(text)) !== null) {
		const start = match.index;
		const end = start + match[0].length;
		const beforeOk = start === 0 || text.slice(start - 2, start) === "\n\n";
		const afterOk = end === text.length || text.slice(end, end + 2) === "\n\n";
		if (beforeOk && afterOk) return { block: match[0], start, end };
	}
	return undefined;
}

/** Remove a section block together with one adjacent `\n\n` separator. */
function removeStandaloneSection(text: string, section: StandaloneSection): string {
	if (section.start >= 2 && text.slice(section.start - 2, section.start) === "\n\n") {
		return text.slice(0, section.start - 2) + text.slice(section.end);
	}
	if (text.slice(section.end, section.end + 2) === "\n\n") {
		return text.slice(0, section.start) + text.slice(section.end + 2);
	}
	return text.slice(0, section.start) + text.slice(section.end);
}

/**
 * Move the leading system message's `<cwd>` section to the end of the first
 * user message. The exact block is preserved, so no information is lost; only
 * its position changes, making the leading system prompt byte-identical across
 * sessions that differ only by working directory.
 */
function relocateCwdSection(messages: unknown[]): unknown[] {
	const lead = messages[0];
	if (
		!isPlainObject(lead) ||
		(lead.role !== "system" && lead.role !== "developer") ||
		!isString(lead.content)
	) {
		return messages;
	}
	const found = findStandaloneCwdSection(lead.content);
	if (!found) return messages;
	const userIndex = messages.findIndex(
		(message, index) => index > 0 && isPlainObject(message) && message.role === "user",
	);
	if (userIndex < 0) return messages;
	const user = messages[userIndex] as Record<string, unknown>;
	let userContent: unknown;
	if (isString(user.content)) {
		userContent = user.content.length > 0 ? `${user.content}\n\n${found.block}` : found.block;
	} else if (Array.isArray(user.content)) {
		userContent = [...user.content, { type: "text", text: found.block }];
	} else {
		return messages;
	}
	const next = messages.slice();
	next[0] = { ...lead, content: removeStandaloneSection(lead.content, found) };
	next[userIndex] = { ...user, content: userContent };
	return next;
}

/**
 * Rewrite an OpenAI-compatible `/chat/completions` payload so the body is
 * byte-identical on every replay of the same conversation. Returns the
 * payload unchanged when it has no `messages` array.
 */
export function sanitizeQdiv0Payload(payload: unknown): Record<string, unknown> {
	if (!isPlainObject(payload) || !Array.isArray(payload.messages)) {
		return payload as Record<string, unknown>;
	}

	const out: Record<string, unknown> = { ...payload };
	out.messages = relocateCwdSection(reconcileToolCalls(payload.messages.map(sanitizeMessage)));

	// 1. `store` is a behaviour switch, not data: always removed.
	delete out.store;
	// 4. An empty `tools` array changes nothing about the conversation.
	if (Array.isArray(out.tools) && out.tools.length === 0) {
		delete out.tools;
	}
	// 8. Same tool set, same order, whatever order Pi registered the tools in.
	if (Array.isArray(out.tools)) {
		out.tools = sortTools(out.tools);
	}
	// 10. Send the output cap as `max_tokens`, the only field the gateway honors.
	if (out.max_completion_tokens !== undefined) {
		if (out.max_tokens === undefined) out.max_tokens = out.max_completion_tokens;
		delete out.max_completion_tokens;
	}
	// 6. `stream_options` stays so the gateway reports streamed usage for the
	// cache-read accounting (flip KEEP_STREAM_OPTIONS to strip it again).
	if (!KEEP_STREAM_OPTIONS) {
		delete out.stream_options;
	}
	// 7. Drop undefined values so JSON.stringify cannot differ on how an
	// absent field is represented.
	for (const key of Object.keys(out)) {
		if (out[key] === undefined) delete out[key];
	}

	return out;
}
