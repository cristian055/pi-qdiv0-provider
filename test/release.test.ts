import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../scripts/release.ts", import.meta.url));

const tempDirs: string[] = [];
const servers: Server[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(async () => {
	await Promise.all(
		servers.map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
				}),
		),
	);
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const homeDir = createTempDir("qdiv0-release-home-");
const globalConfigPath = join(homeDir, ".gitconfig");
writeFileSync(globalConfigPath, "");

const gitEnv = {
	...process.env,
	HOME: homeDir,
	GIT_CONFIG_GLOBAL: globalConfigPath,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "Release Tests",
	GIT_AUTHOR_EMAIL: "release@example.invalid",
	GIT_COMMITTER_NAME: "Release Tests",
	GIT_COMMITTER_EMAIL: "release@example.invalid",
};

const fakeBin = createTempDir("qdiv0-release-bin-");

writeFileSync(
	join(fakeBin, "npm"),
	`#!/bin/sh
set -u
printf 'npm %s\\n' "$*" >> "$FAKE_DIR/npm-calls.log"
case "$1" in
  test)
    exit "\${FAKE_NPM_TEST_EXIT:-0}"
    ;;
  run)
    if [ "\${2:-}" = "typecheck" ]; then
      exit "\${FAKE_NPM_TYPECHECK_EXIT:-0}"
    fi
    echo "unexpected npm run \${2:-}" >&2
    exit 1
    ;;
  publish)
    VERSION="$(node -p 'require("./package.json").version')"
    printf '%s\\n' "$VERSION" >> "$FAKE_DIR/published.log"
    git rev-parse HEAD >> "$FAKE_DIR/publish-heads.log"
    if [ "\${FAKE_NPM_PUBLISH_EXIT:-0}" != "0" ]; then
      echo "publish failed" >&2
      exit "$FAKE_NPM_PUBLISH_EXIT"
    fi
    exit 0
    ;;
  *)
    echo "unexpected npm $*" >&2
    exit 1
    ;;
esac
`,
);
chmodSync(join(fakeBin, "npm"), 0o755);

writeFileSync(
	join(fakeBin, "gh"),
	`#!/bin/sh
set -u
printf 'gh %s\\n' "$*" >> "$FAKE_DIR/gh-calls.log"
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  TAG="\${3:-}"
  if [ -f "$FAKE_DIR/releases/$TAG" ]; then
    echo "https://example.invalid/releases/$TAG"
    exit 0
  fi
  echo "release not found" >&2
  exit 1
fi
if [ "$1" = "release" ] && [ "$2" = "create" ]; then
  if [ "\${FAKE_GH_CREATE_EXIT:-0}" != "0" ]; then
    echo "create failed" >&2
    exit "$FAKE_GH_CREATE_EXIT"
  fi
  TAG="\${3:-}"
  shift 3
  TARGET=""
  NOTES_FILE=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --target)
        TARGET="$2"
        shift 2
        ;;
      --title)
        shift 2
        ;;
      --notes-file)
        NOTES_FILE="$2"
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done
  mkdir -p "$FAKE_DIR/releases"
  {
    printf 'target=%s\\n' "$TARGET"
    printf -- '---\\n'
    cat "$NOTES_FILE"
    printf -- '---\\n'
  } > "$FAKE_DIR/releases/$TAG"
  exit 0
fi
echo "unexpected gh $*" >&2
exit 1
`,
);
chmodSync(join(fakeBin, "gh"), 0o755);

const PACKAGE_NAME = "release-fixture";

type RunResult = {
	code: number | null;
	stdout: string;
	stderr: string;
};

type FixtureOptions = {
	version?: string;
	published?: string[];
	releases?: string[];
	unreleased?: string;
	versionSection?: string;
	versions?: Array<{ version: string; date?: string; body: string }>;
};

