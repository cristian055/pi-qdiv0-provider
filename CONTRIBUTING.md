# Contributing

Thanks for improving `pi-qdiv0-provider`. Every pull request must pass the checks below and, when it changes code, raise the package version and update the changelog.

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

## Version bump rule

"Code" means every file under `src/`.

| Change | Version |
| --- | --- |
| Bug fix or internal change under `src/` | PATCH: `0.2.0` → `0.2.1` |
| New feature or breaking change under `src/` | MINOR: `0.2.0` → `0.3.0` |
| Documentation only (no `src/` file) | No bump |

We are below `1.0.0`, so MINOR carries both new features and breaking changes. `1.0.0` is reserved and is not reached by a routine pull request.

Every pull request that changes `src/` must:

1. Increase `version` in `package.json` following the table.
2. Add an entry for that version in `CHANGELOG.md`, grouped under `Added`, `Changed`, `Fixed` or `Removed`.

CI enforces this: a pull request that touches `src/` without raising the version fails the version guard. Documentation-only pull requests need no bump and no changelog entry.

## Release

Maintainers trigger a release from GitHub: **Actions → Release → Run workflow** on `main`. The workflow runs `npm test` and `npm run typecheck`, publishes the version already in `package.json` to npm through Trusted Publishing (OIDC, no npm token), then creates the tag `vX.Y.Z` on that commit and the GitHub release with the matching `CHANGELOG.md` section as notes. A failed publish never leaves a tag behind, and it is safe to run the workflow twice for the same version: the second run finds the version published and the release present and changes nothing.

One-time setup on npmjs.com, in the package settings: set **Trusted Publisher** to GitHub Actions with owner `cristian055`, repository `pi-qdiv0-provider`, workflow `release.yml`, and allow the direct `npm publish` command. After that, no maintainer needs to run `npm login` or answer a passkey prompt to release.

## Write in English

Code, comments, commit messages and documentation are in English.

## Never commit secrets

API keys (`tk_…` account keys and `uk_…` personal keys) and tokens belong in Pi's credential store or in environment variables, never in the repository: not in source, tests, fixtures, logs or pull request text. If a key leaks, rotate it and tell the maintainers rather than only deleting the line.

## Questions

Open an issue: https://github.com/cristian055/pi-qdiv0-provider/issues
