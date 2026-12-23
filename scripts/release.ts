import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	findTopUnreleased,
	findVersionSection,
	insertVersionSection,
	validateUnreleased,
} from "./changelog.ts";

const PACKAGE_JSON = "package.json";
const PACKAGE_LOCK = "package-lock.json";
const CHANGELOG = "CHANGELOG.md";
const RELEASE_ERROR_NAME = "ReleaseError";
const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
const MAX_BUFFER = 10 * 1024 * 1024;

type Version = {
	major: number;
	minor: number;
	patch: number;
};

type PackageInfo = {
	name: string;
	version: string;
};

function fail(message: string): never {
	const error = new Error(message);
	error.name = RELEASE_ERROR_NAME;
	throw error;
}

function isReleaseError(error: unknown): error is Error {
	return error instanceof Error && error.name === RELEASE_ERROR_NAME;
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

function formatVersion(version: Version): string {
	return `${version.major}.${version.minor}.${version.patch}`;
}

function spawnCommand(command: string, args: string[], cwd: string) {
	return spawnSync(command, args, {
		cwd,
		env: process.env,
		encoding: "utf8",
		maxBuffer: MAX_BUFFER,
	});
}

function runGit(root: string, args: string[], allowFailure = false) {
	const result = spawnCommand("git", args, root);
	if (result.error) {
		fail(`git ${args[0] ?? ""} could not run: ${result.error.message}`);
	}
	if (!allowFailure && result.status !== 0) {
		const detail = (result.stderr || result.stdout || "").trim();
		fail(`git ${args[0] ?? ""} failed${detail === "" ? ` (exit ${result.status})` : `: ${detail}`}`);
	}
	return result;
}

function readTextFile(root: string, relativePath: string): string {
	try {
		return readFileSync(join(root, relativePath), "utf8");
	} catch {
		fail(`cannot read ${relativePath} in ${root}`);
	}
}

function readPackage(root: string): PackageInfo {
	const raw = readTextFile(root, PACKAGE_JSON);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		fail(`${PACKAGE_JSON} is not valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null) {
		fail(`${PACKAGE_JSON} is not a JSON object`);
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.name !== "string" || record.name.trim() === "") {
		fail(`${PACKAGE_JSON} has no string "name" field`);
	}
	if (typeof record.version !== "string") {
		fail(`${PACKAGE_JSON} has no string "version" field`);
	}
	return { name: record.name, version: record.version };
}

function updatePackageJson(raw: string, version: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		fail(`${PACKAGE_JSON} is not valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null) {
		fail(`${PACKAGE_JSON} is not a JSON object`);
	}
	(parsed as Record<string, unknown>).version = version;
	return `${JSON.stringify(parsed, null, 2)}\n`;
}

function updatePackageLock(raw: string, version: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		fail(`${PACKAGE_LOCK} is not valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null) {
		fail(`${PACKAGE_LOCK} is not a JSON object`);
	}
	const record = parsed as Record<string, unknown>;
	record.version = version;
	const packages = record.packages;
	if (typeof packages === "object" && packages !== null) {
		const rootEntry = (packages as Record<string, unknown>)[""];
		if (typeof rootEntry === "object" && rootEntry !== null) {
			(rootEntry as Record<string, unknown>).version = version;
		}
	}
	return `${JSON.stringify(parsed, null, 2)}\n`;
}

async function isVersionOnNpm(
	registryUrl: string,
	name: string,
	version: string,
): Promise<boolean> {
	const base = registryUrl.replace(/\/+$/, "");
	const url = `${base}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
	let response: Response;
	try {
		response = await fetch(url);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		fail(`cannot reach the npm registry at ${url}: ${detail}`);
	}
	const status = response.status;
	await response.arrayBuffer().catch(() => undefined);
	if (status === 200) {
		return true;
	}
	if (status === 404) {
		return false;
	}
	fail(`unexpected npm registry HTTP ${status} for ${name}@${version} (${url}).`);
}

function hasGitHubRelease(root: string, version: string): boolean {
	const result = spawnCommand("gh", ["release", "view", `v${version}`], root);
	if (result.error) {
		fail(`gh release view could not run: ${result.error.message}`);
	}
	return result.status === 0;
}

function runChecks(root: string): void {
	const commands: Array<{ label: string; args: string[] }> = [
		{ label: "npm test", args: ["test"] },
		{ label: "npm run typecheck", args: ["run", "typecheck"] },
	];
	for (const command of commands) {
		const result = spawnCommand("npm", command.args, root);
		if (result.error) {
			fail(`${command.label} could not run: ${result.error.message}`);
		}
		if (result.stdout) {
			process.stdout.write(result.stdout);
		}
		if (result.status !== 0) {
			const detail = (result.stderr || "").trim() || (result.stdout || "").trim();
			fail(
				`${command.label} failed${detail === "" ? ` (exit ${result.status})` : `: ${detail}`}`,
			);
		}
	}
}

function publishNpm(root: string, name: string, version: string): void {
	const result = spawnCommand("npm", ["publish"], root);
	if (result.error) {
		fail(`npm publish could not run: ${result.error.message}`);
	}
	if (result.stdout) {
		process.stdout.write(result.stdout);
	}
	if (result.status !== 0) {
		const detail = (result.stderr || "").trim() || (result.stdout || "").trim() || `exit ${result.status}`;
		fail(
			`npm publish failed for ${name}@${version}: ${detail}. Rerun the Release workflow to finish ${version}.`,
		);
	}
	console.log(`Published ${name}@${version} to npm.`);
}

function createRelease(root: string, version: string, targetCommit: string, notes: string): void {
	const tag = `v${version}`;
	const tempDir = mkdtempSync(join(tmpdir(), "qdiv0-release-notes-"));
	const notesFile = join(tempDir, "release-notes.md");
	try {
		writeFileSync(notesFile, `${notes}\n`);
		const result = spawnCommand(
			"gh",
			["release", "create", tag, "--target", targetCommit, "--title", tag, "--notes-file", notesFile],
			root,
		);
		if (result.error) {
			fail(`gh release create could not run: ${result.error.message}`);
		}
		if (result.status !== 0) {
			const detail =
				(result.stderr || "").trim() || (result.stdout || "").trim() || `exit ${result.status}`;
			fail(
				`creating GitHub release ${tag} failed: ${detail}. Rerun the Release workflow to finish ${version}.`,
			);
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
	console.log(`Created GitHub release ${tag} on ${targetCommit}.`);
}

function readVersionAtCommit(root: string, commit: string): string | null {
	const result = runGit(root, ["show", `${commit}:${PACKAGE_JSON}`], true);
	if (result.status !== 0) {
		return null;
	}
	try {
		const parsed = JSON.parse(result.stdout) as unknown;
		if (typeof parsed !== "object" || parsed === null) {
			return null;
		}
		const version = (parsed as Record<string, unknown>).version;
		return typeof version === "string" ? version : null;
	} catch {
		return null;
	}
}

function findVersionCommit(root: string, version: string): string {
	const logResult = runGit(root, ["log", "--format=%H", "--", PACKAGE_JSON]);
	const commits = logResult.stdout.split("\n").filter((line) => line !== "");
	for (const commit of commits) {
		if (readVersionAtCommit(root, commit) !== version) {
			continue;
		}
		const parentResult = runGit(root, ["rev-parse", `${commit}^`], true);
		let parentVersion: string | null = null;
		if (parentResult.status === 0) {
			parentVersion = readVersionAtCommit(root, parentResult.stdout.trim());
		}
		if (parentVersion !== version) {
			return commit;
		}
	}
	fail(`cannot find the commit that set package.json version ${version}; commit the release first.`);
}

function unreleasedIsEmptyAt(root: string, commit: string): boolean {
	const result = runGit(root, ["show", `${commit}:${CHANGELOG}`], true);
	if (result.status !== 0) {
		return false;
	}
	const unreleased = findTopUnreleased(result.stdout.split("\n"));
	if (unreleased === null) {
		return false;
	}
	return unreleased.entries.length === 0 && validateUnreleased(unreleased) === null;
}

function findCleanVersionCommit(root: string, version: string, targetCommit: string): string {
	const logResult = runGit(root, ["rev-list", "--first-parent", "HEAD"]);
	const commits = logResult.stdout.split("\n").filter((line) => line !== "");
	for (const commit of commits) {
		if (readVersionAtCommit(root, commit) !== version) {
			break;
		}
		if (unreleasedIsEmptyAt(root, commit)) {
			return commit;
		}
		if (commit === targetCommit) {
			break;
		}
	}
	return targetCommit;
}

function releaseNotes(lines: string[], startLine: number, endLine: number): string {
	const body = lines.slice(startLine + 1, endLine);
	while (body.length > 0 && body[0]?.trim() === "") {
		body.shift();
	}
	while (body.length > 0 && body[body.length - 1]?.trim() === "") {
		body.pop();
	}
	return body.join("\n");
}

async function finishVersion(
	root: string,
	pkg: PackageInfo,
	npmPublished: boolean,
	releaseExists: boolean,
): Promise<number> {
	if (npmPublished) {
		console.log(`Finishing ${pkg.name} ${pkg.version}: GitHub release v${pkg.version} is missing.`);
	} else {
		console.log(`Finishing ${pkg.name} ${pkg.version}: version is not on npm.`);
	}

	const targetCommit = findVersionCommit(root, pkg.version);
	const releaseCommit = npmPublished
		? targetCommit
		: findCleanVersionCommit(root, pkg.version, targetCommit);

	if (!npmPublished) {
		const currentHead = runGit(root, ["rev-parse", "HEAD"]).stdout.trim();
		if (currentHead !== releaseCommit) {
			runGit(root, ["checkout", "--quiet", "--detach", releaseCommit]);
		}
	}

	const changelogText = readTextFile(root, CHANGELOG);
	const lines = changelogText.split("\n");
	const section = findVersionSection(lines, pkg.version);
	if (section === null) {
		fail(
			`CHANGELOG.md has no section for version "${pkg.version}"; expected a "## [${pkg.version}]" heading.`,
		);
	}
	if (section.body.trim() === "") {
		fail(`section for version "${pkg.version}" in CHANGELOG.md is empty.`);
	}

	if (!npmPublished) {
		runChecks(root);
		publishNpm(root, pkg.name, pkg.version);
	}
	if (!releaseExists) {
		createRelease(root, pkg.version, releaseCommit, section.body.trim());
	}
	return 0;
}

function nextVersionFor(version: Version, groups: Array<{ name: string; entries: string[] }>): string {
	const minor = groups.some((group) => group.entries.length > 0 && group.name !== "Fixed");
	if (minor) {
		return formatVersion({ major: version.major, minor: version.minor + 1, patch: 0 });
	}
	return formatVersion({ major: version.major, minor: version.minor, patch: version.patch + 1 });
}

async function main(argv: string[]): Promise<number> {
	void argv;
	const githubRef = process.env.GITHUB_REF;
	if (githubRef !== undefined && githubRef !== "" && githubRef !== "refs/heads/main") {
		fail(`The Release workflow must run from refs/heads/main, not ${githubRef}.`);
	}

	const root = process.cwd();
	const pkg = readPackage(root);
	const version = parseVersion(pkg.version, "package.json");
	const registryUrl = process.env.QDIV0_NPM_REGISTRY_URL ?? DEFAULT_REGISTRY_URL;

	const npmPublished = await isVersionOnNpm(registryUrl, pkg.name, pkg.version);
	const releaseExists = hasGitHubRelease(root, pkg.version);
	if (!npmPublished || !releaseExists) {
		return finishVersion(root, pkg, npmPublished, releaseExists);
	}

	const changelogText = readTextFile(root, CHANGELOG);
	const lines = changelogText.split("\n");
	const unreleased = findTopUnreleased(lines);
	if (unreleased === null) {
		fail('CHANGELOG.md has no top "## [Unreleased]" section; add it as the first version heading.');
	}

	const validation = validateUnreleased(unreleased);
	if (validation !== null) {
		fail(validation);
	}
	if (unreleased.entries.length === 0) {
		console.log(
			`Nothing to release: ${pkg.name} ${pkg.version} is published on npm, its GitHub release exists, and CHANGELOG.md has no Unreleased entries.`,
		);
		return 0;
	}

	const nextVersion = nextVersionFor(version, unreleased.groups);
	const date = new Date().toISOString().slice(0, 10);
	const notes = releaseNotes(lines, unreleased.startLine, unreleased.endLine);

	const packageRaw = readTextFile(root, PACKAGE_JSON);
	const lockRaw = readTextFile(root, PACKAGE_LOCK);
	const nextPackage = updatePackageJson(packageRaw, nextVersion);
	const nextLock = updatePackageLock(lockRaw, nextVersion);
	const nextChangelog = insertVersionSection(changelogText, nextVersion, date);

	console.log(`Releasing ${pkg.name} ${pkg.version} -> ${nextVersion}`);

	writeFileSync(join(root, CHANGELOG), nextChangelog);
	writeFileSync(join(root, PACKAGE_JSON), nextPackage);
	writeFileSync(join(root, PACKAGE_LOCK), nextLock);

	try {
		runChecks(root);
	} catch (error) {
		writeFileSync(join(root, CHANGELOG), changelogText);
		writeFileSync(join(root, PACKAGE_JSON), packageRaw);
		writeFileSync(join(root, PACKAGE_LOCK), lockRaw);
		throw error;
	}

	runGit(root, ["add", "--", CHANGELOG, PACKAGE_JSON, PACKAGE_LOCK]);
	runGit(root, ["commit", "--quiet", "--message", `chore(release): ${nextVersion}`]);
	const commitSha = runGit(root, ["rev-parse", "HEAD"]).stdout.trim();

	const push = runGit(root, ["push", "origin", "HEAD:main"], true);
	if (push.status !== 0) {
		const detail = (push.stderr || push.stdout || "").trim();
		if (/rejected|non-fast-forward|fetch first|failed to push/i.test(detail)) {
			fail(
				"push to main was rejected because main moved; nothing was published. Rerun the Release workflow.",
			);
		}
		fail(`git push to main failed: ${detail}`);
	}
	console.log(`Committed and pushed release ${nextVersion} to main.`);

	publishNpm(root, pkg.name, nextVersion);
	createRelease(root, nextVersion, commitSha, notes);
	return 0;
}

main(process.argv).then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		if (!isReleaseError(error)) {
			throw error;
		}
		console.error(`Release error: ${error.message}`);
		process.exitCode = 1;
	},
);
