# Contributing

Thanks for helping. Issues with a minimal workflow and repository layout that reproduce the problem are the most useful
contribution.

## Setup

Use the Node.js version in [.node-version](.node-version), then:

```sh
npm ci --ignore-scripts --no-audit
npm run check
```

No dependency needs an install script, so installs skip them.

| Command                | Does                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `npm run check`        | Typecheck, build `dist/`, lint, run Vitest tests, and check Prettier formatting.   |
| `npm run typecheck`    | Type checks `src/`, `scripts/`, `test/`, and `vitest.config.ts`.                   |
| `npm run build`        | Compiles `src/` into committed `dist/`.                                            |
| `npm run lint`         | Runs ESLint on `src/`, `scripts/`, and `test/`.                                    |
| `npm test`             | Runs the Vitest suite (including `dist/` freshness and end-to-end scan tests).     |
| `npm run format:check` | Checks formatting without modifying files. `npx prettier --write <files>` formats. |
| `npx changeset`        | Writes a changeset for user-facing changes.                                        |

## Dependencies

Keep `src/` restricted to Node.js 22+ built-ins so `dist/` stays small, auditable, and fast to start on GitHub runners.
The sole entry in `dependencies` is the exact-pinned `code-inventory` CLI, which `action.yml` installs in scan modes
using `npm ci --omit=dev --ignore-scripts` against `package-lock.json`.

All dependencies in `package.json` are pinned to exact versions and documented in [THIRD_PARTY.md](THIRD_PARTY.md).

## Committed `dist/`

Because GitHub Actions runs `dist/bin.js` directly from the checked-out action tag, `dist/` is committed to Git. Always
run `npm run build` after editing `src/`; the test suite checks that `dist/` matches a fresh TypeScript compilation of
`src/`.

## Pull requests

Keep pull requests focused on one change. Update `README.md` whenever inputs, outputs, or workflow recommendations
change, and include a changeset (`npx changeset`) for user-facing changes.

## Releases

Releases are published from protected `main` using Changesets and the manual
[Release Action](.github/workflows/release.yml) workflow:

1. On a release branch from `main`, run `npx changeset version` to bump `package.json` and update `CHANGELOG.md`, then
   refresh `package-lock.json` (`npm install --package-lock-only --ignore-scripts --no-audit`) and run `npm run check`.
2. Open a pull request, wait for required checks to pass, and merge to `main`.
3. Trigger the release workflow on `main`:

   ```sh
   gh workflow run release.yml --ref main
   ```

   The workflow runs `npm run check` first, then executes `scripts/release.ts` to create the immutable `v<version>` tag,
   publish the GitHub Release from `CHANGELOG.md`, and advance the floating `v<major>` tag.

4. After the workflow completes, verify the GitHub Release and GitHub Marketplace listing reflect the new version.
