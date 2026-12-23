import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { QDIV0_PROVIDER_ID } from "./catalog.ts";

export type UsagePeriod = "today" | "week" | "month";
export interface TimeRange {
	start: number;
	end: number;
}
export interface CalendarPeriod {
	period: UsagePeriod;
	current: TimeRange;
	previous: TimeRange;
}
export interface UsageTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	totalTokens: number;
}
export interface LocalUsageRecord {
	entryId: string;
	timestamp: number;
	projectId: string;
	sessionId: string;
	source: "assistant" | "usage";
	kind: string;
	model: string;
	tokens: UsageTokens;
	successful: boolean;
	stopReason?: string;
	agent?: string;
	/** AI credits Pi computed when the request was made (`usage.cost.total`). */
	cost?: number;
}
export interface LocalUsageCounts {
	filesScanned: number;
	filesRead: number;
	filesUnreadable: number;
	symlinksSkipped: number;
	directoriesUnreadable: number;
	linesRead: number;
	malformedLines: number;
	invalidRecords: number;
	duplicateRecords: number;
}
export interface LocalUsageRead {
	records: LocalUsageRecord[];
	counts: LocalUsageCounts;
}
export interface ReadLocalUsageOptions {
	/** Sessions root override for tests/integration code; never taken from agent input. */
	sessionsRoot?: string;
	/** Half-open [start, end) local-time filter in epoch milliseconds. */
	range?: TimeRange;
}

