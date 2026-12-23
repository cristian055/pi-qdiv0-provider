import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "./catalog.ts";
import { registerCacheWarming } from "./cache-warming.ts";
import { registerDiagnosticsCommand } from "./failure-recovery.ts";
import { registerCreditsCommand, type CreditsContext } from "./credits.ts";
import { registerDeploymentsCommands } from "./deployments.ts";
import { registerImageCommands, registerImageTools } from "./image.ts";
import { registerImageEditCommands, registerImageEditTools } from "./image-edit.ts";
import { registerSpeechCommands, registerSpeechTools } from "./speech.ts";
import { registerTranscribeCommands, registerTranscribeTools } from "./transcribe.ts";
import { registerDocumentTools, type Qdiv0UsageRecord } from "./documents.ts";
import { qdiv0ActiveAccount, registerAccountsCommands, registerAccountsTools } from "./accounts.ts";
import { registerApiKeysCommands, registerApiKeysTools } from "./api-keys.ts";
import { registerAutoResetCommand } from "./auto-reset-command.ts";
import { registerBillingCommands, registerBillingTools } from "./billing.ts";
import { fileResetCoordination } from "./reset-coordination.ts";
import {
	createResetOfferState,
	errorMessageWithResetHint,
	registerResetOffer,
	type ResetOfferHost,
} from "./reset-offer.ts";
import { registerInstanceCreateCommands, registerInstanceCreateTools } from "./instance-create.ts";
import { registerInstanceLifecycleCommands, registerInstanceLifecycleTools } from "./instance-lifecycle.ts";
import { registerInstanceReadCommands, registerInstanceReadTools } from "./instance-read.ts";
import { registerInstanceUpdateCommands, registerInstanceUpdateTools } from "./instance-update.ts";
import { initModelFilterAgentDir, registerModelFilterCommands } from "./model-filter.ts";
import { registerModelsCommands, registerModelsTools } from "./models.ts";
import { registerScaleCommands, registerScaleTools } from "./scale.ts";
import { registerServingCommands, registerServingTools } from "./serving.ts";
import { registerWaitCommands, registerWaitTools } from "./wait.ts";
import { registerVideoCommands, registerVideoTools } from "./video.ts";
import { registerWebSearchTools } from "./web-search.ts";
import {
	QDIV0_SOFT_BUDGET_ENV,
	createChatSpendGate,
	createSpendTracker,
	parseSoftBudget,
	registerSpendCommands,
	registerSpendHooks,
	registerSpendTools,
	setActiveSpendTracker,
} from "./spend.ts";
import { registerStatsCommands, registerStatsTools } from "./stats-cli.ts";
import { createToolSurface, type Qdiv0ToolInfo } from "./tool-exposure.ts";
import { registerToolResultCap } from "./tool-result-cap.ts";
import { registerDeploymentsTools, type Qdiv0ToolDefinition } from "./tools.ts";
import {
	QDIV0_API_KEY_ENV,
	createQdiv0Provider,
	getSnapshotModels,
	qdiv0SnapshotModelIds,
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
	appendUsage?(record: Qdiv0UsageRecord): void;
	on?(event: string, handler: (...args: any[]) => unknown): void;
	getActiveTools?(): string[];
	getAllTools?(): Qdiv0ToolInfo[];
	setActiveTools?(names: string[]): void;
	sendMessage?(
		message: { customType: string; content: string; display?: boolean },
		options?: { triggerTurn?: boolean },
	): void;
}

export interface ExtensionDeps {
	createProvider?: () => Promise<Qdiv0Provider>;
	fetchImpl?: typeof fetch;
}

