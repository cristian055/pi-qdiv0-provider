import { QDIV0_PROVIDER_ID, liveCreditPrice } from "./catalog.ts";
import { confirmAction, type ConfirmContext } from "./confirm.ts";
import type { Qdiv0UsageRecord } from "./documents.ts";
import { SNAPSHOT_CREDITS, type Qdiv0CreditEntry } from "./snapshot.ts";
import type { Qdiv0ToolDefinition } from "./tools.ts";

export const QDIV0_SOFT_BUDGET_ENV = "QDIV0_SOFT_BUDGET" as const;
export const SPEND_BUDGET_USAGE = "Usage: /qdiv0:budget [<ai credits>|off]";

export type SpendCategory = "chat" | "auxiliary" | "media" | "deployment";
export type SpendCurrency = "ai_credits" | "eur";

export interface SpendTokens {
	input: number;
	cachedInput: number;
	output: number;
	reasoning: number;
	reasoningReported: boolean;
	total: number;
}

export interface SpendCost {
	input: number;
	cachedInput: number;
	output: number;
	total: number;
}

export interface SpendEntry {
	requestId: string;
	turn: number;
	category: SpendCategory;
	kind: string;
	model: string;
	currency: SpendCurrency;
	priced: boolean;
	tokens?: SpendTokens;
	cost?: SpendCost;
	note?: string;
	priceInfo?: string;
}

export interface ChatUsageRecord {
	requestId?: string;
	responseId?: string;
	model: string;
	timestamp?: number;
	stopReason?: string;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		reasoning?: number;
		totalTokens?: number;
	};
}

export type AuxiliaryUsageRecord = Partial<Qdiv0UsageRecord> & {
	requestId?: string;
	model: string;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		reasoning?: number;
		totalTokens?: number;
	};
	note?: string;
};

export interface ModelPrice {
	input: number;
	output: number;
	cachedInput?: number;
	cacheWrite?: number;
}

export interface BudgetCheckAllowed {
	allowed: true;
}

export interface BudgetCheckNeedsConfirmation {
	allowed: false;
	reason: "over-budget" | "unpriced" | "unpriced-exposure";
	message: string;
	knownCredits: number;
	estimatedCredits?: number;
	remainingCredits: number;
	budgetCredits: number;
}

export type BudgetCheck = BudgetCheckAllowed | BudgetCheckNeedsConfirmation;

export interface SpendSummary {
	budget: { aiCredits?: number };
	turns: Array<{
		turn: number;
		requests: number;
		unpriced: number;
		tokens: { input: number; cachedInput: number; output: number; reasoning: number };
		aiCredits: { known: number; input: number; cachedInput: number; output: number };
		eur: { known: number };
	}>;
	session: {
		requests: number;
		turns: number;
		tokens: { input: number; cachedInput: number; output: number; reasoning: number };
		aiCredits: { known: number; input: number; cachedInput: number; output: number; unpriced: number };
		eur: { known: number; unpriced: number };
	};
}

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function formatCredits(value: number): string {
	return value.toFixed(6);
}

function formatEur(value: number): string {
	return value.toFixed(4);
}

function formatBudget(value: number): string {
	return String(value);
}

/** Parses a soft budget value from the environment; "off", blank and invalid values mean no budget. */
export function parseSoftBudget(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || /^(off|none)$/i.test(trimmed)) return undefined;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function priceFromCreditEntry(entry: Qdiv0CreditEntry): ModelPrice {
	const price: ModelPrice = {
		input: entry.input_per_million,
		output: entry.output_per_million,
	};
	if (typeof entry.cached_input_per_million === "number" && Number.isFinite(entry.cached_input_per_million)) {
		price.cachedInput = entry.cached_input_per_million;
	}
	return price;
}

export function bundledPriceForModel(modelId: string): ModelPrice | undefined {
	if (modelId.startsWith("unlimited:")) {
		return { input: 0, output: 0, cachedInput: 0 };
	}
	const entry = SNAPSHOT_CREDITS.get(modelId);
	return entry ? priceFromCreditEntry(entry) : undefined;
}

export function livePriceForModel(modelId: string): ModelPrice | undefined {
	const entry = liveCreditPrice(modelId);
	return entry ? priceFromCreditEntry(entry) : undefined;
}

/** Official token price for a qdiv0 chat model; undefined when no official price is published. */
export function priceForModel(modelId: string): ModelPrice | undefined {
	if (modelId.startsWith("unlimited:")) {
		return { input: 0, output: 0, cachedInput: 0 };
	}
	return livePriceForModel(modelId) ?? bundledPriceForModel(modelId);
}

export type TokenPricingResult =
	| {
			priced: true;
			cost: { input: number; cachedInput: number; cacheWrite: number; output: number; total: number };
			baseline: number;
		}
	| { priced: false; note: string };

