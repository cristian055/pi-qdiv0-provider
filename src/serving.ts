import { confirmAction, type ConfirmContext } from "./confirm.ts";
import {
	errorText,
	MISSING_KEY_MESSAGE,
	personalKeyMessage,
	Qdiv0HttpError,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import { readQdiv0StoredCredential, type StoredCredentialReader } from "./provider.ts";

const SERVING_PATH = "/serving-endpoints";
const USAGE =
	"Usage: /qdiv0:serving-create <name> --instance <id> [--display-name <text>] [--type <target type>]";

export interface Qdiv0ServingCreateResultText {
	text: string;
	level: "info" | "warning" | "error";
}

export interface Qdiv0ServingOptions {
	fetchImpl?: typeof fetch;
	/** Overrides how the stored credential is read for the personal key. */
	readStoredCredential?: StoredCredentialReader;
	/** Active account id, sent as X-Account-Id when set. */
	accountId?: () => string | undefined;
}

export type RegisterServingCommandsOptions = Qdiv0ServingOptions;

export interface Qdiv0ServingCreateParams {
	name?: string;
	instance_id?: string;
	display_name?: string;
	target_type?: string;
	confirmed?: boolean;
}

export type Qdiv0ServingContext = Qdiv0KeyContext & ConfirmContext;

interface ParsedCreate {
	name: string;
	instanceId: string;
	displayName?: string;
	targetType?: string;
}

/** Splits on whitespace, keeping double-quoted segments together. */
function tokenize(args: string): string[] {
	const tokens: string[] = [];
	for (const match of args.matchAll(/"([^"]*)"|(\S+)/g)) tokens.push(match[1] ?? match[2] ?? "");
	return tokens;
}

function parseArgs(args: string): ParsedCreate | undefined {
	const tokens = tokenize(args);
	let name: string | undefined;
	let instanceId: string | undefined;
	let displayName: string | undefined;
	let targetType: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token === "--instance") instanceId = tokens[++i];
		else if (token === "--display-name") displayName = tokens[++i];
		else if (token === "--type") targetType = tokens[++i];
		else if (!token.startsWith("--") && name === undefined) name = token;
	}
	if (!name || !instanceId || instanceId.startsWith("--")) return undefined;
	return { name, instanceId, displayName, targetType };
}

function field(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "-";
}

function successText(payload: unknown): string {
	const endpoint = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
	return `Serving endpoint created: ${field(endpoint.name)} · id=${field(endpoint.id)} · state=${field(endpoint.state)} · enabled=${typeof endpoint.enabled === "boolean" ? endpoint.enabled : "-"}`;
}

async function createServing(
	parsed: ParsedCreate,
	ctx: Qdiv0ServingContext,
	options: Qdiv0ServingOptions,
	source: "command" | "tool",
	confirmed: boolean | undefined,
	signal: AbortSignal | undefined,
): Promise<Qdiv0ServingCreateResultText> {
	const gate = await confirmAction(ctx, {
		title: "Create qdiv0 serving endpoint",
		summary: `Publish model name "${parsed.name}" routing to instance ${parsed.instanceId}.`,
		consequence:
			"The gateway will serve this model name from that deployment, which is billed per second while it is active.",
		source,
		confirmed,
		signal,
	});
	if (!gate.ok) return { text: gate.text, level: gate.level };

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential ?? readQdiv0StoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };

	const target: Record<string, string> = { instance_id: parsed.instanceId };
	if (parsed.targetType) target.type = parsed.targetType;
	const body: Record<string, unknown> = { name: parsed.name };
	if (parsed.displayName) body.display_name = parsed.displayName;
	body.target = target;

	try {
		const payload = await qdiv0Request({
			apiKey,
			method: "POST",
			path: SERVING_PATH,
			body,
			accountId: options.accountId?.(),
			fetch: options.fetchImpl,
			signal,
			noun: "serving endpoints",
		});
		return { text: successText(payload), level: "info" };
	} catch (error) {
		if (error instanceof Qdiv0HttpError) {
			if (error.status === 401 || error.status === 403) {
				return { text: personalKeyMessage("serving endpoints", error.status), level: "error" };
			}
			if (error.status === 409) {
				return { text: `A serving endpoint named ${parsed.name} already exists`, level: "error" };
			}
		}
		return { text: errorText(error), level: "error" };
	}
}

/** Shared by the command (typed by a human) and the tool (invoked by the agent). */
export async function qdiv0ServingCreateResult(
	args: string,
	ctx: Qdiv0ServingContext,
	options: Qdiv0ServingOptions = {},
	signal?: AbortSignal,
): Promise<Qdiv0ServingCreateResultText> {
	const parsed = parseArgs(args);
	if (!parsed) return { text: USAGE, level: "warning" };
	return createServing(parsed, ctx, options, "command", undefined, signal);
}

export function registerServingCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (
					args: string,
					ctx: Qdiv0ServingContext & { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
				) => Promise<void>;
			},
		): void;
	},
	options: RegisterServingCommandsOptions = {},
): void {
	pi.registerCommand("qdiv0:serving-create", {
		description:
			"Create a qdiv0 serving endpoint: /qdiv0:serving-create <name> --instance <id> [--display-name <text>] [--type <type>]",
		handler: async (args, ctx) => {
			const result = await qdiv0ServingCreateResult(args, ctx, options);
			ctx.ui.notify(result.text, result.level);
		},
	});
}

interface Qdiv0ServingToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string }>;
		required: string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: Qdiv0ServingContext,
	): Promise<{ content: { type: "text"; text: string }[]; details: undefined }>;
}

function textResult(value: string, isError = false) {
	const result: { content: { type: "text"; text: string }[]; details: undefined; isError?: boolean } = {
		content: [{ type: "text" as const, text: value }],
		details: undefined,
	};
	if (isError) result.isError = true;
	return result;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function registerServingTools(
	pi: { registerTool(tool: Qdiv0ServingToolDefinition): void },
	options: Qdiv0ServingOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_serving_create",
		label: "qdiv0 Create Serving Endpoint",
		description:
			"Create a qdiv0 serving endpoint that publishes a model name routed to one of your deployments. Affects what the gateway serves and the deployment is billed per second while active. Requires confirmed=true and the user's approval in the Pi UI.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Model name to publish (must be unique)." },
				instance_id: { type: "string", description: "Id of the deployment the endpoint routes to." },
				display_name: { type: "string", description: "Optional human-readable name." },
				target_type: { type: "string", description: "Optional target type." },
				confirmed: {
					type: "boolean",
					description: "Set true only after the user agreed in chat. The Pi UI still asks for approval.",
				},
			},
			required: ["name", "instance_id", "confirmed"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const name = optionalString(params.name);
			const instanceId = optionalString(params.instance_id);
			if (!name || !instanceId) return textResult("name and instance_id are required.", true);
			const result = await createServing(
				{
					name,
					instanceId,
					displayName: optionalString(params.display_name),
					targetType: optionalString(params.target_type),
				},
				ctx,
				options,
				"tool",
				params.confirmed === true,
				signal,
			);
			return textResult(result.text, result.level !== "info");
		},
	});
}
