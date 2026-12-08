# vault-v1-reallocation

Reallocates liquidity between the Morpho Blue Markets of whitelisted Vault V1 Vaults, built on the
bot framework ([`framework/`](../../framework/)).

> **Reference bot — not operated by Morpho.** Morpho is not a curator and publishes this bot as
> open source for curators to run themselves. It is not wired into this repo's CI deploy pipeline;
> the Dockerfile and compose file below are worked examples of a deployment, not a managed service.

**Whitelisting a vault is production-active**: once a vault is in `VAULT_WHITELIST` (and `DRY_RUN`
is off), the bot continuously manages its allocations under the strategy's defaults — the global
3–8% APY range unless [src/strategy-config.ts](./src/strategy-config.ts) overrides it. There is no
further per-vault opt-in.

## Architecture

The bot is one graph on the bot framework (`framework/`). Its `src/` root is the
framework skeleton: `graph.ts` declares the graph, `run.ts` starts it, `kernel.ts` loads the
reallocator's key and builds its kernel, `report.ts` writes the operator log, `sources.ts` reads
each whitelisted vault at the kernel's head, and `prepare.ts` encodes and simulates one
reallocation. Around them:

- `strategies/` — the pure strategies; `reallocation.ts` turns a strategy's answer into legs and
  evidence, and `math.ts` holds the shared math.
- `state/` — the deployless lens; `vault-data.ts` and `vault-checks.ts` read a vault and check it
  at startup.
- `strategy-config.ts` and `stats.ts` — per-vault overrides and per-tick counters.

## How it works

One long-running process per chain, built as one engine graph whose kernel is the only code that
uses the key. The whitelist is read at the kernel's first head and then at the first head after each
`REALLOCATION_INTERVAL_MS` (default 10 min); each vault is its own key, so one vault's reallocation
never waits on another's:

1. Read every vault in **one** batch via the deployless lens in
   [src/state/lens.sol.ts](./src/state/lens.sol.ts), pinned to the kernel head's block hash: the
   vault's `owner` / `curator` / `isAllocator(eoa)`, its withdraw queue, and per market the params,
   accrued Blue state, the vault's position, the cap, and `rateAtTarget`. If the lens declines any
   vault, the whole read fails and every vault keeps its last reading until that reading expires;
   only a read that served every vault vouches for the whole whitelist.
2. Re-check that the EOA still satisfies `onlyAllocatorRole` from the same read
   (`allocator.missing_role` and no act while absent; a fresh grant is picked up on the next read).
3. Run the strategy, a pure function of that read:
   - **`apy-range`** (default): keep each market's borrow APY inside its configured range by
     inverting the AdaptiveCurveIRM curve; the idle market absorbs or supplies the imbalance
     (`ALLOW_IDLE_REALLOCATION`). Fires only when some market's implied APY move exceeds
     `MIN_APY_DELTA_BIPS`.
   - **`equalize-utilizations`**: converge every non-idle market to the vault-wide average
     utilization; fires only past `MIN_UTILIZATION_DELTA_BIPS`.
4. Encode `reallocate(...)` from that read and simulate the exact bytes from the EOA (or log
   `reallocation.dry_run` when `DRY_RUN=true`, and hand the kernel nothing). A revert or a dry run
   is tried again on the next read.
5. Hand the act to the kernel, which checks it with `@repo/validators`'
   `vaultV1ReallocationValidator` (exact `reallocate` calldata to a whitelisted vault, only markets in
   its withdraw queue, no deposit past a cap), simulates it again at its own head, signs it through
   `@repo/kit`'s default-deny signer policy, and tracks it to inclusion.

The act rests on the vault's **reallocation fact**: the markets the reallocation moves and their
directions. Accrual moves every amount between reads without changing it, so only a read in which the
strategy wants something different refuses an act still in flight. A reallocation creates no
commitment, so the kernel's exposure model treats it as neutral; only its gas is reserved.

Two constants in [src/math.ts](./src/math.ts), neither an env var, bound every leg, and their
TSDoc gives the reasons: a deposit stops at 99.99% of the market's supply cap (`CAP_BUFFER_WAD`),
and no leg aims a market above 99.9% utilization (`MAX_TARGET_UTILIZATION`). Withdrawals are listed
first and the last deposit leg is `maxUint256`, per `MetaMorpho.reallocate`. A move the 99.9% ceiling
leaves empty is not sent that pass, but a cold market is still exited in full whenever its
utilization is below 99.9%.

The min-delta thresholds judge the move each leg realizes after the budget trims it, not its
full-size target; `createReconciler` in [src/strategies/reconcile.ts](./src/strategies/reconcile.ts)
documents how legs are sized and trimmed. A withdrawal from a market with no borrows moves no rate,
so such a leg needs a counterpart that clears the threshold on its own.