/** Shared per-million-token credit cost math; baseline prices cached input at the full input rate. */
export function priceTokenCounts(
	price: ModelPrice | undefined,
	tokens: { input: number; cachedInput: number; cacheWrite?: number; output: number },
): TokenPricingResult {
	if (!price) return { priced: false, note: "price not published" };
	if (tokens.cachedInput > 0 && price.cachedInput === undefined) {
		return { priced: false, note: "cached-input price not published" };
	}
	if ((tokens.cacheWrite ?? 0) > 0 && price.cacheWrite === undefined) {
		return { priced: false, note: "cache-write price not published" };
	}
	const input = (tokens.input * price.input) / 1_000_000;
	const cachedInput = (tokens.cachedInput * (price.cachedInput ?? 0)) / 1_000_000;
	const cacheWrite = ((tokens.cacheWrite ?? 0) * (price.cacheWrite ?? 0)) / 1_000_000;
	const output = (tokens.output * price.output) / 1_000_000;
	const total = input + cachedInput + cacheWrite + output;
	return {
		priced: true,
		cost: { input, cachedInput, cacheWrite, output, total },
		baseline: total - cachedInput + (tokens.cachedInput * price.input) / 1_000_000,
	};
}

function priceTokens(
	modelId: string,
	tokens: SpendTokens,
	forceFree = false,
): { priced: boolean; cost?: SpendCost; note?: string } {
	if (forceFree || modelId.startsWith("unlimited:")) {
		return {
			priced: true,
			cost: { input: 0, cachedInput: 0, output: 0, total: 0 },
		};
	}
	const result = priceTokenCounts(priceForModel(modelId), tokens);
	if (!result.priced) return result;
	const { input, cachedInput, output, total } = result.cost;
	return { priced: true, cost: { input, cachedInput, output, total } };
}

function buildTokens(input: {
	input?: number;
	output?: number;
	cacheRead?: number;
	reasoning?: number;
	totalTokens?: number;
}): SpendTokens {
	const inputTokens = finite(input.input) ?? 0;
	const outputTokens = finite(input.output) ?? 0;
	const cachedInput = finite(input.cacheRead) ?? 0;
	const reasoning = finite(input.reasoning) ?? 0;
	const total = finite(input.totalTokens) ?? inputTokens + cachedInput + outputTokens;
	return {
		input: inputTokens,
		cachedInput,
		output: outputTokens,
		reasoning,
		reasoningReported: finite(input.reasoning) !== undefined,
		total,
	};
}

export interface SpendTrackerOptions {
	budgetAiCredits?: number;
}

export class SpendTracker {
	private readonly entriesList: SpendEntry[] = [];
	private readonly seenRequestIds = new Set<string>();
	private readonly seenAuxiliaryObjects = new WeakSet<object>();
	private readonly configuredBudget?: number;
	private currentBudget: number | undefined;
	private turn = 1;
	private sequence = 0;

	constructor(options: SpendTrackerOptions = {}) {
		this.configuredBudget = parseSoftBudget(options.budgetAiCredits);
		this.currentBudget = this.configuredBudget;
	}

	budgetStatus(): { aiCredits?: number } {
		return this.currentBudget === undefined ? {} : { aiCredits: this.currentBudget };
	}

	setBudget(aiCredits: number | undefined): void {
		this.currentBudget = parseSoftBudget(aiCredits);
	}

	reloadBudgetFromEnv(env: Record<string, string | undefined> = process.env): void {
		const effective = parseSoftBudget(env[QDIV0_SOFT_BUDGET_ENV]) ?? this.configuredBudget;
		this.currentBudget = effective;
	}

	resetSession(env: Record<string, string | undefined> = process.env): void {
		this.entriesList.length = 0;
		this.seenRequestIds.clear();
		this.turn = 1;
		this.sequence = 0;
		this.reloadBudgetFromEnv(env);
	}

	beginTurn(): number {
		if (this.entriesList.some((entry) => entry.turn === this.turn)) this.turn += 1;
		return this.turn;
	}

	currentTurn(): number {
		return this.turn;
	}

	entries(): readonly SpendEntry[] {
		return this.entriesList;
	}

	private nextId(prefix: string): string {
		this.sequence += 1;
		return `${prefix}:${this.turn}:${this.sequence}`;
	}

	record(entry: SpendEntry): boolean {
		if (this.seenRequestIds.has(entry.requestId)) return false;
		this.seenRequestIds.add(entry.requestId);
		this.entriesList.push(entry);
		return true;
	}

