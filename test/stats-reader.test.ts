import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import { localCalendarPeriod, readLocalUsage, resolveSessionsRoot } from "../src/stats-reader.ts";

const tempRoots: string[] = [];
afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "qdiv0-stats-"));
	tempRoots.push(root);
	return root;
}

let seq = 0;
function usageEntry(id: string, iso: string, overrides: Record<string, unknown> = {}) {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: iso,
		message: {
			role: "assistant",
			provider: QDIV0_PROVIDER_ID,
			model: "subscription:z.ai/glm-5.3-flash",
			responseId: "shared-response",
			stopReason: "stop",
			content: [{ type: "text", text: "TOP SECRET CONTENT" }],
			usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, reasoning: 7, totalTokens: 155, cost: { total: 0.1 } },
			timestamp: Date.parse(iso),
		},
		...overrides,
	};
}

function writeSession(root: string, project: string, file: string, lines: unknown[]): void {
	const dir = join(root, project);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, file), lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
}

describe("local calendar periods", () => {
	it("returns local today/week/month ranges and adjacent previous comparison ranges", () => {
		const now = new Date(2026, 2, 15, 14, 30, 0); // local 2026-03-15 14:30
		const today = localCalendarPeriod("today", now);
		assert.equal(today.current.start, new Date(2026, 2, 15).getTime());
		assert.equal(today.current.end, new Date(2026, 2, 16).getTime());
		assert.equal(today.previous.start, new Date(2026, 2, 14).getTime());
		assert.equal(today.previous.end, today.current.start);

		const week = localCalendarPeriod("week", now);
		assert.equal(week.current.start, new Date(2026, 2, 9).getTime());
		assert.equal(week.current.end, today.current.end);
		assert.equal(week.previous.start, new Date(2026, 2, 2).getTime());
		assert.equal(week.previous.end, week.current.start);

		const month = localCalendarPeriod("month", now);
		assert.equal(month.current.start, new Date(2026, 2, 1).getTime());
		assert.equal(month.current.end, new Date(2026, 3, 1).getTime());
		assert.equal(month.previous.start, new Date(2026, 1, 1).getTime());
		assert.equal(month.previous.end, month.current.start);
	});
});

