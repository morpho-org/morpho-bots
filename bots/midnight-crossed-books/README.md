# Midnight crossed-books resolver

The bot lists active, listed Midnight Markets through the Morpho API, loads both takeable Router book
sides, greedily pairs crossed asks and bids, simulates the exact resolver transaction, and sends only
a profitable one.

## How it works

The bot runs on the bot framework: the [engine](../../framework/engine/SPEC.md), the
[transaction kernel](../../framework/kernel/SPEC.md) and the [controller](../../framework/controller/SPEC.md)'s
task family. Its key is used only
through the kernel, and the `crossed-books` validator in `@repo/validators` reads every transaction
before the kernel signs it. [`GRAPH.md`](./GRAPH.md) lists every node, read and effect in the graph,
generated from its listing fixture.

- **Scan.** Every `SCAN_INTERVAL_MS`, at the kernel's head, the bot reads every listed market's book
  sides, matches them (`MatchingService`), encodes `resolve` with `MIN_PROFIT_ASSETS` as its floor,
  and simulates it there as the account that would send it. A market whose resolution simulates is
  _crossed_; one whose books do not cross, or whose resolution reverts, is not. A market whose book
  or simulation failed reads as failed, which withdraws any resolution resting on it; a failed
  market list changes nothing.
- **Resolve.** Each crossed market is one resolution, resting on the fact that the scan computed
  exactly these calldata bytes. The bot sends one resolution at a time, and crossed markets take
  turns. The kernel simulates the bytes again at its own head before it signs, and drops the act
  if a later scan computes other bytes for that market first.
