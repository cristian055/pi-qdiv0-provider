import type { CreditsContext } from "./credits.ts";
import { confirmAction, type ConfirmContext } from "./confirm.ts";
import {
	Qdiv0HttpError,
	errorText,
	MISSING_KEY_MESSAGE,
	pathSegment,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
	type Qdiv0KeyContext,
} from "./http.ts";
import type { StoredCredentialReader } from "./provider.ts";
import { getActiveSpendTracker, type SpendTracker } from "./spend.ts";

const MAX_REPLICAS = 20;
const USAGE = `Usage: /qdiv0:scale <deployment-id> <replicas>  (replicas: integer 0-${MAX_REPLICAS})`;

export interface ScaleOptions {
	fetchImpl?: typeof fetch;
	readStoredCredential?: StoredCredentialReader;
	/** The active account, sent as X-Account-Id when it returns a value. */
	accountId?: () => string | undefined;
	/** "command" is typed by a human; "tool" needs confirmed === true. Defaults to "command". */
	source?: "command" | "tool";
	confirmed?: boolean;
	/** Shared spend tracker; defaults to the extension's active tracker. */
	spend?: SpendTracker;
}

export type ScaleContext = Qdiv0KeyContext & ConfirmContext;

export interface ScaleResult {
	text: string;
	level: "info" | "warning" | "error";
}

function warn(text: string): ScaleResult {
	return { text, level: "warning" };
}

function price(value: unknown): string | undefined {
	return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(4)} €/h` : undefined;
}

/** Scales a deployment's replica set after confirmation; shared by the command and the tool. */
export async function qdiv0ScaleResult(
	args: string,
	ctx: ScaleContext,
	options: ScaleOptions = {},
	signal?: AbortSignal,
): Promise<ScaleResult> {
	const tokens = args.trim().split(/\s+/).filter((t) => t.length > 0);
	if (tokens.length !== 2) return warn(USAGE);
	const id = tokens[0]!;
	const replicasText = tokens[1]!;
	if (!/^\d+$/.test(replicasText) || Number(replicasText) > MAX_REPLICAS) {
		return warn(`Replicas must be an integer from 0 to ${MAX_REPLICAS}. ${USAGE}`);
	}
	const replicas = Number(replicasText);

	const apiKey = await resolveQdiv0UserKey(ctx, options.readStoredCredential);
	if (!apiKey) return { text: MISSING_KEY_MESSAGE, level: "warning" };
	const common = {
		apiKey,
		fetch: options.fetchImpl,
		accountId: options.accountId?.(),
		signal,
	};

	try {
		const found = (await qdiv0Request({
			...common,
			method: "GET",
			path: `/instances/${pathSegment(id)}`,
			noun: "deployment",
		})) as { replica_set_id?: unknown; public_price_per_hour_eur?: unknown } | undefined;
		const replicaSetId = found?.replica_set_id;
		if (typeof replicaSetId !== "string" || replicaSetId.length === 0) {
			return warn(`Deployment ${id} has no replica set to scale; nothing was changed.`);
		}

		const hourly = price(found?.public_price_per_hour_eur);
		const total =
			typeof found?.public_price_per_hour_eur === "number"
				? price(found.public_price_per_hour_eur * replicas)
				: undefined;
		const priceNote = hourly
			? `Current price ${hourly} per replica; at ${replicas} replica(s) that is ${total}.`
			: "Current hourly price is unknown.";
		const decision = await confirmAction(ctx, {
			title: `Scale deployment ${id}`,
			summary: `Set ${replicas} replica(s) for deployment ${id}. ${priceNote}`,
			consequence:
				replicas === 0
					? "Scaling to 0 stops serving requests. Active replicas are billed per second."
					: "More replicas multiply the cost; active replicas are billed per second.",
			signal,
			source: options.source ?? "command",
			confirmed: options.confirmed,
		});
		if (!decision.ok) return { text: decision.text, level: decision.level };

		(options.spend ?? getActiveSpendTracker()).recordDeploymentAction({
			kind: "qdiv0_scale",
			model: `deployment ${id}`,
			...(total ? { priceInfo: total } : hourly ? { priceInfo: hourly } : {}),
		});
		await qdiv0Request({
			...common,
			method: "POST",
			path: `/replica-sets/${pathSegment(replicaSetId)}/scale`,
			body: { desired_replicas: replicas },
			noun: "deployment scale",
		});
		return { text: `Deployment ${id} scaled to ${replicas} replica(s).`, level: "info" };
	} catch (error) {
		if (error instanceof Qdiv0HttpError && (error.status === 401 || error.status === 403)) {
			return { text: personalKeyMessage("deployments", error.status), level: "error" };
		}
		return { text: `Could not scale deployment: ${errorText(error)}`, level: "error" };
	}
}

export function registerScaleCommands(
	pi: {
		registerCommand(
			name: string,
			options: {
				description: string;
				handler: (args: string, ctx: CreditsContext & ConfirmContext) => Promise<void>;
			},
		): void;
	},
	options: ScaleOptions = {},
): void {
	pi.registerCommand("qdiv0:scale", {
		description: "Scale a qdiv0 deployment's replicas (asks for confirmation)",
		handler: async (args, ctx) => {
			const result = await qdiv0ScaleResult(args, ctx, { ...options, source: "command" });
			ctx.ui.notify(result.text, result.level);
		},
	});
}

interface ToolParameters {
	type: "object";
	properties: Record<string, { type: string; description: string }>;
	required?: readonly string[];
	additionalProperties: false;
}

export interface ScaleToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: ToolParameters;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ScaleContext,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }>;
}

const SCALE_PARAMETERS: ToolParameters = {
	type: "object",
	properties: {
		id: { type: "string", description: "Deployment id, as listed by qdiv0_deployments." },
		replicas: { type: "integer", description: `Desired replica count, 0-${MAX_REPLICAS}.` },
		confirmed: {
			type: "boolean",
			description: "Set true only after the user agreed in chat. Pi still asks the user to confirm.",
		},
	},
	required: ["id", "replicas", "confirmed"],
	additionalProperties: false,
};

function toolText(text: string, isError = false) {
	const result: { content: { type: "text"; text: string }[]; details: undefined; isError?: boolean } = {
		content: [{ type: "text" as const, text }],
		details: undefined,
	};
	if (isError) result.isError = true;
	return result;
}

export function registerScaleTools(
	pi: { registerTool(tool: ScaleToolDefinition): void },
	options: ScaleOptions = {},
): void {
	pi.registerTool({
		name: "qdiv0_scale",
		label: "qdiv0 Scale",
		description:
			"Scale a qdiv0 deployment's replicas (0-20). Costs money (billed per second): requires confirmed=true and the user's approval in Pi's UI.",
		parameters: SCALE_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const id = typeof params.id === "string" ? params.id.trim() : "";
			if (id.length === 0 || /\s/.test(id)) return toolText("A single deployment id is required.", true);
			if (typeof params.replicas !== "number" || !Number.isInteger(params.replicas)) {
				return toolText(`replicas must be an integer from 0 to ${MAX_REPLICAS}.`, true);
			}
			const result = await qdiv0ScaleResult(
				`${id} ${params.replicas}`,
				ctx,
				{ ...options, source: "tool", confirmed: params.confirmed === true },
				signal,
			);
			return toolText(result.text, result.level !== "info");
		},
	});
}