	recordChatUsage(record: ChatUsageRecord): boolean {
		const requestId =
			record.requestId ??
			record.responseId ??
			`chat:${record.model}:${record.timestamp ?? 0}:${record.stopReason ?? ""}:${record.usage?.input ?? 0}:${record.usage?.output ?? 0}:${record.usage?.cacheRead ?? 0}:${record.usage?.totalTokens ?? 0}`;
		if (this.seenRequestIds.has(requestId)) return false;
		const free = record.model.startsWith("unlimited:");
		const hasUsage = record.usage !== undefined;
		const tokens = hasUsage ? buildTokens(record.usage ?? {}) : undefined;
		let priced = false;
		let cost: SpendCost | undefined;
		let note: string | undefined;
		if (hasUsage) {
			const result = priceTokens(record.model, tokens!, free);
			priced = result.priced;
			cost = result.cost;
			note = result.note;
		} else if (free) {
			priced = true;
			cost = { input: 0, cachedInput: 0, output: 0, total: 0 };
		} else {
			note = "usage not reported";
		}
		return this.record({
			requestId,
			turn: this.turn,
			category: "chat",
			kind: "chat",
			model: record.model,
			currency: "ai_credits",
			priced,
			...(tokens ? { tokens } : {}),
			...(cost ? { cost } : {}),
			...(note ? { note } : {}),
		});
	}

	recordAuxiliaryUsage(record: AuxiliaryUsageRecord): boolean {
		if (this.seenAuxiliaryObjects.has(record)) return false;
		this.seenAuxiliaryObjects.add(record);
		const requestId = record.requestId ?? this.nextId("aux");
		if (this.seenRequestIds.has(requestId)) return false;
		const kind = record.note ?? record.kind ?? "auxiliary";
		const tokens = buildTokens({
			input: record.usage?.input,
			output: record.usage?.output,
			cacheRead: record.usage?.cacheRead,
			reasoning: record.usage?.reasoning,
			totalTokens: record.usage?.totalTokens,
		});
		const result = priceTokens(record.model, tokens);
		return this.record({
			requestId,
			turn: this.turn,
			category: "auxiliary",
			kind,
			model: record.model,
			currency: "ai_credits",
			priced: result.priced,
			tokens,
			...(result.cost ? { cost: result.cost } : {}),
			...(result.note ? { note: result.note } : {}),
		});
	}

	recordMediaAttempt(input: {
		requestId?: string;
		kind: string;
		model: string;
		priced?: boolean;
		cost?: SpendCost;
		tokens?: SpendTokens;
		note?: string;
		priceInfo?: string;
		currency?: SpendCurrency;
	}): boolean {
		const requestId = input.requestId ?? this.nextId("media");
		const free = input.model.startsWith("unlimited:");
		const currency =
			input.currency ?? (free || input.model.startsWith("subscription:") ? "ai_credits" : "eur");
		let priced = input.priced ?? false;
		let cost = input.cost;
		let note = input.note;
		if (free) {
			priced = true;
			cost = { input: 0, cachedInput: 0, output: 0, total: 0 };
			note = undefined;
		} else if (!priced) {
			note = note ?? "price not reported by gateway";
		}
		return this.record({
			requestId,
			turn: this.turn,
			category: "media",
			kind: input.kind,
			model: input.model,
			currency,
			priced,
			...(input.tokens ? { tokens: input.tokens } : {}),
			...(cost ? { cost } : {}),
			...(note ? { note } : {}),
			...(input.priceInfo ? { priceInfo: input.priceInfo } : {}),
		});
	}

	recordDeploymentAction(input: {
		requestId?: string;
		kind: string;
		model?: string;
		priceInfo?: string;
		note?: string;
		currency?: SpendCurrency;
	}): boolean {
		const requestId = input.requestId ?? this.nextId("deployment");
		return this.record({
			requestId,
			turn: this.turn,
			category: "deployment",
			kind: input.kind,
			model: input.model ?? "deployment",
			currency: input.currency ?? "eur",
			priced: false,
			note: input.note ?? "not measured usage",
			...(input.priceInfo ? { priceInfo: input.priceInfo } : {}),
		});
	}

	private sums() {
		let aiKnown = 0;
		let eurKnown = 0;
		let aiInput = 0;
		let aiCachedInput = 0;
		let aiOutput = 0;
		for (const entry of this.entriesList) {
			if (!entry.priced || !entry.cost) continue;
			if (entry.currency === "ai_credits") {
				aiKnown += entry.cost.total;
				aiInput += entry.cost.input;
				aiCachedInput += entry.cost.cachedInput;
				aiOutput += entry.cost.output;
			} else {
				eurKnown += entry.cost.total;
			}
		}
		return { aiKnown, eurKnown, aiInput, aiCachedInput, aiOutput };
	}

