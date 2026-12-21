import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CHANGELOG = "CHANGELOG.md";
const SECTION_ERROR_NAME = "ChangelogSectionError";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message: string): never {
	const error = new Error(message);
	error.name = SECTION_ERROR_NAME;
	throw error;
}

function isSectionError(error: unknown): error is Error {
	return error instanceof Error && error.name === SECTION_ERROR_NAME;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A heading is "## [<version>]" with an optional " - YYYY-MM-DD" date suffix.
function headingPattern(version: string): RegExp {
	return new RegExp(`^## \\[${escapeRegExp(version)}\\](?:\\s+-\\s+.*)?\\s*$`);
}

function readChangelog(): string {
	try {
		return readFileSync(resolve(REPO_ROOT, CHANGELOG), "utf8");
	} catch {
		fail(`cannot read ${CHANGELOG} from ${REPO_ROOT}`);
	}
}

function sectionBody(version: string, content: string): string {
	const lines = content.split("\n");
	const heading = headingPattern(version);
	const start = lines.findIndex((line) => heading.test(line));
	if (start === -1) {
		fail(
			`no section for version "${version}" in ${CHANGELOG}; ` +
				`expected a "## [${version}]" heading`,
		);
	}

	const body: string[] = [];
	for (let index = start + 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (line !== undefined && line.startsWith("## [")) {
			break;
		}
		if (line !== undefined) {
			body.push(line);
		}
	}

	const section = body.join("\n").trim();
	if (section === "") {
		fail(`section for version "${version}" in ${CHANGELOG} is empty`);
	}
	return section;
}

function main(argv: string[]): number {
	const version = argv[2];
	if (version === undefined || version.trim() === "") {
		fail("missing version; usage: node scripts/changelog-section.ts <version>");
	}

	process.stdout.write(`${sectionBody(version.trim(), readChangelog())}\n`);
	return 0;
}

try {
	process.exitCode = main(process.argv);
} catch (error) {
	if (!isSectionError(error)) {
		throw error;
	}
	console.error(`Changelog section error: ${error.message}`);
	process.exitCode = 1;
}