export default async function qdiv0ProviderExtension(
	pi: ExtensionAPI,
	deps: ExtensionDeps = {},
): Promise<void> {
	const accountId = () => qdiv0ActiveAccount.get();
	// Resolves the agent directory the model filter file lives in before any model list is built.
	await initModelFilterAgentDir();
	const spendTracker = createSpendTracker({
		budgetAiCredits: parseSoftBudget(process.env[QDIV0_SOFT_BUDGET_ENV]),
	});
	setActiveSpendTracker(spendTracker);
	const spendContextHolder: { current?: any } = {};
	registerSpendHooks(pi, spendTracker, { contextHolder: spendContextHolder });
	// Registered before the provider so the legacy fallback path keeps the cache warm too.
	registerCacheWarming(pi);
	// Caps oversized new tool results before they enter the transcript (cache-safe: no history rewrite).
	registerToolResultCap(pi);
	// Shared so one failed request does at most one reset lookup across rewrite and modal.
	const resetOfferState = createResetOfferState();
	// One reset restores the whole account: every Pi session on this machine shares the
	// redeem signal and lock, so waiting sessions resume and none spends a second reset.
	const resetCoordination = fileResetCoordination();
	// SAFETY: ExtensionAPI.on/sendMessage have the same runtime shape the offer hooks call.
	registerResetOffer(pi as ResetOfferHost, {
		fetchImpl: deps.fetchImpl,
		accountId,
		state: resetOfferState,
		coordination: resetCoordination,
	});
	let currentProvider: Qdiv0Provider | undefined;
	if (typeof pi.registerCommand === "function") {
		const commandPi = { registerCommand: pi.registerCommand.bind(pi) };
		registerSpendCommands(commandPi, { tracker: spendTracker });
		registerStatsCommands(commandPi);
		registerCreditsCommand(commandPi, { fetchImpl: deps.fetchImpl });
		registerDeploymentsCommands(commandPi, { fetchImpl: deps.fetchImpl, accountId });
		const opts = { fetchImpl: deps.fetchImpl, accountId, spend: spendTracker };
		registerAccountsCommands(commandPi, opts);
		registerModelsCommands(commandPi, opts);
		registerModelFilterCommands(commandPi, {
			listModelIds: () =>
				currentProvider?.getCatalogModels?.().map((model) => model.id) ?? qdiv0SnapshotModelIds(),
		});
		registerServingCommands(commandPi, opts);
		registerBillingCommands(commandPi, { ...opts, coordination: resetCoordination });
		registerAutoResetCommand(commandPi, opts);
		registerInstanceReadCommands(commandPi, opts);
		registerInstanceCreateCommands(commandPi, opts);
		registerInstanceLifecycleCommands(commandPi, opts);
		registerInstanceUpdateCommands(commandPi, opts);
		registerScaleCommands(commandPi, opts);
		registerApiKeysCommands(commandPi, opts);
		registerWaitCommands(commandPi, opts);
		registerVideoCommands(commandPi, opts);
		registerImageCommands(commandPi, opts);
		registerImageEditCommands(commandPi, opts);
		registerSpeechCommands(commandPi, opts);
		registerTranscribeCommands(commandPi, opts);
		registerDiagnosticsCommand(commandPi);
	}

	if (typeof pi.registerTool === "function") {
		// Daily qdiv0 tools stay direct; infrequent ones are deferred and discovered through Pi's
		// tool_search, with a direct fallback on hosts without that discovery surface.
		const toolSurface = createToolSurface({
			registerTool: (tool) => pi.registerTool!(tool),
			on: typeof pi.on === "function" ? pi.on.bind(pi) : undefined,
			getAllTools: typeof pi.getAllTools === "function" ? pi.getAllTools.bind(pi) : undefined,
			getActiveTools: typeof pi.getActiveTools === "function" ? pi.getActiveTools.bind(pi) : undefined,
			setActiveTools: typeof pi.setActiveTools === "function" ? pi.setActiveTools.bind(pi) : undefined,
		});
		const toolPi = {
			registerTool: (tool: Qdiv0ToolDefinition) => void toolSurface.register(tool),
			appendUsage: (record: Qdiv0UsageRecord) => {
				try {
					spendTracker.recordAuxiliaryUsage(record as never);
				} catch {
					// Spend tracking must never fail the tool.
				}
				if (typeof pi.appendUsage === "function") pi.appendUsage(record);
			},
		};
		if (typeof pi.on === "function") {
			pi.on("session_start", () => {
				toolSurface.ensureDiscovery();
			});
			// Re-check on every prompt: codemode can be turned on or off mid-session, and the check
			// is idempotent (no setActiveTools call when the state is already right).
			pi.on("before_agent_start", () => {
				toolSurface.ensureDiscovery();
			});
		}
		registerSpendTools(toolPi, { tracker: spendTracker });
		registerStatsTools(toolPi);
		const opts = { fetchImpl: deps.fetchImpl, accountId, spend: spendTracker };
		registerDeploymentsTools(toolPi, { fetchImpl: deps.fetchImpl, accountId });
		registerDocumentTools(toolPi, { fetchImpl: deps.fetchImpl, spend: spendTracker });
		registerAccountsTools(toolPi, opts);
		registerModelsTools(toolPi, opts);
		registerServingTools(toolPi, opts);
		registerBillingTools(toolPi, { ...opts, coordination: resetCoordination });
		registerInstanceReadTools(toolPi, opts);
		registerInstanceCreateTools(toolPi, opts);
		registerInstanceLifecycleTools(toolPi, opts);
		registerInstanceUpdateTools(toolPi, opts);
		registerScaleTools(toolPi, opts);
		registerApiKeysTools(toolPi, opts);
		registerWaitTools(toolPi, opts);
		registerVideoTools(toolPi, opts);
		registerImageTools(toolPi, opts);
		registerImageEditTools(toolPi, opts);
		registerSpeechTools(toolPi, opts);
		registerTranscribeTools(toolPi, opts);
		registerWebSearchTools(toolPi, { fetchImpl: deps.fetchImpl, spend: spendTracker });
	}

	const buildProvider =
		deps.createProvider ??
		(() =>
			createQdiv0Provider({
				spendGate: createChatSpendGate(spendTracker, () => spendContextHolder.current),
				rewriteErrorMessage: (message) =>
					errorMessageWithResetHint(message, {
						fetchImpl: deps.fetchImpl,
						accountId,
						state: resetOfferState,
					}),
			}));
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

	currentProvider = provider;
	pi.registerProvider(provider);
}