	checkBudget(input: {
		model?: string;
		estimatedCredits?: number;
		unpriced?: boolean;
		free?: boolean;
	} = {}): BudgetCheck {
		const budget = this.currentBudget;
		if (budget === undefined) return { allowed: true };
		const free = input.free === true || (input.model !== undefined && input.model.startsWith("unlimited:"));
		if (free) return { allowed: true };
		const knownCredits = this.sums().aiKnown;
		const remainingCredits = budget - knownCredits;
		const unpricedAiCredits = this.entriesList.filter(
			(entry) => entry.currency === "ai_credits" && !entry.priced,
		).length;
		if (unpricedAiCredits > 0) {
			return {
				allowed: false,
				reason: "unpriced-exposure",
				message: `Soft budget: prior unpriced AI-credit usage (${unpricedAiCredits} ${unpricedAiCredits === 1 ? "request" : "requests"}) has unknown cost; this billable action may exceed ${formatBudget(budget)} AI credits (known spend ${formatCredits(knownCredits)}, remaining ${formatCredits(remainingCredits)} known).`,
				knownCredits,
				remainingCredits,
				budgetCredits: budget,
			};
		}
		const unpriced = input.unpriced === true;
		if (unpriced) {
			return {
				allowed: false,
				reason: "unpriced",
				message: `Soft budget: price is unknown; this billable action may exceed ${formatBudget(budget)} AI credits (known spend ${formatCredits(knownCredits)}, remaining ${formatCredits(remainingCredits)}).`,
				knownCredits,
				remainingCredits,
				budgetCredits: budget,
			};
		}
		const estimatedCredits = input.estimatedCredits ?? 0;
		if (knownCredits + estimatedCredits > budget + 1e-12) {
			return {
				allowed: false,
				reason: "over-budget",
				message: `Soft budget: known spend ${formatCredits(knownCredits)} + estimate ${formatCredits(estimatedCredits)} AI credits exceeds ${formatCredits(budget)} AI credits (remaining ${formatCredits(remainingCredits)}).`,
				knownCredits,
				estimatedCredits,
				remainingCredits,
				budgetCredits: budget,
			};
		}
		return { allowed: true };
	}

	summary(): SpendSummary {
		const turns = new Map<number, SpendSummary["turns"][number]>();
		const turnOf = (turn: number) => {
			let item = turns.get(turn);
			if (!item) {
				item = {
					turn,
					requests: 0,
					unpriced: 0,
					tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0 },
					aiCredits: { known: 0, input: 0, cachedInput: 0, output: 0 },
					eur: { known: 0 },
				};
				turns.set(turn, item);
			}
			return item;
		};
		turnOf(this.turn);
		const sessionTokens = { input: 0, cachedInput: 0, output: 0, reasoning: 0 };
		let aiUnpriced = 0;
		let eurUnpriced = 0;
		for (const entry of this.entriesList) {
			const t = turnOf(entry.turn);
			t.requests += 1;
			if (!entry.priced) t.unpriced += 1;
			if (entry.tokens) {
				t.tokens.input += entry.tokens.input;
				t.tokens.cachedInput += entry.tokens.cachedInput;
				t.tokens.output += entry.tokens.output;
				t.tokens.reasoning += entry.tokens.reasoningReported ? entry.tokens.reasoning : 0;
				sessionTokens.input += entry.tokens.input;
				sessionTokens.cachedInput += entry.tokens.cachedInput;
				sessionTokens.output += entry.tokens.output;
				sessionTokens.reasoning += entry.tokens.reasoningReported ? entry.tokens.reasoning : 0;
			}
			if (entry.priced && entry.cost) {
				if (entry.currency === "ai_credits") {
					t.aiCredits.known += entry.cost.total;
					t.aiCredits.input += entry.cost.input;
					t.aiCredits.cachedInput += entry.cost.cachedInput;
					t.aiCredits.output += entry.cost.output;
				} else {
					t.eur.known += entry.cost.total;
				}
			} else if (entry.currency === "ai_credits") {
				aiUnpriced += 1;
			} else {
				eurUnpriced += 1;
			}
		}
		const totals = this.sums();
		return {
			budget: this.budgetStatus(),
			turns: [...turns.values()].sort((left, right) => left.turn - right.turn),
			session: {
				requests: this.entriesList.length,
				turns: turns.size,
				tokens: sessionTokens,
				aiCredits: { known: totals.aiKnown, input: totals.aiInput, cachedInput: totals.aiCachedInput, output: totals.aiOutput, unpriced: aiUnpriced },
				eur: { known: totals.eurKnown, unpriced: eurUnpriced },
			},
		};
	}
}

export function createSpendTracker(options: SpendTrackerOptions = {}): SpendTracker {
	return new SpendTracker(options);
}

let activeTracker = createSpendTracker({
	budgetAiCredits: parseSoftBudget(process.env[QDIV0_SOFT_BUDGET_ENV]),
});

export function getActiveSpendTracker(): SpendTracker {
	return activeTracker;
}

