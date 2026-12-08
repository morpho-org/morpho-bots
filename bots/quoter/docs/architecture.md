# Quoter bot architecture

This document describes the package structure and implementation boundaries for contributors. For
installation, commands, configuration, deployment, strategy behavior, and operational safety, see
the [README](../README.md).

The implementation follows the repository's [coding conventions](../../../docs/CONVENTIONS.md).

## Architectural boundaries

The package uses a pragmatic hexagonal architecture:

- `src/domain/` is a flat set of pure, deterministic modules: bootstrap and ladder decisions and
  their configuration validation, maturity premiums, tick windows, and failure budgets. It may use
  SDK math but has no provider, signer, persistence, or CLI responsibilities.
- `src/graph.ts`, `src/run.ts`, `src/kernel.ts` and `src/report.ts` are the framework skeleton
  every bot shares: the one static graph, the run that hosts it, the kernel's options and signer
  policy, and the operator log over its events.
- `src/application/` owns setup readiness, invalidation, and each strategy's pure per-market
  decision under `application/engine/`, and the ports the readers implement live beside the reports
  they produce.
- `src/infrastructure/` implements those ports with viem, the Morpho API, the Midnight SDK, the
  kernel's ownership, and terminal output. `infrastructure/engine/` holds the graph's sources, acts,
  plans and polls, and the services the CLI calls. Every signer and pre-broadcast calldata check
  lives in `src/kernel.ts` and `infrastructure/kernel/`, over `@repo/kit`'s KMS and keystore accounts.
- `src/config/` loads YAML and environment sources, applies precedence, and narrows external values
  into the types consumed by the application.
- `src/bootstrap.ts` is the manual composition root. It selects live or read-only adapters and wires
  shared lifecycle dependencies.
- `src/infrastructure/cli/cli.ts` is the operator-facing adapter,
  `src/infrastructure/cli/quoter-bot-entrypoint.ts` maps application results to JSON Lines and
  process exit codes, and `src/index.ts` only installs signal handling and starts the application.

Dependencies point inward: infrastructure depends on application-owned interfaces and domain
types; application code does not depend on concrete provider or signer implementations.

## Application services and ports

### Setup readiness

`SetupCheckService` owns the read-only readiness workflow and the `SetupStateService` port.
`ViemSetupStateService` implements that port across current-state RPC, archive RPC, the Morpho API,
and the canonical contract catalog provided by the pinned Morpho SDK.

Independent provider reads are launched concurrently with `Promise.all`. Each read has its own
error boundary, so one rejected provider call becomes a failed report item without suppressing the
other observations. Book reads also run concurrently; book validation waits only for the latest
timestamp required for maturity comparison.

### Bootstrap and ladder on the engine

Both strategies run as one static dataflow graph (`src/graph.ts`) on
`@repo/engine`, with its kernel declared in the graph and the library folds of `@repo/controller`
around it. Their contracts are [`framework/engine/SPEC.md`](../../../framework/engine/SPEC.md),
[`framework/kernel/SPEC.md`](../../../framework/kernel/SPEC.md) and
[`framework/controller/SPEC.md`](../../../framework/controller/SPEC.md).

- **Sources** (`infrastructure/engine/quoter-sources.ts`) read the world once per poll: the maker's
  offer groups and every ladder market's book, then positions, cash and group consumption pinned to
  one block. Each market's reading derives from that read: a ladder market's lending guard, then
  its active quote and market state; a bootstrap market's position. References and setup readiness
  are read beside it, a bootstrap market's reference at its own cadence. When one of the bot's own
  acts is included or ends, the sources are asked to read again at once.
- **Decisions** (`application/engine/ladder-decision.ts`, `bootstrap-decision.ts`) are pure. Per
  market, they check in a fixed order and reuse the domain's generation and sizing; each
  returns the groups to keep live, the quote it desires, and at most one act.
- **Preparation** is a need: only while a market would publish, the complete book is read, a
  `book-crossed` crossing is rechecked, the unsigned tree is built and API-validated, and the
  prospective spread is asserted, all before a replacement cancels anything.
- **Acts** are a cancellation, or a replacement that cancels the market's live groups and then
  signs or ratifies and publishes the prepared tree, in one kernel plan. The kernel holds the
  publication after the cancellation lands until a decision read after it still desires the same
  quote.
- **The controller** sends one replacement or redemption at a time across both strategies, only from
  readings at or after the block of its own last book write, re-affirms only what fresh decisions
  keep, and withdraws a market whose decision failed or went stale. Its bookkeeping retries a failed
  act after the fastest market cadence, and the reporter applies the per-market failure budget of
  five charged poll intervals to the markets' reports, charging a market at most once per interval
  and charging a failed act until a later report resolves it, halting before that step sends
  anything.