describe("local usage metadata reader", () => {
	it("reads only qdiv0 assistant and usage records, preserves repeated response IDs, and hides content and paths", async () => {
		const root = tempRoot();
		const secretProject = "/secret/project/path";
		const iso = "2026-03-15T15:00:00.000Z";
		writeSession(root, "--proj-a--", "2026-03-15T14-00-00-000Z_sess-original.jsonl", [
			{ type: "session", version: 3, id: "sess-original", timestamp: iso, cwd: secretProject },
			usageEntry("m1", iso),
			usageEntry("m2", iso, {
				timestamp: "2026-03-15T15:00:01.000Z",
				message: { ...usageEntry("m2", iso).message, stopReason: "toolUse", usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 } },
			}),
			{
				type: "usage",
				id: "u1",
				parentId: "m2",
				timestamp: iso,
				kind: "subagent",
				provider: QDIV0_PROVIDER_ID,
				model: "subscription:z.ai/glm-5.3-flash",
				note: "explorer",
				usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: {} },
			},
			{
				type: "usage",
				id: "u2",
				parentId: "u1",
				timestamp: iso,
				kind: "cache_warm",
				provider: QDIV0_PROVIDER_ID,
				model: "subscription:z.ai/glm-5.3-flash",
				note: "../secret/path",
				usage: { input: 1, output: 0, cacheRead: 50, cacheWrite: 0, totalTokens: 51, cost: {} },
			},
			{ type: "usage", id: "u3", parentId: "u2", timestamp: iso, kind: "subagent", provider: "other", model: "x", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 } },
			{ type: "message", id: "m3", parentId: "u3", timestamp: iso, message: { role: "user", content: "TOP SECRET CONTENT", timestamp: Date.parse(iso) } },
			{ type: "message", id: "m4", parentId: "m3", timestamp: iso, message: { role: "assistant", provider: "other", model: "x", stopReason: "stop", usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0, totalTokens: 1998 }, timestamp: Date.parse(iso) } },
			"not json",
		]);

		const read = await readLocalUsage({ sessionsRoot: root });
		assert.equal(read.records.length, 4);
		const m1 = read.records.find((record) => record.tokens.totalTokens === 155);
		const m2 = read.records.find((record) => record.tokens.totalTokens === 12);
		const u1 = read.records.find((record) => record.kind === "subagent");
		const u2 = read.records.find((record) => record.kind === "cache_warm");
		assert.equal(m1?.source, "assistant");
		assert.deepEqual(m1?.tokens, { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, reasoning: 7, totalTokens: 155 });
		assert.equal(m2?.tokens.totalTokens, 12);
		assert.equal(m2?.successful, true);
		assert.equal(u1?.source, "usage");
		assert.equal(u1?.kind, "subagent");
		assert.equal(u1?.agent, "explorer");
		assert.equal(u2?.agent, undefined);
		assert.equal(read.counts.malformedLines, 1);

		const serialized = JSON.stringify(read);
		assert.ok(!serialized.includes("TOP SECRET"));
		assert.ok(!serialized.includes(secretProject));
		assert.ok(!serialized.includes(root));
		assert.ok(!serialized.includes("sess-original"));
		assert.ok(!serialized.includes("shared-response"));
		assert.match(m1!.projectId, /^p_[a-f0-9]+$/);
		assert.match(m1!.sessionId, /^s_[a-f0-9]+$/);

		const again = await readLocalUsage({ sessionsRoot: root });
		assert.equal(JSON.stringify(again), serialized);
	});

	it("collapses fork-copied entries deterministically onto the original session and keeps unrelated entries", async () => {
		const root = tempRoot();
		const originalFile = "2026-03-15T09-00-00-000Z_orig-sess.jsonl";
		const originalIso = "2026-03-15T09:00:00.000Z";
		const withTotal = (id: string, iso: string, total: number) => {
			const entry = usageEntry(id, iso);
			entry.message.usage = { input: total, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: total, cost: { total: 0 } };
			return entry;
		};
		const copied = withTotal("shared-entry", "2026-03-15T10:00:00.000Z", 100);
		const originalPath = join(root, "--z-original--", originalFile);
		writeSession(root, "--z-original--", originalFile, [
			{ type: "session", version: 3, id: "orig-sess", timestamp: originalIso, cwd: "/project/original" },
			copied,
			withTotal("orig-only", "2026-03-15T10:01:00.000Z", 50),
		]);
		writeSession(root, "--a-fork--", "2026-03-15T11-00-00-000Z_fork-sess.jsonl", [
			{ type: "session", version: 3, id: "fork-sess", timestamp: "2026-03-15T11:00:00.000Z", cwd: "/project/fork", parentSession: originalPath },
			copied,
			withTotal("fork-new", "2026-03-15T11:02:00.000Z", 25),
		]);
		writeSession(root, "--m-other--", "2026-03-15T12-00-00-000Z_other-sess.jsonl", [
			{ type: "session", version: 3, id: "other-sess", timestamp: "2026-03-15T12:00:00.000Z", cwd: "/project/other" },
			usageEntry("shared-entry", "2026-03-15T10:00:00.000Z", {
				message: { ...usageEntry("shared-entry", "2026-03-15T10:00:00.000Z").message, model: "unlimited:qwen/qwen4-35b", usage: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 7 } },
			}),
		]);

		const read = await readLocalUsage({ sessionsRoot: root });
		assert.equal(read.records.length, 4);
		assert.equal(read.counts.duplicateRecords, 1);
		const original = read.records.find((record) => record.tokens.totalTokens === 100)!;
		const originalOnly = read.records.find((record) => record.tokens.totalTokens === 50)!;
		const forkNew = read.records.find((record) => record.tokens.totalTokens === 25)!;
		const unrelated = read.records.find((record) => record.model === "unlimited:qwen/qwen4-35b")!;
		assert.ok(originalOnly);
		assert.notEqual(original.sessionId, forkNew.sessionId);
		assert.equal(original.projectId, originalOnly.projectId);
		assert.notEqual(original.projectId, forkNew.projectId);
		assert.notEqual(original.projectId, unrelated.projectId);
		const serialized = JSON.stringify(read);
		assert.ok(!serialized.includes("orig-sess"));
		assert.ok(!serialized.includes("fork-sess"));
		assert.ok(!serialized.includes("--z-original--"));
		assert.ok(!serialized.includes(originalPath));
	});

	it("tie-breaks fork duplicates deterministically when session header timestamps are missing or invalid", async () => {
		const root = tempRoot();
		const iso = "2026-03-15T10:00:00.000Z";
		const dup = usageEntry("dup-entry", iso);
		const tiny = (id: string, total: number) => {
			const entry = usageEntry(id, iso);
			entry.message.usage = { input: total, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: total, cost: { total: 0 } };
			return entry;
		};
		writeSession(root, "--a-first--", "first.jsonl", [
			{ type: "session", version: 3, id: "zzz-session", cwd: "/project/zzz" },
			dup,
			tiny("zzz-only", 1),
		]);
		writeSession(root, "--z-second--", "second.jsonl", [
			{ type: "session", version: 3, id: "aaa-session", timestamp: "not-a-timestamp", cwd: "/project/aaa" },
			dup,
			tiny("aaa-only", 2),
		]);
		const read = await readLocalUsage({ sessionsRoot: root });
		assert.equal(read.records.length, 3);
		assert.equal(read.counts.duplicateRecords, 1);
		const dupRecord = read.records.find((record) => record.tokens.totalTokens === 155)!;
		const aaaOnly = read.records.find((record) => record.tokens.totalTokens === 2)!;
		const zzzOnly = read.records.find((record) => record.tokens.totalTokens === 1)!;
		assert.notEqual(aaaOnly.projectId, zzzOnly.projectId);
		assert.equal(dupRecord.projectId, aaaOnly.projectId);
	});

	it("skips symlinks and tolerates missing, unreadable and malformed inputs with safe counts", async () => {
		const root = tempRoot();
		const outside = tempRoot();
		const iso = "2026-03-15T15:00:00.000Z";
		const outsideFile = join(outside, "outside.jsonl");
		writeSession(outside, "--outside--", "outside.jsonl", [
			{ type: "session", version: 3, id: "outside-sess", timestamp: iso, cwd: "/outside/project" },
			usageEntry("outside-1", iso),
		]);
		writeSession(root, "--proj--", "old-file.jsonl", [
			{ type: "session", version: 3, id: "inside-sess", timestamp: iso, cwd: "/inside/project" },
			usageEntry("inside-1", iso),
			"broken json",
			{ type: "usage", id: "bad-1", parentId: null, timestamp: iso, kind: "cache_warm", provider: QDIV0_PROVIDER_ID, model: "m", usage: { input: "bad" } },
		]);
		symlinkSync(join(outside, "--outside--"), join(root, "--linked-project--"));
		symlinkSync(outsideFile, join(root, "--proj--", "linked.jsonl"));
		const unreadable = join(root, "--proj--", "unreadable.jsonl");
		writeFileSync(unreadable, JSON.stringify({ type: "session", version: 3, id: "unreadable", timestamp: iso, cwd: "/x" }) + "\n");
		chmodSync(unreadable, 0o000);
		try {
			const read = await readLocalUsage({ sessionsRoot: root });
			assert.equal(read.records.length, 1);
			assert.equal(read.counts.symlinksSkipped, 2);
			assert.equal(read.counts.filesScanned, 2);
			assert.equal(read.counts.filesRead, 1);
			assert.equal(read.counts.filesUnreadable, 1);
			assert.equal(read.counts.malformedLines, 1);
			assert.equal(read.counts.invalidRecords, 1);
			const serialized = JSON.stringify(read);
			assert.ok(!serialized.includes(root));
			assert.ok(!serialized.includes(outside));
			assert.ok(!serialized.includes("unreadable.jsonl"));
			assert.ok(!serialized.includes("EACCES"));
			assert.ok(!serialized.includes("TOP SECRET"));
		} finally {
			chmodSync(unreadable, 0o644);
		}

		const missing = await readLocalUsage({ sessionsRoot: join(root, "missing-root") });
		assert.deepEqual(missing.records, []);
		assert.equal(missing.counts.filesScanned, 0);
		assert.equal(missing.counts.directoriesUnreadable, 0);
	});

	it("filters half-open local ranges and includes old sessions active today", async () => {
		const root = tempRoot();
		const now = new Date(2026, 2, 15, 14, 30, 0);
		const today = localCalendarPeriod("today", now);
		const previous = localCalendarPeriod("today", now).previous;
		const at = (ms: number) => new Date(ms).toISOString();
		writeSession(root, "--old-proj--", "2020-01-01T00-00-00-000Z_old-sess.jsonl", [
			{ type: "session", version: 3, id: "old-sess", timestamp: "2020-01-01T00:00:00.000Z", cwd: "/project/old" },
			usageEntry("prev-edge", at(previous.end - 1)),
			usageEntry("today-start", at(today.current.start)),
			usageEntry("today-end", at(today.current.end)),
		]);

		const current = await readLocalUsage({ sessionsRoot: root, range: today.current });
		assert.equal(current.records.length, 1);
		assert.equal(current.records[0]!.timestamp, today.current.start);

		const prior = await readLocalUsage({ sessionsRoot: root, range: previous });
		assert.equal(prior.records.length, 1);
		assert.equal(prior.records[0]!.timestamp, previous.end - 1);

		const sameProject = await readLocalUsage({ sessionsRoot: root, range: { start: 0, end: Number.MAX_SAFE_INTEGER } });
		assert.equal(sameProject.records.length, 3);
		assert.equal(new Set(sameProject.records.map((record) => record.projectId)).size, 1);
		assert.equal(new Set(sameProject.records.map((record) => record.sessionId)).size, 1);
	});

	it("resolves the standard Pi sessions root and reads flat session files", async () => {
		const root = tempRoot();
		const iso = "2026-03-15T15:00:00.000Z";
		writeFileSync(join(root, "2020-01-01T00-00-00-000Z_flat-sess.jsonl"), [
			{ type: "session", version: 3, id: "flat-sess", timestamp: "2020-01-01T00:00:00.000Z", cwd: "/project/flat" },
			usageEntry("flat-1", iso),
		].map((line) => JSON.stringify(line)).join("\n") + "\n");

		const viaPi = await resolveSessionsRoot(async () => ({ getAgentDir: () => root }));
		assert.equal(viaPi, join(root, "sessions"));
		const oldSessionEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
		const oldAgentEnv = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = root;
			delete process.env.PI_CODING_AGENT_SESSION_DIR;
			assert.equal(await resolveSessionsRoot(async () => ({})), join(root, "sessions"));
			process.env.PI_CODING_AGENT_SESSION_DIR = root;
			assert.equal(await resolveSessionsRoot(async () => ({ getAgentDir: () => "/wrong" })), root);
		} finally {
			if (oldSessionEnv === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
			else process.env.PI_CODING_AGENT_SESSION_DIR = oldSessionEnv;
			if (oldAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldAgentEnv;
		}

		const read = await readLocalUsage({ sessionsRoot: root });
		assert.equal(read.records.length, 1);
		assert.equal(read.records[0]!.sessionId.startsWith("s_"), true);
	});
});