- **Validator.** The kernel signs only a zero-value `resolve` to the resolver whose takes cross one
  market on this chain's Midnight in equal units and never take the account's own offer
  ([validators SPEC §4](../../framework/validators/SPEC.md#4-crossed-books-resolution)). The signer
  policy pins the chain, the resolver, the `resolve` selector, and the fee, gas and calldata
  ceilings.

The permissionless `CrossedBooksResolver` needs no inventory. It recursively takes every crossed sell
offer through nested `onBuy` callbacks. The deepest callback sells all received units into the
crossed buy offers, approves the aggregate sell cost, and lets the callbacks unwind. The positive
loan-token balance delta goes to `msg.sender`. Same-market checks, balanced units, settlement fees,
rounding, stale offers, callbacks, and minimum profit remain atomic.

## Generated API clients

The upstream schemas are checked in so builds never depend on network access:

- `morpho-api.json` — Morpho Midnight API market discovery schema.
- `router-api.json` — Router book and takeable-offer schema.

Regenerate types after updating either schema:

```sh
bun run --cwd bots/midnight-crossed-books generate:api
bun run format
bun run --cwd bots/midnight-crossed-books typecheck
```

The generated files live under each infrastructure adapter's `generated/` directory and are not
edited by hand.

## Configuration

- `CHAIN_ID` — required, currently `8453`.
- `RPC_URL` — required unless [`RPC_PROVIDERS`](../../packages/kit/RPC-SOURCES.md) selects named sources.
  `RPC_URL_FALLBACK` is optional in URL-compatible mode.
- `READONLY` — optional; `true`/`1` enables simulation-only mode, while absent/`false`/`0` selects
  write mode. Other values are rejected.
- `RESOLVER_ADDRESS` — optional deterministic deployment override. Startup refuses a resolver whose
  `MIDNIGHT()` is not the configured Midnight.
- `API_BASE_URL` — Morpho API origin, default `https://api.morpho.org`. Must use https.
- `ROUTER_API_BASE_URL` — Router API origin, defaults to `API_BASE_URL` for the public gateway. Must
  use https.
- `MORPHO_API_KEY` — optional; sent as `x-api-key` to the Morpho API, and to the Router API only when
  it shares `API_BASE_URL`'s origin. Neither client follows a redirect, so the key never leaves that
  origin.
- `MIN_PROFIT_ASSETS` — raw loan-token units, default `1`; one value applies to all markets. No
  fee bound depends on profit, so set it above a resolution's expected fee, in every listed loan
  token's units.
- `MAX_MATCHES` — maximum crossed matches per resolver transaction, default `10`.
- `SCAN_INTERVAL_MS` — default `15000`. A scan authorizes resolutions for two intervals from when it
  started.

Write mode also requires these, with no defaults:

- `RESOLVER_PRIVATE_KEY` — the `0x`-prefixed 32-byte key of the account that sends resolutions and
  receives their profit.
- The kernel settings `MAX_FEE_GWEI`, `MAX_SPEND_ETH`, `MAX_GAS_LIMIT`, `FINALITY_8453`,
  `KERNEL_STATE_DIR`, `KERNEL_ENROLLMENT`, `JOURNAL_RUN_CAP_BYTES`, `BUILD_REVISION` and
  `BUILD_IMAGE_TAG`, which [Settings](../../framework/kernel/OPERATING.md#settings) describes. The
  kernel reserves `MAX_SPEND_ETH` for each unresolved nonce against its own fixed capacity; it
  doesn't read the account's balance.

Both modes read the optional `MAX_DEPLOYLESS_BATCH_SIZE`
([Settings](../../framework/kernel/OPERATING.md#settings)). Write mode also reads the optional
`CPU_PROFILE`: `on` adds a bounded CPU profile, logged as `process.profile`, every 15 minutes and
when the event loop stalls, at most once per 5 minutes. `process.health` logs every minute
regardless.

Readonly mode needs `SIMULATION_CALLER_ADDRESS` instead: the non-zero public EOA that would execute
resolutions in write mode, so `msg.sender`, profit transfers and reverts match execution without
loading its private key. Readonly mode neither reads nor keeps `RESOLVER_PRIVATE_KEY`, and runs no
kernel.

## Deploy the contract

```sh
RPC_URL=https://… DEPLOYER_PRIVATE_KEY=0x… \
MIDNIGHT_ADDRESS=0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A \
bun run --cwd packages/contracts deploy:crossed-books-resolver
```

## Run

```sh
CHAIN_ID=8453 RPC_URL=https://… READONLY=true \
SIMULATION_CALLER_ADDRESS=0x… \
bun run --cwd bots/midnight-crossed-books start
```

Readonly mode scans at the latest block every `SCAN_INTERVAL_MS`, logs each profitable result as
`match.computed`, and never creates a signer, a kernel, or a transaction.

To send profitable resolutions instead, run write mode with the variables above, or
`docker compose up` in this directory.

## Deploy

No instance of the bot runs yet. The chart at [`helm/midnight-crossed-books`](./helm/midnight-crossed-books)
runs it as a StatefulSet. Morpho's own deployment of the bot, with its cluster, release pins, secret names, access and
journal retrieval, is documented in `deploy/README.md`, which is not published.

### Release values

A write-mode release sets `image.repository`, `image.tag`, `serviceAccount.name`,
`serviceAccount.roleArn`, `runtimeSecret.key`, and these `env` entries, none of which the chart
defaults:

| Var                 | Base (`8453`)                |
| ------------------- | ---------------------------- |
| `CHAIN_ID`          | `8453`                       |
| `FINALITY_8453`     | `safe`                       |
| `MAX_FEE_GWEI`      | `0.5`                        |
| `MAX_SPEND_ETH`     | `0.0075`                     |
| `MAX_GAS_LIMIT`     | `15000000`                   |
| `KERNEL_ENROLLMENT` | `enrolling`, then `enrolled` |

At these values one transaction's L2 execution fee is at most 0.0075 ETH; Base's L1 data fee comes on
top and grows with the resolution's calldata. Keep the account funded above `MAX_SPEND_ETH`: below
it, nodes can reject the bot's sends for insufficient funds. A readonly release sets `READONLY=true` and
`SIMULATION_CALLER_ADDRESS` instead of the last five.

The chart sets the state directory and the journal cap itself;
[On Kubernetes](../../framework/kernel/OPERATING.md#on-kubernetes) covers its state volume. The
claim `<statefulset>-state` holds the ledger, `kernel-8453-<account>.json`, and the journal.

### Runtime secret

The ExternalSecret reads `RPC_URL`, optional `RPC_URL_FALLBACK`, `RESOLVER_PRIVATE_KEY` (unless
readonly), and optionally `MORPHO_API_KEY`, `BETTERSTACK_SOURCE_TOKEN`, `BETTERSTACK_INGESTING_HOST` and
`BETTERSTACK_HEARTBEAT_URL` from the AWS Secrets Manager secret named by `runtimeSecret.key`. Dev and
production hold distinct keys, and no other bot signs with this one: a send from it outside the kernel
moves the nonce past its ledger.

### Kernel state

The [operating guide](../../framework/kernel/OPERATING.md) covers enrollment, the journal, one file
per run under `$KERNEL_STATE_DIR/journal`, the reorg window and stopping. The bot exports no
`replayGraph`, so of the journal tool's commands only `where` reads its files.

## Observability

Every scan logs `match.computed` (`marketId`, `units`, `profit`) for each market whose resolution
simulates, `match.not_profitable` for each that does not,
`books.fetch_failed` or `match.failed` for a market it could not read, and `tick.no_match` when no
market crossed. In write mode it also logs `source.read` (`source`, `block`, `durationMs`, `coverage`) when a
scan's read lands, `tick.end` with the crossed markets in flight or backed
off and the kernel's pending-nonce fields, the controller's `act.*` and `backoff.*` events, and the
kernel's `tx.*` events, `resolution.not_sent` for an act that never broadcast, and `kernel.stopped`.

Every act and transaction event carries the **market id** as `id`. It does not join to a
liquidator's `id`, which is `marketId:borrower`.

In write mode the `live.*` lines are the live log (`declareLiveLog` in `@repo/kit`), read back by
the live view. They name nodes, keys and statuses, and show only the values of `resolutions.phase`
and `kernel.health`, never a resolution's calldata. They go to Better Stack only, and nowhere when
shipping is off.

## Test

```sh
bun run --cwd bots/midnight-crossed-books test
bun run --cwd framework/validators test
forge test --root packages/contracts -vv
```

The bot's tests cover configuration, the scan's coverage, the kernel's limits and signer policy,
readonly mode, the Helm chart, and scenarios on a fake chain: sending exactly the simulated bytes,
one resolution at a time, and nothing the validator or the kernel's own simulation refuses. The
resolver's Forge tests cover permissionless execution, atomic rollback, balance preservation and
allowance cleanup.
