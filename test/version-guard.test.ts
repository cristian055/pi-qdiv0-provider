import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../scripts/check-version-bump.ts", import.meta.url));

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Every git command runs with an empty global config and fake identities so the
// tests never depend on the machine that runs them.
const homeDir = createTempDir("qdiv0-version-guard-home-");
const globalConfigPath = join(homeDir, ".gitconfig");
writeFileSync(globalConfigPath, "");

const gitEnv = {
	...process.env,
	HOME: homeDir,
	GIT_CONFIG_GLOBAL: globalConfigPath,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "Version Guard Tests",
	GIT_AUTHOR_EMAIL: "version-guard@example.invalid",
	GIT_COMMITTER_NAME: "Version Guard Tests",
	GIT_COMMITTER_EMAIL: "version-guard@example.invalid",
};

type GuardResult = {
	code: number | null;
	stdout: string;
	stderr: string;
};

type Repo = {
	repo: string;
	write(relativePath: string, content: string): void;
	commit(message: string): string;
};

function packageJson(version: string): string {
	return `${JSON.stringify({ name: "version-guard-fixture", version, private: true }, null, 2)}\n`;
}

function packageLock(version: string): string {
	return `${JSON.stringify(
		{
			name: "version-guard-fixture",
			version,
			lockfileVersion: 3,
			requires: true,
			packages: { "": { name: "version-guard-fixture", version } },
		},
		null,
		2,
	)}\n`;
}

function changelog(unreleasedBody: string, extraSections = ""): string {
	const body = unreleasedBody.trim();
	const unreleased = body === "" ? "## [Unreleased]\n" : `## [Unreleased]\n\n${body}\n`;
	return `# Changelog\n\n${unreleased}\n## [0.2.0] - 2026-12-01\n\n### Added\n\n- Previous.\n${extraSections}`;
}

function createRepo(): Repo {
	const repo = createTempDir("qdiv0-version-guard-repo-");
	const git = (...args: string[]): string =>
		execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" });

	git("init", "--quiet", "--initial-branch=main");

	return {
		repo,
		write(relativePath: string, content: string): void {
			const absolutePath = join(repo, relativePath);
			mkdirSync(dirname(absolutePath), { recursive: true });
			writeFileSync(absolutePath, content);
		},
		commit(message: string): string {
			git("add", "--all");
			git("-c", "commit.gpgsign=false", "commit", "--quiet", "--message", message);
			return git("rev-parse", "HEAD").trim();
		},
	};
}