export function setActiveSpendTracker(tracker: SpendTracker): void {
	activeTracker = tracker;
}

function categoryLine(entries: readonly SpendEntry[], turn: number, category: SpendCategory): string {
	const items = entries.filter((entry) => entry.turn === turn && entry.category === category);
	const unpriced = items.filter((entry) => !entry.priced).length;
	if (category === "deployment") {
		const prices = [...new Set(items.map((entry) => entry.priceInfo).filter((value): value is string => !!value))];
		return `  deployments: actions=${items.length} unpriced=${unpriced}${prices.length > 0 ? ` hourly_price=${prices.join(",")}` : ""}`;
	}
	const noun = category === "chat" || category === "auxiliary" ? "requests" : "requests";
	let line = `  ${category}: ${noun}=${items.length}`;
	const tokens = items.reduce(
		(acc, entry) => {
			if (!entry.tokens) return acc;
			acc.input += entry.tokens.input;
			acc.cachedInput += entry.tokens.cachedInput;
			acc.output += entry.tokens.output;
			acc.reasoning += entry.tokens.reasoningReported ? entry.tokens.reasoning : 0;
			acc.reasoningReported = acc.reasoningReported || entry.tokens.reasoningReported;
			return acc;
		},
		{ input: 0, cachedInput: 0, output: 0, reasoning: 0, reasoningReported: false },
	);
	if (category === "chat" || category === "auxiliary") {
		line += ` input=${tokens.input} cached=${tokens.cachedInput} output=${tokens.output}`;
		if (tokens.reasoningReported) line += ` reasoning=${tokens.reasoning}`;
		const known = items.reduce((sum, entry) => sum + (entry.priced && entry.cost ? entry.cost.total : 0), 0);
		line += ` AI credits=${formatCredits(known)} unpriced=${unpriced}`;
		return line;
	}
	if (items.some((entry) => entry.tokens)) {
		line += ` input=${tokens.input} cached=${tokens.cachedInput} output=${tokens.output}`;
		if (tokens.reasoningReported) line += ` reasoning=${tokens.reasoning}`;
	}
	const aiKnown = items
		.filter((entry) => entry.currency === "ai_credits")
		.reduce((sum, entry) => sum + (entry.priced && entry.cost ? entry.cost.total : 0), 0);
	const eurKnown = items
		.filter((entry) => entry.currency === "eur")
		.reduce((sum, entry) => sum + (entry.priced && entry.cost ? entry.cost.total : 0), 0);
	if (aiKnown > 0) line += ` AI credits=${formatCredits(aiKnown)}`;
	if (eurKnown > 0) line += ` EUR=${formatEur(eurKnown)}`;
	line += ` unpriced=${unpriced}`;
	return line;
}

export function formatSpendReport(tracker: SpendTracker): string {
	const entries = tracker.entries();
	const summary = tracker.summary();
	const turnNumbers = summary.turns.map((turn) => turn.turn);
	const header = `qdiv0 spend · turn ${tracker.currentTurn()} · ${summary.session.turns} ${summary.session.turns === 1 ? "turn" : "turns"}`;
	const lines = [header];
	for (const turn of turnNumbers) {
		lines.push(`Turn ${turn}:`);
		lines.push(categoryLine(entries, turn, "chat"));
		lines.push(categoryLine(entries, turn, "auxiliary"));
		lines.push(categoryLine(entries, turn, "media"));
		lines.push(categoryLine(entries, turn, "deployment"));
		for (const entry of entries.filter((item) => item.turn === turn && !item.priced)) {
			lines.push(`  unpriced: ${entry.category} ${entry.model} (${entry.note ?? "price not published"})`);
		}
	}
	const tokens = summary.session.tokens;
	const reasoning = entries.some((entry) => entry.tokens?.reasoningReported)
		? ` reasoning=${tokens.reasoning}`
		: "";
	lines.push("Session total:");
	lines.push(
		`  requests=${summary.session.requests} turns=${summary.session.turns} input=${tokens.input} cached=${tokens.cachedInput} output=${tokens.output}${reasoning}`,
	);
	lines.push(
		`  AI credits: known=${formatCredits(summary.session.aiCredits.known)} unpriced=${summary.session.aiCredits.unpriced}`,
	);
	lines.push(
		`  EUR: known=${formatEur(summary.session.eur.known)} unpriced=${summary.session.eur.unpriced}`,
	);
	lines.push(
		`  cost breakdown AI credits: input=${formatCredits(summary.session.aiCredits.input)} cached=${formatCredits(summary.session.aiCredits.cachedInput)} output=${formatCredits(summary.session.aiCredits.output)}`,
	);
	if (summary.budget.aiCredits === undefined) {
		lines.push("Soft budget: off");
	} else {
		const remaining = summary.budget.aiCredits - summary.session.aiCredits.known;
		lines.push(
			`Soft budget: ${formatBudget(summary.budget.aiCredits)} AI credits · remaining=${formatCredits(remaining)}`,
		);
	}
	return lines.join("\n");
}