type Fixture = {
	root: string;
	remote: string;
	stateDir: string;
	published: Set<string>;
	baseSha: string;
	write(relativePath: string, content: string): void;
	read(relativePath: string): string;
	commit(message: string): string;
	git(args: string[], cwd?: string): string;
	run(env?: Record<string, string>, cwd?: string): Promise<RunResult>;
	remoteHead(): string;
	remoteFile(relativePath: string): string;
	writeJson(relativePath: string, value: unknown): void;
	npmCalls(): string[];
	ghCalls(): string[];
	publishedVersions(): string[];
	publishHeads(): string[];
	releaseTags(): string[];
	releaseFile(tag: string): string;
	clone(): string;
};

function packageJson(version: string, extra: Record<string, unknown> = {}): string {
	return `${JSON.stringify({ name: PACKAGE_NAME, version, ...extra }, null, 2)}\n`;
}

function packageLock(version: string): string {
	return `${JSON.stringify(
		{
			name: PACKAGE_NAME,
			version,
			lockfileVersion: 3,
			requires: true,
			packages: { "": { name: PACKAGE_NAME, version } },
		},
		null,
		2,
	)}\n`;
}

function changelog(
	unreleasedBody: string,
	versions: Array<{ version: string; date?: string; body: string }>,
): string {
	let text = "# Changelog\n\nAll notable changes.\n\n## [Unreleased]\n";
	const body = unreleasedBody.trim();
	if (body !== "") {
		text += `\n${body}\n`;
	}
	for (const item of versions) {
		const dateSuffix = item.date === undefined ? "" : ` - ${item.date}`;
		text += `\n## [${item.version}]${dateSuffix}\n\n${item.body.trim()}\n`;
	}
	return text;
}

async function startRegistry(
	published: Set<string>,
	packageName: string,
): Promise<{ server: Server; url: string }> {
	const prefix = `/${encodeURIComponent(packageName)}/`;
	const server = createServer((request, response) => {
		const url = request.url ?? "";
		if (request.method === "GET" && url.startsWith(prefix)) {
			const version = decodeURIComponent(url.slice(prefix.length));
			if (published.has(version)) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end("{}");
				return;
			}
			response.writeHead(404, { "content-type": "application/json" });
			response.end("{}");
			return;
		}
		response.writeHead(404, { "content-type": "application/json" });
		response.end("{}");
	});
	servers.push(server);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("registry server has no address");
	}
	return { server, url: `http://127.0.0.1:${address.port}` };
}

