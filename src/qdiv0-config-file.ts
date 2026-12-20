import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Shared access to `qdiv0.json` in Pi's agent directory. Several features own one
 * top-level key each (the model filter owns `visibleModels`/`hiddenModels`, automatic
 * resets own `autoReset`), so every write keeps the keys it does not own.
 */
export interface Qdiv0ConfigFileRead {
	path: string;
	data: Record<string, unknown>;
	/** `invalid` and `unreadable` files are never overwritten. */
	status: "ok" | "missing" | "invalid" | "unreadable";
}

export function readQdiv0ConfigFile(path: string): Qdiv0ConfigFileRead {
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (error) {
		const status = (error as { code?: unknown }).code === "ENOENT" ? "missing" : "unreadable";
		return { path, data: {}, status };
	}
	let data: unknown;
	try {
		data = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		return { path, data: {}, status: "invalid" };
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		return { path, data: {}, status: "invalid" };
	}
	return { path, data: data as Record<string, unknown>, status: "ok" };
}

/** The sentence used when a write is refused because the file is broken. */
export function brokenConfigFileText(read: Qdiv0ConfigFileRead): string {
	const problem = read.status === "invalid" ? "is not valid JSON" : "could not be read";
	return `The config file ${read.path} ${problem}; fix or delete it first. Nothing was changed.`;
}

/**
 * Replaces the given top-level keys and keeps every other key of the file.
 * Throws, without writing, when the existing file is not valid JSON or unreadable.
 */
export function writeQdiv0ConfigKeys(path: string, patch: Record<string, unknown>): void {
	const read = readQdiv0ConfigFile(path);
	if (read.status === "invalid" || read.status === "unreadable") {
		throw new Error(brokenConfigFileText(read));
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...read.data, ...patch }, null, 2)}\n`);
}