interface PiConfigModule {
	getAgentDir?: () => string;
}
function expandTilde(path: string): string {
	if (path === "~") return homedir();
	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Standard Pi sessions root: session-dir override, then Pi's agent dir + /sessions. */
export async function resolveSessionsRoot(
	load: () => Promise<PiConfigModule> = async () =>
		(await import("@earendil-works/pi-coding-agent")) as PiConfigModule,
): Promise<string> {
	const envSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
	if (envSessionDir) return expandTilde(envSessionDir);
	let agentDir: string | undefined;
	try {
		const pi = await load();
		if (typeof pi.getAgentDir === "function") agentDir = pi.getAgentDir();
	} catch {
		// Fall through to the documented location.
	}
	if (!agentDir) {
		agentDir = process.env.PI_CODING_AGENT_DIR?.trim()
			? expandTilde(process.env.PI_CODING_AGENT_DIR.trim())
			: join(homedir(), ".pi", "agent");
	}
	return join(agentDir, "sessions");
}

function localDay(year: number, month: number, day: number): number {
	return new Date(year, month, day).getTime();
}
/** Local calendar ranges: today, the last seven local days, and the local month. */
export function localCalendarPeriod(period: UsagePeriod, now: Date | number = new Date()): CalendarPeriod {
	const date = now instanceof Date ? now : new Date(now);
	const y = date.getFullYear();
	const m = date.getMonth();
	const d = date.getDate();
	const today = localDay(y, m, d);
	const tomorrow = localDay(y, m, d + 1);
	if (period === "today") {
		return { period, current: { start: today, end: tomorrow }, previous: { start: localDay(y, m, d - 1), end: today } };
	}
	if (period === "week") {
		const start = localDay(y, m, d - 6);
		return { period, current: { start, end: tomorrow }, previous: { start: localDay(y, m, d - 13), end: start } };
	}
	const start = localDay(y, m, 1);
	return {
		period,
		current: { start, end: localDay(y, m + 1, 1) },
		previous: { start: localDay(y, m - 1, 1), end: start },
	};
}

const emptyCounts = (): LocalUsageCounts => ({
	filesScanned: 0,
	filesRead: 0,
	filesUnreadable: 0,
	symlinksSkipped: 0,
	directoriesUnreadable: 0,
	linesRead: 0,
	malformedLines: 0,
	invalidRecords: 0,
	duplicateRecords: 0,
});
const opaque = (prefix: "p" | "s" | "e", value: string): string =>
	`${prefix}_${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
const asObject = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
const nonNegative = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
function safeModel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const model = value.trim();
	return model.length > 0 && model.length <= 200 && !/[\u0000-\u001f\u007f]/.test(model) ? model : undefined;
}
const SAFE_KIND = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SAFE_AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SAFE_REASON = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

function parseTokens(value: unknown): UsageTokens | undefined {
	const raw = asObject(value);
	if (!raw) return undefined;
	let sawNumber = false;
	const tokens: UsageTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const) {
		if (raw[key] === undefined) continue;
		const parsed = nonNegative(raw[key]);
		if (parsed === undefined) return undefined;
		tokens[key] = parsed;
		sawNumber = true;
	}
	if (raw.totalTokens === undefined) {
		tokens.totalTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
	} else {
		const parsed = nonNegative(raw.totalTokens);
		if (parsed === undefined) return undefined;
		tokens.totalTokens = parsed;
		sawNumber = true;
	}
	return sawNumber ? tokens : undefined;
}

interface SessionHeader {
	id?: string;
	cwd?: string;
	parentSession?: string;
	timestamp?: string;
}
interface Candidate {
	key: string;
	timestamp: number;
	source: "assistant" | "usage";
	kind: string;
	model: string;
	tokens: UsageTokens;
	cost?: number;
	successful: boolean;
	stopReason?: string;
	agent?: string;
}
type ParsedEntry = { status: "record"; candidate: Candidate } | { status: "invalid" | "ignore" };

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
function parseHeader(raw: Record<string, unknown>): SessionHeader {
	return {
		id: str(raw.id),
		cwd: str(raw.cwd),
		parentSession: typeof raw.parentSession === "string" ? raw.parentSession : undefined,
		timestamp: typeof raw.timestamp === "string" ? raw.timestamp : undefined,
	};
}
function timingOf(raw: Record<string, unknown>, messageTs?: number): { at: number; iso?: string } | undefined {
	const iso = typeof raw.timestamp === "string" ? raw.timestamp : undefined;
	const parsed = iso ? Date.parse(iso) : Number.NaN;
	const at = Number.isFinite(parsed) ? parsed : messageTs;
	return at !== undefined && Number.isFinite(at) ? { at, iso } : undefined;
}
function dedupeKey(entryId: string | undefined, time: { at: number; iso?: string }, fp: unknown[], line: number): string {
	return entryId
		? JSON.stringify(["id", entryId, time.iso ?? time.at, ...fp])
		: JSON.stringify(["line", line, time.at, ...fp]);
}
function tokenFingerprint(tokens: UsageTokens): number[] {
	return [tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, tokens.reasoning, tokens.totalTokens];
}

function parseAssistant(raw: Record<string, unknown>, line: number): ParsedEntry {
	const message = asObject(raw.message);
	if (!message || message.role !== "assistant" || message.provider !== QDIV0_PROVIDER_ID) return { status: "ignore" };
	if (message.stopReason === "pending") return { status: "ignore" };
	const model = safeModel(message.model);
	const tokens = parseTokens(message.usage);
	const messageTs = nonNegative(message.timestamp);
	const timing = timingOf(raw, messageTs);
	if (!model || !tokens || !timing) return { status: "invalid" };
	const stopReason =
		typeof message.stopReason === "string" && SAFE_REASON.test(message.stopReason) ? message.stopReason : undefined;
	const responseId = typeof message.responseId === "string" ? message.responseId : undefined;
	const key = dedupeKey(str(raw.id), timing, [
		"assistant",
		messageTs,
		model,
		...tokenFingerprint(tokens),
		stopReason,
		responseId,
	], line);
	return {
		status: "record",
		candidate: {
			key,
			timestamp: timing.at,
			source: "assistant",
			kind: "chat",
			model,
			tokens,
			...recordedCost(message.usage),
			successful: stopReason !== "error" && stopReason !== "aborted" && stopReason !== "pending",
			...(stopReason ? { stopReason } : {}),
		},
	};
}

function recordedCost(usage: unknown): { cost?: number } {
	const total = nonNegative(asObject(asObject(usage)?.cost)?.total);
	return total === undefined ? {} : { cost: total };
}

function parseUsage(raw: Record<string, unknown>, line: number): ParsedEntry {
	if (raw.provider !== QDIV0_PROVIDER_ID) return { status: "ignore" };
	const model = safeModel(raw.model);
	const tokens = parseTokens(raw.usage);
	const timing = timingOf(raw);
	if (!model || !tokens || !timing) return { status: "invalid" };
	const kind = typeof raw.kind === "string" && SAFE_KIND.test(raw.kind) ? raw.kind : "other";
	const agent =
		kind === "subagent" && typeof raw.note === "string" && SAFE_AGENT.test(raw.note) ? raw.note : undefined;
	const key = dedupeKey(str(raw.id), timing, [
		"usage",
		kind,
		model,
		...tokenFingerprint(tokens),
		agent,
	], line);
	return {
		status: "record",
		candidate: {
			key,
			timestamp: timing.at,
			source: "usage",
			kind,
			model,
			tokens,
			...recordedCost(raw.usage),
			successful: true,
			...(agent ? { agent } : {}),
		},
	};
}

interface FileScan {
	header?: SessionHeader;
	candidates: Candidate[];
	readable: boolean;
}
async function scanSessionFile(filePath: string, counts: LocalUsageCounts): Promise<FileScan> {
	const candidates: Candidate[] = [];
	let header: SessionHeader | undefined;
	let buffer = "";
	let lineNumber = 0;
	const handleLine = (rawLine: string) => {
		lineNumber += 1;
		let line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, "") : rawLine;
		if (line.endsWith("\r")) line = line.slice(0, -1);
		if (line.trim().length === 0) return;
		counts.linesRead += 1;
		let pair: Record<string, unknown> | undefined;
		try {
			pair = asObject(JSON.parse(line));
		} catch {
			pair = undefined;
		}
		if (!pair) {
			counts.malformedLines += 1;
			return;
		}
		if (pair.type === "session") {
			if (!header) header = parseHeader(pair);
			return;
		}
		const result = pair.type === "message" ? parseAssistant(pair, lineNumber) : pair.type === "usage" ? parseUsage(pair, lineNumber) : { status: "ignore" as const };
		if (result.status === "record") candidates.push(result.candidate);
		else if (result.status === "invalid") counts.invalidRecords += 1;
	};
	const stream = createReadStream(filePath, { encoding: "utf8" });
	try {
		for await (const chunk of stream) {
			buffer += chunk;
			for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
				handleLine(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
			}
		}
		if (buffer.length > 0) handleLine(buffer);
		counts.filesRead += 1;
		return { header, candidates, readable: true };
	} catch {
		counts.filesUnreadable += 1;
		return { candidates: [], readable: false };
	} finally {
		stream.destroy();
	}
}

interface ScannedSession {
	filePath: string;
	header?: SessionHeader;
	candidates: Candidate[];
	projectId: string;
	sessionId: string;
	parentKey?: string;
	depth?: number;
}
function linkParents(sessions: ScannedSession[]): void {
	const byPath = new Map<string, ScannedSession>();
	const byBase = new Map<string, ScannedSession>();
	const byId = new Map<string, ScannedSession>();
	for (const session of sessions) {
		byPath.set(resolve(session.filePath), session);
		byBase.set(basename(session.filePath), session);
		if (session.header?.id && !byId.has(session.header.id)) byId.set(session.header.id, session);
	}
	for (const session of sessions) {
		const parent = session.header?.parentSession;
		if (!parent) continue;
		const parentBase = basename(parent);
		const stem = parentBase.replace(/\.jsonl$/, "");
		const underscore = stem.indexOf("_");
		const parentId = underscore >= 0 ? stem.slice(underscore + 1) : stem;
		const linked = byPath.get(resolve(parent)) ?? byBase.get(parentBase) ?? byId.get(parentId) ?? byId.get(parent);
		if (linked && linked !== session) session.parentKey = resolve(linked.filePath);
	}
}
function depthOf(session: ScannedSession, byPath: Map<string, ScannedSession>, visiting: Set<string>): number {
	if (session.depth !== undefined) return session.depth;
	const key = resolve(session.filePath);
	if (!session.parentKey || visiting.has(key)) return 0;
	const parent = byPath.get(session.parentKey);
	if (!parent) return 0;
	visiting.add(key);
	session.depth = 1 + depthOf(parent, byPath, visiting);
	visiting.delete(key);
	return session.depth;
}
function compareRank(a: ScannedSession, b: ScannedSession): number {
	const depth = (a.depth ?? 0) - (b.depth ?? 0);
	if (depth !== 0) return depth;
	const time = (session: ScannedSession) => {
		const parsed = session.header?.timestamp ? Date.parse(session.header.timestamp) : Number.NaN;
		return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
	};
	const delta = time(a) - time(b);
	if (delta !== 0 && !Number.isNaN(delta)) return delta;
	const idA = a.header?.id ?? basename(a.filePath);
	const idB = b.header?.id ?? basename(b.filePath);
	return idA.localeCompare(idB) || a.filePath.localeCompare(b.filePath);
}

interface FileGroup {
	path: string;
	names: string[];
}
async function discoverSessionFiles(root: string, counts: LocalUsageCounts): Promise<FileGroup[]> {
	const groups: FileGroup[] = [];
	try {
		const entries = await readdir(root, { withFileTypes: true });
		const rootFiles: string[] = [];
		for (const entry of entries) {
			if (entry.isSymbolicLink()) {
				counts.symlinksSkipped += 1;
				continue;
			}
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				rootFiles.push(entry.name);
				continue;
			}
			if (!entry.isDirectory()) continue;
			const dirPath = join(root, entry.name);
			try {
				const files = await readdir(dirPath, { withFileTypes: true });
				const names: string[] = [];
				for (const file of files) {
					if (file.isSymbolicLink()) counts.symlinksSkipped += 1;
					else if (file.isFile() && file.name.endsWith(".jsonl")) names.push(file.name);
				}
				groups.push({ path: dirPath, names: names.sort() });
			} catch {
				counts.directoriesUnreadable += 1;
			}
		}
		if (rootFiles.length > 0) groups.push({ path: root, names: rootFiles.sort() });
	} catch (error) {
		if ((error as { code?: unknown }).code !== "ENOENT") counts.directoriesUnreadable += 1;
	}
	return groups.sort((a, b) => a.path.localeCompare(b.path));
}

export async function readLocalUsage(options: ReadLocalUsageOptions = {}): Promise<LocalUsageRead> {
	const counts = emptyCounts();
	const root = options.sessionsRoot ?? (await resolveSessionsRoot());
	const sessions: ScannedSession[] = [];
	for (const group of await discoverSessionFiles(root, counts)) {
		for (const name of group.names) {
			const filePath = join(group.path, name);
			counts.filesScanned += 1;
			const scan = await scanSessionFile(filePath, counts);
			if (!scan.readable) continue;
			const projectSeed = scan.header?.cwd ? `cwd:${scan.header.cwd}` : `dir:${basename(dirname(filePath))}`;
			sessions.push({
				filePath,
				header: scan.header,
				candidates: scan.candidates,
				projectId: opaque("p", projectSeed),
				sessionId: opaque("s", scan.header?.id ?? basename(filePath)),
			});
		}
	}
	linkParents(sessions);
	const byPath = new Map(sessions.map((session) => [resolve(session.filePath), session]));
	for (const session of sessions) depthOf(session, byPath, new Set());

	const deduped = new Map<string, { session: ScannedSession; candidate: Candidate }>();
	for (const session of sessions) {
		for (const candidate of session.candidates) {
			const existing = deduped.get(candidate.key);
			if (!existing) {
				deduped.set(candidate.key, { session, candidate });
				continue;
			}
			counts.duplicateRecords += 1;
			if (compareRank(session, existing.session) < 0) deduped.set(candidate.key, { session, candidate });
		}
	}
	const records: LocalUsageRecord[] = [];
	for (const { session, candidate } of deduped.values()) {
		records.push({
			entryId: opaque("e", candidate.key),
			timestamp: candidate.timestamp,
			projectId: session.projectId,
			sessionId: session.sessionId,
			source: candidate.source,
			kind: candidate.kind,
			model: candidate.model,
			tokens: candidate.tokens,
			...(candidate.cost === undefined ? {} : { cost: candidate.cost }),
			successful: candidate.successful,
			...(candidate.stopReason ? { stopReason: candidate.stopReason } : {}),
			...(candidate.agent ? { agent: candidate.agent } : {}),
		});
	}
	const range = options.range;
	const filtered = range ? records.filter((record) => record.timestamp >= range.start && record.timestamp < range.end) : records;
	filtered.sort(
		(a, b) =>
			a.timestamp - b.timestamp ||
			a.projectId.localeCompare(b.projectId) ||
			a.sessionId.localeCompare(b.sessionId) ||
			a.entryId.localeCompare(b.entryId),
	);
	return { records: filtered, counts };
}