export interface PointResult {
	text: string;
	level: "info" | "warning" | "error";
	structured?: Record<string, unknown>;
}

export function qdiv0SpendResult(args: string, tracker: SpendTracker = getActiveSpendTracker()): PointResult {
	const json = args.split(/\s+/).includes("--json");
	const summary = tracker.summary();
	const structured = { budget: summary.budget, session: summary.session, turns: summary.turns };
	if (json) {
		return { text: JSON.stringify(summary, null, 2), level: "info", structured };
	}
	return { text: formatSpendReport(tracker), level: "info", structured };
}

export function qdiv0BudgetResult(args: string, tracker: SpendTracker = getActiveSpendTracker()): PointResult {
	const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
	const current = tracker.budgetStatus().aiCredits;
	const currentText = current === undefined ? "off" : `${formatBudget(current)} AI credits`;
	if (tokens.length === 0) return { text: `qdiv0 soft budget: ${currentText}`, level: "info" };
	if (tokens.length > 1) return { text: `Invalid soft budget. ${SPEND_BUDGET_USAGE}`, level: "warning" };
	const token = tokens[0]!;
	if (/^(off|none)$/i.test(token)) {
		tracker.setBudget(undefined);
		return { text: "qdiv0 soft budget: off", level: "info" };
	}
	const value = Number(token);
	if (!Number.isFinite(value) || value < 0) {
		return { text: `Invalid soft budget. ${SPEND_BUDGET_USAGE}`, level: "warning" };
	}
	tracker.setBudget(value);
	return { text: `qdiv0 soft budget: ${formatBudget(value)} AI credits`, level: "info" };
}

export interface SpendGateOptions {
	title: string;
	intent: string;
	model?: string;
	estimatedCredits?: number;
	unpriced?: boolean;
	free?: boolean;
	source: "command" | "tool";
	confirmed?: boolean;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export async function checkAndConfirmSpend(
	ctx: ConfirmContext,
	tracker: SpendTracker,
	options: SpendGateOptions,
): Promise<{ ok: true } | { ok: false; text: string; level: "warning" }> {
	const decision = tracker.checkBudget({
		model: options.model,
		estimatedCredits: options.estimatedCredits,
		unpriced: options.unpriced,
		free: options.free,
	});
	if (decision.allowed) return { ok: true };
	return confirmAction(ctx, {
		title: options.title,
		summary: `${options.intent}\n${decision.message}`,
		consequence: "Confirm to continue. Declining sends no paid request and changes nothing.",
		source: options.source,
		confirmed: options.confirmed,
		signal: options.signal,
		timeoutMs: options.timeoutMs,
	});
}

function estimatePayloadTokens(payload: unknown): { input: number; maxOutput: number } {
	const record =
		payload && typeof payload === "object" && !Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: {};
	const messages = Array.isArray(record.messages) ? record.messages : payload;
	const serialized = (() => {
		try {
			return JSON.stringify(messages) ?? "";
		} catch {
			return "";
		}
	})();
	const input = Math.max(0, Math.ceil(serialized.length / 4));
	const maxOutputValue = finite(record.max_tokens) ?? finite(record.max_completion_tokens) ?? 0;
	return { input, maxOutput: maxOutputValue };
}

function estimateChatCredits(modelId: string, payload: unknown): number | undefined {
	const price = priceForModel(modelId);
	if (!price) return undefined;
	const tokens = estimatePayloadTokens(payload);
	return (
		(tokens.input * price.input) / 1_000_000 +
		(tokens.maxOutput * price.output) / 1_000_000
	);
}

export type ChatSpendGate = (
	model: unknown,
	payload: unknown,
) => Promise<{ ok: true } | { ok: false; message: string }>;

export function createChatSpendGate(
	tracker: SpendTracker,
	getContext: () => ConfirmContext | undefined,
): ChatSpendGate {
	return async (model, payload) => {
		const modelId =
			model && typeof model === "object" && typeof (model as { id?: unknown }).id === "string"
				? (model as { id: string }).id
				: "";
		if (!modelId || modelId.startsWith("unlimited:")) return { ok: true };
		const estimated = estimateChatCredits(modelId, payload);
		const unpriced = estimated === undefined;
		const ctx = getContext();
		const gate = await checkAndConfirmSpend(
			ctx ?? { hasUI: false, ui: { confirm: async () => false } },
			tracker,
			{
				title: "qdiv0 soft budget",
				intent: `Send a paid qdiv0 chat request with ${modelId}.`,
				model: modelId,
				...(estimated === undefined ? {} : { estimatedCredits: estimated }),
				unpriced,
				source: "command",
			},
		);
		if (gate.ok) return { ok: true };
		return { ok: false, message: gate.text };
	};
}

export interface SpendCommandHost {
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (args: string, ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } }) => Promise<void>;
		},
	): void;
}

