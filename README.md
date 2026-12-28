# code-inventory-action

Composite GitHub Action for [code-inventory](https://github.com/Huldoser/code-inventory): comments on pull requests
with static code change impact, architecture boundary checks, module cycles, dependency audit results, and SARIF 2.1.0
output for GitHub Code Scanning—without executing scanned project code.

## Highlights

- **No project code execution**: scans JavaScript and TypeScript statically via the lockfile-pinned `code-inventory`
  CLI (installed with `npm ci --omit=dev --ignore-scripts`) and reads Git diffs without running project build/test
  scripts.
- **Single-pass scan**: runs `code-inventory` once into an internal snapshot and runs fast `--from` queries for change
  impact, boundaries, cycles, dependency audit, and SARIF.
- **Fork-safe by default**: supports split `scan` (`pull_request`, read-only) + `comment` (`workflow_run`, sticky PR
  comment) workflows so untrusted fork PRs never receive write tokens.
- **Zero-dependency action entrypoint**: `dist/bin.js` uses only Node.js 22.12+ built-ins; only the lockfile-pinned
  `code-inventory` CLI is installed in scan modes.
- **Informational by default**: `fail-on` is empty until you opt into specific gates (`partial`,
  `blocking-diagnostics`, `boundaries`, `cycles`, `unlisted-deps`, `dev-in-production`, or `any`).

## Fork-safe two-workflow setup (recommended for public repos)

Use two workflows when your repository accepts pull requests from forks:

### 1. `.github/workflows/code-inventory-scan.yml`

Runs on `pull_request` with read-only permissions and uploads the report artifact:

```yaml
name: Code inventory scan

on:
  pull_request:

permissions:
  contents: read

jobs:
  scan:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - id: inventory
        uses: Huldoser/code-inventory-action@v0
        with:
          mode: scan
          check-boundaries: 'true'
          check-cycles: 'true'
          check-deps: 'true'
          sarif: 'true'

      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: code-inventory-report
          path: ${{ steps.inventory.outputs.report-dir }}
          retention-days: 7
```

### 2. `.github/workflows/code-inventory-comment.yml`

Runs on `workflow_run` without checking out untrusted PR code, downloads the artifact, and posts or updates a sticky PR
comment:

```yaml
name: Code inventory comment

on:
  workflow_run:
    workflows: ['Code inventory scan']
    types: [completed]

permissions:
  actions: read
  pull-requests: write

jobs:
  comment:
    if: ${{ github.event.workflow_run.event == 'pull_request' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - uses: Huldoser/code-inventory-action@v0
        with:
          mode: comment
          artifact-name: code-inventory-report
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Single-workflow setup (private repos / no untrusted forks) + SARIF upload

For repositories that do not run PR workflows on untrusted forks, `scan-and-comment` scans, posts or updates the sticky
PR comment, and uploads SARIF to GitHub Code Scanning in one job:

```yaml
name: Code inventory

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write
  security-events: write

jobs:
  inventory:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - id: inventory
        uses: Huldoser/code-inventory-action@v0
        with:
          mode: scan-and-comment
          check-boundaries: 'true'
          check-cycles: 'true'
          check-deps: 'true'
          sarif: 'true'
          fail-on: boundaries,unlisted-deps

      - name: Upload SARIF to GitHub Code Scanning
        if: always() && steps.inventory.outputs.sarif-file != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: ${{ steps.inventory.outputs.sarif-file }}
```

## Inputs

| Input                 | Default                   | Description                                                                                                                               |
| --------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                | `'scan'`                  | `'scan'` (PR artifact), `'comment'` (`workflow_run` PR comment), or `'scan-and-comment'` (single workflow).                               |
| `directory`           | `'.'`                     | Subdirectory to scan.                                                                                                                     |
| `base-ref`            | `''`                      | Base Git revision for `--changed-since`. Auto-resolved from `pull_request.base.sha` or `GITHUB_BASE_REF`.                                 |
| `head-ref`            | `''`                      | Head Git revision for `base...head`. Auto-resolved from `pull_request.head.sha` or compares against checkout.                             |
| `config`              | `''`                      | Optional path to `code-inventory.json`.                                                                                                   |
| `no-config`           | `'false'`                 | Ignore any `code-inventory.json` in `directory`.                                                                                          |
| `skip-typecheck`      | `'false'`                 | Skip TypeScript type checking during scan.                                                                                                |
| `check-boundaries`    | `'false'`                 | Run architecture boundary checks configured in `code-inventory.json`.                                                                     |
| `check-cycles`        | `'false'`                 | Run module cycle detection.                                                                                                               |
| `check-deps`          | `'false'`                 | Run static package dependency audit.                                                                                                      |
| `boundaries-baseline` | `''`                      | Optional path to a saved `boundary-report` JSON baseline.                                                                                 |
| `cycles-baseline`     | `''`                      | Optional path to a saved `module-cycles` JSON baseline.                                                                                   |
| `deps-baseline`       | `''`                      | Optional path to a saved `dependency-audit` JSON baseline.                                                                                |
| `sarif`               | `'true'`                  | Write merged deterministic SARIF 2.1.0 log to `<report-dir>/code-inventory.sarif`.                                                        |
| `fail-on`             | `''`                      | Comma-separated gates to fail on: `partial`, `blocking-diagnostics`, `boundaries`, `cycles`, `unlisted-deps`, `dev-in-production`, `any`. |
| `github-token`        | `${{ github.token }}`     | GitHub token for `comment` and `scan-and-comment` modes.                                                                                  |
| `artifact-name`       | `'code-inventory-report'` | Artifact name shared between `scan` and `comment` modes.                                                                                  |
| `timeout-minutes`     | `'10'`                    | Timeout in minutes for each `code-inventory` CLI invocation.                                                                              |

## Outputs

| Output                 | Description                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `completeness`         | `'complete'` or `'partial'`.                                                                 |
| `blocking-diagnostics` | Number of scan-breaking diagnostics (parse errors, unresolved modules, missing files/types). |
| `changed-symbols`      | Number of changed declarations reported by `--changed-since`.                                |
| `candidate-tests`      | Number of unique candidate test files affected by changed declarations.                      |
| `boundary-violations`  | Number of boundary violations found (after optional baseline filtering).                     |
| `cycles`               | Number of module cycles found (after optional baseline filtering).                           |
| `unlisted-deps`        | Number of unlisted external dependencies found (after optional baseline).                    |
| `dev-in-production`    | Number of devDependencies imported at runtime in production-scoped code.                     |
| `report-dir`           | Path containing `report.json`, `comment.md`, and optional `code-inventory.sarif`.            |
| `sarif-file`           | Path to `code-inventory.sarif` when `sarif: 'true'`, otherwise empty string `''`.            |

## License

MIT — see [LICENSE](LICENSE).
