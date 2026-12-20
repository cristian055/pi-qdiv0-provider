/**
 * Deterministic synthetic Astra session for the bounded tool-result experiment.
 *
 * Run with: node scripts/cache-bounded-reads-bench.ts
 *
 * Model (documented so anyone can reproduce it):
 * - Fixed head: 57,000 tokens, the measured average qdiv0 fixed head (system prompt + tools).
 * - Gateway prefix cache: byte-stable prefix hits in 256-token blocks; cached = floor(prior
 *   request prompt / 256) * 256, and the new tail is billed uncached, as measured on qdiv0.
 * - Token estimate: ceil(UTF-8 bytes / 4), the repository's documented estimate. This is an
 *   estimate, not a tokenizer measurement; the same estimator is used before and after.
 * - 24 turns: user prompts, 200-token assistant responses, and new tool results of fixed
 *   sizes (whole 50 KB file reads, 30-45 KB shell output, 16 KB search results, and small
 *   results). Tool results are real content arrays passed through the real cap function.
 * - Astra rates (AI credits per million tokens): uncached input 7,360; cached input 368
 *   (5%); output 36,800. Rates are from src/catalog.ts and the Astra cost report.
 *
 * Only the new tool result is capped at creation time; transcript bytes already added are
 * never rewritten, so the prefix stays byte-identical across turns in both runs.
 */
import {
	DEFAULT_TOOL_RESULT_MAX_BYTES,
	capToolResultEvent,
	type ToolResultContentBlock,
} from "../src/tool-result-cap.ts";

export interface AstraRates {
	uncachedInput: number;
	cachedInput: number;
	output: number;
}

export const ASTRA_RATES: AstraRates = {
	uncachedInput: 7_360,
	cachedInput: 368,
	output: 36_800,
};

export const SYNTHETIC_HEAD_TOKENS = 57_000;
export const CACHE_BLOCK_TOKENS = 256;
export const ASSISTANT_OUTPUT_TOKENS = 200;

export interface WorkloadStep {
	/** What is appended to the transcript before this request. */
	kind: "user" | "tool";
	/** For a user prompt: its token estimate. */
	tokens?: number;
	/** For a tool result: the tool name and the text size in bytes. */
	toolName?: string;
	bytes?: number;
}

/** Fixed 24-turn workload: large reads, long shell output, searches and small results. */
export const SYNTHETIC_WORKLOAD: readonly WorkloadStep[] = [
	{ kind: "user", tokens: 400 },
	{ kind: "tool", toolName: "read", bytes: 50_000 },
	{ kind: "tool", toolName: "read", bytes: 12_000 },
	{ kind: "tool", toolName: "bash", bytes: 45_000 },
	{ kind: "user", tokens: 300 },
	{ kind: "tool", toolName: "grep", bytes: 4_000 },
	{ kind: "tool", toolName: "read", bytes: 50_000 },
	{ kind: "tool", toolName: "bash", bytes: 2_000 },
	{ kind: "tool", toolName: "mem_search", bytes: 16_000 },
	{ kind: "tool", toolName: "qdiv0_web_search", bytes: 6_000 },
	{ kind: "tool", toolName: "read", bytes: 8_000 },
	{ kind: "tool", toolName: "bash", bytes: 30_000 },
	{ kind: "user", tokens: 250 },
	{ kind: "tool", toolName: "read", bytes: 50_000 },
	{ kind: "tool", toolName: "read", bytes: 1_000 },
	{ kind: "tool", toolName: "bash", bytes: 1_200 },
	{ kind: "tool", toolName: "mem_search", bytes: 16_000 },
	{ kind: "tool", toolName: "read", bytes: 2_000 },
	{ kind: "user", tokens: 200 },
	{ kind: "tool", toolName: "read", bytes: 40_000 },
	{ kind: "tool", toolName: "bash", bytes: 45_000 },
	{ kind: "tool", toolName: "grep", bytes: 1_500 },
	{ kind: "tool", toolName: "read", bytes: 800 },
	{ kind: "user", tokens: 250 },
];

