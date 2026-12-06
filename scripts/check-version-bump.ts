import { execFileSync } from "node:child_process";

const PACKAGE_JSON = "package.json";
const GUARD_ERROR_NAME = "VersionGuardError";

type Version = {
	major: number;
	minor: number;
	patch: number;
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

function readVersion(ref: string): string {
	let raw = "";
	try {
		raw = runGit(["show", `${ref}:${PACKAGE_JSON}`]);
	} catch {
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

function parseVersion(version: string, label: string): Version {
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

function compareVersions(left: Version, right: Version): number {
	if (left.major !== right.major) {
		return left.major > right.major ? 1 : -1;
	}
	if (left.minor !== right.minor) {
		return left.minor > right.minor ? 1 : -1;
	}
	if (left.patch !== right.patch) {
		return left.patch > right.patch ? 1 : -1;
	}
	return 0;
}

function main(argv: string[]): number {
	const baseRef = argv[2];
	if (baseRef === undefined || baseRef.trim() === "") {
		fail("missing base ref; usage: node scripts/check-version-bump.ts <base-ref>");
	}

	const mergeBase = resolveMergeBase(baseRef);
	if (!touchesSrc(filesChangedSince(mergeBase))) {
		console.log("No changes under src/; version bump not required.");
		return 0;
	}

	const baseVersion = readVersion(baseRef);
	const headVersion = readVersion("HEAD");
	const base = parseVersion(baseVersion, "base");
	const head = parseVersion(headVersion, "head");

	if (compareVersions(head, base) > 0) {
		console.log(`Version bumped: ${baseVersion} -> ${headVersion}`);
		return 0;
	}

	console.error(
		`src/ changed but package.json version did not increase (base ${baseVersion}, head ${headVersion}). Bump the version and add a CHANGELOG entry; see CONTRIBUTING.md.`,
	);
	return 1;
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
