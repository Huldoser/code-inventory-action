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
| `npm run typecheck`    | Type checks `src/`, `test/`, and `vitest.config.ts`.                               |
| `npm run build`        | Compiles `src/` into committed `dist/`.                                            |
| `npm run lint`         | Runs ESLint on `src/` and `test/`.                                                 |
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