export function registerSpendCommands(
	pi: SpendCommandHost,
	options: { tracker?: SpendTracker } = {},
): void {
	pi.registerCommand("qdiv0:spend", {
		description: "Show qdiv0 spend for the current turn/task and the session total; --json for structured output",
		handler: async (args, ctx) => {
			const result = qdiv0SpendResult(args, options.tracker ?? getActiveSpendTracker());
			ctx.ui.notify(result.text, result.level);
		},
	});
	pi.registerCommand("qdiv0:budget", {
		description: `Show or set the session's qdiv0 AI-credit soft budget: ${SPEND_BUDGET_USAGE}`,
		handler: async (args, ctx) => {
			const result = qdiv0BudgetResult(args, options.tracker ?? getActiveSpendTracker());
			ctx.ui.notify(result.text, result.level);
		},
	});
}

export interface Qdiv0SpendToolDefinition {
	name: string;
	label: string;
	description: string;
	outputSchema?: Record<string, unknown>;
	parameters: {
		type: "object";
		properties: Record<string, { type: string; description: string }>;
		required?: readonly string[];
		additionalProperties: false;
	};
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	): Promise<{
		content: Array<{ type: "text"; text: string }>;
		details: undefined;
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}>;
}

const SPEND_OUTPUT_SCHEMA = {
	type: "object",
	required: ["budget", "session", "turns"],
	properties: {
		budget: { type: "object", properties: { aiCredits: { type: "number" } } },
		session: {
			type: "object",
			required: ["requests", "turns", "tokens", "aiCredits", "eur"],
			properties: {
				requests: { type: "number" },
				turns: { type: "number" },
				tokens: {
					type: "object",
					required: ["input", "cachedInput", "output", "reasoning"],
					properties: {
						input: { type: "number" },
						cachedInput: { type: "number" },
						output: { type: "number" },
						reasoning: { type: "number" },
					},
				},
				aiCredits: {
					type: "object",
					properties: {
						known: { type: "number" },
						input: { type: "number" },
						cachedInput: { type: "number" },
						output: { type: "number" },
						unpriced: { type: "number" },
					},
				},
				eur: {
					type: "object",
					properties: { known: { type: "number" }, unpriced: { type: "number" } },
				},
			},
		},
		turns: {
			type: "array",
			items: {
				type: "object",
				required: ["turn", "requests", "tokens", "aiCredits"],
				properties: {
					turn: { type: "number" },
					requests: { type: "number" },
					unpriced: { type: "number" },
					tokens: { type: "object" },
					aiCredits: { type: "object" },
					eur: { type: "object" },
				},
			},
		},
	},
};

