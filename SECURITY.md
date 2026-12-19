# Security policy

## Supported versions

Security fixes go into the latest release tag. Before 1.0 there are no maintenance branches, so a fix comes out as a
patch of the latest minor version.

## Reporting a vulnerability

Report vulnerabilities privately through
[GitHub's private vulnerability reporting](https://github.com/Huldoser/code-inventory-action/security/advisories/new),
not in a public issue. Include the affected version and reproduction steps.

### Threat model

- `code-inventory-action` never executes scanned project code and installs `code-inventory` with `--ignore-scripts`.
- In fork-safe two-workflow setups, the `pull_request` workflow runs `mode: scan` with read-only permissions and uploads
  a static report artifact; a separate `workflow_run` workflow runs `mode: comment` with `pull-requests: write` and
  never checks out or executes untrusted PR code.
- Untrusted source identifiers (file paths, symbol names, diagnostics) are escaped before rendering into pull request
  comments, and artifact ZIP extraction validates entry paths and uncompressed size limits.
- Any shell injection, privilege escalation across the `pull_request` / `workflow_run` boundary, unauthorized file write,
  or path traversal is a security vulnerability.

You get a first reply within 14 days. Once confirmed, the fix is released as soon as it is ready, with a GitHub
security advisory crediting you unless you prefer not to be named.
