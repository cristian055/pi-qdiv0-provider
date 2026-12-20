import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	parseStatsQuery,
	qdiv0StatsResult,
	registerStatsCommands,
	registerStatsTools,
	type StatsCliOptions,
} from "../src/stats-cli.ts";
import type { LocalUsageCounts, LocalUsageRecord, UsageTokens } from "../src/stats-reader.ts";

const paid = "subscription:z.ai/glm-5.3-flash";
const free = "unlimited:qwen/qwen4-35b";
const astra = "subscription:qdiv0/astra-6.3";
const now = new Date(2026, 2, 15, 14, 30, 0);
let seq = 0;

function tokens(input: number, cacheRead: number, output: number, cacheWrite = 0): UsageTokens {
	return { input, output, cacheRead, cacheWrite, reasoning: 0, totalTokens: input + output + cacheRead + cacheWrite };
}
function rec(overrides: Partial<LocalUsageRecord> = {}): LocalUsageRecord {
	seq += 1;
	return {
		entryId: `entry_secret_${seq}`,
		timestamp: new Date(2026, 2, 15, 12).getTime(),
		projectId: "p_keep",
		sessionId: "s_keep",
		source: "assistant",
		kind: "chat",
		model: paid,
		tokens: tokens(0, 0, 0),
		successful: true,
		...overrides,
	};
}
function counts(overrides: Partial<LocalUsageCounts> = {}): LocalUsageCounts {
	return {
		filesScanned: 2,
		filesRead: 2,
		filesUnreadable: 0,
		symlinksSkipped: 0,
		directoriesUnreadable: 0,
		linesRead: 4,
		malformedLines: 0,
		invalidRecords: 0,
		duplicateRecords: 0,
		...overrides,
	};
}
function opts(
	records: LocalUsageRecord[],
	overrides: Partial<StatsCliOptions> & { scan?: LocalUsageCounts } = {},
): StatsCliOptions {
	return {
		readUsage: async () => ({ records, counts: overrides.scan ?? counts() }),
		now: () => now,
		modelsStore: {},
		livePrice: () => undefined,
		...overrides,
	};
}