- **Funding** (`application/engine/funding.ts`, `infrastructure/engine/funding-acts.ts`) runs only
  with the top-up or return mode. Beside every world read it reads the signer's loan-asset balance,
  decides at most one approval, supply or return from it, and sends that as its own act under the
  `funding` key, one at a time and outside the markets, so a failed one is decided again from the
  next read and is charged to no market's failure budget.

The acting layer's invariants are specified in
[`src/infrastructure/engine/SPEC.md`](../src/infrastructure/engine/SPEC.md).

A reference or decision failure halts the bot: the kernel withdraws every commitment it holds. A
market-read failure withdraws that market alone, except on a shared desk, where it also withdraws
the desk's shared buys and whatever its running operation publishes. Each decision carries its
market's report as data. The reporter projects poll decisions, including those for markets in
flight, into `cycle.completed` and the applicable guardrail and observation records. Acts report
separately when they end. A decision is never
`applied`: an act it wants is `queued` until the kernel settles it. An act its market superseded,
with a newer admitted act or a later quoting act that settled without failing, and that ends
abandoned or compensated, reports `observed` with `action: "superseded"` and is never counted: the
newer act's outcome is the market's. One whose compensation failed counts as failed.

### Explicit invalidation

`createOfferInvalidation` (`infrastructure/invalidation/offer-invalidation.ts`) implements the
CLI's `OfferInvalidationService`. It starts the quoter over no market, so its startup withdrawal
cancels the selected groups through the kernel. It uses a cancellation-specific preflight rather
than the normal offer-readiness gate, allowing an operator to remove unknown maker groups without
weakening the readiness rules used by writers.

## Composition and runtime modes

`createApplication()` loads configuration lazily for commands that need it and constructs only the
selected workflow. A writer's controller first withdraws what an earlier run left, then runs the
readiness assertion, and only then lets any decision act; a failure there stops the kernel.

The root `--readonly` option changes composition rather than adding conditionals to domain logic:

- signer material is neither loaded nor validated;
- the configured maker address is used for observations;
- the controller runs over a dry kernel that starts from the ledgers on disk and signs nothing;
- all normal state, rate, policy, and prospective-spread validation remains active;
- each requested act is reported as a logged `cycle.completed` record carrying its condition.

## State and transaction safety

The kernel's ledger and the run journal are the only state the bot keeps on disk; the ledger
records what it exposed and what it signed at each nonce. Ownership of groups is read from the
kernel's entries, with the quote behind each publication kept in process memory from the act that published it. A restart
withdraws every group an earlier run left before quoting again.

Every write is a kernel plan: each step's payload is read by the Midnight offers validator,
simulated, signed through the kit signer's per-operation policy (target, selector, gas,
calldata, fee, and spend limits), durably recorded, then broadcast. AWS mode uses a distinct KMS
signer authorized by the funded maker; the KMS key never becomes the offer maker.

## Error and output boundaries

Expected failures use named error classes declared in `src/errors.ts`. Infrastructure
errors are translated into stable application outcomes before reaching the CLI. Operator-visible
reports omit private keys, maker identity, endpoints, signatures, raw transactions, response bodies,
provider payloads, and untrusted nested error text.

`runQuoterBotEntrypoint()` is the final boundary. It serializes bigint values as decimal strings,
writes one JSON value per line, emits sanitized handled reports on standard error, and maps success
or failure to process exit code `0` or `1`.

## Contributor verification

Unit tests mirror `src/` under `test/`. The end-to-end suite starts an Anvil fork of Base at a pinned
historical block and requires `anvil` on `PATH` plus an archive-capable `RPC_URL_8453`.

Run package-focused checks with:

```sh
bunx vitest run --project quoter
bun run --cwd bots/quoter test:e2e
bun run --cwd bots/quoter typecheck
bun run --cwd bots/quoter jsdoc:check
```

`bun run --cwd bots/quoter bench:step-cost` runs the quoter on fake timers against a simulated
Base chain and Morpho API index, with the staging ladder, for `QUOTER_STEP_COST_HOURS` (default 4)
simulated hours. It fails when a per-step work unit grows as retirements accumulate or exceeds its
budget. `QUOTER_STEP_COST_PERIOD_MINUTES` (default 60) sets how often every market replaces;
`QUOTER_STEP_COST_BLOCK_MS`, `QUOTER_STEP_COST_SAFE_LAG_BLOCKS` (default 300) and
`QUOTER_STEP_COST_BOOK_OFFERS` (default 12 per side) shape the chain and the book; and
`QUOTER_STEP_COST_JSON` names a file for the full report. The budgets are measured at the default
shape, so a run that changes any of those four skips the budget tests. A run too short to fit two
replacements after its first 20 minutes, or a setting out of range, fails before it starts.

Before committing or when performing full validation, run the repository-level checks from the
repository root: `bun run lint`, `bun run format`, `bun run --filter '*' typecheck`, `bun run knip`
and `bun run test`.