export interface SyntheticTurn {
	turn: number;
	kind: "user" | "tool" | "start";
	toolName?: string;
	resultBytes?: number;
	truncated: boolean;
	promptTokens: number;
	cachedTokens: number;
	uncachedTokens: number;
	credits: number;
}

export interface SyntheticRun {
	label: string;
	capBytes: number | null;
	turns: SyntheticTurn[];
	totalUncached: number;
	totalCached: number;
	totalCredits: number;
	creditsPer100Requests: number;
	noteCount: number;
}

export interface SyntheticBenchmark {
	headTokens: number;
	rates: AstraRates;
	before: SyntheticRun;
	after: SyntheticRun;
	byCap: SyntheticRun[];
}

function estimateTokens(bytes: number): number {
	return Math.ceil(bytes / 4);
}

/** Deterministic ASCII text of exactly `bytes` UTF-8 bytes. */
function syntheticText(toolName: string, bytes: number): string {
	const line = `${toolName} output line 000001: ${"0123456789abcdef".repeat(3)}\n`;
	const lineBytes = Buffer.byteLength(line, "utf8");
	const fullLines = Math.floor(bytes / lineBytes);
	let text = line.repeat(fullLines);
	const remaining = bytes - Buffer.byteLength(text, "utf8");
	if (remaining > 0) text += "x".repeat(remaining);
	return text;
}

function creditsFor(uncached: number, cached: number, rates: AstraRates): number {
	return (
		(uncached * rates.uncachedInput) / 1_000_000 +
		(cached * rates.cachedInput) / 1_000_000 +
		(ASSISTANT_OUTPUT_TOKENS * rates.output) / 1_000_000
	);
}

function runSynthetic(label: string, capBytes: number | null, rates: AstraRates): SyntheticRun {
	let transcriptTokens = 0;
	let previousPromptTokens = 0;
	let totalUncached = 0;
	let totalCached = 0;
	let totalCredits = 0;
	let noteCount = 0;
	const turns: SyntheticTurn[] = [];

	for (let index = 0; index < SYNTHETIC_WORKLOAD.length; index++) {
		const step = SYNTHETIC_WORKLOAD[index];
		if (!step) continue;
		let truncated = false;
		let resultBytes: number | undefined;
		if (step.kind === "user") {
			transcriptTokens += step.tokens ?? 0;
		} else {
			const toolName = step.toolName ?? "tool";
			const original = syntheticText(toolName, step.bytes ?? 0);
			const content: ToolResultContentBlock[] = [{ type: "text", text: original }];
			let finalContent: ToolResultContentBlock[] = content;
			if (capBytes !== null) {
				const patch = capToolResultEvent({ toolName, content }, capBytes);
				if (patch) {
					finalContent = patch.content;
					truncated = true;
					noteCount++;
				}
			}
			resultBytes = finalContent.reduce((sum, block) => {
				if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
					const text = (block as { text?: unknown }).text;
					if (typeof text === "string") return sum + Buffer.byteLength(text, "utf8");
				}
				return sum;
			}, 0);
			transcriptTokens += estimateTokens(resultBytes);
		}

		const promptTokens = SYNTHETIC_HEAD_TOKENS + transcriptTokens;
		const cachedTokens =
			previousPromptTokens > 0
				? Math.min(promptTokens, Math.floor(previousPromptTokens / CACHE_BLOCK_TOKENS) * CACHE_BLOCK_TOKENS)
				: 0;
		const uncachedTokens = promptTokens - cachedTokens;
		const credits = creditsFor(uncachedTokens, cachedTokens, rates);
		totalUncached += uncachedTokens;
		totalCached += cachedTokens;
		totalCredits += credits;
		const turn: SyntheticTurn = {
			turn: index + 1,
			kind: step.kind === "user" ? "user" : "tool",
			truncated,
			promptTokens,
			cachedTokens,
			uncachedTokens,
			credits,
		};
		if (step.toolName !== undefined) turn.toolName = step.toolName;
		if (resultBytes !== undefined) turn.resultBytes = resultBytes;
		turns.push(turn);
		previousPromptTokens = promptTokens;
		// The assistant response is appended after this request and becomes part of the next prompt.
		transcriptTokens += ASSISTANT_OUTPUT_TOKENS;
	}

	return {
		label,
		capBytes,
		turns,
		totalUncached,
		totalCached,
		totalCredits,
		creditsPer100Requests: (totalCredits / turns.length) * 100,
		noteCount,
	};
}