describe("local stats query parser", () => {
	it("parses periods, model substrings, compare, filters and JSON deterministically", () => {
		assert.deepEqual(parseStatsQuery("").query, { period: "today", compare: false, json: false });
		assert.deepEqual(parseStatsQuery("how many tokens did I use in the last seven days for model astra compare").query, {
			period: "week",
			model: "astra",
			compare: true,
			json: false,
		});
		assert.deepEqual(parseStatsQuery("historical usage all time").query, {
			period: "all",
			compare: false,
			json: false,
		});
		assert.deepEqual(parseStatsQuery("this month model:astra-6.3 --json").query, {
			period: "month",
			model: "astra-6.3",
			compare: false,
			json: true,
		});
		assert.deepEqual(parseStatsQuery("cuantos tokens he usado hoy de astra 6.3 de qdiv0").query, {
			period: "today",
			model: "astra 6.3",
			compare: false,
			json: false,
		});
		assert.deepEqual(
			parseStatsQuery("today --project p_abc123 --session s_def456 --agent explorer").query,
			{ period: "today", projectId: "p_abc123", sessionId: "s_def456", agent: "explorer", compare: false, json: false },
		);
	});

	it("rejects path-like or malformed filters with a warning", () => {
		for (const query of ["today --project /secret/path", "today --session ../secret", "today --model ../secret", "today --agent ../bad"]) {
			const parsed = parseStatsQuery(query);
			assert.ok(parsed.warning, query);
			assert.match(parsed.warning, /^Invalid /);
			assert.equal(parsed.query.projectId, undefined);
			assert.equal(parsed.query.sessionId, undefined);
			assert.equal(parsed.query.model, undefined);
			assert.equal(parsed.query.agent, undefined);
		}
	});

	it("warns for missing explicit filter values instead of dropping the filter", async () => {
		const missing = [
			"today --project",
			"today --session",
			"today --agent",
			"today --model",
			"today --project --json",
			"today --session --agent explorer",
			"today --agent --json",
			"today --model --json",
			"today --model --project p_keep",
			"today model --json",
		];
		for (const query of missing) {
			const parsed = parseStatsQuery(query);
			assert.ok(parsed.warning, `${query} must warn`);
			assert.equal(parsed.query.projectId, undefined, query);
			assert.equal(parsed.query.sessionId, undefined, query);
			assert.equal(parsed.query.model, undefined, query);
			assert.equal(parsed.query.agent, undefined, query);
			let reads = 0;
			const result = await qdiv0StatsResult(query, {
				readUsage: async () => {
					reads += 1;
					return { records: [], counts: counts() };
				},
			});
			assert.equal(result.level, "warning", query);
			assert.equal(reads, 0, `${query} must not read usage`);
		}
	});

	it("consumes reserved words as explicit filter values and warns before reading on invalid filters", async () => {
		for (const value of ["stats", "report", "usage", "qdiv0", "today"]) {
			const agent = parseStatsQuery(`today --agent ${value}`);
			assert.equal(agent.warning, undefined);
			assert.equal(agent.query.agent, value);
			const model = parseStatsQuery(`today --model ${value}`);
			assert.equal(model.warning, undefined);
			assert.equal(model.query.model, value);
			for (const flag of ["project", "session"]) {
				const parsed = parseStatsQuery(`today --${flag} ${value}`);
				assert.ok(parsed.warning, `${flag} ${value}`);
				let reads = 0;
				const result = await qdiv0StatsResult(`today --${flag} ${value}`, {
					readUsage: async () => {
						reads += 1;
						return { records: [], counts: counts() };
					},
				});
				assert.equal(result.level, "warning", `${flag} ${value}`);
				assert.equal(reads, 0, `${flag} ${value}`);
			}
		}
		const combined = parseStatsQuery("today --model astra 6.3 week compare --json");
		assert.equal(combined.query.model, "astra 6.3");
		assert.equal(combined.query.period, "week");
		assert.equal(combined.query.compare, true);
		assert.equal(combined.query.json, true);
		const records = [
			rec({ agent: "stats", model: astra, tokens: tokens(100, 0, 0) }),
			rec({ model: paid, tokens: tokens(999, 0, 0) }),
		];
		let reads = 0;
		const filtered = await qdiv0StatsResult(
			"today --agent stats --model qdiv0 --json",
			opts(records, {
				readUsage: async () => {
					reads += 1;
					return { records, counts: counts() };
				},
			}),
		);
		const parsed = JSON.parse(filtered.text) as {
			filters: Record<string, string>;
			overall: { requests: { total: number } };
			models: Array<{ model: string }>;
		};
		assert.equal(reads, 1);
		assert.deepEqual(parsed.filters, { model: "qdiv0", agent: "stats" });
		assert.equal(parsed.overall.requests.total, 1);
		assert.deepEqual(parsed.models.map((model) => model.model), [astra]);
	});
});