Assumptions and posture:

- **AdaptiveCurveIRM only, enforced**: the `apy-range` math needs a real `rateAtTarget` to invert the
  curve, so markets not on the chain's canonical AdaptiveCurveIRM, or reporting a zero
  `rateAtTarget`, are excluded from both legs. `equalize-utilizations` is utilization-only and keeps them.
- **A market pinned at ~100% utilization reads as "APY too high"** and therefore attracts deposits.
  That is the intended direction (fresh supply is exactly what an exhausted market needs), so it is
  documented rather than special-cased.
- **The bot owns allocations between curator actions**: a replacement re-broadcasts the same calldata
  on fee bumps, and an act rests on the read it was decided on; curators changing queues or caps
  mid-flight should expect the bot to re-derive and follow on the next read.
- The kernel's ledger under `KERNEL_STATE_DIR` survives a restart; everything else is in memory.

## Prerequisites

- The EOA behind `REALLOCATOR_PRIVATE_KEY` must satisfy `onlyAllocatorRole` on every whitelisted
  vault — i.e. be in the **allocator set**, or be the vault's **curator** or **owner**. All three are
  accepted by the startup probe and the per-pass re-check. The bot only pays gas — reallocation moves
  vault funds, never the EOA's. A whitelisted vault the EOA cannot reallocate needs no extra RPC
  call, since its role is read with its snapshot, and the bot never acts on it (step 2 of
  [How it works](#how-it-works)). Its markets still add to the batched read, and a lens failure on
  it fails that read for every vault.
- An RPC endpoint per chain. Supported chains: mainnet (1), Base (8453) — extend `CHAIN_MAP` in
  [src/config.ts](./src/config.ts).

## Configuration

In-container env vars are unsuffixed. The `_<chainId>` suffix is an operator-side convention used by
docker-compose, and it covers every per-chain input: `RPC_URL_<id>`,
`RPC_URL_FALLBACK_<id>`, `VAULT_WHITELIST_<id>`, `MAX_FEE_GWEI_<id>`, `KERNEL_ENROLLMENT_<id>`,
`STRATEGY_<id>`, `DRY_RUN_<id>`,
`BETTERSTACK_HEARTBEAT_URL_<id>`, and the four tuning knobs `REALLOCATION_INTERVAL_MS_<id>`,
`MIN_APY_DELTA_BIPS_<id>`, `MIN_UTILIZATION_DELTA_BIPS_<id>`, `ALLOW_IDLE_REALLOCATION_<id>` — so chains can be tuned independently. `REALLOCATOR_PRIVATE_KEY` is shared, unsuffixed.

| Var                                                       | Required | Default     | Notes                                                                                                                                             |
| --------------------------------------------------------- | -------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAIN_ID`                                                | yes      | —           | 1 or 8453                                                                                                                                         |
| `RPC_URL`                                                 | yes      | —           | reads, simulation, sends                                                                                                                          |
| `RPC_URL_FALLBACK`                                        | no       | —           | failover endpoint                                                                                                                                 |
| `REALLOCATOR_PRIVATE_KEY`                                 | yes      | —           | allocator EOA                                                                                                                                     |
| `VAULT_WHITELIST`                                         | yes      | —           | comma-separated vault addresses; deduplicated, non-empty                                                                                          |
| `STRATEGY`                                                | no       | `apy-range` | or `equalize-utilizations`                                                                                                                        |
| `REALLOCATION_INTERVAL_MS`                                | no       | `600000`    | min wall-clock ms between passes; at most 604800000 (7 days)                                                                                      |
| `MIN_APY_DELTA_BIPS`                                      | no       | `25`        | strategy-config overrides win                                                                                                                     |
| `MIN_UTILIZATION_DELTA_BIPS`                              | no       | `250`       | strategy-config overrides win                                                                                                                     |
| `ALLOW_IDLE_REALLOCATION`                                 | no       | `true`      | `apy-range` only                                                                                                                                  |
| `DRY_RUN`                                                 | no       | `false`     | plan + simulate + log, never submit                                                                                                               |
| `LOG_LEVEL`                                               | no       | `info`      | debug/info/warn/error                                                                                                                             |
| `BETTERSTACK_SOURCE_TOKEN` / `BETTERSTACK_INGESTING_HOST` | no       | —           | both set = ship logs                                                                                                                              |
| `BETTERSTACK_HEARTBEAT_URL`                               | no       | —           | 60s heartbeat                                                                                                                                     |
| `CPU_PROFILE`                                             | no       | —           | `on` adds a 10 s CPU profile, logged as `process.profile`, every 15 min and on a 200 ms loop stall; `process.health` logs every minute regardless |

The bot also reads the kernel settings, all required but the last: `MAX_FEE_GWEI`,
`FINALITY_<CHAIN_ID>`, `KERNEL_ENROLLMENT`, `KERNEL_STATE_DIR`, `JOURNAL_RUN_CAP_BYTES`,
`BUILD_REVISION`, `BUILD_IMAGE_TAG` and `MAX_DEPLOYLESS_BATCH_SIZE`.
[Settings](../../framework/kernel/OPERATING.md#settings) describes each. The bot reads no
`MAX_SPEND_ETH` or `MAX_GAS_LIMIT`, so one transaction's spend bound is `MAX_FEE_GWEI` times
15,000,000 gas.

Per-vault / per-market APY ranges and min-delta thresholds are **checked-in curator policy** in
[src/strategy-config.ts](./src/strategy-config.ts) (market > vault > env-default precedence).
The tables ship empty; changing policy is a reviewed PR + redeploy.

## Running

```sh
bun run --cwd bots/vault-v1-reallocation build
CHAIN_ID=8453 RPC_URL=… REALLOCATOR_PRIVATE_KEY=0x… VAULT_WHITELIST=0x… MAX_FEE_GWEI=… \
  FINALITY_8453=safe KERNEL_STATE_DIR=./state KERNEL_ENROLLMENT=enrolling \
  JOURNAL_RUN_CAP_BYTES=1073741824 BUILD_REVISION=$(git rev-parse HEAD) BUILD_IMAGE_TAG=local \
  bun run --cwd bots/vault-v1-reallocation start
```

Or via compose (one service per chain, both defaulting to `DRY_RUN=true`, each with its own
volume for the kernel's ledger):

```sh
cd bots/vault-v1-reallocation && BUILD_REVISION=$(git rev-parse HEAD) docker compose up --build
```

Compose suffixes each chain's settings, so set `KERNEL_ENROLLMENT_<id>`, not `KERNEL_ENROLLMENT`:
`enrolling` for a chain's first start and `enrolled` for every start after it, as
[Enrollment](../../framework/kernel/OPERATING.md#enrollment) says. Mainnet's `finalized` block fits
inside its 128-block reorg window. A new head more than the window past the last one, as after a
long RPC outage, ends the run, and Compose restarts it into the current window with no operator step
([Finality and the reorg window](../../framework/kernel/OPERATING.md#finality-and-the-reorg-window)).

### Ramp-up (recommended)

Start any new deployment with `DRY_RUN=true`: the bot runs the full live read → strategy →
encode → simulate path and logs each would-be transaction as `reallocation.dry_run`, but never
submits. Review a few passes' plans, then flip `DRY_RUN=false`.

## Observability

Structured JSON-lines on stderr, one event per line, with `bot`/`chainId`
stamped on every line. Key events: `startup`, `allocator.missing_role`, `vault.inflight` (debug),
`market.non_adaptive_curve` (debug), `reallocation.found`, `reallocation.sim_revert`,
`reallocation.dry_run`, `reallocation.not_broadcast` (an act that ended without a send), `vault.error`,
per-read `tick.end` counters (`blockNumber`, `vaults`, `skipped_inflight`, `missing_role`,
`reallocations_found`, `sim_reverts`, `dry_runs`, `broadcast`, `errors`, and the kernel's
`oldestPendingMs`, `pendingAtCeiling` and `waitingMaxFeePerGasWei`, described in
[At the ceiling](../../framework/kernel/OPERATING.md#at-the-ceiling)), the
framework's `act.submitted` / `act.dropped` / `backoff.*` / `kernel.*` events, and the `tx.*` /
`signer.balance` events. Preparations and sends finish after the read that started them, so
`sim_reverts`, `dry_runs` and `broadcast` count what finished since the previous `tick.end`.
BetterStack shipping and heartbeat are opt-in via the env vars above.

Every `tx.*` and `act.*` line identifies its vault under `id`: the **vault address, checksummed**,
which also joins to this bot's own events keyed on `vault`.

## Testing

```sh
bunx vitest run --project vault-v1-reallocation
```

Pure unit tests cover both strategies, the IRM math, config loading, strategy-config resolution,
revert decoding, the startup vault checks, the lens's compile/decode surface, and the reallocation
decision. Scenario tests in `test/scenario/` run the whole
graph against a fake kernel chain. The fork suite needs `RPC_URL_8453`. Two live checks stand in for
a full fork run:

```sh
# Reads the lens against a real vault at a pinned block, then re-reads the same block through the
# fetchAccrualVault path it replaced and diffs every field.
RPC_URL=… CHAIN_ID=8453 VAULT=0x… \
  bun run --cwd bots/vault-v1-reallocation probe:lens
```

and `DRY_RUN` against a live RPC for the full read → strategy → simulate path.
