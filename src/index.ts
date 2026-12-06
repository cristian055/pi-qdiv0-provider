import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "./catalog.ts";
import { registerCreditsCommand, type CreditsContext } from "./credits.ts";
import { registerDeploymentsCommands } from "./deployments.ts";
import { registerDeploymentsTools, type Qdiv0ToolDefinition } from "./tools.ts";
import {
	QDIV0_API_KEY_ENV,
	createQdiv0Provider,
	getSnapshotModels,
	type Qdiv0Provider,
} from "./provider.ts";

export interface ExtensionAPI {
	registerProvider(provider: Qdiv0Provider): void;
	registerProvider(id: string, config: Record<string, unknown>): void;
	registerCommand?(
		name: string,
		options: {
			description: string;
			handler: (args: string, ctx: CreditsContext) => Promise<void>;
		},
	): void;
	registerTool?(tool: Qdiv0ToolDefinition): void;
}

export interface ExtensionDeps {
	createProvider?: () => Promise<Qdiv0Provider>;
	fetchImpl?: typeof fetch;
}

export default async function qdiv0ProviderExtension(
	pi: ExtensionAPI,
	deps: ExtensionDeps = {},
): Promise<void> {
	if (typeof pi.registerCommand === "function") {
		const commandPi = { registerCommand: pi.registerCommand.bind(pi) };
		registerCreditsCommand(commandPi, { fetchImpl: deps.fetchImpl });
		registerDeploymentsCommands(commandPi, { fetchImpl: deps.fetchImpl });
	}

	if (typeof pi.registerTool === "function") {
		registerDeploymentsTools({ registerTool: pi.registerTool.bind(pi) }, { fetchImpl: deps.fetchImpl });
	}

	const buildProvider = deps.createProvider ?? (() => createQdiv0Provider());
	let provider: Qdiv0Provider;
	try {
		provider = await buildProvider();
	} catch (error) {
		console.warn(
			`[pi-qdiv0-provider] native provider path failed (${error instanceof Error ? error.message : String(error)}); falling back to legacy config form (env-var auth only).`,
		);
		pi.registerProvider(QDIV0_PROVIDER_ID, {
			name: QDIV0_PROVIDER_ID,
			baseUrl: QDIV0_BASE_URL,
			apiKey: `$${QDIV0_API_KEY_ENV}`,
			api: "openai-completions",
			models: getSnapshotModels(),
		});
		return;
	}

	pi.registerProvider(provider);
}