describe("local stats report", () => {
	it("reports default local today across sessions per model with tokens, hit rate, estimates and no private data", async () => {
		const secretMarker = "TOP SECRET transcript /private/session/path.jsonl";
		const records = [
			rec({ tokens: tokens(1000, 4000, 500), projectId: "p_secret_proj", sessionId: "s_secret_sess", entryId: "entry_secret_id" }),
			rec({ model: free, tokens: tokens(100, 0, 50) }),
			rec({ timestamp: new Date(2026, 2, 14, 12).getTime(), tokens: tokens(999, 0, 999) }),
		];
		const result = await qdiv0StatsResult("", opts(records, { scan: counts({ malformedLines: 1, duplicateRecords: 2 }) }));
		assert.equal(result.level, "info");
		for (const line of [
			"qdiv0 local stats · today ·",
			"Billing: local usage estimate from currently available rates; not billed charges or account balance.",
			"Requests: 2 total (2 successful, 0 failed)",
			"Tokens: 5650 total (input=1100 output=550 cacheRead=4000 cacheWrite=0 reasoning=0)",
			"Cache hit rate: 78.4%",
			"Estimated AI credits: 0.418000",
			"Cache savings: baseline 0.770000 - estimated 0.418000 = 0.352000 (45.7% of baseline)",
			"Rate reliability: reliable (source: bundled)",
			paid,
			`${free}:`,
			"tokens: 5500 total (input=1000 output=500 cacheRead=4000 cacheWrite=0 reasoning=0)",
			"cache hit rate: 80.0%",
			"estimated AI credits: 0.418000",
			"rate reliability: reliable (source: bundled)",
			"Previous period: requests=1 tokens=1998 estimated AI credits=0.549450 rate reliability=reliable (source: bundled)",
			"Comparison: tokens +3652 (+182.8%), requests +1 (+100.0%), estimated AI credits -0.131450 (-23.9%)",
			"Scan: files=2 read=2 unreadable=0 directoriesUnreadable=0 malformedLines=1 invalidRecords=0 duplicateRecords=2 symlinksSkipped=0",
		]) {
			assert.ok(result.text.includes(line), `missing line: ${line}\n${result.text}`);
		}
		for (const secret of ["p_secret_proj", "s_secret_sess", "entry_secret_id", "/private/session/path", secretMarker]) {
			assert.ok(!result.text.includes(secret), `leaked ${secret}`);
		}

		const jsonResult = await qdiv0StatsResult("--json", opts(records));
		const parsed = JSON.parse(jsonResult.text) as {
			period: string;
			overall: { tokens: { totalTokens: number }; pricing: { reliability: string } };
			models: Array<{ model: string }>;
			filters: Record<string, string>;
			scan: { filesRead: number };
			billing: { localOnly: boolean; billed: boolean; basis: string; note: string };
			previous: { overall: { requests: { total: number } } };
			comparison: { tokens: number };
		};
		assert.equal(parsed.period, "today");
		assert.equal(parsed.overall.tokens.totalTokens, 5650);
		assert.equal(parsed.overall.pricing.reliability, "reliable");
		assert.deepEqual(parsed.models.map((model) => model.model), [paid, free]);
		assert.equal(parsed.filters && Object.keys(parsed.filters).length, 0);
		assert.equal(parsed.scan.filesRead, 2);
		assert.equal(parsed.billing.localOnly, true);
		assert.equal(parsed.billing.billed, false);
		assert.equal(parsed.billing.basis, "historical_estimate");
		assert.match(parsed.billing.note, /not historical bills or account billing/i);
		assert.equal(parsed.previous.overall.requests.total, 1);
		assert.equal(parsed.comparison.tokens, 3652);
		for (const secret of ["p_secret_proj", "s_secret_sess", "entry_secret_id", "secret_proj", "secret_sess"]) {
			assert.ok(!jsonResult.text.includes(secret), `JSON leaked ${secret}`);
		}
	});

	it("applies week, model substring, opaque filters and compare through natural language and JSON", async () => {
		const records = [
			rec({ model: astra, tokens: tokens(100, 0, 0), projectId: "p_keep", sessionId: "s_keep", agent: "explorer" }),
			rec({
				model: astra,
				timestamp: new Date(2026, 2, 9, 12).getTime(),
				tokens: tokens(50, 0, 0),
				projectId: "p_keep",
				sessionId: "s_keep",
				agent: "explorer",
			}),
			rec({
				model: astra,
				timestamp: new Date(2026, 2, 8, 12).getTime(),
				tokens: tokens(500, 0, 0),
				projectId: "p_keep",
				sessionId: "s_keep",
				agent: "explorer",
			}),
			rec({ model: paid, tokens: tokens(1000, 0, 0), projectId: "p_keep", sessionId: "s_keep", agent: "explorer" }),
			rec({ model: astra, tokens: tokens(999, 0, 0), projectId: "p_other", sessionId: "s_other", agent: "explorer" }),
		];
		const query = "last seven days model astra project p_keep session s_keep agent explorer compare --json";
		const parsed = JSON.parse((await qdiv0StatsResult(query, opts(records))).text) as {
			period: string;
			overall: { requests: { total: number }; tokens: { totalTokens: number } };
			models: Array<{ model: string }>;
			filters: Record<string, string>;
			previous: { overall: { requests: { total: number } } };
			comparison: { tokens: number };
		};
		assert.equal(parsed.period, "week");
		assert.equal(parsed.overall.requests.total, 2);
		assert.equal(parsed.overall.tokens.totalTokens, 150);
		assert.deepEqual(parsed.models.map((model) => model.model), [astra]);
		assert.deepEqual(parsed.filters, {
			model: "astra",
			projectId: "p_keep",
			sessionId: "s_keep",
			agent: "explorer",
		});
		assert.equal(parsed.previous.overall.requests.total, 1);
		assert.equal(parsed.comparison.tokens, 150 - 500);

		const text = await qdiv0StatsResult("today model ASTRA project p_keep agent explorer", opts(records));
		assert.match(text.text, /qdiv0 local stats · today/);
		assert.ok(text.text.includes(astra));
		assert.ok(!text.text.includes(paid));
		assert.match(text.text, /Filters: model=ASTRA project=p_keep agent=explorer/);

		const all = JSON.parse((await qdiv0StatsResult("historical all time --json", opts([rec({ timestamp: new Date(2020, 0, 1).getTime() })]))).text) as {
			period: string;
			comparison?: unknown;
		};
		assert.equal(all.period, "all");
		assert.equal(all.comparison, undefined);
	});

	it("reports unknown, partial and zero-record pricing without presenting unknown as known zero", async () => {
		const missingResult = await qdiv0StatsResult(
			"today",
			opts([rec({ model: "subscription:missing/no-rate", tokens: tokens(1000, 0, 500) })]),
		);
		assert.match(missingResult.text, /Estimated AI credits: unknown \(1 of 1 records unpriced\)/);
		assert.match(missingResult.text, /Cache savings: unknown/);
		assert.match(missingResult.text, /Rate reliability: unknown \(source: missing\)/);
		assert.doesNotMatch(missingResult.text, /Estimated AI credits: 0\.000000/);
		const missingJson = JSON.parse(
			(await qdiv0StatsResult("today --json", opts([rec({ model: "subscription:missing/no-rate", tokens: tokens(1000, 0, 500) })]))).text,
		) as { overall: { pricing: { reliability: string }; unpricedRequests: number } };
		assert.equal(missingJson.overall.pricing.reliability, "unknown");
		assert.equal(missingJson.overall.unpricedRequests, 1);

		const emptyResult = await qdiv0StatsResult("today", opts([]));
		assert.match(emptyResult.text, /Requests: 0 total \(0 successful, 0 failed\)/);
		assert.match(emptyResult.text, /Estimated AI credits: unknown \(no records\)/);
		assert.match(emptyResult.text, /Rate reliability: unknown \(source: missing\)/);
		assert.doesNotMatch(emptyResult.text, /0\.000000/);

		const savedFixture = { qdiv0: { models: [{ id: paid, cost: { input: 100, output: 400, cacheRead: 20 } }] } };
		const partial = await qdiv0StatsResult(
			"today",
			opts(
				[
					rec({ model: paid, tokens: tokens(1000, 1000, 1000) }),
					rec({ model: "subscription:missing/no-rate", tokens: tokens(10, 0, 0) }),
				],
				{ modelsStore: savedFixture },
			),
		);
		assert.match(partial.text, /Rate reliability: partial \(source: mixed\)/);
		assert.match(partial.text, /Estimated AI credits: 0\.520000 \(1 of 2 records unpriced\)/);
		assert.match(partial.text, /Cache savings: baseline 0\.600000 - estimated 0\.520000 = 0\.080000 \(13\.3% of baseline\)/);
		const partialJson = JSON.parse(
			(
				await qdiv0StatsResult(
					"today --json",
					opts(
						[
							rec({ model: paid, tokens: tokens(1000, 1000, 1000) }),
							rec({ model: "subscription:missing/no-rate", tokens: tokens(10, 0, 0) }),
						],
						{ modelsStore: savedFixture },
					),
				)
			).text,
		) as { overall: { pricing: { reliability: string; source: string }; estimatedCredits: number; unpricedRequests: number } };
		assert.equal(partialJson.overall.pricing.reliability, "partial");
		assert.equal(partialJson.overall.pricing.source, "mixed");
		assert.equal(partialJson.overall.estimatedCredits, 0.52);
		assert.equal(partialJson.overall.unpricedRequests, 1);
	});

	it("shows failed requests, diagnostics, scan warnings and previous comparison", async () => {
		const records = [
			rec({ model: paid, successful: false, stopReason: "error", tokens: tokens(1000, 0, 0) }),
			rec({ model: paid, tokens: tokens(1000, 100, 0) }),
			rec({ timestamp: new Date(2026, 2, 14, 12).getTime(), model: paid, tokens: tokens(500, 0, 0) }),
		];
		const result = await qdiv0StatsResult(
			"today compare",
			opts(records, { scan: counts({ filesUnreadable: 1, malformedLines: 2, invalidRecords: 1, duplicateRecords: 3 }) }),
		);
		for (const line of [
			"Requests: 2 total (1 successful, 1 failed)",
			"Diagnostics:",
			"- 1 of 2 requests failed",
			"low cache hit rate (4.8%)",
			"unreadable=1",
			"malformedLines=2 invalidRecords=1 duplicateRecords=3",
			"Previous period: requests=1 tokens=500",
			"Comparison: tokens +1600 (+320.0%), requests +1 (+100.0%)",
		]) {
			assert.ok(result.text.includes(line), `missing: ${line}\n${result.text}`);
		}
	});
});

