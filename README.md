# morpho-bots

Offchain Morpho bots — reallocators, liquidation monitors, market makers, and similar — and the
shared packages they consume. Every bot is a long-running program that holds a key, signs
transactions, and moves funds on mainnets with no human approving each action, so the code favors
safe and explainable over clever or fast.

This is a [Bun workspaces](https://bun.com/docs/install/workspaces) monorepo. Bun installs
packages and runs scripts; the bots, scripts, and tests run on Node:

- `bots/` — individual bot apps (one per bot); each keeps its own `README.md`
- `packages/` — shared libraries the bots depend on
- `framework/` — the bot framework: dataflow engine, kernel, controller, protocol
  validators

Pull requests are not accepted at this time; see [CONTRIBUTING.md](./CONTRIBUTING.md). Issues are
welcome.

## Bots

| Bot                                                      | Description                                             | Docs                                              |
| -------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| [blue-liquidation](./bots/blue-liquidation/)             | Liquidates eligible Morpho Blue positions               | [README](./bots/blue-liquidation/README.md)       |
| [midnight-liquidation](./bots/midnight-liquidation/)     | Liquidates eligible Midnight positions                  | [README](./bots/midnight-liquidation/README.md)   |
| [midnight-crossed-books](./bots/midnight-crossed-books/) | Resolves crossed Midnight offer books                   | [README](./bots/midnight-crossed-books/README.md) |
| [quoter-bot](./bots/quoter/)                             | Midnight maker: setup checks, bootstrap, ladder quoting | [README](./bots/quoter/README.md)                 |
| [vault-v1-reallocation](./bots/vault-v1-reallocation/)   | Reallocates liquidity across Vault V1 Markets           | [README](./bots/vault-v1-reallocation/README.md)  |
| [vault-v2-reallocation](./bots/vault-v2-reallocation/)   | Reallocates liquidity across Morpho Vault V2 Markets    | [README](./bots/vault-v2-reallocation/README.md)  |

The quoter-bot CLI is also published to npm as
[`@morpho-org/quoter`](https://www.npmjs.com/package/@morpho-org/quoter) and to Docker Hub as
[`morphoorg/quoter`](https://hub.docker.com/r/morphoorg/quoter); both are published from this
repository's `quoter-*` tags by the workflows under [`.github/workflows/`](./.github/workflows/).

## Packages

| Package                                                  | Description                                                                      |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [@repo/contracts](./packages/contracts/)                 | Shared contract ABIs and Executor sources                                        |
| [@repo/kit](./packages/kit/)                             | Shared bot runtime: clients, logger, chain reads, signing effects, kernel signer |
| [@repo/offers](./packages/offers/)                       | Maker offer-book model: prospective batching and negative-spread checks          |
| [@repo/swaps](./packages/swaps/)                         | Multi-venue DEX quoting, routing, unwrap seam, and venue selection               |
| [@repo/telemetry](./packages/telemetry/)                 | Opt-in OpenTelemetry pipeline: OTLP export, redacted undici spans, cycle spans   |
| [@repo/typescript-config](./packages/typescript-config/) | Shared TypeScript configuration                                                  |
| [@repo/utils](./packages/utils/)                         | Shared server-safe utilities                                                     |

## Getting started

```sh
nvm use               # Node 24.23.0 (see .nvmrc)
curl -fsSL https://bun.com/install | bash -s "bun-v1.4.5"  # pinned by package.json#packageManager
brew install gitleaks  # the pre-commit hook scans staged changes for secrets
bun install --ignore-scripts && node .github/actions/setup/check-install.mjs --prepare
bun run build       # @repo/contracts ABIs, needed by the liquidation bots' tests
```

The command above installs without lifecycle scripts, then checks the running Node version against
the root, workspace, and installed dependencies' engine ranges. It rejects unreviewed dependency install
scripts and non-registry dependencies outside the workspace, then sets up Git hooks.
The reviewed `@swc/core` postinstall stays blocked. CI and release builds skip install scripts
and use the locked platform binary shipped as an optional dependency of `esbuild`.
Plain `bun install` still trusts only `esbuild` by name and runs the check afterward through
`prepare`; that fallback does not validate dependencies before Bun runs trusted hooks.

Bun does not recheck cached or already installed package contents. Local installs can reuse both;
the manifest checks do not close that integrity gap. Docker and npm builds from release tags that
include this guard start without `node_modules` and use an empty Bun package cache so Bun verifies
fresh downloads against lockfile hashes. Docker releases also bypass the build-stage cache.
Fresh downloads add time and registry traffic to each release build.

## Daily commands

```sh
bun run lint        # oxlint plus the JavaScript, Markdown and spec-citation checks, repo-wide
bun run format      # oxfmt, repo-wide
bun run --filter '*' typecheck  # tsc --noEmit in every workspace package
bun run knip        # dead-code detection
bun run test        # vitest projects
```

The fork and e2e suites under `bots/*/test/fork/` and `bots/quoter/test/e2e/` fork Base at a
pinned block and need `anvil` on `PATH` and `RPC_URL_8453` set to an archive endpoint; see each
bot's README. Without them, run the rest as this repository's CI does:
`bunx vitest run --exclude '**/test/fork/**' --exclude '**/test/e2e/**'`. Without `anvil`, that
command also skips the `*.anvil.test.ts` suites, which start a local chain.

## Releases

Release tags look like `<bot>-<PR#>`, for example `quoter-227`. A `quoter-*` tag publishes
the npm package and the Docker Hub image.

## Pointers

- `docs/CONVENTIONS.md` — code organization, patterns, and style
- `bots/<bot>/README.md` — how to configure, run, and deploy each bot

## License

[Apache-2.0](./LICENSE) © 2026 Morpho Association
