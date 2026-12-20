# AGENTS.md

Notes for coding agents working in this repository. People should read CONTRIBUTING.md.

## Commands

- `npm ci --ignore-scripts --no-audit` to install, with the Node.js version in `.node-version`.
- `npm run check` runs every project check: typecheck, build, lint, tests, and formatting. It must pass.
- `dist/` is committed to the repository so GitHub Actions can execute `dist/bin.js` without a runtime build step.
  Always run `npm run build` after editing `src/`; the test suite fails if `dist/` is out of date.
- There is no format script; rewrite a file with `npx prettier --write <file>` and review the diff.

## Layout

- `action.yml`: composite GitHub Action definition (checks Node >= 22.12, installs lockfile-pinned `code-inventory` via
  `npm ci --omit=dev --ignore-scripts` when needed in scan modes, runs `dist/bin.js`).
- `src/index.ts`: public API, input parsing, `fail-on` evaluation, and mode dispatch.
- `src/scan.ts`: single-pass `code-inventory` scan into a scratch `inventory.json`, fast `--from` queries, SARIF
  generation, and report/output writing.
- `src/comment.ts`: sticky PR comment renderer (with Markdown escaping and 65,536-character truncation) and `comment`
  mode handler.
- `src/sarif.ts`: deterministic SARIF 2.1.0 merger.
- `src/github.ts`: GitHub REST API client (`fetch`), safe ZIP artifact extractor (`node:zlib`), sticky comment upsert,
  and `GITHUB_OUTPUT` / `GITHUB_STEP_SUMMARY` writers.
- `src/bin.ts`: thin CLI entrypoint compiled to `dist/bin.js`.
- `scripts/release.ts`: zero-dependency release detector (`--detect`) and GitHub Release + floating `v<major>` tag
  publisher (`--publish`) run by `.github/workflows/release.yml`.
- `test/*.test.ts`: unit tests, `action.yml` and `dist/` freshness checks, and end-to-end integration tests.

## Conventions

- **Zero-dependency action source**: `src/` must import only Node.js 22+ built-in modules (`node:*`). Never add
  `@actions/*` or other libraries imported by `src/`; the sole entry in `dependencies` is the exact-pinned
  `code-inventory` CLI invoked as a subprocess and verified by `package-lock.json`.
- **No script injection**: never interpolate `${{ inputs.* }}` directly into `run:` shell scripts in `action.yml` or
  workflows; pass all inputs through `env:`.
- **Never execute scanned project code**: invoke `code-inventory` and `git` with argument arrays (`execFileSync`), never
  through a shell.
- Relative imports in `src/` end in `.ts`; the build rewrites them. Type-only imports use `import type`.
- `no-console` is on; write output with `process.stdout.write` / `process.stderr.write`.
- Every dependency (runtime CLI and development) is pinned to an exact version and listed in `THIRD_PARTY.md`.
- Changesets: user-facing changes carry a changeset (`npx changeset`). Breaking changes are `minor` before 1.0; never
  `major`.
- Releases: prepare a `Release x.y.z` PR with `npx changeset version` (updating `package.json`, `package-lock.json`,
  and `CHANGELOG.md`) and merge to protected `main` after green checks. The push to `main` automatically runs
  `.github/workflows/release.yml` (`detect` → `verify` → `release`), which creates `v<version>`, publishes the GitHub
  Release, and advances the floating major tag (`v0`), automatically updating GitHub Marketplace. Use
  `gh workflow run release.yml --ref main` only as a `workflow_dispatch` fallback/retry. Never tag or publish releases
  by hand.