export function registerSpendTools(
	pi: { registerTool(tool: Qdiv0ToolDefinition | Qdiv0SpendToolDefinition): void },
	options: { tracker?: SpendTracker } = {},
): void {
	const tracker = () => options.tracker ?? getActiveSpendTracker();
	pi.registerTool({
		name: "qdiv0_spend",
		label: "qdiv0 Spend",
		description:
			"Show the local qdiv0 spend view for the current turn/task and session total, with input/cached/output tokens, auxiliary calls, media/deployments and unknown costs. No key or network call needed.",
		outputSchema: SPEND_OUTPUT_SCHEMA,
		parameters: {
			type: "object",
			properties: {
				json: { type: "boolean", description: "Return structured spend JSON instead of text." },
			},
			additionalProperties: false,
		},
		async execute(_toolCallId, params) {
			const result = qdiv0SpendResult(params.json === true ? "--json" : "", tracker());
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: undefined,
				structuredContent: result.structured,
			};
		},
	} as Qdiv0SpendToolDefinition);
	pi.registerTool({
		name: "qdiv0_budget",
		label: "qdiv0 Soft Budget",
		description:
			"Show or change the session's qdiv0 AI-credit soft budget. With no arguments it is read-only. Pass either limit (number) or off: true, never both; any change requires confirmed=true after the user agreed in chat and Pi still asks the user for approval in an interactive session. Never weaken or disable the budget without the user's explicit approval; free unlimited models are never blocked.",
		parameters: {
			type: "object",
			properties: {
				limit: { type: "number", description: "Maximum AI credits for the session; 0 warns before any billable action." },
				off: { type: "boolean", description: "Turn the soft budget off for this session (needs confirmed=true and user approval)." },
				confirmed: {
					type: "boolean",
					description: "Set true only after the user agreed in chat. The Pi UI still asks for approval before any budget change.",
				},
			},
			additionalProperties: false,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const hasLimit = params.limit !== undefined && params.limit !== null;
			const wantsOff = params.off === true;
			if (wantsOff && hasLimit) {
				return {
					content: [
						{
							type: "text" as const,
							text: "Invalid qdiv0_budget input: pass either limit or off: true, not both. Nothing was changed.",
						},
					],
					details: undefined,
					isError: true,
				};
			}
			if (params.off !== undefined && params.off !== null && typeof params.off !== "boolean") {
				return {
					content: [{ type: "text" as const, text: "Invalid qdiv0_budget input: off must be true or false. Nothing was changed." }],
					details: undefined,
					isError: true,
				};
			}
			if (hasLimit && (typeof params.limit !== "number" || !Number.isFinite(params.limit) || params.limit < 0)) {
				return {
					content: [{ type: "text" as const, text: `Invalid soft budget. ${SPEND_BUDGET_USAGE} Nothing was changed.` }],
					details: undefined,
					isError: true,
				};
			}
			if (!wantsOff && !hasLimit) {
				return {
					content: [{ type: "text" as const, text: qdiv0BudgetResult("", tracker()).text }],
					details: undefined,
				};
			}
			const current = tracker().budgetStatus().aiCredits;
			const currentText = current === undefined ? "off" : `${formatBudget(current)} AI credits`;
			const targetText = wantsOff ? "off" : `${formatBudget(params.limit as number)} AI credits`;
			const confirmCtx =
				ctx && typeof ctx === "object"
					? (ctx as ConfirmContext)
					: ({ hasUI: false, ui: { confirm: async () => false } } as ConfirmContext);
			const gate = await confirmAction(confirmCtx, {
				title: "Change qdiv0 soft budget",
				summary: wantsOff
					? `Turn off the qdiv0 AI-credit soft budget for this session (current: ${currentText}).`
					: `Set the qdiv0 AI-credit soft budget to ${targetText} (current: ${currentText}).`,
				consequence: wantsOff
					? "Without a soft budget, billable actions will not ask for confirmation before spending; free unlimited models are unaffected."
					: "Billable actions that would exceed the new budget will ask for confirmation before spending; free unlimited models are unaffected.",
				source: "tool",
				confirmed: params.confirmed === true,
				signal,
			});
			if (!gate.ok) {
				return { content: [{ type: "text" as const, text: gate.text }], details: undefined, isError: true };
			}
			const result = qdiv0BudgetResult(wantsOff ? "off" : String(params.limit), tracker());
			return { content: [{ type: "text" as const, text: result.text }], details: undefined };
		},
	} as Qdiv0SpendToolDefinition);
}

export interface SpendHost {
	on?(event: string, handler: (event: any, ctx: any) => unknown): void;
}

export function registerSpendHooks(
	pi: SpendHost,
	tracker: SpendTracker,
	options: { contextHolder?: { current?: ConfirmContext & Record<string, unknown> } } = {},
): void {
	if (typeof pi.on !== "function") return;
	const holder = options.contextHolder;
	const remember = (ctx: unknown) => {
		if (holder && ctx && typeof ctx === "object") holder.current = ctx as ConfirmContext & Record<string, unknown>;
	};
	pi.on("session_start", (_event, ctx) => {
		remember(ctx);
		tracker.resetSession();
	});
	pi.on("input", (_event, ctx) => {
		remember(ctx);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		remember(ctx);
	});
	pi.on("turn_start", (_event, ctx) => {
		remember(ctx);
		tracker.beginTurn();
	});
	pi.on("message_end", (event: { message?: Record<string, unknown> }, ctx) => {
		remember(ctx);
		const message = event?.message;
		if (!message || message.role !== "assistant") return;
		if (message.provider !== QDIV0_PROVIDER_ID) return;
		const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
		if (stopReason === "pending") return;
		const model = typeof message.model === "string" ? message.model : "";
		if (!model) return;
		const rawUsage =
			message.usage && typeof message.usage === "object" && !Array.isArray(message.usage)
				? (message.usage as Record<string, unknown>)
				: undefined;
		tracker.recordChatUsage({
			model,
			timestamp: typeof message.timestamp === "number" ? message.timestamp : undefined,
			responseId: typeof message.responseId === "string" ? message.responseId : undefined,
			stopReason,
			usage: rawUsage
				? {
						input: finite(rawUsage.input),
						output: finite(rawUsage.output),
						cacheRead: finite(rawUsage.cacheRead),
						cacheWrite: finite(rawUsage.cacheWrite),
						reasoning: finite(rawUsage.reasoning),
						totalTokens: finite(rawUsage.totalTokens),
					}
				: undefined,
		});
	});
	pi.on("agent_settled", (_event, ctx) => {
		remember(ctx);
	});
}