function gitIn(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
	return result.stdout;
}

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
	const version = options.version ?? "0.35.0";
	const published = new Set(options.published ?? [version]);
	const releases = options.releases ?? [`v${version}`];
	const root = createTempDir("qdiv0-release-repo-");
	const remote = createTempDir("qdiv0-release-remote-");
	const stateDir = createTempDir("qdiv0-release-state-");
	mkdirSync(join(stateDir, "releases"), { recursive: true });
	for (const tag of releases) {
		writeFileSync(join(stateDir, "releases", tag), "existing\n");
	}

	gitIn(remote, ["init", "--quiet", "--bare", "--initial-branch=main"]);
	gitIn(root, ["init", "--quiet", "--initial-branch=main"]);
	gitIn(root, ["remote", "add", "origin", remote]);

	const { url: registryUrl } = await startRegistry(published, PACKAGE_NAME);

	const versions =
		options.versions ??
		(options.versionSection === undefined
			? [{ version, date: "2026-12-20", body: "### Added\n\n- Earlier change." }]
			: [{ version, date: "2026-12-20", body: options.versionSection }]);

	const write = (relativePath: string, content: string): void => {
		const absolutePath = join(root, relativePath);
		mkdirSync(join(absolutePath, ".."), { recursive: true });
		writeFileSync(absolutePath, content);
	};

	const git = (args: string[], cwd = root): string => gitIn(cwd, args);

	write("package.json", packageJson(version));
	write("package-lock.json", packageLock(version));
	write("CHANGELOG.md", changelog(options.unreleased ?? "", versions));
	write("README.md", "# Fixture\n");

	const commit = (message: string, cwd = root): string => {
		gitIn(cwd, ["add", "--all"]);
		gitIn(cwd, ["-c", "commit.gpgsign=false", "commit", "--quiet", "--message", message]);
		return gitIn(cwd, ["rev-parse", "HEAD"]).trim();
	};

	const baseSha = commit("base");
	git(["push", "--quiet", "-u", "origin", "main"]);

	const run = (env: Record<string, string> = {}, cwd = root): Promise<RunResult> =>
		new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [scriptPath], {
				cwd,
				env: {
					...gitEnv,
					PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
					FAKE_DIR: stateDir,
					QDIV0_NPM_REGISTRY_URL: registryUrl,
					GITHUB_REF: "",
					...env,
				},
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.on("error", reject);
			child.on("close", (code) => {
				resolve({ code, stdout, stderr });
			});
		});

	const readLog = (name: string): string[] => {
		const path = join(stateDir, name);
		if (!existsSync(path)) {
			return [];
		}
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line !== "");
	};

	return {
		root,
		remote,
		stateDir,
		published,
		baseSha,
		write,
		read(relativePath: string): string {
			return readFileSync(join(root, relativePath), "utf8");
		},
		commit,
		git,
		run,
		remoteHead(): string {
			return gitIn(remote, ["rev-parse", "main"]).trim();
		},
		remoteFile(relativePath: string): string {
			return gitIn(remote, ["show", `main:${relativePath}`]);
		},
		writeJson(relativePath: string, value: unknown): void {
			write(relativePath, `${JSON.stringify(value, null, 2)}\n`);
		},
		npmCalls(): string[] {
			return readLog("npm-calls.log");
		},
		ghCalls(): string[] {
			return readLog("gh-calls.log");
		},
		publishedVersions(): string[] {
			return readLog("published.log");
		},
		publishHeads(): string[] {
			return readLog("publish-heads.log");
		},
		releaseTags(): string[] {
			const directory = join(stateDir, "releases");
			if (!existsSync(directory)) {
				return [];
			}
			return spawnSync("ls", [directory], { encoding: "utf8" })
				.stdout.split("\n")
				.filter((line) => line !== "")
				.sort();
		},
		releaseFile(tag: string): string {
			return readFileSync(join(stateDir, "releases", tag), "utf8");
		},
		clone(): string {
			const target = createTempDir("qdiv0-release-clone-");
			gitIn(target, ["clone", "--quiet", remote, "."]);
			gitIn(target, ["config", "user.name", "Release Tests"]);
			gitIn(target, ["config", "user.email", "release@example.invalid"]);
			return target;
		},
	};
}

function today(): string {
	return new Date().toISOString().slice(0, 10);
}

