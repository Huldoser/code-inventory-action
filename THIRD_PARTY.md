# Dependencies

`code-inventory-action` has **zero runtime npm dependencies**. The compiled action runtime in `dist/` uses only Node.js
22+ built-in modules (`node:child_process`, `node:fs`, `node:path`, `node:zlib`, and `globalThis.fetch`).

At workflow runtime in `scan` or `scan-and-comment` mode (unless `CODE_INVENTORY_BIN` is provided), the composite action
installs the pinned `code-inventory` CLI into `runner.temp` with `--ignore-scripts --no-audit --no-fund --no-save` so
each runner OS/architecture receives its matching platform-native TypeScript 7 binary.

## Development dependencies

| Package                                                       | License          | Source                                                                                                                            |
| ------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| code-inventory (integration test CLI)                         | MIT              | https://github.com/Huldoser/code-inventory                                                                                        |
| typescript (and its platform-native binaries)                 | Apache-2.0       | https://github.com/microsoft/TypeScript                                                                                           |
| @types/node                                                   | MIT              | https://github.com/DefinitelyTyped/DefinitelyTyped                                                                                |
| undici-types (Node type dependency)                           | MIT              | https://github.com/nodejs/undici                                                                                                  |
| vitest and its workspace packages                             | MIT              | https://github.com/vitest-dev/vitest                                                                                              |
| prettier                                                      | MIT              | https://github.com/prettier/prettier                                                                                              |
| eslint, typescript-eslint, @typescript/typescript6 (dev lint) | MIT / Apache-2.0 | https://github.com/eslint/eslint; https://github.com/typescript-eslint/typescript-eslint; https://github.com/microsoft/TypeScript |
| @changesets/cli and @changesets/changelog-github              | MIT              | https://github.com/changesets/changesets                                                                                          |

The lockfile records exact versions, integrity hashes, and licenses for transitive development dependencies.
Installation uses `--ignore-scripts`.

`@typescript/typescript6@6.0.2` is a development-only dependency used solely by `eslint.config.js` while
`typescript-eslint` 8.x tracks native TypeScript 7 support.

This records dependency licenses only. The project's own code is MIT licensed; see [LICENSE](LICENSE).
