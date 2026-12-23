export const ALLOWED_UNRELEASED_GROUPS = ["Added", "Changed", "Fixed", "Removed"] as const;

const VERSION_HEADING_PREFIX = "## [";
const UNRELEASED_HEADING = /^## \[Unreleased\]\s*$/;

export type ChangelogGroup = {
	name: string;
	entries: string[];
};

export type UnreleasedSection = {
	startLine: number;
	endLine: number;
	bodyLines: string[];
	groups: ChangelogGroup[];
	entries: string[];
	strayEntries: string[];
};

export type VersionSection = {
	heading: string;
	body: string;
};

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The pending list is always the first "## [...]" heading in the file, and it
// must be "## [Unreleased]". Older stray Unreleased headings are never used.
export function findTopUnreleased(lines: string[]): UnreleasedSection | null {
	const startLine = lines.findIndex((line) => line.startsWith(VERSION_HEADING_PREFIX));
	if (startLine === -1) {
		return null;
	}
	const heading = lines[startLine];
	if (heading === undefined || !UNRELEASED_HEADING.test(heading)) {
		return null;
	}

	let endLine = lines.length;
	for (let index = startLine + 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (line !== undefined && line.startsWith(VERSION_HEADING_PREFIX)) {
			endLine = index;
			break;
		}
	}

	const bodyLines = lines.slice(startLine + 1, endLine);
	const groups: ChangelogGroup[] = [];
	const strayEntries: string[] = [];
	let current: ChangelogGroup | null = null;

	for (const rawLine of bodyLines) {
		const line = rawLine.trim();
		if (line === "") {
			continue;
		}
		if (line.startsWith("### ")) {
			current = { name: line.slice(4).trim(), entries: [] };
			groups.push(current);
			continue;
		}
		if (current === null) {
			strayEntries.push(line);
		} else {
			current.entries.push(line);
		}
	}

	const entries = [...strayEntries, ...groups.flatMap((group) => group.entries)];
	return { startLine, endLine, bodyLines, groups, entries, strayEntries };
}

export function validateUnreleased(section: UnreleasedSection): string | null {
	const allowed: readonly string[] = ALLOWED_UNRELEASED_GROUPS;
	for (const group of section.groups) {
		if (!allowed.includes(group.name)) {
			return `CHANGELOG.md Unreleased group "### ${group.name}" is not supported; use only Added, Changed, Fixed or Removed.`;
		}
	}
	if (section.strayEntries.length > 0) {
		return "CHANGELOG.md Unreleased entries must be bullets under ### Added, ### Changed, ### Fixed or ### Removed.";
	}
	return null;
}

export function findVersionSection(lines: string[], version: string): VersionSection | null {
	const pattern = new RegExp(`^## \\[${escapeRegExp(version)}\\](?:\\s+-\\s+.*)?\\s*$`);
	const startLine = lines.findIndex((line) => pattern.test(line));
	if (startLine === -1) {
		return null;
	}

	let endLine = lines.length;
	for (let index = startLine + 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (line !== undefined && line.startsWith(VERSION_HEADING_PREFIX)) {
			endLine = index;
			break;
		}
	}

	const bodyLines = lines.slice(startLine + 1, endLine);
	while (bodyLines.length > 0 && bodyLines[0]?.trim() === "") {
		bodyLines.shift();
	}
	while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]?.trim() === "") {
		bodyLines.pop();
	}
	return { heading: lines[startLine] ?? "", body: bodyLines.join("\n") };
}

// Moves the top Unreleased body under a new version heading and leaves an empty
// Unreleased section on top.
export function insertVersionSection(content: string, version: string, date: string): string {
	const trailingNewline = content.endsWith("\n");
	const lines = content.split("\n");
	if (trailingNewline) {
		lines.pop();
	}
	const section = findTopUnreleased(lines);
	if (section === null) {
		throw new Error('CHANGELOG.md has no top "## [Unreleased]" section');
	}

	const body = lines.slice(section.startLine + 1, section.endLine);
	while (body.length > 0 && body[0]?.trim() === "") {
		body.shift();
	}
	while (body.length > 0 && body[body.length - 1]?.trim() === "") {
		body.pop();
	}

	const replacement = ["## [Unreleased]", "", `## [${version}] - ${date}`, "", ...body, ""];
	const result = [
		...lines.slice(0, section.startLine),
		...replacement,
		...lines.slice(section.endLine),
	];
	if (trailingNewline) {
		while (result.length > 0 && result[result.length - 1] === "") {
			result.pop();
		}
	}
	return result.join("\n") + (trailingNewline ? "\n" : "");
}
