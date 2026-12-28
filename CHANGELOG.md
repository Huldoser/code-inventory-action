# code-inventory-action

## 0.2.0

### Minor Changes

- [#6](https://github.com/Huldoser/code-inventory-action/pull/6) [`ea55cba`](https://github.com/Huldoser/code-inventory-action/commit/ea55cbaa263b20d59679d8c60b177290df7cd7fb) - Upgrade the bundled `code-inventory` CLI from `0.10.0` to `0.11.0`, bringing indirect and polymorphic call resolution (`dispatch: 'possible'`) in PR change-impact analysis, improved CJS/`baseUrl`/aliased-asset resolution, faster report generation on large projects, and cleaner findings that omit anonymous functions and external-contract members.

## 0.1.1

### Patch Changes

- Shorten `action.yml` description below GitHub Marketplace's 125-character limit and add a regression test guard. ([#2](https://github.com/Huldoser/code-inventory-action/pull/2))

## 0.1.0

### Minor Changes

- Initial release of `code-inventory-action`, backed by lockfile-pinned `code-inventory@0.10.0` installed via `npm ci --omit=dev --ignore-scripts`: static change impact, architecture boundaries, module cycles, dependency audit, SARIF output, and fork-safe PR comments. ([#1](https://github.com/Huldoser/code-inventory-action/pull/1))
