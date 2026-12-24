import { execFileSync } from "node:child_process";
import { findTopUnreleased, validateUnreleased } from "./changelog.ts";

const PACKAGE_JSON = "package.json";
const PACKAGE_LOCK = "package-lock.json";
const CHANGELOG = "CHANGELOG.md";
const GUARD_ERROR_NAME = "VersionGuardError";

type LockVersions = {
	version: string | undefined;
	root: string | undefined;
};

function fail(message: string): never {
	const error = new Error(message);
	error.name = GUARD_ERROR_NAME;
	throw error;
}

function isGuardError(error: unknown): error is Error {
	return error instanceof Error && error.name === GUARD_ERROR_NAME;
}

function runGit(args: string[]): string {
	return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function resolveMergeBase(baseRef: string): string {
	let mergeBase = "";
	try {
		mergeBase = runGit(["merge-base", baseRef, "HEAD"]).trim();
	} catch {
		// A ref that git cannot resolve is reported by the check below.
	}
	if (mergeBase === "") {
		fail(`cannot resolve base ref "${baseRef}"; pass a ref or commit that exists in this repository`);
	}
	return mergeBase;
}

function filesChangedSince(mergeBase: string): string[] {
	let output = "";
	try {
		output = runGit(["diff", "--name-only", mergeBase, "HEAD"]);
	} catch {
		fail(`cannot diff ${mergeBase} against HEAD`);
	}
	return output.split("\n").filter((file) => file !== "");
}

function touchesSrc(files: string[]): boolean {
	return files.some((file) => file === "src" || file.startsWith("src/"));
}

function tryReadFileAt(ref: string, path: string): string | null {
	try {
		return runGit(["show", `${ref}:${path}`]);
	} catch {
		return null;
	}
}

function readVersion(ref: string): string {
	const raw = tryReadFileAt(ref, PACKAGE_JSON);
	if (raw === null) {
		fail(`cannot read ${PACKAGE_JSON} at ${ref}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		fail(`${PACKAGE_JSON} at ${ref} is not valid JSON`);
	}

	if (typeof parsed !== "object" || parsed === null) {
		fail(`${PACKAGE_JSON} at ${ref} is not a JSON object`);
	}

	const version = (parsed as Record<string, unknown>).version;
	if (typeof version !== "string") {
		fail(`${PACKAGE_JSON} at ${ref} has no string "version" field`);
	}
	return version;
}

function isDigits(part: string): boolean {
	return /^\d+$/.test(part);
}

function parseVersion(version: string, label: string): { major: number; minor: number; patch: number } {
	const parts = version.split(".");
	const [majorPart, minorPart, patchPart] = parts;
	if (
		parts.length !== 3 ||
		majorPart === undefined ||
		minorPart === undefined ||
		patchPart === undefined ||
		!isDigits(majorPart) ||
		!isDigits(minorPart) ||
		!isDigits(patchPart)
	) {
		fail(`cannot parse ${label} version "${version}"; expected major.minor.patch`);
	}
	return { major: Number(majorPart), minor: Number(minorPart), patch: Number(patchPart) };
}

function readLockVersions(ref: string): LockVersions | null {
	const raw = tryReadFileAt(ref, PACKAGE_LOCK);
	if (raw === null) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		fail(`${PACKAGE_LOCK} at ${ref} is not valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null) {
		fail(`${PACKAGE_LOCK} at ${ref} is not a JSON object`);
	}
	const record = parsed as Record<string, unknown>;
	const version = typeof record.version === "string" ? record.version : undefined;
	const packages = record.packages;
	const rootRecord =
		typeof packages === "object" && packages !== null
			? (packages as Record<string, unknown>)[""]
			: undefined;
	const root =
		typeof rootRecord === "object" && rootRecord !== null
			? (rootRecord as Record<string, unknown>).version
			: undefined;
	return { version, root: typeof root === "string" ? root : undefined };
}

function lockVersionChange(baseRef: string): { base: string; head: string } | null {
	const base = readLockVersions(baseRef);
	const head = readLockVersions("HEAD");
	if (base === null || head === null) {
		return null;
	}
	if (base.version !== head.version) {
		return { base: base.version ?? "(missing)", head: head.version ?? "(missing)" };
	}
	if (base.root !== head.root) {
		return { base: base.root ?? "(missing)", head: head.root ?? "(missing)" };
	}
	return null;
}

function hasNewEntry(headEntries: string[], baseEntries: string[]): boolean {
	const remaining = new Map<string, number>();
	for (const entry of baseEntries) {
		remaining.set(entry, (remaining.get(entry) ?? 0) + 1);
	}
	for (const entry of headEntries) {
		const count = remaining.get(entry) ?? 0;
		if (count === 0) {
			return true;
		}
		remaining.set(entry, count - 1);
	}
	return false;
}

function main(argv: string[]): number {
	const baseRef = argv[2];
	if (baseRef === undefined || baseRef.trim() === "") {
		fail("missing base ref; usage: node scripts/check-version-bump.ts <base-ref>");
	}

	const mergeBase = resolveMergeBase(baseRef);
	const changedFiles = filesChangedSince(mergeBase);
	const baseVersion = readVersion(mergeBase);
	const headVersion = readVersion("HEAD");
	parseVersion(baseVersion, "base");
	parseVersion(headVersion, "head");

	if (headVersion !== baseVersion) {
		console.error(
			`package.json version must not change in a pull request (base ${baseVersion}, head ${headVersion}). ` +
				`Revert "version" in package.json and package-lock.json; the release workflow assigns the version.`,
		);
		return 1;
	}

	const lockChange = lockVersionChange(mergeBase);
	if (lockChange !== null) {
		console.error(
			`package-lock.json version must not change in a pull request (base ${lockChange.base}, head ${lockChange.head}). ` +
				`Revert "version" in package-lock.json; the release workflow assigns the version.`,
		);
		return 1;
	}

	const srcChanged = touchesSrc(changedFiles);
	const headChangelogRaw = tryReadFileAt("HEAD", CHANGELOG);

	if (!srcChanged) {
		if (headChangelogRaw !== null) {
			const headUnreleased = findTopUnreleased(headChangelogRaw.split("\n"));
			if (headUnreleased !== null) {
				const validation = validateUnreleased(headUnreleased);
				if (validation !== null) {
					console.error(validation);
					return 1;
				}
			}
		}
		console.log("No changes under src/; CHANGELOG entry not required.");
		return 0;
	}

	if (headChangelogRaw === null) {
		fail(`cannot read ${CHANGELOG} at HEAD`);
	}
	const headUnreleased = findTopUnreleased(headChangelogRaw.split("\n"));
	if (headUnreleased === null) {
		console.error(
			'src/ changed but CHANGELOG.md has no top "## [Unreleased]" section. ' +
				'Add "## [Unreleased]" as the first section and a bullet under ### Added, ### Changed, ### Fixed or ### Removed; see CONTRIBUTING.md.',
		);
		return 1;
	}
	const validation = validateUnreleased(headUnreleased);
	if (validation !== null) {
		console.error(validation);
		return 1;
	}

	const baseChangelogRaw = tryReadFileAt(mergeBase, CHANGELOG);
	const baseUnreleased =
		baseChangelogRaw === null ? null : findTopUnreleased(baseChangelogRaw.split("\n"));
	if (!hasNewEntry(headUnreleased.entries, baseUnreleased?.entries ?? [])) {
		console.error(
			'src/ changed but the top "## [Unreleased]" section of CHANGELOG.md has no new entry. ' +
				"Add a bullet under ### Added, ### Changed, ### Fixed or ### Removed; see CONTRIBUTING.md.",
		);
		return 1;
	}

	console.log("src/ change has a CHANGELOG Unreleased entry; version will be assigned at release.");
	return 0;
}

try {
	process.exitCode = main(process.argv);
} catch (error) {
	if (!isGuardError(error)) {
		throw error;
	}
	console.error(`Version guard error: ${error.message}`);
	process.exitCode = 1;
}
