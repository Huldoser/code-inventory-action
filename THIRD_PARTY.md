# Dependencies

The compiled action runtime in `dist/` imports only Node.js 22+ built-in modules (`node:child_process`, `node:fs`,
`node:module`, `node:path`, `node:zlib`, and `globalThis.fetch`).

At workflow runtime in `scan` or `scan-and-comment` mode (unless `CODE_INVENTORY_BIN` is provided or
`node_modules/code-inventory/dist/cli.js` is already installed), the composite action runs
`npm ci --prefix "$ACTION_PATH" --omit=dev --ignore-scripts --no-audit --no-fund` so the exact lockfile-pinned
`code-inventory` CLI and its transitive dependencies (including each runner OS/architecture's matching platform-native
TypeScript 7 binary) are installed with SHA-512 integrity verification.

## Runtime CLI dependencies

| Package                                       | License    | Source                                     |
| --------------------------------------------- | ---------- | ------------------------------------------ |
| code-inventory                                | MIT        | https://github.com/Huldoser/code-inventory |
| picomatch (transitive via code-inventory)     | MIT        | https://github.com/micromatch/picomatch    |
| typescript (and its platform-native binaries) | Apache-2.0 | https://github.com/microsoft/TypeScript    |

## Development dependencies

| Package                                                       | License          | Source                                                                                                                            |
| ------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| typescript (and its platform-native binaries)                 | Apache-2.0       | https://github.com/microsoft/TypeScript                                                                                           |
| @types/node                                                   | MIT              | https://github.com/DefinitelyTyped/DefinitelyTyped                                                                                |
| undici-types (Node type dependency)                           | MIT              | https://github.com/nodejs/undici                                                                                                  |
| vitest and its workspace packages                             | MIT              | https://github.com/vitest-dev/vitest                                                                                              |
| prettier                                                      | MIT              | https://github.com/prettier/prettier                                                                                              |
| eslint, typescript-eslint, @typescript/typescript6 (dev lint) | MIT / Apache-2.0 | https://github.com/eslint/eslint; https://github.com/typescript-eslint/typescript-eslint; https://github.com/microsoft/TypeScript |
| @changesets/cli and @changesets/changelog-github              | MIT              | https://github.com/changesets/changesets                                                                                          |

The lockfile records exact versions, integrity hashes, and licenses for all runtime and transitive development
dependencies. Installation uses `--ignore-scripts`.

`@typescript/typescript6@6.0.2` is a development-only dependency used solely by `eslint.config.js` while
`typescript-eslint` 8.x tracks native TypeScript 7 support.

This records dependency licenses only. The project's own code is MIT licensed; see [LICENSE](LICENSE).