function runGuard(repo: string, args: string[]): GuardResult {
	const result = spawnSync(process.execPath, [scriptPath, ...args], {
		cwd: repo,
		env: gitEnv,
		encoding: "utf8",
	});
	return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function gitCommand(repo: string, args: string[]): string {
	return execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" });
}

function createMergeAfterReleaseRepo(includeEntry: boolean): { repo: Repo; releaseCommit: string } {
	const repo = createRepo();
	repo.write("package.json", packageJson("0.2.0"));
	repo.write("CHANGELOG.md", changelog(""));
	repo.write("src/index.ts", "export const value = 1;\n");
	repo.commit("base");
	gitCommand(repo.repo, ["checkout", "--quiet", "-b", "feature"]);
	repo.write("src/index.ts", "export const value = 2;\n");
	if (includeEntry) {
		repo.write("CHANGELOG.md", changelog("### Added\n\n- Feature entry."));
	}
	const featureHead = repo.commit("feature change");
	gitCommand(repo.repo, ["checkout", "--quiet", "main"]);
	repo.write("package.json", packageJson("0.3.0"));
	const releaseCommit = repo.commit("release 0.3.0");
	repo.write("src/index.ts", "export const value = 2;\n");
	if (includeEntry) {
		repo.write("CHANGELOG.md", changelog("### Added\n\n- Feature entry."));
	}
	gitCommand(repo.repo, ["add", "--all"]);
	const tree = gitCommand(repo.repo, ["write-tree"]).trim();
	const mergeHead = gitCommand(repo.repo, [
		"commit-tree",
		tree,
		"-p",
		releaseCommit,
		"-p",
		featureHead,
		"-m",
		"merge feature",
	]).trim();
	gitCommand(repo.repo, ["checkout", "--quiet", "--detach", mergeHead]);
	return { repo, releaseCommit };
}

describe("version guard", () => {
	it("accepts a new Unreleased entry when src/ changed without a version change", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write("CHANGELOG.md", changelog("### Added\n\n- New feature."));
		repo.commit("add a feature and a changelog entry");

		const result = runGuard(repo.repo, [base]);

		assert.equal(
			result.stdout,
			"src/ change has a CHANGELOG Unreleased entry; version will be assigned at release.\n",
		);
		assert.equal(result.stderr, "");
		assert.equal(result.code, 0);
	});

	it("accepts an additional entry when Unreleased already has entries at base", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog("### Fixed\n\n- Existing fix."));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write(
			"CHANGELOG.md",
			changelog("### Fixed\n\n- Existing fix.\n- Another fix."),
		);
		repo.commit("add a fix and a changelog entry");

		const result = runGuard(repo.repo, [base]);

		assert.equal(
			result.stdout,
			"src/ change has a CHANGELOG Unreleased entry; version will be assigned at release.\n",
		);
		assert.equal(result.stderr, "");
		assert.equal(result.code, 0);
	});

	it("rejects a src/ change without a new Unreleased entry", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog("### Added\n\n- Existing entry."));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.commit("change src without a changelog entry");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'src/ changed but the top "## [Unreleased]" section of CHANGELOG.md has no new entry. Add a bullet under ### Added, ### Changed, ### Fixed or ### Removed; see CONTRIBUTING.md.\n',
		);
		assert.equal(result.code, 1);
	});

	it("rejects an unsupported Unreleased group when src/ changed", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write("CHANGELOG.md", changelog("### Documentation\n\n- Note."));
		repo.commit("add a documentation entry");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'CHANGELOG.md Unreleased group "### Documentation" is not supported; use only Added, Changed, Fixed or Removed.\n',
		);
		assert.equal(result.code, 1);
	});

	it("rejects Unreleased entries outside any group", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write("CHANGELOG.md", changelog("- Unclassified entry."));
		repo.commit("add an ungrouped entry");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			"CHANGELOG.md Unreleased entries must be bullets under ### Added, ### Changed, ### Fixed or ### Removed.\n",
		);
		assert.equal(result.code, 1);
	});

	it("rejects an unsupported Unreleased group in a documentation-only pull request", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("README.md", "# fixture\n");
		const base = repo.commit("base");
		repo.write("README.md", "# fixture with a new paragraph\n");
		repo.write("CHANGELOG.md", changelog("### Documentation\n\n- Note."));
		repo.commit("change docs with an unsupported group");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'CHANGELOG.md Unreleased group "### Documentation" is not supported; use only Added, Changed, Fixed or Removed.\n',
		);
		assert.equal(result.code, 1);
	});

	it("ignores entries outside the top Unreleased section", () => {
		const repo = createRepo();
		const strayBefore = `## [Unreleased]\n\n### Added\n\n- Stray old entry.\n`;
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog("", `\n${strayBefore}`));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write(
			"CHANGELOG.md",
			changelog("", `\n## [Unreleased]\n\n### Added\n\n- Stray old entry.\n- Added only to the stray section.\n`),
		);
		repo.commit("update only the stray section");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'src/ changed but the top "## [Unreleased]" section of CHANGELOG.md has no new entry. Add a bullet under ### Added, ### Changed, ### Fixed or ### Removed; see CONTRIBUTING.md.\n',
		);
		assert.equal(result.code, 1);
	});

	it("rejects a src/ change when the top Unreleased section is missing", () => {
		const repo = createRepo();
		const changelogWithoutUnreleased = `# Changelog\n\n## [0.2.0] - 2026-12-01\n\n### Added\n\n- Previous.\n`;
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelogWithoutUnreleased);
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.commit("change src without an Unreleased heading");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'src/ changed but CHANGELOG.md has no top "## [Unreleased]" section. Add "## [Unreleased]" as the first section and a bullet under ### Added, ### Changed, ### Fixed or ### Removed; see CONTRIBUTING.md.\n',
		);
		assert.equal(result.code, 1);
	});

	it("rejects a package.json version increase even with a changelog entry", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write("package.json", packageJson("0.3.0"));
		repo.write("CHANGELOG.md", changelog("### Added\n\n- New feature."));
		repo.commit("bump version");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'package.json version must not change in a pull request (base 0.2.0, head 0.3.0). Revert "version" in package.json and package-lock.json; the release workflow assigns the version.\n',
		);
		assert.equal(result.code, 1);
	});

	it("rejects a package.json version change in a docs-only pull request", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("README.md", "# fixture\n");
		const base = repo.commit("base");
		repo.write("README.md", "# fixture with a new paragraph\n");
		repo.write("package.json", packageJson("0.2.1"));
		repo.commit("change docs and bump the version");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'package.json version must not change in a pull request (base 0.2.0, head 0.2.1). Revert "version" in package.json and package-lock.json; the release workflow assigns the version.\n',
		);
		assert.equal(result.code, 1);
	});

	it("rejects a package-lock.json version change", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("package-lock.json", packageLock("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		const base = repo.commit("base");
		repo.write("package-lock.json", packageLock("0.2.1"));
		repo.commit("change only the lockfile version");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'package-lock.json version must not change in a pull request (base 0.2.0, head 0.2.1). Revert "version" in package-lock.json; the release workflow assigns the version.\n',
		);
		assert.equal(result.code, 1);
	});

	it("does not require a changelog entry when nothing under src/ changed", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("src/index.ts", "export const value = 1;\n");
		repo.write("README.md", "# fixture\n");
		const base = repo.commit("base");
		repo.write("README.md", "# fixture with a new paragraph\n");
		repo.commit("edit the readme");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "No changes under src/; CHANGELOG entry not required.\n");
		assert.equal(result.stderr, "");
		assert.equal(result.code, 0);
	});

	it("does not require a changelog entry for a docs-only change", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("docs/usage.md", "Usage notes.\n");
		repo.commit("add docs");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "No changes under src/; CHANGELOG entry not required.\n");
		assert.equal(result.stderr, "");
		assert.equal(result.code, 0);
	});

	it("accepts a docs-only branch created before main released a new version", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("src/index.ts", "export const value = 1;\n");
		repo.write("README.md", "# fixture\n");
		const git = (...args: string[]): string =>
			execFileSync("git", args, { cwd: repo.repo, env: gitEnv, encoding: "utf8" });
		repo.commit("base");
		git("checkout", "--quiet", "-b", "feature");
		repo.write("docs/usage.md", "Usage notes.\n");
		repo.commit("add docs");
		git("checkout", "--quiet", "main");
		repo.write("package.json", packageJson("0.3.0"));
		const base = repo.commit("release the next version on main");
		git("checkout", "--quiet", "feature");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "No changes under src/; CHANGELOG entry not required.\n");
		assert.equal(result.stderr, "");
		assert.equal(result.code, 0);
	});

	it("accepts a PR merged after a release commit when it adds its own entry", () => {
		const { repo, releaseCommit } = createMergeAfterReleaseRepo(true);
		assert.equal(gitCommand(repo.repo, ["rev-parse", "HEAD^1"]).trim(), releaseCommit);

		const result = runGuard(repo.repo, ["HEAD^1"]);

		assert.equal(
			result.stdout,
			"src/ change has a CHANGELOG Unreleased entry; version will be assigned at release.\n",
		);
		assert.equal(result.stderr, "");
		assert.equal(result.code, 0);
	});

	it("rejects a PR merged after a release commit when it has no new entry", () => {
		const { repo } = createMergeAfterReleaseRepo(false);

		const result = runGuard(repo.repo, ["HEAD^1"]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'src/ changed but the top "## [Unreleased]" section of CHANGELOG.md has no new entry. Add a bullet under ### Added, ### Changed, ### Fixed or ### Removed; see CONTRIBUTING.md.\n',
		);
		assert.equal(result.code, 1);
	});

	it("fails when the head version is unparsable", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("CHANGELOG.md", changelog(""));
		repo.write("src/index.ts", "export const value = 1;\n");
		const base = repo.commit("base");
		repo.write("src/index.ts", "export const value = 2;\n");
		repo.write("package.json", packageJson("0.3"));
		repo.commit("write a broken version");

		const result = runGuard(repo.repo, [base]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'Version guard error: cannot parse head version "0.3"; expected major.minor.patch\n',
		);
		assert.equal(result.code, 1);
	});

	it("fails when the base ref is missing", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("src/index.ts", "export const value = 1;\n");
		repo.commit("base");

		const result = runGuard(repo.repo, []);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			"Version guard error: missing base ref; usage: node scripts/check-version-bump.ts <base-ref>\n",
		);
		assert.equal(result.code, 1);
	});

	it("fails when the base ref does not exist", () => {
		const repo = createRepo();
		repo.write("package.json", packageJson("0.2.0"));
		repo.write("src/index.ts", "export const value = 1;\n");
		repo.commit("base");

		const result = runGuard(repo.repo, ["refs/heads/does-not-exist"]);

		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'Version guard error: cannot resolve base ref "refs/heads/does-not-exist"; pass a ref or commit that exists in this repository\n',
		);
		assert.equal(result.code, 1);
	});
});