describe("local stats command and tool wiring", () => {
	it("registers /qdiv0:stats and the read-only qdiv0_stats tool with query and JSON options", async () => {
		const records = [rec({ model: astra, tokens: tokens(100, 0, 50) })];
		type StatsCommand = {
			description: string;
			handler: (args: string, ctx: { ui: { notify(text: string, level?: "info" | "warning" | "error"): void } }) => Promise<void>;
		};
		const commands = new Map<string, StatsCommand>();
		registerStatsCommands(
			{ registerCommand: (name: string, options: StatsCommand) => void commands.set(name, options) },
			opts(records),
		);
		const command = commands.get("qdiv0:stats");
		assert.ok(command);
		assert.match(command.description, /local/i);
		const notices: Array<{ text: string; level?: string }> = [];
		await command.handler("today --model astra --json", {
			ui: { notify: (text: string, level?: string) => void notices.push({ text, level }) },
		});
		assert.equal(notices.length, 1);
		assert.equal(notices[0]!.level, "info");
		assert.equal(JSON.parse(notices[0]!.text).overall.tokens.totalTokens, 150);

		const tools = new Map<string, any>();
		registerStatsTools({ registerTool: (tool: any) => void tools.set(tool.name, tool) }, opts(records));
		const tool = tools.get("qdiv0_stats");
		assert.ok(tool);
		assert.equal(tool.enabled, undefined);
		assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["json", "query"]);
		assert.equal(tool.parameters.additionalProperties, false);
		const jsonOut = await tool.execute("1", { query: "how many tokens today for model astra", json: true }, undefined, undefined, {});
		assert.equal(JSON.parse(jsonOut.content[0].text).overall.tokens.totalTokens, 150);
		const textOut = await tool.execute("2", { query: "how many tokens today for model astra" }, undefined, undefined, {});
		assert.match(textOut.content[0].text, /qdiv0 local stats · today/);
		assert.ok(textOut.content[0].text.includes(astra));

		let readCalls = 0;
		const invalid = await qdiv0StatsResult(
			"today --project /secret/path",
			opts([], { readUsage: async () => { readCalls += 1; return { records: [], counts: counts() }; } }),
		);
		assert.equal(invalid.level, "warning");
		assert.match(invalid.text, /Invalid project filter/);
		assert.ok(!invalid.text.includes("/secret/path"));
		assert.equal(readCalls, 0);
	});
});