export function runSyntheticSessionBenchmark(rates: AstraRates = ASTRA_RATES): SyntheticBenchmark {
	const before = runSynthetic("before (no cap)", null, rates);
	const after = runSynthetic(
		`after (cap ${DEFAULT_TOOL_RESULT_MAX_BYTES} bytes)`,
		DEFAULT_TOOL_RESULT_MAX_BYTES,
		rates,
	);
	const byCap = [8 * 1024, 16 * 1024, 32 * 1024].map((cap) => runSynthetic(`cap ${cap} bytes`, cap, rates));
	return { headTokens: SYNTHETIC_HEAD_TOKENS, rates, before, after, byCap };
}

function formatNumber(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

function printReport(benchmark: SyntheticBenchmark): void {
	const { before, after } = benchmark;
	console.log(
		`Synthetic Astra session: ${benchmark.headTokens} token head, ${SYNTHETIC_WORKLOAD.length} turns, ` +
			`cache blocks ${CACHE_BLOCK_TOKENS} tokens, rates ${benchmark.rates.uncachedInput}/${benchmark.rates.cachedInput}/${benchmark.rates.output} credits/M.`,
	);
	console.log("");
	console.log("turn | before uncached | after uncached | before cached | after cached | before cr | after cr | truncated");
	for (let i = 0; i < before.turns.length; i++) {
		const b = before.turns[i];
		const a = after.turns[i];
		if (!b || !a) continue;
		const label = b.kind === "tool" ? `${b.turn} ${b.toolName} ${b.resultBytes}B` : `${b.turn} user`;
		console.log(
			`${label.padEnd(26)} | ${String(b.uncachedTokens).padStart(7)} | ${String(a.uncachedTokens).padStart(7)} | ` +
				`${String(b.cachedTokens).padStart(7)} | ${String(a.cachedTokens).padStart(7)} | ` +
				`${b.credits.toFixed(2).padStart(7)} | ${a.credits.toFixed(2).padStart(7)} | ${a.truncated ? "yes" : "no"}`,
		);
	}
	console.log("");
	const row = (label: string, value: string) => console.log(`${label}: ${value}`);
	row("turns", String(before.turns.length));
	row("total uncached tokens before -> after", `${formatNumber(before.totalUncached)} -> ${formatNumber(after.totalUncached)}`);
	row("total cached tokens before -> after", `${formatNumber(before.totalCached)} -> ${formatNumber(after.totalCached)}`);
	row("total credits before -> after", `${before.totalCredits.toFixed(2)} -> ${after.totalCredits.toFixed(2)}`);
	row(
		"estimated Astra credits per 100 requests before -> after",
		`${Math.round(before.creditsPer100Requests)} -> ${Math.round(after.creditsPer100Requests)}`,
	);
	row("truncated results", String(after.noteCount));
	console.log("");
	console.log("threshold sensitivity (same synthetic session):");
	for (const entry of benchmark.byCap) {
		console.log(
			`cap ${String(entry.capBytes).padStart(5)} bytes: uncached ${formatNumber(entry.totalUncached)}, cached ${formatNumber(entry.totalCached)}, ` +
				`credits/100 requests ${Math.round(entry.creditsPer100Requests)}, truncated ${entry.noteCount}`,
		);
	}
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
	printReport(runSyntheticSessionBenchmark());
}
