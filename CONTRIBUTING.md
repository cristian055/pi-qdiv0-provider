# Contributing

Thanks for improving `pi-qdiv0-provider`. Every pull request must pass the checks below and, when it changes code, add an entry to the pending changelog list. Pull requests never change the package version; the Release workflow assigns it.

## Run the checks

Install the development dependencies once, then run the same checks CI runs:

```bash
npm install
npm test
npm run typecheck
```

- `npm test` runs the test suite.
- `npm run typecheck` type-checks the project without emitting files (`tsc --noEmit`) using the strict settings in `tsconfig.json`.

Both must pass before review.

Test files are protected paths for agents. Before an agent edits one, the unit needs a decision record; see [Path-protection records](docs/README.md#path-protection-records).

## Changelog entry rule

"Code" means every file under `src/`.

Every pull request that changes `src/` must add a bullet entry to the top `## [Unreleased]` section of `CHANGELOG.md`, grouped under `Added`, `Changed`, `Fixed` or `Removed`. Do not change `version` in `package.json` or `package-lock.json` in a pull request: the Release workflow assigns the version when the release runs.

| Unreleased group | Next version |
| --- | --- |
| Any `Added`, `Changed` or `Removed` entry | MINOR: `0.35.0` → `0.36.0` |
| Only `Fixed` entries | PATCH: `0.35.0` → `0.35.1` |
| Any other group | The pull request guard and the release fail |

The next version is always one step from the published version, with the patch part reset to zero on a MINOR step. We are below `1.0.0`, so MINOR carries new features, behavior changes and breaking changes; `1.0.0` is reserved and is not reached by a routine release. Past versions in `CHANGELOG.md` are never renumbered, so old gaps stay as they are.

CI enforces this: a pull request that touches `src/` without adding a new `## [Unreleased]` entry fails the version guard, and a pull request that changes the version in `package.json` or `package-lock.json` fails too. Any pull request, including a documentation-only one, also fails when the top `## [Unreleased]` section has a group other than `Added`, `Changed`, `Fixed` or `Removed`, or an entry outside a group. Documentation-only pull requests need no new entry.

## Release

Maintainers trigger a release from GitHub: **Actions → Release → Run workflow** on `main`. The workflow refuses to run from any other ref.

The workflow reads the version in `package.json` and checks npm and GitHub:

1. **Finish the current version.** If the `package.json` version is not on npm yet, or its GitHub release `vX.Y.Z` is missing, the workflow finishes that version and does not cut another. It runs `npm test` and `npm run typecheck` before publishing, publishes to npm if needed, and creates the missing GitHub release on the commit that introduced that version. Running the workflow again is safe.
2. **Cut the next version.** When the `package.json` version is already on npm with its GitHub release and the top `## [Unreleased]` section has entries, the workflow computes the next version with the table above, moves the entries under `## [X.Y.Z] - YYYY-MM-DD`, leaves an empty `## [Unreleased]` on top, updates `package.json` and `package-lock.json`, runs `npm test` and `npm run typecheck`, commits that to `main`, pushes it, publishes the new version to npm through Trusted Publishing (OIDC, no npm token), and creates the tag `vX.Y.Z` and the GitHub release on that commit with the new `CHANGELOG.md` section as notes.
3. **Nothing pending.** When everything is published and `## [Unreleased]` has no entries, the run succeeds, changes nothing and says so.

A failed run never burns a version number. The release commit reaches `main` before `npm publish` runs, and a rejected push (when `main` moved while the workflow ran) stops before publishing. If `npm publish` or the GitHub release creation fails, rerun the workflow: it finishes that same version instead of cutting another.

One-time setup on npmjs.com, in the package settings: set **Trusted Publisher** to GitHub Actions with owner `cristian055`, repository `pi-qdiv0-provider`, workflow `release.yml`, and allow the direct `npm publish` command. After that, no maintainer needs to run `npm login` or answer a passkey prompt to release.

## Write in English

Code, comments, commit messages and documentation are in English.

## Never commit secrets

API keys (`tk_…` account keys and `uk_…` personal keys) and tokens belong in Pi's credential store or in environment variables, never in the repository: not in source, tests, fixtures, logs or pull request text. If a key leaks, rotate it and tell the maintainers rather than only deleting the line.

## Questions

Open an issue: https://github.com/cristian055/pi-qdiv0-provider/issues