describe("release script", () => {
	it("cuts a MINOR version, updates changelog and package files, then publishes and releases", async () => {
		const fixture = await createFixture({
			unreleased: "### Added\n\n- New feature one.\n\n### Fixed\n\n- Bug fix one.",
		});
		const date = today();

		const result = await fixture.run();

		const head = fixture.remoteHead();
		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(
			result.stdout,
			`Releasing ${PACKAGE_NAME} 0.35.0 -> 0.36.0\n` +
				"Committed and pushed release 0.36.0 to main.\n" +
				`Published ${PACKAGE_NAME}@0.36.0 to npm.\n` +
				`Created GitHub release v0.36.0 on ${head}.\n`,
		);
		assert.equal(JSON.parse(fixture.read("package.json")).version, "0.36.0");
		const lock = JSON.parse(fixture.read("package-lock.json")) as {
			version: string;
			packages: Record<string, { version: string }>;
		};
		assert.equal(lock.version, "0.36.0");
		assert.equal(lock.packages[""]?.version, "0.36.0");
		assert.equal(
			fixture.read("CHANGELOG.md"),
			`# Changelog\n\nAll notable changes.\n\n## [Unreleased]\n\n` +
				`## [0.36.0] - ${date}\n\n### Added\n\n- New feature one.\n\n### Fixed\n\n- Bug fix one.\n\n` +
				`## [0.35.0] - 2026-12-20\n\n### Added\n\n- Earlier change.\n`,
		);
		assert.equal(head, fixture.git(["rev-parse", "HEAD"]).trim());
		assert.equal(fixture.git(["log", "-1", "--format=%s"]).trim(), "chore(release): 0.36.0");
		assert.equal(fixture.remoteFile("package.json"), fixture.read("package.json"));
		assert.deepEqual(fixture.npmCalls(), ["npm test", "npm run typecheck", "npm publish"]);
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0"]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0", "v0.36.0"]);
		assert.equal(
			fixture.releaseFile("v0.36.0"),
			`target=${head}\n---\n### Added\n\n- New feature one.\n\n### Fixed\n\n- Bug fix one.\n---\n`,
		);
	});

	it("cuts a PATCH version when Unreleased has only Fixed entries", async () => {
		const fixture = await createFixture({
			unreleased: "### Fixed\n\n- Bug fix one.",
		});
		const date = today();

		const result = await fixture.run();

		const head = fixture.remoteHead();
		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(
			result.stdout,
			`Releasing ${PACKAGE_NAME} 0.35.0 -> 0.35.1\n` +
				"Committed and pushed release 0.35.1 to main.\n" +
				`Published ${PACKAGE_NAME}@0.35.1 to npm.\n` +
				`Created GitHub release v0.35.1 on ${head}.\n`,
		);
		assert.equal(JSON.parse(fixture.read("package.json")).version, "0.35.1");
		assert.equal(
			fixture.read("CHANGELOG.md"),
			`# Changelog\n\nAll notable changes.\n\n## [Unreleased]\n\n` +
				`## [0.35.1] - ${date}\n\n### Fixed\n\n- Bug fix one.\n\n` +
				`## [0.35.0] - 2026-12-20\n\n### Added\n\n- Earlier change.\n`,
		);
		assert.deepEqual(fixture.publishedVersions(), ["0.35.1"]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0", "v0.35.1"]);
	});

	it("resets the patch part to zero on a MINOR bump", async () => {
		const fixture = await createFixture({
			version: "0.35.4",
			unreleased: "### Changed\n\n- Behavior change.",
		});

		const result = await fixture.run();

		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(JSON.parse(fixture.read("package.json")).version, "0.36.0");
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0"]);
	});

	it("cuts a MINOR version for Removed entries", async () => {
		const fixture = await createFixture({
			unreleased: "### Removed\n\n- Removed thing.",
		});

		const result = await fixture.run();

		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(JSON.parse(fixture.read("package.json")).version, "0.36.0");
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0"]);
	});

	it("fails on an unsupported Unreleased group and changes nothing", async () => {
		const fixture = await createFixture({
			unreleased: "### Documentation\n\n- Documentation note.",
		});
		const beforePackage = fixture.read("package.json");
		const beforeChangelog = fixture.read("CHANGELOG.md");
		const beforeReleaseTags = fixture.releaseTags();

		const result = await fixture.run();

		assert.equal(result.code, 1);
		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'Release error: CHANGELOG.md Unreleased group "### Documentation" is not supported; use only Added, Changed, Fixed or Removed.\n',
		);
		assert.equal(fixture.read("package.json"), beforePackage);
		assert.equal(fixture.read("CHANGELOG.md"), beforeChangelog);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.deepEqual(fixture.npmCalls(), []);
		assert.deepEqual(fixture.publishedVersions(), []);
		assert.deepEqual(fixture.releaseTags(), beforeReleaseTags);
	});

	it("does nothing when everything is published and Unreleased is empty", async () => {
		const fixture = await createFixture({ unreleased: "" });
		const beforePackage = fixture.read("package.json");
		const beforeChangelog = fixture.read("CHANGELOG.md");

		const result = await fixture.run();

		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(
			result.stdout,
			`Nothing to release: ${PACKAGE_NAME} 0.35.0 is published on npm, its GitHub release exists, and CHANGELOG.md has no Unreleased entries.\n`,
		);
		assert.equal(fixture.read("package.json"), beforePackage);
		assert.equal(fixture.read("CHANGELOG.md"), beforeChangelog);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.deepEqual(fixture.npmCalls(), []);
		assert.deepEqual(fixture.publishedVersions(), []);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);
	});

	it("refuses to run from a ref other than main", async () => {
		const fixture = await createFixture({
			unreleased: "### Fixed\n\n- Bug fix one.",
		});

		const result = await fixture.run({ GITHUB_REF: "refs/heads/feature" });

		assert.equal(result.code, 1);
		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			"Release error: The Release workflow must run from refs/heads/main, not refs/heads/feature.\n",
		);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.deepEqual(fixture.npmCalls(), []);
		assert.deepEqual(fixture.publishedVersions(), []);
	});

	it("finishes the package.json version when it is not on npm yet", async () => {
		const fixture = await createFixture({
			published: [],
			releases: [],
			unreleased: "### Added\n\n- Pending change.",
			versionSection: "### Added\n\n- Version 0.35.0 change.",
		});
		const beforePackage = fixture.read("package.json");
		const beforeChangelog = fixture.read("CHANGELOG.md");

		const result = await fixture.run();

		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(
			result.stdout,
			`Finishing ${PACKAGE_NAME} 0.35.0: version is not on npm.\n` +
				`Published ${PACKAGE_NAME}@0.35.0 to npm.\n` +
				`Created GitHub release v0.35.0 on ${fixture.baseSha}.\n`,
		);
		assert.equal(fixture.read("package.json"), beforePackage);
		assert.equal(fixture.read("CHANGELOG.md"), beforeChangelog);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.deepEqual(fixture.npmCalls(), ["npm test", "npm run typecheck", "npm publish"]);
		assert.deepEqual(fixture.publishedVersions(), ["0.35.0"]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);
		assert.equal(
			fixture.releaseFile("v0.35.0"),
			`target=${fixture.baseSha}\n---\n### Added\n\n- Version 0.35.0 change.\n---\n`,
		);
	});

	it("finishes the GitHub release when the version is on npm but its release is missing", async () => {
		const fixture = await createFixture({
			releases: [],
			unreleased: "### Added\n\n- Pending change.",
			versionSection: "### Added\n\n- Version 0.35.0 change.",
		});

		const result = await fixture.run();

		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(
			result.stdout,
			`Finishing ${PACKAGE_NAME} 0.35.0: GitHub release v0.35.0 is missing.\n` +
				`Created GitHub release v0.35.0 on ${fixture.baseSha}.\n`,
		);
		assert.deepEqual(fixture.npmCalls(), []);
		assert.deepEqual(fixture.publishedVersions(), []);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
	});

	it("targets the commit that introduced the version when main moved on", async () => {
		const fixture = await createFixture({
			releases: [],
			versionSection: "### Added\n\n- Version 0.35.0 change.",
		});
		const parsed = JSON.parse(fixture.read("package.json")) as Record<string, unknown>;
		fixture.writeJson("package.json", { ...parsed, description: "Later metadata change" });
		const laterHead = fixture.commit("change package metadata");

		const result = await fixture.run();

		assert.equal(result.code, 0);
		assert.equal(
			result.stdout,
			`Finishing ${PACKAGE_NAME} 0.35.0: GitHub release v0.35.0 is missing.\n` +
				`Created GitHub release v0.35.0 on ${fixture.baseSha}.\n`,
		);
		assert.notEqual(fixture.baseSha, laterHead);
		assert.equal(fixture.git(["rev-parse", "HEAD"]).trim(), laterHead);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.equal(
			fixture.releaseFile("v0.35.0"),
			`target=${fixture.baseSha}\n---\n### Added\n\n- Version 0.35.0 change.\n---\n`,
		);
	});

	it("does not take a stray lower Unreleased section as the pending list", async () => {
		const fixture = await createFixture({
			versions: [
				{ version: "0.35.0", date: "2026-12-20", body: "### Added\n\n- Earlier change." },
				{ version: "0.34.0", date: "2026-12-19", body: "### Added\n\n- Older change." },
			],
		});
		fixture.write(
			"CHANGELOG.md",
			`# Changelog\n\nAll notable changes.\n\n` +
				`## [0.35.0] - 2026-12-20\n\n### Added\n\n- Earlier change.\n\n` +
				`## [Unreleased]\n\n### Documentation\n\n- Stray old note.\n\n` +
				`## [0.34.0] - 2026-12-19\n\n### Added\n\n- Older change.\n`,
		);
		const beforeHead = fixture.commit("add a stray lower Unreleased section");

		const result = await fixture.run();

		assert.equal(result.code, 1);
		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			'Release error: CHANGELOG.md has no top "## [Unreleased]" section; add it as the first version heading.\n',
		);
		assert.equal(fixture.git(["rev-parse", "HEAD"]).trim(), beforeHead);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.deepEqual(fixture.npmCalls(), []);
		assert.deepEqual(fixture.publishedVersions(), []);
	});

	it("stops before committing when npm test fails", async () => {
		const fixture = await createFixture({
			unreleased: "### Added\n\n- New feature one.",
		});
		const beforePackage = fixture.read("package.json");
		const beforeChangelog = fixture.read("CHANGELOG.md");

		const result = await fixture.run({ FAKE_NPM_TEST_EXIT: "1" });

		assert.equal(result.code, 1);
		assert.equal(result.stdout, `Releasing ${PACKAGE_NAME} 0.35.0 -> 0.36.0\n`);
		assert.equal(result.stderr, "Release error: npm test failed (exit 1)\n");
		assert.equal(fixture.read("package.json"), beforePackage);
		assert.equal(fixture.read("CHANGELOG.md"), beforeChangelog);
		assert.equal(fixture.remoteHead(), fixture.baseSha);
		assert.deepEqual(fixture.npmCalls(), ["npm test"]);
		assert.deepEqual(fixture.publishedVersions(), []);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);
	});

	it("stops before publishing when main moved and the push is rejected", async () => {
		const fixture = await createFixture({
			unreleased: "### Added\n\n- New feature one.",
		});
		const other = fixture.clone();
		writeFileSync(join(other, "README.md"), "# Changed elsewhere\n");
		gitIn(other, ["add", "--all"]);
		gitIn(other, ["-c", "commit.gpgsign=false", "commit", "--quiet", "--message", "other change"]);
		gitIn(other, ["push", "--quiet", "origin", "main"]);
		const otherHead = gitIn(other, ["rev-parse", "HEAD"]).trim();

		const result = await fixture.run();

		assert.equal(result.code, 1);
		assert.equal(result.stdout, `Releasing ${PACKAGE_NAME} 0.35.0 -> 0.36.0\n`);
		assert.equal(
			result.stderr,
			"Release error: push to main was rejected because main moved; nothing was published. Rerun the Release workflow.\n",
		);
		assert.equal(fixture.remoteHead(), otherHead);
		assert.deepEqual(fixture.npmCalls(), ["npm test", "npm run typecheck"]);
		assert.deepEqual(fixture.publishedVersions(), []);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);
	});

	it("rerun after a failed npm publish finishes that version without cutting another", async () => {
		const fixture = await createFixture({
			unreleased: "### Added\n\n- New feature one.",
		});

		const failed = await fixture.run({ FAKE_NPM_PUBLISH_EXIT: "1" });

		const releaseCommit = fixture.remoteHead();
		assert.equal(failed.code, 1);
		assert.equal(
			failed.stdout,
			`Releasing ${PACKAGE_NAME} 0.35.0 -> 0.36.0\n` +
				"Committed and pushed release 0.36.0 to main.\n",
		);
		assert.equal(
			failed.stderr,
			`Release error: npm publish failed for ${PACKAGE_NAME}@0.36.0: publish failed. Rerun the Release workflow to finish 0.36.0.\n`,
		);
		assert.notEqual(releaseCommit, fixture.baseSha);
		assert.equal(JSON.parse(fixture.remoteFile("package.json")).version, "0.36.0");
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0"]);

		fixture.write("src/marker.ts", "export const later = true;\n");
		fixture.write(
			"CHANGELOG.md",
			fixture
				.read("CHANGELOG.md")
				.replace("## [Unreleased]\n", "## [Unreleased]\n\n### Added\n\n- Later feature.\n"),
		);
		const laterCommit = fixture.commit("later change");
		fixture.git(["push", "--quiet", "origin", "main"]);

		const rerun = await fixture.run();

		assert.equal(rerun.code, 0);
		assert.equal(rerun.stderr, "");
		assert.equal(
			rerun.stdout,
			`Finishing ${PACKAGE_NAME} 0.36.0: version is not on npm.\n` +
				`Published ${PACKAGE_NAME}@0.36.0 to npm.\n` +
				`Created GitHub release v0.36.0 on ${releaseCommit}.\n`,
		);
		assert.notEqual(laterCommit, releaseCommit);
		assert.equal(fixture.remoteHead(), laterCommit);
		assert.equal(fixture.git(["rev-parse", "HEAD"]).trim(), releaseCommit);
		assert.equal(JSON.parse(fixture.read("package.json")).version, "0.36.0");
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0", "0.36.0"]);
		assert.deepEqual(fixture.publishHeads(), [releaseCommit, releaseCommit]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0", "v0.36.0"]);
		assert.equal(
			fixture.releaseFile("v0.36.0"),
			`target=${releaseCommit}\n---\n### Added\n\n- New feature one.\n---\n`,
		);
	});

	it("rerun after a failed npm publish publishes a corrected release commit merged on main", async () => {
		const fixture = await createFixture({
			unreleased: "### Added\n\n- New feature one.",
		});

		const failed = await fixture.run({ FAKE_NPM_PUBLISH_EXIT: "1" });

		const releaseCommit = fixture.remoteHead();
		assert.equal(failed.code, 1);
		const parsed = JSON.parse(fixture.read("package.json")) as Record<string, unknown>;
		fixture.writeJson("package.json", { ...parsed, description: "Packaging fix" });
		fixture.write("README.md", "# Fixture with a packaging fix\n");
		const fixCommit = fixture.commit("package metadata fix");
		fixture.git(["push", "--quiet", "origin", "main"]);

		const rerun = await fixture.run();

		assert.equal(rerun.code, 0);
		assert.equal(rerun.stderr, "");
		assert.equal(
			rerun.stdout,
			`Finishing ${PACKAGE_NAME} 0.36.0: version is not on npm.\n` +
				`Published ${PACKAGE_NAME}@0.36.0 to npm.\n` +
				`Created GitHub release v0.36.0 on ${fixCommit}.\n`,
		);
		assert.notEqual(fixCommit, releaseCommit);
		assert.equal(fixture.remoteHead(), fixCommit);
		assert.equal(fixture.git(["rev-parse", "HEAD"]).trim(), fixCommit);
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0", "0.36.0"]);
		assert.deepEqual(fixture.publishHeads(), [releaseCommit, fixCommit]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0", "v0.36.0"]);
		assert.equal(
			fixture.releaseFile("v0.36.0"),
			`target=${fixCommit}\n---\n### Added\n\n- New feature one.\n---\n`,
		);
	});

	it("rerun after a failed GitHub release finishes that release without publishing twice", async () => {
		const fixture = await createFixture({
			unreleased: "### Added\n\n- New feature one.",
		});

		const failed = await fixture.run({ FAKE_GH_CREATE_EXIT: "1" });

		const releaseCommit = fixture.remoteHead();
		assert.equal(failed.code, 1);
		assert.equal(
			failed.stdout,
			`Releasing ${PACKAGE_NAME} 0.35.0 -> 0.36.0\n` +
				"Committed and pushed release 0.36.0 to main.\n" +
				`Published ${PACKAGE_NAME}@0.36.0 to npm.\n`,
		);
		assert.equal(
			failed.stderr,
			"Release error: creating GitHub release v0.36.0 failed: create failed. Rerun the Release workflow to finish 0.36.0.\n",
		);
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0"]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0"]);

		fixture.published.add("0.36.0");
		const rerun = await fixture.run();

		assert.equal(rerun.code, 0);
		assert.equal(rerun.stderr, "");
		assert.equal(
			rerun.stdout,
			`Finishing ${PACKAGE_NAME} 0.36.0: GitHub release v0.36.0 is missing.\n` +
				`Created GitHub release v0.36.0 on ${releaseCommit}.\n`,
		);
		assert.equal(fixture.remoteHead(), releaseCommit);
		assert.deepEqual(fixture.publishedVersions(), ["0.36.0"]);
		assert.deepEqual(fixture.releaseTags(), ["v0.35.0", "v0.36.0"]);
		assert.equal(
			fixture.releaseFile("v0.36.0"),
			`target=${releaseCommit}\n---\n### Added\n\n- New feature one.\n---\n`,
		);
	});
});
