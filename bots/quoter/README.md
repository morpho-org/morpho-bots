# Quoter bot

The bot validates its chain and Midnight setup, bootstraps target lending positions, maintains
two-sided rate ladders, and provides explicit recovery commands. Start with read-only mode to inspect
every intended action before enabling signing.

## Architecture

The bot is one graph on the bot framework ([`@repo/engine`](../../framework/engine/SPEC.md)). Its `src/` root is the
framework skeleton: `graph.ts` declares the graph, `run.ts` starts it after withdrawing what an
earlier run left, `kernel.ts` builds the signer's kernel and policy, and `report.ts` writes the
market reports; `index.ts` and `bootstrap.ts` compose the CLI. Below the root the quoter keeps its
own layering:

- `domain/` — pure ladder and bootstrap decisions and their configuration validation.
- `application/` — per-market decisions and preparations, setup readiness, invalidation, monitoring.
- `infrastructure/` — viem, Morpho API and Midnight SDK adapters; the graph's sources, acts, plans
  and polls under `infrastructure/engine/`; the signer account in `src/kernel.ts`;
  the kernel's holdings under `infrastructure/kernel/`; the CLI.
- `config/` — YAML and environment sources, precedence, and narrowing.

See [docs/architecture.md](./docs/architecture.md) for the contributor-facing package design.

## Install from npm

The bot ships on npm as [`@morpho-org/quoter`](https://www.npmjs.com/package/@morpho-org/quoter):
one self-contained, dependency-free bundle installing the `morpho-quoter` command. It requires
Node.js 24.14.1 or newer.

```sh
npm install -g @morpho-org/quoter
```

```sh
# Read-only readiness checks against the configured maker address (no key required).
morpho-quoter --readonly setup-check

# Inspect every intended ladder action without signing or submitting anything.
morpho-quoter --readonly ladder --monitor --verbose

# Run setup checks, position bootstrap, and ladder monitoring together until SIGINT/SIGTERM.
morpho-quoter start --verbose
```

Configuration is identical in every distribution: the CLI discovers `quoter-bot.yaml` (then
`quoter-bot.yml`) in the working directory, takes an explicit file with `--config <path>`, and
reads the environment variables documented below — see [Configuration](#configuration). The
[Docker image](#deploy) `morphoorg/quoter` and the workspace invocation below run the same CLI, so
every `morpho-quoter <arguments>` example in this document can also be run as
`bun run --cwd bots/quoter start -- <arguments>` from a repository checkout. That form runs the CLI
in `bots/quoter`, not in your shell's directory: it discovers the configuration file there,
resolves relative paths such as `--config` and `--keystore` from there, and loads
`bots/quoter/.env` when that file exists.

## Run

```sh
bun run --cwd bots/quoter start -- setup-check

# Address-only setup inspection: MAKER_PRIVATE_KEY may be omitted.
bun run --cwd bots/quoter start -- --readonly setup-check

# Explicit signer sources (root options precede the command).
bun run --cwd bots/quoter start -- --private-key '<key>' setup-check
bun run --cwd bots/quoter start -- --keystore ./maker.json --interactive setup-check
bun run --cwd bots/quoter start -- --aws setup-check
```

For unattended keystore operation, provision `KEYSTORE_PASSWORD` separately through the deployment
secret manager or process environment, then run the keystore command without an inline value:

```sh
bun run --cwd bots/quoter start -- --keystore ./maker.json setup-check
```

`--private-key <key>` and `--password <password>` remain available for explicit automation, but they
place secrets in argv, where process listings and shell history may expose them. Prefer
`MAKER_PRIVATE_KEY` and `KEYSTORE_PASSWORD` respectively for unattended operation, or hidden
`--interactive` password input for attended keystore operation.

```sh
# Emit compact JSON Lines for automation instead of the default human-readable output.
bun run --cwd bots/quoter start -- --json setup-check

# Bootstrap every market until it is steady, then exit and leave the offers live.
bun run --cwd bots/quoter start -- bootstrap

# The same run, address-only: log each operation it would send, and submit none.
bun run --cwd bots/quoter start -- --readonly bootstrap

# Repeat bootstrap every minute; SIGINT/SIGTERM withdraws every owned offer.
bun run --cwd bots/quoter start -- bootstrap --monitor

# The same; any market report it prints also shows what that market observed.
bun run --cwd bots/quoter start -- bootstrap --monitor --verbose

# Exercise the complete monitor and cleanup lifecycle without signing or submitting.
bun run --cwd bots/quoter start -- --readonly bootstrap --monitor

# Validate and continuously render ladder decisions without loading a private key or submitting.
bun run --cwd bots/quoter start -- ladder --monitor --verbose --readonly

# Reconcile every ladder market until it is steady, then exit and leave the offers live.
bun run --cwd bots/quoter start -- ladder

# Continuously reconcile the live ladder and remove owned offers on SIGINT/SIGTERM.
bun run --cwd bots/quoter start -- ladder --monitor --verbose

# Run setup checks, bootstrap, and ladder monitoring together until SIGINT/SIGTERM.
bun run --cwd bots/quoter start -- start --verbose

# Exercise the same combined lifecycle without signing or submitting transactions.
bun run --cwd bots/quoter start -- --readonly start --verbose

# Cancel every active offer group for the configured maker.
bun run --cwd bots/quoter start -- invalidate

# Cancel one explicit offer group, even when it has not been indexed by the API.
bun run --cwd bots/quoter start -- invalidate 0x<64-hex-characters>

# Preview the active groups that maker-wide invalidation would cancel.
bun run --cwd bots/quoter start -- invalidate --readonly

# Once the maker's revocation of the AWS signer is final, return the signer's loan-asset balance to
# the maker, without quoting. See "Retiring the signer's key" first.
bun run --cwd bots/quoter start -- --aws return-inflows --revocation 0x<revocation-tx-hash>
```

A one-shot `bootstrap` or `ladder` runs until every market is steady, with nothing in flight, then
prints one final report per bootstrap market and per ladder desk (an ordinary ladder market, or one
`sharedLendBudget` desk) and exits without withdrawing anything: its offers stay live on the book.
SIGINT or SIGTERM after startup also exits without withdrawing. The next start on the same ledger
without `--readonly` withdraws them before it quotes (see [Signing kernel](#signing-kernel)). A `--readonly` start
logs the withdrawal it would send but not the groups it covers. `invalidate --readonly` with the
same `XDG_STATE_HOME` lists a broader inventory: every active group the API indexes for the maker,
plus the groups held in local ledgers for that maker and chain. A restart withdraws only what its
kernel holds. Other listed groups may belong to another signer or strategy. Confirm which are
leftovers from this bot, then cancel only those with `invalidate <group-id>` while the bot is
stopped. A halt or a failed act takes the kernel's
stop path instead, as a monitored run does at shutdown; the Stop, Outage and Fee spike entries under
[Signing kernel](#signing-kernel) say what that path withdraws and when it cannot. For a signal
during startup, see [Writer startup failure](#writer-startup-failure).

Success exits zero and writes human-readable output to standard output. Add the root `--json` flag
for compact JSON Lines suitable for automation. Bigints are serialized as decimal strings. Standard
output follows one of two contracts:

- `setup-check` and `--version` write exactly one result. `setup-check` sends its monitoring records
  to the configured sinks only, never to standard output.
- `bootstrap` and `ladder` (one-shot or `--monitor`), `start`, and `invalidate` write each record
  their run emits to standard output as it happens, then, on success, the final result last: a
  one-shot run's final reports as one array, a monitored run's stop report, or the invalidation
  report. A one-shot run that a signal interrupts after startup exits zero without a final result;
  for a signal during startup, see [Writer startup failure](#writer-startup-failure).

In JSON mode, parse standard output one line at a time rather than as one JSON document. Failures
always produce an explicit error on standard error and exit non-zero; with `--json`, that error is
one `quoter-bot.error` JSON record with optional structured details. The records that describe a
terminal failure go to the configured sinks only: `bot.failed`, and the readiness check records
when the failure carries a readiness report.

Any failed check throws `SetupFailedError` and identifies the failed check names. The check is
strictly read-only; remediation transaction descriptions are reported but never submitted. With
`--readonly`, signer-only checks are reported as `not-required`; maker balance, allowance
(without a callback), ratifier, callback, chain, market, reference, and active-offer observations
still run. Read-only keeps `KEY_STORAGE_METHOD` and drops all key material, so with `aws` it skips
the maker balance, as AWS write mode does.

A running writer repeats the same read-only observation every minute and halts on a failed report.
A report containing only explicitly transient provider failures is retried up to two times within
the cycle; one that survives those retries is retried on the next interval for up to ten
consecutive cycles before halting, because halting cancels every live offer and a provider outage
must not cost the book. To watch readiness without a key, run `--readonly start`.

Read-only writer commands never sign or submit an operation. Each act they would have sent is
reported as a `cycle.completed` record with `status: "logged"`, its action and reason, and the
`condition` it would have signed.
The `--readonly bootstrap` command runs until every market is steady, as a live one does. It derives
each offer's exact tick, compares the prospective offer with the complete current maker book, and
applies the SDK's live Mempool-policy validation without signing or broadcasting.
The corresponding final cycle outcome uses `status: "logged"` rather than `"applied"`.

`bootstrap --monitor` requires at least one explicit `bootstrap` / `BOOTSTRAP_MARKETS` entry. Each
market independently selects `targetRate.strategy: variable_rate_avg` (the existing Morpho Blue
variable-rate average) or `hardcoded` with `hardcodedRateBps`; `premiumBps` — plus the optional
`maturityPremium` term derived from the market's live time to maturity — is then added to derive the
published offer rate. It serially runs a cycle every minute and streams each result. `SIGINT` or
`SIGTERM` stops the kernel, which withdraws every offer it holds; see
[Signing kernel](#signing-kernel). The final record says how the run stopped, in its `status` and
`reason`. Read-only monitoring logs the cleanup request and never loads a private key. In live mode,
the kernel signs an Ecrecover bootstrap tree and publishes it in one transaction. For Setter bootstrap
it confirms any replacement cancellations, submits and confirms `setIsRootRatified`, revalidates the
exact final proof payload with the Mempool API, then publishes it in a second transaction. A
post-approval validation failure does not publish, and the kernel withdraws the ratified group.

Add `--verbose` to either one-shot or monitored bootstrap mode to add what each market observed to
its printed report: its credit and credit target, reference and premium-adjusted target rate, and
sizing diagnostics. Monitoring records are emitted with or without it. A report never carries the
maker identity, private key, RPC/API URLs, signatures, raw transactions, provider payloads, or
untrusted error text.

`ladder` requires at least one `ladder` / `LADDER_MARKETS` entry. It runs readiness first, derives
fresh wallet, allowance, credit, position, active-group, and strategy-wide exposure capacities, and
then builds one deterministic quote set from that market's independently selected target-rate
strategy. Lower-rate rungs are
reduce-only borrow-side sells; higher-rate rungs are lend-side buys. The complete mixed-side tree is
Mempool-validated unsigned before the kernel signs it. Ecrecover trees are deliberately not
revalidated, so the replayable signature never leaves the process before publication; Setter trees
are revalidated after their approval confirms. Ecrecover trees are signed and published in one
transaction; Setter trees first submit and confirm `setIsRootRatified`, then publish the proof-only
payload in a second transaction. Replacement
verifies the resulting whole maker book has positive spread,
confirms cancellation receipts for old owned groups, and only then broadcasts the replacement.
`ladder --readonly` performs the same readiness, state, rate, and decision reads, reconstructs any
active owned quote set, builds the exact prospective tree, applies unsigned Mempool policy and
whole-book spread validation, and only then emits the requested reconciliation without signing or
writing.

`ladder --monitor` reads its markets at the shortest `loopIntervalSeconds` configured across them,
capped at 60 seconds. `SIGINT` or `SIGTERM` stops the kernel, which withdraws every offer it holds.
A halt, a failed decision graph, or one market failing in five consecutive charged poll intervals
stops the run the same way, prints the halted run report, and exits with code `1`. A market is
charged at most once per poll interval, and a market omitted from every report in an interval is not
charged for it. Read-only monitoring emits the cleanup request without signing or submitting.

`ladder --verbose` adds what each market observed to its printed report: its reference and target
rate, capacities, active quote, group consumption, generation diagnostics, and book crossing. A
`sharedLendBudget` desk's report shows each member's observations with or without it.

`start` requires at least one configured ladder market; bootstrap markets are optional, so a
loan-as-collateral ladder can run alone. It refuses a configuration with no ladder market. It runs
the readiness gate, then quotes every bootstrap and ladder market under one controller, one act at a
time, while setup readiness is monitored. A markets poll emits `cycle.completed` for each decision
it reports, including those for markets in flight. Acts report their outcomes separately when they
end. For the failure budget, the poll skips markets in flight and deferred decisions; for the rest
it counts the last act outcome if one is waiting, otherwise the decision. A market not in flight
that awaits preparation reports once preparation decides; a market in flight may still report
`preparing`. A preparation still running
one poll interval after it starts is reported as a failed `prepare` stage with
`errorName: "TimeoutError"` and counts toward the market failure budget. A desk, or a bootstrap
market, whose
replacement or redemption waits on another's book write withdraws its live offers at once, with
`action: "publication-withdrawn"` and `reason: "book-busy"`, and publishes fresh ones once the book
is free. While that withdrawal runs, its phase reads `in_flight` with detail `book_busy`. One with
nothing live, or with a plan of its own running, only waits. Waiting on the book never counts toward
the failure budget: a settled book-busy withdrawal neither charges nor clears it, while one that
does not settle counts as any failed act. A market still waiting one poll interval after the book
was first held from it is reported once as `book.held`, with the last plan that executed while
holding the book, which may have ended since, and the time since the first hold. The trade-off: a
waiting market shows no offers until its turn, rather than stale offers at terms it no longer wants.
A market redeems again after a redemption, settled or not, only once it rests on the newest read
requested since, or sends the act such a read decided, so neither credit repaid between reads nor a
redemption that keeps failing can hold off its quote. One that does not settle also waits for the
next poll.
A normal SIGINT or SIGTERM returns
`status: "stopped"`; a halt, a failed decision graph, or a kernel that could not withdraw everything
returns `status: "halted"` with the controller's halt reason and, when a counted market failed, each
market's last counted report, and exits with code `1`.

`invalidate` is an explicit recovery command and does not run the normal offer-readiness gate. Run live
cancellations only while the bot is stopped: two processes on one ledger are not detected. With no group argument it cancels every active group the API lists for the
maker, whether or not `V0_OFFER_GROUP_IDS` names it, and every group the ledger holds, through the
kernel, in as few transactions as fit the `MAX_CANCELLATION_GAS` and `MAX_BATCH_CANCELLATION_*`
limits, one after another, and waits until each cancellation is final. Run it with the same
`XDG_STATE_HOME` (the same state volume) as the run whose offers it should cancel. With another
one, a group the API has not indexed yet is in neither list, so a successful result with
`matchedGroups: 0` means only that neither source lists an active group, and a one-shot run's newest
offers can stay live. Rerun it against the original state volume, or with that volume's ledger
restored. A live cancellation that selects a group starts the kernel, including a targeted retry.
An enrolled start without its ledger refuses (`ledger missing for enrolled account`). Neither
`--readonly` nor a zero-group result starts the kernel or proves its ledger is present. A
ledger that is present but does not hold the group is no obstacle: `invalidate <group-id>` cancels
it as cancel-only (below). It reports each group with the hash of the transaction that cancelled
it; if a later transaction fails, the groups earlier ones cancelled are still reported, and the rest
fail with that error. A held group the current
configuration no longer allows is left to the kernel, which withdraws it by itself; it is reported
with the kernel's transaction hash while the kernel still records it, and its `transaction.lifecycle`
and `kernel.commitment` records name that cancellation. A group the ledger does
not hold is cancelled as cancel-only: the validator binds it to the same target, selector, amount
and maker, and it retires nothing in the ledger. Because one Midnight group can cap several offers,
one cancellation invalidates every offer in that group. With an optional 0x-prefixed bytes32
argument, `invalidate <group-id>` cancels only that group, through the kernel, even when the API has
not indexed it and the ledger does not hold it. The argument limits what the command cancels and
waits for, not what its kernel withdraws: the kernel starts under the current configuration and
may also start withdrawing any ledger entry those settings refuse, such as the sells a new funding
mode refuses or an entry recorded under another callback or market. The command can exit before
those withdrawals go out; the next start withdraws them. Before a live cancellation it still
verifies the connected chain, deployed configured Midnight contract, signer authorization, and the
signer gas reserve. Every cancellation is exactly
`setConsumed(groupId, MAX_OFFER_CAP, MAKER_ADDRESS)`, alone or as the ordered inner calls of one
zero-value native Midnight `multicall(bytes[])`; Midnight executes the inner calls with
`delegatecall`, so the authorized signer remains `msg.sender` while every `onBehalf` value remains
the maker. The kernel's Midnight validator refuses any other target, selector, amount, or on-behalf
account. `invalidate --readonly` performs the cancellation preflight and, for maker-wide scope, lists
the active groups from the ledger and the API, but never loads a private key or submits
transactions. Bootstrap and ladder replacement send two or more groups in one multicall and a lone
group as one `setConsumed` call, so `MAX_BATCH_CANCELLATION_GAS` and
`MAX_BATCH_CANCELLATION_DATA_BYTES` also cap every multi-group recenter.

`return-inflows` is the last step in [retiring the signer's key](#retiring-the-signers-key). Once
the maker's revocation of the key is final, no offer the key signed can fill, since the Ecrecover
ratifier checks that authorization at every take, and Midnight pays the key nothing. The command
then transfers the signer's whole loan-asset balance to the maker, quoting nothing. It needs an AWS
KMS delegate, since a local signer is the maker, `FINALITY=finalized`, since a key can be retired
only on a finalized proof, and `RETURN_INFLOWS_MINIMUM_ASSETS`. It always runs in return mode, but
config load still refuses `callback.minimumSupplyAssets` beside `returnInflows: true`. It needs
neither a `callback` section nor a Midnight allowance, runs no readiness check, and refuses
`--readonly`, which has no signer.

`--revocation` takes the hash of the transaction in which the maker revoked the key on that
chain. Before it starts the signer's kernel, the command refuses with `revocation-unproven` unless
that transaction is canonical at or before a finalized block and Midnight's `SetIsAuthorized` event
in it revokes this signer on behalf of the configured maker. Only the maker or its delegate can do
that, so the balance goes to the maker that retired the key, not to whatever `MAKER_ADDRESS` names.
It also refuses while the maker authorizes the signer at that finalized block or at the head, as
after authorizing it again. A failed read refuses the same way, with an `errorName`; run the command
again. It refuses with `loan-asset-mismatch` unless `LOAN_ASSET_ADDRESS` is the loan token of every
Market in `MARKET_IDS`, read onchain, and of the callback's Blue Market, so the sweep moves the
token the signer was paid. It refuses with `ledger-open` while the signer's ledger holds an offer
unexpired at that block, which the kernel would have to cancel and a revoked key can't. The kernel then signs only a `transfer` of the whole balance to the maker, one at a time,
each simulated first, and only at or above the minimum. The run stops clean once a read at a
finalized block, taken after every signer transaction is final and pinned by the hash the kernel
holds for it, shows the balance below the minimum. Its report lists the `transfers` the kernel saw
included and `signerBalance`: the read's assets, finalized block and that block's `timestamp`. A
refusal or failure exits with code `1` and a `status: "failed"` report naming its `reason`; five
failed funding reads, or five failed funding transactions, in a row fail it with `funding-failed`.
A transfer sent after the final read fails it with `return-incomplete` and no `errorName`, since
that read no longer proves the balance. Offers in the ledger that already expired can send the
kernel into a recovery at startup that fails the run and retires them. Run it again after either.

For a maker with at least 101 USDC of both available balance and accrued credit, this
one-rung-per-side preset caps each side at 150 USDC. USDC uses six decimals, so `150000000` is 150
USDC and `101000000` is a 101 USDC offer floor. Duplicate the exact market ID
already present in `MARKET_IDS`. This legacy preset intentionally omits `targetRate`, so it uses the
backward-compatible `variable_rate_avg` default:

```dotenv
LADDER_MARKETS=[{"marketId":"0x05959752fdeff325962b9d263edb421efc6e2186a49360dba6c32e86ebf6c84c","quotePremiumBps":"0","spreadBps":"200","stepBps":"100","rungCount":"1","sizeSkewBps":"0","lowerRateBudgetAssets":"150000000","higherRateBudgetAssets":"150000000","targetMarketExposureAssets":"300000000","maximumTotalExposureAssets":"300000000","minimumOfferAssets":"101000000","groupMode":"shared-rung","loopIntervalSeconds":"60","movementToleranceBps":"10","minimumRateBps":"200","maximumRateBps":"800"}]
```

Run the exact read-only monitor command first to inspect whether current cash/credit capacity
produces a lower side, a higher side, or both:

```sh
bun run --cwd bots/quoter start -- ladder --monitor --verbose --readonly
```

Version output remains available:

```sh
bun run --cwd bots/quoter start -- --version
```

## Signing kernel

The [kernel operating guide](../../framework/kernel/OPERATING.md) covers the other transaction
bots. For the quoter's settings, ledger and outstanding offers, use this section instead.

Every signature, ratification, publication, and cancellation goes through one kernel per signer
([`@repo/kernel`](../../framework/kernel/SPEC.md)). It reads each action with the Midnight offers
validator, admits it against caps derived from configuration, records what it exposes in its ledger
before the act, and withdraws whatever a workflow stops affirming. Nothing in the bot signs or
broadcasts outside it.

- **Ledger.** `$XDG_STATE_HOME/morpho-quoter-bot/kernel-<chain>-<signer>.json`, written and fsynced
  before every irreversible act. Run one replica per ledger volume: two processes on one ledger are
  not detected.
- **Journal.** `$XDG_STATE_HOME/morpho-quoter-bot/journal`, one file per run. How Morpho retrieves
  one from its own deployment is in `deploy/README.md`, which is not published.
- **Enrollment.** Set `KERNEL_ENROLLMENT=enrolling` for the first start of a fresh signer, then
  `enrolled` for every later start. An enrolled start that finds no ledger (a lost volume) refuses
  to start, as does an enrolling start that finds one.
- **Finality.** `FINALITY` (`safe` by default, `finalized`, or a block depth) decides when a
  withdrawal is done. A replaced book stays reserved until its cancellation is final.
- **Caps.** Buys may commit at most twice the configured required allowance of the loan asset (one
  book, plus one being replaced), and unresolved transactions at most sixteen times
  `MAX_TRANSACTION_SPEND_WEI` of fees. Every signed offer must accept a continuous fee no higher than
  `MAX_CONTINUOUS_FEE_CAP`, which defaults to the protocol maximum: offers sign the market's own
  continuous fee, which Midnight never sets above it.
- **Stop.** Shutdown, a halt, and a failed startup stop the kernel, which withdraws every offer it
  holds and waits until each withdrawal is final. A one-shot `bootstrap` or `ladder` that ends
  steady, or on a signal after startup, exits without that stop, so its offers stay live; see
  [Run](#run). A workflow that wedges stops affirming its offers, and the kernel withdraws them once
  three monitor intervals and receipt timeouts pass unaffirmed.
- **Restart.** A writer withdraws the offers its kernel adopted from the ledger before quoting,
  because it holds no quote for them, then publishes afresh. The kernel withdraws by itself an offer
  the current configuration no longer allows, such as one signed above a lowered
  `MAX_CONTINUOUS_FEE_CAP`, and lands a cancellation the earlier run left in flight. Quoting waits
  until those execute too, and the start fails if the kernel cannot complete one, or one has not
  executed within `TRANSACTION_RECEIPT_TIMEOUT_MS`.
- **Outage.** An RPC outage longer than the reorg window (10 minutes on Base, about 25 minutes on
  mainnet) ends the run without withdrawing anything: `kernel.stopped` ships at error with
  `outcome: unsafe`, the bot exits 1, and Kubernetes restarts it. An offer that is still fillable
  stays exposed until a withdrawal lands, which the next start attempts before it quotes.
- **Foreign transactions.** A pending or mined signer transaction the ledger never recorded refuses
  the start: the kernel acts on nothing, the book included, until an operator resolves it.
- **Fee spike.** If a withdrawal can't land for 15 minutes because the base fee stays above the fee
  ceiling, or the chain stops producing blocks, the bot raises `kernel.alarm` with
  `a commitment stayed owed its withdrawal past the recovery bound` and stops quoting while it keeps
  withdrawing. It exits cleanly only once every withdrawal is final and no transaction is still
  outstanding. Otherwise it exits 15 minutes later with `kernel.stopped` `outcome: unsafe`,
  `reason: recovery bound exceeded`, which alone doesn't mean an offer is still fillable.
  Kubernetes restarts it either way. The fee ceiling is the lower of `MAX_FEE_GWEI` and the per-gas
  fee `MAX_TRANSACTION_SPEND_WEI` pays for a nonce fill, and each bid also stays within
  `MAX_TRANSACTION_SPEND_WEI`. To clear a lasting spike, raise whichever of the two limits the bid,
  within your approved spend, and restart ([fee ceiling](../../framework/kernel/SPEC.md), kernel SPEC §6).

## Deploy

The package owns its production [Dockerfile](./Dockerfile), local
[docker-compose.yml](./docker-compose.yml), and Kubernetes [Helm chart](./helm/quoter-bot). The
Docker build context is the repository root so Bun can resolve every workspace dependency; a build
stage compiles the workspace, and the runtime stage ships only this bot's self-contained bundle —
no other bot's code, workspace source, or package manager. The image runs the combined setup,
bootstrap, and ladder monitor directly as the unprivileged `node` user.

Infrastructure operators own scheduling, secrets, and persistent state. Run one instance per chain,
provide the required values from [`.env.example`](./.env.example) or a YAML configuration, and mount
durable storage at `XDG_STATE_HOME`. The local Compose service demonstrates the environment-based
configuration and a persistent `/state` volume. Kubernetes operators can use the package-owned Helm
chart — see [Kubernetes (Helm)](#kubernetes-helm).

A production release (a merged PR whose description says `Releases quoter`, approved after that
line was added) creates a tag without deploying the bot, then publishes the image to Docker Hub as
`morphoorg/quoter`, tagged with the release commit hash and `latest`. The push runs in the public
`morpho-org/morpho-bots` repository from the `quoter-*` tag the release mirror creates there.
The **Publish quoter-bot Docker Hub** workflow publishes only a tag whose commit is on
first-parent `main` and carries the mirror's `Source-Ref:` trailer, and authenticates through the
Docker organization's OIDC connection scoped by the `quoter-bot-dockerhub` GitHub Environment
(secret `DOCKERHUB_OIDC_CONNECTIONID`, vars `DOCKER_USERNAME` and `DOCKER_REPOSITORY`), so CI
stores no static Docker Hub credential.

Before each build, the workflow checks Docker's registry API, reuses an existing immutable
commit-SHA tag on reruns, and fails closed on unexpected registry errors. `latest` only moves
forward: when a
`quoter-*` release tag descends from the built commit, a rerun backfills that commit's image
tag without touching `latest`.

### npm publishing

A production release also publishes the CLI to npm as
[`@morpho-org/quoter`](https://www.npmjs.com/package/@morpho-org/quoter) when
[`package.json`](./package.json)`#version` was bumped. When the release mirror pushes the
`quoter-*` tag to the public `morpho-org/morpho-bots` repository, the **Publish quoter-bot npm**
workflow there — standalone because npm trusted publishing validates the top-level workflow
filename — verifies that the tagged commit is a mirror release snapshot on first-parent `main`,
stages the package with
`bun run --cwd bots/quoter npm:pack`, smoke-tests that the staged CLI reports the
staged manifest version, and publishes through npm trusted publishing (OIDC), so CI stores no npm
token. Every publish carries a provenance attestation naming the release commit: a tag push's
event commit is that commit, and a recovery dispatch must select the release tag as the workflow
ref — a run whose event commit differs is refused rather than published unattested.

The staged package (`dist/npm/`) contains exactly the self-contained bundle renamed to
`morpho-quoter.js`, a generated dependency-free manifest, the repository LICENSE, and
[`docs/npm-README.md`](./docs/npm-README.md); the private workspace manifest never reaches the
registry. Published versions are immutable: a release whose version already exists on the registry
completes as a no-op, so bumping `version` in the release PR is what opts a release into an npm
publish. Dist-tags only move forward: a rerun whose commit has a newer descendant release tag
publishes under `backfill` (stable or prerelease), a remaining prerelease takes the `next`
dist-tag only when it semver-advances the registry's current `next`, and a stable version must be
semver-greater than the registry's current `latest` to take that tag; non-advancing versions
publish under `backfill`.

One-time setup: npm cannot create a brand-new package through trusted publishing, so a maintainer
bootstraps the first publish manually
(`bun run --cwd bots/quoter npm:pack && npm publish bots/quoter/dist/npm` from
the repository root), then configures the package's trusted publisher on npmjs.com (repository
`morpho-org/morpho-bots`, workflow `publish-quoter-bot-npm.yml`, environment `quoter-bot-npm`) and
creates the `quoter-bot-npm` GitHub Environment there with its deployment policy scoped to
`quoter-*` tags.

### Kubernetes (Helm)

The [`helm/quoter-bot`](./helm/quoter-bot) chart is the recommended way to self-host the bot on
Kubernetes from the public `morphoorg/quoter:latest` image. The chart is consumed directly from
this repository checkout — it is not published to any Helm registry yet — so install it from the
local path. One values file fully configures a deployment: classic workload parameters (image,
CPU/memory resources, persistence, scheduling) sit next to a `config` mapping holding the bot's
complete native YAML configuration — the same schema as
[`quoter-bot.example.yaml`](./quoter-bot.example.yaml) — which the chart renders into a Secret and
passes to the bot with `--config`. Because environment values override YAML values, the chart's
`env`/`envFrom` parameters keep the maker signing secret and the environment-only Better Stack
variables out of that block.

From the repository root:

```sh
helm lint bots/quoter/helm/quoter-bot

helm install quoter-bot bots/quoter/helm/quoter-bot \
  --namespace quoter-bot --create-namespace --values my-values.yaml

helm upgrade quoter-bot bots/quoter/helm/quoter-bot \
  --namespace quoter-bot --values my-values.yaml
```

The chart runs a one-replica StatefulSet because the bot is a singleton writer — a replacement
pod is never created until the old one has fully terminated, across rollouts, manual deletion,
and eviction alike. It mounts a persistent volume at `/state` for the kernel ledger (kept on
uninstall by default), runs the bundle directly as the image's unprivileged
`node` user, and sizes the termination grace period
(1020 seconds by default, automatically floored for a chart-managed configuration to one
receipt timeout per serialized shutdown wait — three per bootstrap market, two per ladder
market, one per ladder group, and two cleanup batches — plus a drain buffer) so shutdown
cleanup can invalidate owned groups and wait for receipts. An upgrade that
changes `config` rolls the pod automatically. See the
[chart README](./helm/quoter-bot/README.md) for the full parameter reference, a complete values
example, and secret-handling options.

## Configuration

### Configuration sources and precedence

Configuration can come from environment variables, a YAML file, or both. YAML files and the
`BOOTSTRAP_MARKETS` and `LADDER_MARKETS` values are each limited to 1 MiB before parsing.

1. `--config <path>` selects that exact `.yaml` or `.yml` file. Other path extensions and a missing,
   unreadable, empty, oversized, malformed, symlinked, or non-regular explicitly named file fail
   startup. Default-discovered symlinks are rejected as unreadable too.
2. Without `--config`, the CLI searches the process working directory from which `morpho-quoter`
   was invoked. It checks `quoter-bot.yaml` first, then `quoter-bot.yml`. If both exist, `.yaml`
   wins.
3. If neither default file exists, environment-only startup remains supported.
4. Every supplied environment variable overrides the corresponding YAML value. CLI signer flags
   override environment and YAML signer selection. A higher-precedence signer selection discards
   competing lower-precedence signer fields while retaining same-method companion fields. Within one
   effective layer, configuring more than one source is an error.

Scalar fields override independently. `MARKET_IDS` and `V0_OFFER_GROUP_IDS` each replace their
complete YAML list. `BOOTSTRAP_MARKETS` and `LADDER_MARKETS` replace the complete YAML `bootstrap` and
`ladder` respectively; neither is ever partially or positionally merged. YAML syntax and
source-safety checks run before overlay,
then only the effective merged configuration is semantically validated, so replaced invalid values do
not block startup while parser hazards in replaced sections still do.

Use [`quoter-bot.example.yaml`](./quoter-bot.example.yaml) as the complete YAML template and
[`.env.example`](./.env.example) as the environment template. Default discovery never selects the
example filename.

```sh
# Explicit file; this form resolves a relative path from bots/quoter.
bun run --cwd bots/quoter start -- --config ./quoter-bot.yml setup-check

# Default discovery in bots/quoter.
bun run --cwd bots/quoter start -- setup-check

# Address-only mode works with either configuration source.
bun run --cwd bots/quoter start -- --readonly setup-check
```

Two unit conventions apply everywhere: amounts are **raw loan-token units** (for six-decimal USDC,
`101000000` is 101 USDC) and rates are **integer basis points** (`100` = one percentage point).

### Environment variables

Every operator setting the bot reads from the environment is listed below, apart from the standard
AWS SDK credential variables and the other standard `OTEL_EXPORTER_OTLP_*` exporter settings, which
those SDKs read themselves. “Raw assets” means the loan token's smallest unit; for six-decimal USDC,
`101000000` is 101 USDC. No value is inferred from another variable.

| Environment variable                | YAML key                              | Requirement and behavior                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CHAIN_ID`                          | `chain.id`                            | Required. Must be `1` (Ethereum mainnet) or `8453` (Base); all protocol, token, market, and transaction operations run on the selected chain.                                                                                                                                                                                                                                                                                                          |
| `RPC_URL`                           | `chain.rpcUrl`                        | Required unless [`RPC_PROVIDERS`](../../packages/kit/RPC-SOURCES.md) selects named sources. Current-state JSON-RPC endpoint for blocks, balances, allowances, positions, contract reads, simulation, transaction submission, and receipts.                                                                                                                                                                                                             |
| `REFERENCE_RPC_URL`                 | `chain.archiveRpcUrl`                 | Required when an active `variable_rate_avg` target has no [`REFERENCE_RPC_PROVIDERS`](../../packages/kit/RPC-SOURCES.md#named-provider-mode). Archive-capable JSON-RPC endpoint used to read the reference Morpho Blue Market at historical blocks. It must retain state for at least `REFERENCE_LOOKBACK_SECONDS`.                                                                                                                                    |
| `MAKER_ADDRESS`                     | `identity.makerAddress`               | Required. Funded principal retained as every offer maker and Midnight `onBehalf` value. It must match a local or keystore signer and differ from an AWS signer.                                                                                                                                                                                                                                                                                        |
| `KEY_STORAGE_METHOD`                | `identity.keyStorageMethod`           | Optional only for backward-compatible `MAKER_PRIVATE_KEY` use; otherwise `private-key`, `keystore`, or `aws`. Exactly one effective source is required in write mode. Read-only mode keeps this method and drops every other signer setting.                                                                                                                                                                                                           |
| `MAKER_PRIVATE_KEY`                 | `identity.makerPrivateKey`            | Local private-key source. Must be a 0x-prefixed 32-byte secp256k1 key. `--private-key` overrides config. Never include it in committed configuration or logs.                                                                                                                                                                                                                                                                                          |
| `KEYSTORE_PATH`                     | `identity.keystorePath`               | Encrypted Web3 Secret Storage file used by the `keystore` method. CLI equivalent: `--keystore <path>`.                                                                                                                                                                                                                                                                                                                                                 |
| `KEYSTORE_PASSWORD`                 | `identity.keystorePassword`           | Keystore password. Exactly one direct or interactive mode is required; see the argv exposure warning above. Never logged or included in diagnostics.                                                                                                                                                                                                                                                                                                   |
| `KEYSTORE_INTERACTIVE`              | `identity.keystoreInteractive`        | `true` prompts without echoing for the keystore password; CLI equivalent: `--interactive`. Not suitable for unattended deployment.                                                                                                                                                                                                                                                                                                                     |
| `AWS_KMS_KEY_ID`                    | `identity.awsKmsKeyId`                | KMS key ID/ARN/alias for a distinct asymmetric `ECC_SECG_P256K1` signer. The bot calls KMS directly. `--aws` selects this backend.                                                                                                                                                                                                                                                                                                                     |
| `AWS_REGION`                        | `identity.awsRegion`                  | AWS region containing the KMS key. AWS credentials use the standard AWS SDK credential chain.                                                                                                                                                                                                                                                                                                                                                          |
| `MIDNIGHT_ADDRESS`                  | `contracts.midnightAddress`           | Required. Expected deployed Midnight singleton. Setup verifies its bytecode before a writer starts.                                                                                                                                                                                                                                                                                                                                                    |
| `LOAN_ASSET_ADDRESS`                | `contracts.loanAssetAddress`          | Required. Loan token used by every configured Midnight Market. Balances, allowances, budgets, offer sizes, and exposure values use this token's raw units.                                                                                                                                                                                                                                                                                             |
| `RATIFIER_ADDRESS`                  | `contracts.ratifierAddress`           | Required. Canonical SDK ratifier authorized by the maker. AWS mode requires Ecrecover; local and keystore modes may use Ecrecover or Setter.                                                                                                                                                                                                                                                                                                           |
| `MORPHO_API_BASE_URL`               | `apis.morphoBaseUrl`                  | Required. Morpho API origin used for Midnight books, market metadata, prospective-offer validation, and cursor-paginated maker offer groups. No API-key header is supported.                                                                                                                                                                                                                                                                           |
| `ROUTER_API_BASE_URL`               | `apis.routerBaseUrl`                  | Deprecated compatibility key. Accepted and ignored; ratifier identity comes from the pinned Morpho SDK catalog.                                                                                                                                                                                                                                                                                                                                        |
| `MARKET_IDS`                        | `markets.allowlist`                   | Required comma-separated list of unique 0x-prefixed bytes32 Midnight Market IDs. Every bootstrap or ladder `marketId` must appear here.                                                                                                                                                                                                                                                                                                                |
| `REFERENCE_MARKET_ID`               | `markets.referenceMarketId`           | Required when the selected command has an active `variable_rate_avg` target. Must be a 0x-prefixed bytes32 Morpho Blue Market ID.                                                                                                                                                                                                                                                                                                                      |
| `REFERENCE_LOOKBACK_SECONDS`        | `markets.referenceLookbackSeconds`    | Optional window, in seconds, that the `variable_rate_avg` target averages the reference market over; defaults to `259200` (three days) and accepts `3600` through `2592000`. Widening it trades responsiveness for immunity to transient spikes that can walk the ladder into the resting book. The archive endpoint must retain state for the whole window.                                                                                           |
| `V0_OFFER_GROUP_IDS`                | `markets.v0OfferGroupIds`             | Optional comma-separated list of unique, explicitly strategy-owned bytes32 offer-group IDs; defaults to empty. Use it to adopt known pre-existing groups safely.                                                                                                                                                                                                                                                                                       |
| `NATIVE_RESERVE_WEI`                | `setup.nativeReserveWei`              | Required unsigned integer in read-only mode, and positive in private-key or keystore write mode. Minimum maker native-token balance, in wei, required by readiness for transaction fees. Not required in AWS write mode, or in read-only mode when `KEY_STORAGE_METHOD` is `aws`, because the maker sends no transactions.                                                                                                                             |
| `SIGNER_NATIVE_RESERVE_WEI`         | `setup.signerNativeReserveWei`        | Required positive integer in AWS write mode. Minimum signer native-token balance in wei.                                                                                                                                                                                                                                                                                                                                                               |
| `MAX_FEE_GWEI`                      | `setup.maxFeeGwei`                    | Required positive decimal gwei in write mode. Maximum EIP-1559 fee per gas. Keep it well above twice the chain's base fee: once it clamps a first send, the first bump drops. Startup refuses a cap that leaves no room for a bid under `MAX_TRANSACTION_SPEND_WEI`, such as 1 wei.                                                                                                                                                                    |
| `MAX_TRANSACTION_SPEND_WEI`         | `setup.maxTransactionSpendWei`        | Required positive integer in write mode. Maximum `gas × maxFeePerGas` for one transaction.                                                                                                                                                                                                                                                                                                                                                             |
| `MAX_PUBLICATION_GAS`               | `setup.maxPublicationGas`             | Required positive integer in write mode. Publication gas ceiling.                                                                                                                                                                                                                                                                                                                                                                                      |
| `MAX_PUBLICATION_DATA_BYTES`        | `setup.maxPublicationDataBytes`       | Required positive integer in write mode. Publication calldata ceiling.                                                                                                                                                                                                                                                                                                                                                                                 |
| `MAX_CANCELLATION_GAS`              | `setup.maxCancellationGas`            | Required positive integer in write mode. Single-cancellation gas ceiling.                                                                                                                                                                                                                                                                                                                                                                              |
| `MAX_BATCH_CANCELLATION_GAS`        | `setup.maxBatchCancellationGas`       | Required positive integer in write mode. Batch-cancellation gas ceiling.                                                                                                                                                                                                                                                                                                                                                                               |
| `MAX_BATCH_CANCELLATION_DATA_BYTES` | `setup.maxBatchCancellationDataBytes` | Required positive integer in write mode. Batch-cancellation calldata ceiling.                                                                                                                                                                                                                                                                                                                                                                          |
| `MAX_RATIFICATION_GAS`              | `setup.maxRatificationGas`            | Required only for local or keystore Setter mode. Setter ratification gas ceiling.                                                                                                                                                                                                                                                                                                                                                                      |
| `MAX_CONTINUOUS_FEE_CAP`            | `setup.maxContinuousFeeCap`           | Optional unsigned integer, at most and by default the protocol's `MAX_CONTINUOUS_FEE` (317097919). The highest market continuous fee per second that any signed offer may accept; the kernel refuses an offer above it.                                                                                                                                                                                                                                |
| `REDEEM_WITHDRAWABLE`               | `redeemWithdrawable`                  | Optional, `true` by default. While `true`, a market where the maker holds credit and Midnight holds withdrawable credit redeems all of `min(credit, withdrawable)` at par before it quotes again. A bootstrap without `autoRefill` is redeemed like any other market, so after a restart it may lend up to its `creditTarget` again; set `false` to hold its credit. `--readonly` logs the redemption and sends nothing. `false` turns redemption off. |
| `CALLBACK_ADDRESS`                  | `callback.address`                    | Optional; set it with `CALLBACK_BLUE_MARKET_ID`, or leave both unset for no callback. A `BlueBuyCallback` that the chain's `BlueBuyCallbackFactory` in the pinned address registry created for the maker. Setup refuses to start unless that factory registered it, its code is the pinned build, and its `OWNER`, `MIDNIGHT` and `BLUE` are the maker, `MIDNIGHT_ADDRESS` and the chain's Morpho Blue. Every buy offer then draws on its supply.      |
| `CALLBACK_BLUE_MARKET_ID`           | `callback.blueMarketId`               | Required with `CALLBACK_ADDRESS`. The 0x-prefixed bytes32 ID of the Morpho Blue Market the callback withdraws from, whose params are read once at load; an ID naming no market refuses to start. Setup refuses a market whose loan token is not `LOAN_ASSET_ADDRESS`, and one that holds no supply at startup.                                                                                                                                         |
| `CALLBACK_MINIMUM_SUPPLY_ASSETS`    | `callback.minimumSupplyAssets`        | Optional; needs `CALLBACK_ADDRESS` and can't be combined with `RETURN_INFLOWS=true`. A positive integer of raw loan-asset units. While set, reduce-only sells and redemptions pay an AWS signer, and the signer supplies its whole loan-asset balance to the callback's Blue Market once it holds at least this much; see [Topping up the callback](#topping-up-the-callback-from-the-signers-inflows).                                                |
| `RETURN_INFLOWS`                    | `returnInflows`                       | Optional, `false` by default. While `true`, sells and redemptions pay the maker and an AWS signer transfers its whole loan-asset balance to the maker once it holds at least `RETURN_INFLOWS_MINIMUM_ASSETS`; a local signer is the maker and moves nothing. Turns the top-up off, and can't be combined with `CALLBACK_MINIMUM_SUPPLY_ASSETS`.                                                                                                        |
| `RETURN_INFLOWS_MINIMUM_ASSETS`     | `returnInflowsMinimumAssets`          | Required with `RETURN_INFLOWS=true` and by `return-inflows`, and refused otherwise. A positive integer of raw loan-asset units. An AWS signer transfers its balance to the maker only once it holds at least this much and holds a smaller balance with `reason: below-minimum`, so less than this much can stay at the signer when its key retires.                                                                                                   |
| `KERNEL_ENROLLMENT`                 | `setup.kernelEnrollment`              | Required in write mode: `enrolling` for the first start of a fresh signer, `enrolled` for every later one. See [Signing kernel](#signing-kernel).                                                                                                                                                                                                                                                                                                      |
| `FINALITY`                          | `setup.finality`                      | Optional. `safe` (the default), `finalized`, or a positive block depth below the chain's reorg window (128 blocks on mainnet, 3,000 on Base): when the kernel treats a block, and so a withdrawal, as final. Startup refuses a deeper one, and `return-inflows` refuses any value but `finalized`, since a key can be retired only on a finalized proof.                                                                                               |
| `XDG_STATE_HOME`                    | none                                  | Optional root of the state directory `$XDG_STATE_HOME/morpho-quoter-bot`, which holds the kernel ledger and the journal and must survive restarts. Defaults to `~/.local/state`; the Docker image sets `/state`, and the Helm chart sets its volume's mount path.                                                                                                                                                                                      |
| `JOURNAL_RUN_CAP_BYTES`             | none                                  | Optional, 1073741824 (1 GiB) by default, at least 67108864. The size at which a run's journal file under `$XDG_STATE_HOME/morpho-quoter-bot/journal` stops the bot cleanly (`journal.capped`) so its next start opens a new file. A start deletes earlier runs' files beyond three caps (`journal.pruned`).                                                                                                                                            |
| `BUILD_REVISION`                    | none                                  | The git commit the journal and every shipped record name (`revision`). The Docker image and the npm bundle are stamped with it at build time; set it only to override the stamp. A build with no stamp refuses to quote until it is set.                                                                                                                                                                                                               |
| `BUILD_IMAGE_TAG`                   | none                                  | The image tag the journal and every shipped record name (`imageTag`); stamped at build time like `BUILD_REVISION`, `quoter-bot-<version>` for the npm bundle.                                                                                                                                                                                                                                                                                          |
| `REQUEST_TIMEOUT_MS`                | `setup.requestTimeoutMs`              | Optional provider-operation and aggregate pagination timeout in milliseconds. Defaults to `10000`; accepted range is `1` through `120000`.                                                                                                                                                                                                                                                                                                             |
| `TRANSACTION_RECEIPT_TIMEOUT_MS`    | `setup.transactionReceiptTimeoutMs`   | Optional timeout for confirming an already-submitted transaction, in milliseconds. Defaults to `180000`; accepted range is `1` through `900000`.                                                                                                                                                                                                                                                                                                       |
| `MAX_DEPLOYLESS_BATCH_SIZE`         | none                                  | Optional positive safe integer: the most bytes of `eth_call` data in one batched contract read. Set it only when the RPC endpoint rejects large requests. A blank value is unset; any other value fails the command.                                                                                                                                                                                                                                   |
| `BOOTSTRAP_MARKETS`                 | `bootstrap`                           | Optional exact JSON array of position-bootstrap entries documented below; defaults to `[]` and replaces the complete YAML `bootstrap` list when supplied.                                                                                                                                                                                                                                                                                              |
| `LADDER_MARKETS`                    | `ladder`                              | Optional exact JSON ladder (a list, or shared fields with `markets`) documented below; defaults to `[]` and replaces the complete YAML `ladder` when supplied.                                                                                                                                                                                                                                                                                         |
| `ACCEPTED_LOSS_FACTOR`              | `markets.acceptedLossFactor`          | Optional JSON object (YAML mapping) from allowlisted market id to its accepted loss factor as a canonical unsigned decimal string, below `type(uint128).max`. An omitted market accepts `0`; lending on a market halts whenever its loss factor differs. Replaces the complete YAML mapping when non-empty; an empty value (as Compose forwards an unset one) is ignored. See [Loss-factor guard](#loss-factor-guard).                                 |
| `BETTERSTACK_SOURCE_TOKEN`          | —                                     | Optional Better Stack source token. Must be set together with `BETTERSTACK_INGESTING_HOST`; partial configuration emits `logship.misconfigured` and ships nothing.                                                                                                                                                                                                                                                                                     |
| `BETTERSTACK_INGESTING_HOST`        | —                                     | Optional Better Stack ingest host, with or without an `https://` prefix. Must be set together with `BETTERSTACK_SOURCE_TOKEN`.                                                                                                                                                                                                                                                                                                                         |
| `CPU_PROFILE`                       | —                                     | Optional. `on` records a 10 s CPU profile every 15 minutes, and when the event loop stalls 200 ms or more, at most once per 5 minutes, and logs its top functions by self time as `process.profile`. Any other value logs `health.misconfigured`. Either way the bot logs `process.health` every minute on stderr, and ships it when shipping is on.                                                                                                   |
| `OTEL_EXPORTER_OTLP_ENDPOINT`       | —                                     | Optional OTLP/HTTP base endpoint enabling OpenTelemetry trace and metric export. Unset disables telemetry entirely; the standard `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` variants enable one signal alone. The value may embed an access token and is never logged.                                                                                                                                               |
| `OTEL_EXPORTER_OTLP_HEADERS`        | —                                     | Optional comma-separated `key=value` request headers for the OTLP endpoint (typically authorization). Read by the exporter only and never logged.                                                                                                                                                                                                                                                                                                      |
| `OTEL_SERVICE_NAME`                 | —                                     | Optional `service.name` for exported spans and metrics, replacing `quoter-bot`.                                                                                                                                                                                                                                                                                                                                                                        |
| `OTEL_METRIC_EXPORT_INTERVAL`       | —                                     | Optional metric export interval in milliseconds, a positive integer up to `2147483647`; blank or unset means `60000`. With metric export on, any other value logs `otel.invalid-metric-export-interval` and keeps the default.                                                                                                                                                                                                                         |

There is no separate Mempool endpoint or API-key field. Books and cursor-paginated maker offer groups
are read through `MORPHO_API_BASE_URL`. Ratifier identity is validated from the pinned Morpho SDK
catalog, so setup readiness does not depend on a Router API endpoint. `ROUTER_API_BASE_URL` and
`apis.routerBaseUrl` remain accepted as ignored compatibility keys for existing deployments.

### Better Stack observability

Set both `BETTERSTACK_SOURCE_TOKEN` and `BETTERSTACK_INGESTING_HOST` to ship sanitized named
monitoring records to Better Stack. Shipping is best-effort and never replaces or suppresses the
standard output and standard error contract (see [Run](#run)). With the shipping variables unset no
log record leaves the process; partial configuration fails loud locally and ships nothing.

Records written through the CLI event writer pass an explicit allowlist: only the event names in
`MONITORING_EVENT_NAMES` plus `offer-invalidation.transaction-submitted` cross that boundary.
Everything else the CLI writes stays local. The final run report is never shipped: it lands on
standard output on success, and on standard error, attached to `quoter-bot.error`, on failure. Its
content ships as the flat `cycle.completed`, `guardrail.*`, and `bot.failed` records instead.
Separately, `bot.unexpected-error` (with `origin` and `errorName`) goes straight through the
shipping logger, bypassing the allowlist: the process emits it for an entrypoint failure that no
reported error classifies, an uncaught exception, or an unhandled rejection.

With a Better Stack or OpenTelemetry sink configured, `start`, `bootstrap`, and `ladder` add
`--verbose` automatically, unless it is already set. It adds only what each market observed to the
market reports the command prints (a `sharedLendBudget` desk's report shows its members'
observations with or without it): every monitoring record below ships with or without it.

Every record carries `bot: "quoter-bot"`, a `chainId` label resolved once at startup from
`CHAIN_ID` or the configuration file (`8453` when that fails), and, when the build identity is
available, its `revision` and `imageTag`. `schemaVersion` (currently `5`) is bound into the logger
context of every record, so a consumer can pin the contract. It is bumped only on a breaking field
rename or removal; adding an optional field is not breaking. Nested `status: "failed"`, `status: "halted"`, and `errorName`
values, and a `kernel.stopped` whose `outcome` is not `clean`, are emitted at error level.
Unexpected failures include only a sanitized `errorName`; private keys, RPC/API credentials, signed
or raw transaction payloads, provider payloads, and untrusted raw error messages are never added to
observability records. Only `ConfigValidationError` and `NamedRpcSourceConfigError` emit
`bot.failed` with `reason: "configuration"`. A configuration-file read or parse failure
(`ConfigFileError`) or a missing ladder at startup (`LadderConfigurationError`) goes through
`bot.unexpected-error` instead.

The `live.*` lines (`live.graph`, `live.flow`, `live.record`, `live.snapshot`, `live.gap`) are the
live log (`declareLiveLog` in `@repo/kit`), shipped through the same logger: the graph's nodes and
edges, and what changed in it at each step, read back by the live view. They name nodes, keys and statuses, and show only the
values of `quoter.acts.phase` (each market's phase) and `kernel.health`. They are a versioned
protocol between kit and the live view, not monitoring records: they never reach stderr, and are not
shipped when shipping is off.

Useful Better Stack source queries/filters include:

- failures by reason: `bot:quoter-bot AND event:(bot.failed OR bot.unexpected-error)`;
- configured scope: `bot:quoter-bot AND event:(bot.configured OR market.configured)`;
- monitor cycles: `bot:quoter-bot AND event:cycle.completed` plus `workflow`, `action`, or `status`;
- market state: `bot:quoter-bot AND event:(position.observed OR book.observed OR offer.consumed)`;
- failures: `bot:quoter-bot AND level:error`, optionally grouped by `event` and `errorName`.

Create the log source and its label rules in Better Stack yourself. Morpho's own deployment keeps
its quoter dashboard and alerts as code in its private deploy configuration
(`deploy/quoter/betterstack/`), which the published package does not include.

Every shipped record carries a named top-level `event`, and every field to group on is a top-level
scalar, so Better Stack metric expressions can group on it; the `bot.action` fallback is unreachable
for this bot.

**Units.** Every `*Assets` field is an unsigned raw smallest-unit amount of the configured
`loanAsset`; the capacity, reservation, and exposure-cap `*Assets` fields count face credit, as
`creditAssets` does. Every `*Units` field is a raw amount of Midnight credit units (face, in the same
smallest unit), and every `*Bps` field is an integer basis-point value. These, the loss factors, and
`maturityTimestamp` (Unix seconds) serialize as decimal strings, because the kit logger flattens
`bigint` before shipping. Counts (`omittedRungs`, `clearedRungs`, `configuredRungs`, `fundedRungs`,
`rungs`), the cadence and window fields (`ladderIntervalSeconds`, `bootstrapIntervalSeconds`,
`referenceLookbackSeconds`), and `heldMs` are plain numbers. The bot never reads token decimals, so
no field is human-scaled: resolve decimals downstream from the `loanAsset` address in
`bot.configured`.

| Event                            | Fires when                                                                                                                                                                                                                       | Fields                                                                                                                                                                                                                                                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bot.configured`                 | Once per `start`, from the validated configuration                                                                                                                                                                               | `bootstrapIntervalSeconds`, `loanAsset`, `referenceMode` (`static` \| `variable` \| `mixed`), `referenceLookbackSeconds` (the window `variable_rate_avg` averages over), `readOnly`                                                                                                                                      |
| `market.configured`              | Once per configured market, right after `bot.configured`                                                                                                                                                                         | `marketId`, `ladder`, `bootstrap` (the workflows the market is configured for), `ladderIntervalSeconds?` (that market's `loopIntervalSeconds`; absent for a bootstrap-only market)                                                                                                                                       |
| `bot.failed`                     | A terminal failure stops the process; one per process                                                                                                                                                                            | `workflow?` (`setup-check` when `setup-check` or the startup readiness gate fails, otherwise absent), `reason`, `errorName?`                                                                                                                                                                                             |
| `cycle.completed`                | Each markets poll, once per market it reports, and each act's outcome; for `setup-check`, once per `setup-check` run, per periodic readiness check under `start`, and for a failed startup readiness gate whose cleanup succeeds | `workflow`, `marketId?` (absent for `setup-check`), `status` (`ready` \| `failed` for `setup-check`), `stage?`, `action?`, `reason?`, `errorName?`, `adapterOperation?`, `condition?` (the condition a read-only act would have signed)                                                                                  |
| `guardrail.rate-omitted`         | A cycle omitted rates outside the hard range instead of publishing them: the ladder once per side and bound, the bootstrap for its one withheld offer                                                                            | `workflow`, `marketId`, `side?` (absent for `bootstrap`), `omittedRungs`, `omittedAssets`, `bound` (`minimum` \| `maximum`), `outermostRateBps`, `referenceRateBps?`, `minimumRateBps`, `maximumRateBps`                                                                                                                 |
| `guardrail.cross-book-cleared`   | Own bootstrap-buy clearance repriced rungs during generation (per side, count > 0)                                                                                                                                               | `workflow`, `marketId`, `side`, `clearedRungs`                                                                                                                                                                                                                                                                           |
| `guardrail.book-crossed`         | A third party crosses the resting ladder on that side (per side)                                                                                                                                                                 | `workflow`, `marketId`, `side`, `clearable` (the rate window could still clear it), `suppressed` (the replacement cooldown held)                                                                                                                                                                                         |
| `guardrail.exposure-capped`      | A bootstrap offer was sized below its request by an inventory limit                                                                                                                                                              | `workflow`, `marketId`, `requestedAssets`, `cappedAssets`, `cap` (`offer-size` \| `credit-target` \| `cash-balance` \| `market-exposure` \| `total-exposure`)                                                                                                                                                            |
| `guardrail.rungs-truncated`      | Funded rungs are fewer than configured (per side)                                                                                                                                                                                | `marketId`, `side`, `configuredRungs`, `fundedRungs`                                                                                                                                                                                                                                                                     |
| `guardrail.spread-rejected`      | A bootstrap result's `adapterOperation` is `negative-spread`                                                                                                                                                                     | `marketId`                                                                                                                                                                                                                                                                                                               |
| `guardrail.publication-withheld` | A prepared buy was released unpublished after its replaced groups were cancelled, or its cycle failed with `adapterOperation: "snapshot-unavailable"`                                                                            | `workflow`, `marketId`, `reason` (`capacity-changed` \| `price-changed` \| `loss-factor-mismatch` \| `snapshot-unavailable` \| `below-minimum-offer` \| `rate-out-of-range`), `minimumAssets?`                                                                                                                           |
| `guardrail.side-withdrawn`       | A side was left unpublished because no aligned tick encoded its rates (a ladder side, or the bootstrap buy at its snapshot), or a ladder's buys because the market was sell-only at the publication block                        | `workflow`, `marketId`, `side` (`higher` for the bootstrap buy)                                                                                                                                                                                                                                                          |
| `guardrail.lend-halted`          | A loss-factor mismatch halts lending on a market; on change and on every tenth report while it lasts                                                                                                                             | `workflow`, `marketId`, `lossFactor`, `acceptedLossFactor`, `defaulted`, `direction`, `incrementalLossBps?` (only for `above`)                                                                                                                                                                                           |
| `guardrail.halted`               | A bootstrap or ladder cycle halted the bot                                                                                                                                                                                       | `workflow`, `marketId?`, `stage`, `reason`, `strategyInvalidated`, `adapterOperation?`, `failedMarketId?`                                                                                                                                                                                                                |
| `reference.observed`             | A cycle read the reference rate                                                                                                                                                                                                  | `workflow`, `marketId`, `referenceRateBps`, `targetRateBps?`                                                                                                                                                                                                                                                             |
| `inventory-skew.observed`        | A ladder cycle priced its buys with a configured inventory skew                                                                                                                                                                  | `workflow`, `marketId`, `inventorySkewBps`, `skewClamped`, `creditAssets`, `neutralCredit`                                                                                                                                                                                                                               |
| `position.observed`              | A ladder cycle, or a bootstrap cycle a callback funds, read the market                                                                                                                                                           | `marketId`, `cashBalanceAssets?`, `creditAssets?`, `otherMarketCreditAssets?`, `reservedAssets?`, `marketReservedAssets?`, `maturityTimestamp?`, `lowerRateCapacityAssets?`, `higherRateCapacityAssets?`, `targetMarketCapacityAssets?`, `maximumTotalCapacityAssets?`                                                   |
| `bootstrap.progress`             | A bootstrap cycle observed position state                                                                                                                                                                                        | `marketId`, `creditAssets`, `creditTargetAssets` (the shortfall is `max(creditTargetAssets − creditAssets, 0)`)                                                                                                                                                                                                          |
| `book.observed`                  | A ladder cycle read the market; one record per side, both sides always                                                                                                                                                           | `marketId`, `side`, `state` (`quoting` \| `empty`), `rungs`, `totalUnits`, `bestRateBps?`, `worstRateBps?`, `centerRateBps?` (absent when no quote is active)                                                                                                                                                            |
| `offer.consumed`                 | A group's monotonic `consumed` grew since the previous cycle                                                                                                                                                                     | `marketId`, `side`, `consumedDeltaUnits`, `groupRateBps`, `remainingUnits`, `groupId` _(trace only)_                                                                                                                                                                                                                     |
| `transaction.settled`            | A transaction a market's act sent confirmed; withdrawals at startup, at shutdown, and by `invalidate` ship none                                                                                                                  | `workflow`, `marketId?`, `operation` (`cancel` \| `ratify` \| `publish` \| `redeem`), `txHash` _(trace only)_                                                                                                                                                                                                            |
| `position.redeemed`              | A redemption withdrew the maker's credit at par and confirmed                                                                                                                                                                    | `workflow`, `marketId`, `redeemedUnits`, `txHash` _(trace only)_                                                                                                                                                                                                                                                         |
| `funding.observed`               | Each read of the signer while the top-up or return mode is on, or, with a callback, of an AWS signer                                                                                                                             | `mode`, `status` (`observed` \| `unavailable`), `signerCashAssets?`, `minimumSupplyAssets?`, `minimumReturnAssets?`, `operation?`, `amountAssets?`, `reason?` (why no transaction: `below-minimum` \| `nothing-to-return` \| `startup-pending` \| `zero-shares` \| `rounding-loss` \| `partial-allowance`), `errorName?` |
| `funding.act`                    | A funding transaction ended                                                                                                                                                                                                      | `mode`, `status` (`applied` \| `logged` \| `failed`), `operation` (`approve` \| `supply` \| `return`), `amountAssets`, `signerCashAssets?`, `minimumSupplyAssets?`, `minimumReturnAssets?`, `intentId` _(trace only)_, `txHash?` _(trace only)_, `reason?` (the kernel notice that ended a failed one), `errorName?`     |
| `book.held`                      | Other markets' plans held the book from a market for a poll interval; once per such wait                                                                                                                                         | `workflow`, `marketId`, `deskId?`, `intentId` _(trace only; the last plan that executed while holding the book, which may have ended since)_, `heldMs` _(since the book was first held from the market, not how long that plan held it)_                                                                                 |
| `setup.check-failed`             | One named setup check failed, blocking readiness                                                                                                                                                                                 | `check`, `status`                                                                                                                                                                                                                                                                                                        |
| `setup.check-warning`            | One named setup check warned without blocking readiness                                                                                                                                                                          | `check`, `status`                                                                                                                                                                                                                                                                                                        |
| `signer.policy_violation`        | The signer's policy refused a transaction the kernel asked it to sign                                                                                                                                                            | `check`, `reason`, `to`, `nonce`                                                                                                                                                                                                                                                                                         |
| `signer.balance`                 | A writer's signer native balance, about once a minute                                                                                                                                                                            | `address`, `balanceWei`, `balanceEth`                                                                                                                                                                                                                                                                                    |
| `signer.balance_failed`          | The signer balance read failed                                                                                                                                                                                                   | `address`, `status: failed`                                                                                                                                                                                                                                                                                              |
| `kernel.retired-indexed`         | At most once a minute, while the Morpho API index lists groups the kernel holds retired                                                                                                                                          | `count` (most in one read), `maxBlocksSinceRetired`, `maxSecondsSinceRetired` (oldest retirement)                                                                                                                                                                                                                        |

The kernel's own records ship too: `transaction.lifecycle` (each transaction's state, with
`intentId`, the kernel plan it belongs to), `kernel.notice`, `kernel.commitment`, `kernel.advance`,
`kernel.error`, `kernel.alarm`, `kernel.stopped`, `journal.pruned`, and `journal.capped`.

With a `callback`, `position.observed` also reports `parkedAssets?`, the callback's supply in its Blue
Market, and `parkedLiquidityAssets?`, that market's supply less its borrows, while
`cashBalanceAssets` stays the maker's wallet balance.

Borrowing markets also report `debtAssets?` and `debtCeilingAssets?` on `position.observed`. A
market from 300 seconds before its `sellOnlyFrom` on reports `sellOnly: true` there, and a
publication prepared in that window reports its buys as `guardrail.side-withdrawn` `higher`.

A shared desk's `cycle.completed` also carries `deskId`, `marketIds`, and, once it sizes buys,
`bindingMarketId` and `bindingCapacityAssets`; its `marketId` is its first member, except that a
redemption's records name the member it redeems. Each member still
ships the per-market records an ordinary ladder ships, under its own `marketId`, with `deskId`
added. A shared buy group's consumption is one count across its members, so its fill ships once,
as `offer.consumed` under the first member that reports it. A desk-wide record such as
`guardrail.halted` names the desk and its first member, and a failure caused by one member names
that member as `failedMarketId`. A ladder whose group is being withdrawn
outside an operation reports `action: "withdrawing"`.
Review these dashboards and queries before running a shared lend budget:

- liveness alerts and per-market `cycle.completed` panels, which see a shared desk under its first
  member, except a redemption cycle, which appears under the member it redeems, so group desk
  liveness by `deskId`;
- the failure budget panels, which count a shared desk's failures under that same first member;
- panels grouped by `action`, which gain `withdrawing`;
- position, book, and fill panels, which may group or filter by `deskId`.

`txHash` and `groupId` are unbounded trace-only correlation fields: use them to join records, never
as grouping dimensions. The safe dimensions are `workflow`, `marketId`, `side`, `status`, `stage`,
`action`, `reason`, `check`, `bound`, `cap`, `operation`, `state`, `referenceMode`, `mode`,
`adapterOperation`, `guardrail.lend-halted`'s `direction` and `defaulted`,
and `guardrail.book-crossed`'s `clearable` and `suppressed`. `marketId` is safe only because the
configured allowlist bounds it. `adapterOperation` is an allowlisted operation name, withheld when
unrecognized, so it never carries provider text; it names the check that failed where the
`errorName` class alone cannot.
Guardrail records are aggregated per side per cycle and emitted only when the count is non-zero,
because a side can hold up to 512 rungs and regenerate every second. Error text never ships — only
allowlisted `errorName` classifications.

Alert recipes:

| Question             | Signal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crash / halt         | `bot.failed` OR `bot.unexpected-error`. Group `bot.failed` by `reason` and `errorName`; only a readiness failure in `setup-check` or at startup carries `workflow` (`setup-check`). A failure no reported error classifies emits `bot.unexpected-error` and no `bot.failed`, so alerting on `bot.failed` alone misses it. A hard process death emits neither, and only the liveness alert catches it                                                                                                                                                                                                                      |
| Liveness             | Absence of a healthy `cycle.completed` — `workflow` `ladder` or `bootstrap` with `status` `applied`, `observed`, or `logged` — for longer than the poll interval (the shortest configured `loopIntervalSeconds`, capped at 60 seconds) plus time to read and report (see below). A crash loop that dies before its first healthy cycle, a hung process, and a stopped log pipeline all read as silence. Configure one alert per `chainId`, each opening an incident on missing data: Better Stack's default does not fire when no records arrive, and a grouped query stays non-empty while any other chain still reports |
| Halt / guardrail     | Any `guardrail.halted`, first those with `strategyInvalidated: true`; `guardrail.*` counts over a window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Stale reference      | Absence of `reference.observed` with `workflow: ladder` for a `marketId` beyond two poll intervals plus time to read and report (see the scoping note below). A ladder decision emits this record when it has a reference rate, even with a transaction pending; for a `hardcoded` target it says nothing about the archive endpoint, which that target never reads. Scope to `market.configured` with `ladder: true`; a bootstrap-only market can go silent legitimately (see below)                                                                                                                                     |
| Inventory / exposure | `position.observed` gauges plus `guardrail.exposure-capped` grouped by `cap`, which names the limit that bound                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Fills                | `offer.consumed`, summing `consumedDeltaUnits` by `marketId` and `side`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| PnL / losses         | Derived downstream from `offer.consumed`, `position.observed`, and `maturityTimestamp`; the bot emits primitives, not attribution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Not quoting          | `book.observed` with `state: "empty"`. Both sides ship whenever a ladder market is read, even with no active quote, so not quoting is a record rather than silence                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Absence alerts are scoped per market by `market.configured`, which names each configured market.
Size their windows from the poll interval, not from a market's own `ladderIntervalSeconds`: every
markets poll decides every market, and the bot polls at the smallest `ladderIntervalSeconds`, capped
at `bot.configured`'s `bootstrapIntervalSeconds` (60). Allow time for reads and reporting, not for transaction confirmation: a market with a pending
transaction still reports its decision. The `ladder` and `bootstrap` flags tell a market
that missed a cycle from one that never configured that workflow. Only `start` emits these two
records, at every process start, so the scope follows each redeploy; a standalone `bootstrap` or
`ladder` run emits neither.

`bot.failed` describes what no cycle record can: a readiness check that fails during startup, before
any market may act, and a halt, which stops the whole bot. The process emits one, naming why it
stopped; the per-market cause is on the last `cycle.completed` records before it.

The liveness alert is process-level, so it cannot prove that a given market was read or quoted. A
handled per-market failure ships `cycle.completed` with `status: "failed"` and is retried on the next
interval while the other markets keep quoting, and it can leave that market's previous offers live
until five consecutive charged poll intervals halt the bot (see [Run](#run)). Alert on failed cycle
records to catch a market that is dark while the process stays healthy.

**Known limits.**

- Fills are diffed from monotonic per-group `consumed`. A group first seen establishes a baseline and
  emits nothing, and baselines live in process memory only, so a restart loses one cycle of fill
  telemetry. A baseline survives a poll in which the index omits its group, because the index is
  eventually consistent, so the fill in between still ships.
- `offer.consumed.groupRateBps` is the configured rate of the group's rung nearest the center, not
  the rate that executed. Under `groupMode: per-book` every rung on a side shares one protocol group,
  so it is only the best of several shared rates; and because publication aligns a rate to the
  market's tick spacing, it can differ slightly from the published rate on either mode. Treat it as
  the intended price level, not an execution price.
- `book.observed.state` is `quoting` or `empty` only: it does not say whether the API has indexed
  the quote yet.
- A bootstrap market does not always report a reference. `reference.observed` ships only when the
  decision holds a reference rate, and `decidePositionBootstrapTransition` decides before any rate
  derivation once the credit target is reached, or once the initial target completed with
  `autoRefill` off — so for a bootstrap-only market its absence often means "not needed" rather than
  "stale". A ladder market reports a reference every cycle.
- A broken projection cannot halt quoting: the reporter falls back to the `cycle.completed` records
  alone, so telemetry can be lost but the liveness signal is not. A failing writer never stops the
  run or holds a send: each failed record is counted and printed to stderr as
  `monitoring.write-failed` with its `errorName`, and the missing records are what the liveness
  alert catches.
- Shutdown withdrawals ship no `transaction.settled`: the kernel stops with them, and no markets poll
  follows to report them. The explicit `invalidate` command ships one
  `offer-invalidation.transaction-submitted` record per group its own batches withdraw, when that
  batch is first broadcast, whether or not it is ever included; a group the kernel withdraws by
  itself ships none. A cleanup that fails is still alertable as
  `bot.failed` with `reason: "cleanup-failed"`.

### OpenTelemetry observability

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or a signal-specific
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`) to export traces and
metrics over OTLP/HTTP with JSON encoding. Telemetry follows
the same contract as Better Stack shipping: strictly opt-in (unset means nothing is registered and
no telemetry code runs), strictly best-effort (no export failure can interrupt or halt quoting),
and strictly sanitized. It is configured independently of `BETTERSTACK_*`; either sink alone adds
`--verbose` to `start`, `bootstrap`, and `ladder` (see
[Better Stack observability](#better-stack-observability)).

**Traces.** `setup-check` runs its readiness check inside one `quoter-bot.cycle` span tagged
`workflow`, and a one-shot `bootstrap` or `ladder` runs inside one that covers building its service
and the whole run. Under `start`, each periodic readiness check runs inside its own
`quoter-bot.cycle` span tagged `workflow: setup-check`. `start` and a monitored
`bootstrap` or `ladder` trace only building their service, which loads the configuration and the
signer, as a `quoter-bot.startup` span. The engine starts after that span ends: its withdrawal of
what an earlier run left, its readiness gate, and its markets polls run outside any `quoter-bot.*`
span. Every outbound `fetch`/undici request (RPC and Morpho API calls) becomes a client span via
`diagnostics_channel` instrumentation, a child of the enclosing span when there is one, with the
semconv `http.client.request.duration` histogram recorded alongside. Every URL-bearing attribute
(`url.full`, `server.address`, on spans and the duration metric alike) is reduced to a classified
origin: path and query are dropped and subdomain labels collapse to `[redacted]` (some providers
encode keys as hostname labels), keeping only the last two hostname labels, the scheme, and the
port — IP literals and one- or two-label hosts pass through. Failures are sanitized the same way: a
span processor strips every `exception` event and status message before export, so a failed request
or command span carries only an error status plus low-cardinality classifications (`error.type`,
the allowlisted `errorName`) — raw error text never reaches the exporter. A span whose command fails
carries that error status, and so does a readiness check that reports not ready; a one-shot run
with a failed or halted market fails its command. AWS KMS calls use the AWS SDK's `node:http`
stack, not undici, so they appear inside the enclosing span's duration but not as child spans.

**Metrics.** The `quoter_bot.*` instruments are derived from the same shipped monitoring records
documented above, so the log stream and the metric stream can never disagree about what happened.
Their attributes are restricted to the safe grouping dimensions listed above plus the derived
`type` (guardrail event suffix) and `phase` (`submitted`/`settled`) discriminators; `txHash`,
`groupId`, and `errorName` never become metric attributes. The semconv
`http.client.request.duration` histogram is the one instrument outside that vocabulary, carrying
the standard bounded HTTP client dimensions (method, status code, server address/port, URL
scheme, `network.protocol.version` (`1.1` or `2`), and `error.type` — the HTTP status code as a
string for responses >=400, or a low-cardinality error class for non-cancellation request
failures) and never a path, query, or free-form text. `*_assets` and
`*_bps` values are raw smallest-unit integers converted to floating point (magnitudes beyond 2^53
lose precision but keep scale). The book `*_rate_bps` gauges exist only while that side is
quoting: an empty side drops its rate data points rather than freezing the last published rate,
so a rate reading always sits beside `quoter_bot.book.quoting = 1`. Position and reference gauges
are last-observed values, refreshed by every cycle that carries the field — an optional
field absent from one record (for example `debtAssets` on a market with no `debt`) keeps its
previous reading rather than being dropped, exactly like its log counterpart.

| Instrument                                                            | Kind    | Source record                                                                                                                                                                                                                            |
| --------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quoter_bot.cycles`                                                   | counter | `cycle.completed`                                                                                                                                                                                                                        |
| `quoter_bot.failures`                                                 | counter | `bot.failed`                                                                                                                                                                                                                             |
| `quoter_bot.guardrail.events`                                         | counter | `guardrail.*`, tagged `type`                                                                                                                                                                                                             |
| `quoter_bot.transactions`                                             | counter | `offer-invalidation.transaction-submitted` + `transaction.settled`, tagged `phase`                                                                                                                                                       |
| `quoter_bot.transaction.lifecycle`                                    | counter | `transaction.lifecycle`, tagged `state` and `reason`                                                                                                                                                                                     |
| `quoter_bot.offers.consumed` / `.consumed_units`                      | counter | `offer.consumed`                                                                                                                                                                                                                         |
| `quoter_bot.setup.checks`                                             | counter | `setup.check-failed` / `-warning`                                                                                                                                                                                                        |
| `quoter_bot.market.lend_halted`                                       | gauge   | `guardrail.lend-halted` (1), and each `cycle.completed` naming a market with a status other than `failed` or `halted` (1 for `action: "lend-halted"` or `reason: "loss-factor-mismatch"`, otherwise 0); tagged `workflow` and `marketId` |
| `quoter_bot.reference.rate_bps` / `.target_rate_bps`                  | gauge   | `reference.observed`                                                                                                                                                                                                                     |
| `quoter_bot.market.inventory_skew_bps`                                | gauge   | `inventory-skew.observed`                                                                                                                                                                                                                |
| `quoter_bot.position.*`                                               | gauge   | `position.observed`, one per field                                                                                                                                                                                                       |
| `quoter_bot.funding.signer_cash_assets`                               | gauge   | `funding.observed`                                                                                                                                                                                                                       |
| `quoter_bot.funding.acts`                                             | counter | `funding.act`, tagged `operation` and `status`                                                                                                                                                                                           |
| `quoter_bot.bootstrap.credit_assets` / `.credit_target_assets`        | gauge   | `bootstrap.progress`                                                                                                                                                                                                                     |
| `quoter_bot.book.*` (`rungs`, `total_units`, `quoting`, `*_rate_bps`) | gauge   | `book.observed`                                                                                                                                                                                                                          |

Every exported span and metric carries resource identity `service.name: quoter-bot`
(`OTEL_SERVICE_NAME` overrides), `service.version`, and `chainId`. Metrics export every 60 s
(`OTEL_METRIC_EXPORT_INTERVAL` overrides, in milliseconds); spans batch-export continuously; on
shutdown both flush with a 10-second bound. Lifecycle is visible as `otel.started`,
`otel.start-failed`, and `otel.shutdown-failed` records, and SDK-internal export errors surface as
a rate-limited `otel.diagnostic` record carrying a classification token only — endpoint URLs and
headers may embed credentials and are never logged.

For a local stack, `docker compose --profile otel up` starts a bundled
collector/Tempo/Prometheus/Loki/Grafana ([`grafana/otel-lgtm`](https://github.com/grafana/docker-otel-lgtm));
point the bot at `http://otel-lgtm:4318` (from inside compose) or `http://127.0.0.1:4318` (from a
local `start`) and open Grafana on `http://localhost:3000`. This repository does not provision or
claim a deployed OpenTelemetry collector or dashboard.

### YAML schema

The root accepts exactly `chain`, `identity`, `contracts`, `apis`, `markets`, `setup`,
`redeemWithdrawable`, `returnInflows`, `returnInflowsMinimumAssets`, `callback`, `bootstrap`, and `ladder`; unknown keys at any level are rejected.
[`quoter-bot.example.yaml`](./quoter-bot.example.yaml) shows every supported key except the
deprecated `apis.routerBaseUrl` and `sharedLendBudget` (see [Shared lend budget](#shared-lend-budget)).

- `chain`: `id`, `rpcUrl`, `archiveRpcUrl`.
- `identity`: `makerAddress`, `keyStorageMethod`, `makerPrivateKey`, `keystorePath`,
  `keystorePassword`, `keystoreInteractive`, `awsKmsKeyId`, `awsRegion`.
- `contracts`: `midnightAddress`, `loanAssetAddress`, `ratifierAddress`.
- `apis`: `morphoBaseUrl`, `routerBaseUrl`.
- `markets`: `allowlist`, `referenceMarketId`, `referenceLookbackSeconds`, `v0OfferGroupIds`,
  `acceptedLossFactor`.
- `setup`: `nativeReserveWei`, `signerNativeReserveWei`, `maxFeeGwei`,
  `maxTransactionSpendWei`, `maxPublicationGas`, `maxPublicationDataBytes`, `maxCancellationGas`,
  `maxBatchCancellationGas`, `maxBatchCancellationDataBytes`, `maxRatificationGas`,
  `maxContinuousFeeCap`, `finality`, `kernelEnrollment`, `requestTimeoutMs`,
  `transactionReceiptTimeoutMs`.
- `callback`: `address` and `blueMarketId`, set both or neither, and `minimumSupplyAssets`, which
  needs both. An empty `minimumSupplyAssets` is refused; remove the key to leave the top-up off.
- `bootstrap`: an ordered list of the exact per-market objects documented below.
- `ladder`: shared fields with a `markets` list, or an ordered list of complete per-market
  entries; see [Shared ladder](#shared-ladder).

`setup.maximumLendExposureAssets` was removed. Delete it from existing configuration files:
unknown keys are rejected and the sanitized error does not name the offending key, so a stale entry
crash-loops the bot at startup with no indication of which line is at fault. A stale
`MAXIMUM_LEND_EXPOSURE_ASSETS` environment variable is inert and needs no action — the loader reads
an allowlist and ignores anything outside it.

Addresses and bytes32 IDs should be quoted YAML strings. Every integer field uses exact
decimal-integer syntax: unsigned fields accept digits only, while `premiumBps`, `quotePremiumBps`,
and `sizeSkewBps` additionally accept one leading minus. Exact raw-unit amounts may be quoted decimal
strings or bare YAML decimal integers without precision loss. Floats, exponent notation, leading
plus signs, surrounding whitespace inside quoted integers, negative unsigned amounts, wrong
scalar/list/object types, duplicate keys or IDs, aliases, custom tags, prototype keys, unsupported
keys, and malformed YAML are rejected. Rates and premiums are integer basis points (`100` = one
percentage point); floats are never coerced. Each YAML `autoRefill` and `sharedLendBudget` value
must be the unquoted lowercase plain scalar `true` or `false`. Environment integer values follow the same decimal syntax
after outer environment whitespace is trimmed.

### Setup checks

Setup verifies all of the following from the typed configuration:

- Configured chain identity and configured Midnight bytecode.
- The maker emergency-gas reserve (not with AWS signing), loan-token allowance, and ratifier
  authorization.
  Startup fails when the maker has no allowance to Midnight while any buy is configured, and warns without blocking when the
  allowance is below one full deployment of the configured buy exposure. Each ladder market
  contributes `min(higherRateBudgetAssets, targetMarketExposureAssets)` — only the higher-rate side
  lends, lower-rate rungs sell existing credit — and each bootstrap market contributes
  `min(offerSize, creditTarget, maximumMarketExposure)`. `sharedLendBudget` members contribute their
  one budget once, capped by their largest `targetMarketExposureAssets`, since members that stop posting
  leave that one able to bind; a bootstrap on a member market is counted beside it. Contributions sharing one `marketId` are
  summed once and capped by that market's loosest market-exposure bound, so a market configured in
  both workflows is not double counted; the combined sum is then capped by the largest configured
  total-exposure bound across all markets (`maximumTotalExposureAssets` for ladder,
  `maximumTotalExposure` for bootstrap), because both workflows reserve against the same maker
  portfolio. `groupMode` only changes how rungs are grouped onchain, not the cash committed, so it
  does not affect the figure. An ERC-20 allowance is a cumulative spend budget, not an
  outstanding-exposure cap: every buy fill draws it down, including rebuys after the lower side
  sells credit. Both the ladder and the bootstrap size each buy by the lesser of wallet balance and
  remaining allowance, so a draining approval shrinks the book rather than halting the bot;
  monitoring reports a `warning` below the figure, including a revoked approval, but never fails. Approve headroom above the figure, or an unlimited
  amount, to keep quoting at full size. With a `callback` the allowance is not read and the check is
  `not-required`, because every buy draws on the callback's Blue supply and none on the maker's wallet.
- Active maker offers: an offer on an unconfigured market, or a crossed/inverted book, fails
  readiness. A live offer group the bot cannot attribute to itself is reported as `warning` and
  does not block readiness — group ownership is the kernel ledger, so redeploying onto a fresh
  filesystem orphans the bot's own groups, and halting on that cannot recover until every orphan
  expires. Exposure is derived from live onchain groups either way.
- Signer identity and the required identity relationship: local and keystore signers
  equal the maker; an AWS signer differs. AWS mode also checks the signer gas reserve and Midnight
  authorization. Signer-only checks are `not-required` with `--readonly`. Addresses are not included
  in operator output.
- Every allowlisted market is active, uses the configured loan asset, has valid tick spacing and
  maturity, and agrees between API and chain state. A ladder `sellOnlyFrom` comes at least 300
  seconds before that maturity.
- The exact Blue reference market is readable from the archive provider.
- A configured `callback`: the chain's `BlueBuyCallbackFactory` registered it; its runtime is the
  pinned `BlueBuyCallback` build, with the maker as `OWNER`, the configured Midnight as `MIDNIGHT`
  and the chain's Morpho Blue as `BLUE`; its Blue Market lends the loan asset; and that market holds
  supply. An empty market fails startup but only warns once the bot runs, because its last supplier
  can leave at any time and halting would cancel every offer. Without a callback the check is
  `not-required`.
- `top-up` reads nothing, since every world read reads the signer's balance. It reports the mode,
  who sells and redemptions pay, and the minimum. It is `not-required` with neither
  `callback.minimumSupplyAssets` nor `returnInflows` set, with `--readonly`, and in return mode with
  a local signer, which is the maker.
- Active offer groups belong to configured namespaces and markets and are not crossed/inverted.

`V0_OFFER_GROUP_IDS` is optional. Readiness and every writer use the same explicit ownership source:
configured IDs plus every group the kernel ledger holds or retired within its retention window. A
same-quoter group absent from these sources remains unknown, fails readiness, and requires an
operator decision; market membership alone never permits reconciliation or cancellation. The kernel
cannot cancel a configured group, so a bootstrap market whose V0 group no longer matches the desired
offer halts with `adapterOperation: "unowned-group"` rather than publishing a second offer beside it;
cancel the V0 group by hand, then remove it from the list. The request timeout is an aggregate
fetch/RPC bound and does not reveal endpoint details in failures.

Bootstrap offer-group reads request the configured chain explicitly, ignore well-formed rows from other chains, and fail
closed on malformed chain identity, asset strings, or empty/repeated pagination cursors. The variable Blue
reference hard-fails when its latest checkpoint is more than five minutes behind wall-clock time, or
more than one second ahead of it, and
when either checkpoint lands on a block where the reference market does not yet exist or holds no
supply shares. Blue's virtual shares make that state indistinguishable from a market supplying at
par, so it is rejected rather than priced; widening `REFERENCE_LOOKBACK_SECONDS` widens the
historical interval in which such a block is reachable.

### Position-bootstrap fields

Each `bootstrap` entry must use a unique `marketId` present in `markets.allowlist`.
`targetRate` defaults to `{ strategy: "variable_rate_avg" }` when omitted for backward compatibility
and `maturityPremium` may be omitted entirely; every other field in each entry is required.

| Field                   | Unit / behavior                                                 | Validation                                                                                            |
| ----------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `marketId`              | 0x-prefixed 32-byte Midnight Market ID                          | Required, unique, and allowlisted                                                                     |
| `targetRate`            | Target-rate method selection                                    | `variable_rate_avg`, or `hardcoded` with positive `hardcodedRateBps`; defaults to `variable_rate_avg` |
| `creditTarget`          | Raw credit units; complete at `creditTarget - acceptanceAssets` | Positive unsigned integer                                                                             |
| `acceptanceAssets`      | Raw acceptable shortfall                                        | Non-negative and no greater than `creditTarget`                                                       |
| `offerSize`             | Raw desired offer size before capacity caps                     | Positive unsigned integer                                                                             |
| `premiumBps`            | Integer BPS added to the reference rate                         | Zero or negative                                                                                      |
| `maturityPremium`       | Optional premium function of the market's time to maturity      | Object with `shape: 'linear'`, positive `premiumPerYearBps`, optional positive `maximumPremiumBps`    |
| `maximumMarketExposure` | Raw per-market exposure cap                                     | Positive and no greater than `maximumTotalExposure`                                                   |
| `maximumTotalExposure`  | Raw strategy-wide exposure cap                                  | Positive                                                                                              |
| `minimumRateBps`        | Inclusive final-rate minimum                                    | Non-negative and no greater than `maximumRateBps`                                                     |
| `maximumRateBps`        | Inclusive final-rate maximum                                    | Non-negative                                                                                          |
| `autoRefill`            | Resume after first observed completion if credit later falls    | Boolean; completion memory lasts for one service instance                                             |

For a market below its accepted target, desired assets are the minimum of `offerSize`, remaining
credit target, cash balance, remaining per-market exposure, and remaining total exposure. Replacement
capacity excludes that market's representative live group while retaining every other active group's
exposure. Zero or negative capacity leaves no offer. The final requested rate is `reference rate +
premiumBps + maturity premium`; a result outside the inclusive hard range publishes no offer and
invalidates any live one (`action: "rate-out-of-range"`) rather than posting a clamped offer, and a
reference-rate excursion never halts the strategy. A rate equal to a bound is admissible. Near
maturity the range can be narrower than one tick's rate step; when it holds no aligned tick at the
snapshot the cycle takes the same `rate-out-of-range` path, and when that first happens at the
publication block it cancels the live offer and reports `action: "publication-withheld"`,
`reason: "rate-out-of-range"`. Neither charges the failure budget.

`maturityPremium` makes each entry's premium a function of that market's remaining time to
maturity, so one bot can quote every configured maturity from one term structure: further maturity
= higher premium. The initial `linear` shape resolves
`floor(premiumPerYearBps × secondsToMaturity / 31,536,000)` from the fresh onchain maturity and
latest block timestamp at every cycle, optionally capped by the inclusive `maximumPremiumBps`;
a market at or past maturity contributes zero. The resolved term is added on top of the signed
static `premiumBps` (urgency discount and duration compensation stay independently configured), so
long maturities can quote above the reference while `premiumBps` still anchors the short end. The
premium decays as maturity approaches; integer flooring keeps the requested rate stable for days at
a time, and a one-BPS step only republishes when it actually moves the canonical Midnight tick.
Additional function shapes may be added later; `shape` selects the active one. Both target-rate
strategies compose with it — a `hardcoded` reference with a maturity premium still decays along the
curve. Omit the object entirely to keep today's static-premium behavior.

Live reconciliation retains an owned offer when its assets, canonical Midnight tick, and continuous
fee cap still match, even if a raw reference-rate change produced the same tick. A market fee-policy
change therefore replaces an offer that is no longer takeable. Every genuinely new publication uses
the current block timestamp as its start, so replacing a consumed offer cannot recreate its
content-addressed group ID.

`BOOTSTRAP_MARKETS` uses an exact JSON array with the same fields; YAML syntax, duplicate object keys,
and prototype keys are rejected. Every integer-valued property—including asset amounts, exposure caps,
rates, `premiumBps`, and the nested `maturityPremium` integers—must be a quoted decimal-integer
string. JSON number tokens are rejected even
when integral; `marketId` remains a string, `autoRefill` remains a JSON boolean, and
`maturityPremium.shape` remains the JSON string `"linear"`. Supplying it replaces
every YAML bootstrap entry, which avoids ambiguous partial-array merge behavior. See
[`.env.example`](./.env.example) for exact syntax.

Bootstrap and ladder select their methods independently. These two valid YAML combinations show both
directions:

```yaml
# Bootstrap fixed at 4%; ladder follows the Blue variable-rate average.
bootstrap:
  - marketId: '0x...'
    targetRate: { strategy: 'hardcoded', hardcodedRateBps: '400' }
ladder:
  - marketId: '0x...'
    targetRate: { strategy: 'variable_rate_avg' }

# Bootstrap follows Blue; ladder is fixed at 4%.
bootstrap:
  - marketId: '0x...'
    targetRate: { strategy: 'variable_rate_avg' }
ladder:
  - marketId: '0x...'
    targetRate: { strategy: 'hardcoded', hardcodedRateBps: '400' }
```

`morpho-quoter bootstrap` first runs the same one-shot readiness gate as `setup-check`, then runs
until every market is steady, prints each bootstrap market's final report, and exits, leaving its offers live
(see [Run](#run)). `morpho-quoter bootstrap --monitor` uses the same gate, repeats non-overlapping
cycles every minute, and performs owned-group cleanup after its shutdown signal.
`morpho-quoter ladder --monitor` similarly repeats at the shortest configured ladder cadence,
streams cycles, and cleans active owned ladder groups after shutdown. In either command, `--verbose`
adds what each market observed to the printed report (see [Run](#run)). Version output,
`setup-check`, and invalid usage never start either writer.

Configuration is validated once when it loads, so invalid configuration stops the bot before either
writer starts. Reference and decision failures trigger a strategy-wide hard halt;
an ordinary position-read failure requests market-local invalidation and permits other markets to
continue. Receipt polling is bounded independently by `TRANSACTION_RECEIPT_TIMEOUT_MS`. Read-only
mode retains the same decisions and fresh prospective whole-book comparison but logs every requested
mutation and graceful-cleanup operation instead.

### Ladder fields and formulas

Each `ladder` entry has a unique allowlisted `marketId`. Rates are integer BPS and asset/exposure
amounts are exact raw loan-asset units. `quotePremiumBps` and `sizeSkewBps` are signed; all other
integer fields are nonnegative or positive as shown below. `targetRate` defaults to
`{ strategy: "variable_rate_avg" }`, `maturityPremium`, `inventorySkew`, `sellOnlyFrom` and `debt`
may be omitted entirely, and `bookCrossedCooldownSeconds` defaults to three loop intervals; every
other field in each entry is required.

| Field                        | Unit / behavior                                                                                                                                                                                                      | Validation                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `marketId`                   | 0x-prefixed 32-byte Midnight Market ID quoted by this entry.                                                                                                                                                         | Required, unique across the array, and present in `MARKET_IDS`.                                                                                                                                                                                             |
| `targetRate`                 | Target-rate method used as reference `R`.                                                                                                                                                                            | `variable_rate_avg`, or `hardcoded` with positive `hardcodedRateBps`; defaults to `variable_rate_avg`.                                                                                                                                                      |
| `quotePremiumBps`            | Signed BPS added to the fresh reference rate before the ladder spread is applied. Positive moves both sides higher; negative moves both lower.                                                                       | Signed decimal integer; the resulting funded rungs must remain inside the configured rate range.                                                                                                                                                            |
| `maturityPremium`            | Optional premium function of the market's time to maturity added to the effective center on top of `quotePremiumBps`.                                                                                                | Object with `shape: 'linear'`, positive `premiumPerYearBps`, optional positive `maximumPremiumBps`.                                                                                                                                                         |
| `spreadBps`                  | Full distance in BPS between the nearest lower and higher rates. Each nearest rung is half this value from the center.                                                                                               | Positive and even, so each half-spread is an exact integer BPS value.                                                                                                                                                                                       |
| `stepBps`                    | Additional BPS between successive rungs on the same side, moving farther from the center.                                                                                                                            | Positive.                                                                                                                                                                                                                                                   |
| `rungCount`                  | Maximum number of rungs constructed on each side before capacity and minimum-size filtering.                                                                                                                         | Positive safe integer no greater than `512`.                                                                                                                                                                                                                |
| `sizeSkewBps`                | Signed change to each successive rung's allocation weight from the base weight `10000`. Positive favors outer rungs; negative favors inner rungs.                                                                    | Signed decimal integer; every configured rung weight must remain positive.                                                                                                                                                                                  |
| `lowerRateBudgetAssets`      | Maximum raw assets allocated across lower-rate rungs. This side posts reduce-only borrow-side sells and is additionally capped by the maker's accrued market credit.                                                 | `0` for a lend-only ladder, which never sells and holds the credit it buys to maturity; otherwise at least `minimumOfferAssets`.                                                                                                                            |
| `higherRateBudgetAssets`     | Maximum raw assets allocated across higher-rate rungs. This side posts lend-side buys and is additionally capped by available balance, allowance, and exposure.                                                      | Positive and at least `minimumOfferAssets`.                                                                                                                                                                                                                 |
| `targetMarketExposureAssets` | Raw cap for credit plus reserved lend-buy liquidity in this market. It caps only the higher-rate, exposure-increasing side.                                                                                          | Positive and no greater than `maximumTotalExposureAssets`.                                                                                                                                                                                                  |
| `maximumTotalExposureAssets` | Raw cap for credit plus reserved lend-buy liquidity across all configured markets. It caps only the higher-rate, exposure-increasing side.                                                                           | Positive.                                                                                                                                                                                                                                                   |
| `minimumOfferAssets`         | Smallest raw size permitted for any emitted rung. Capacity funds the closest rungs first and omits a side or outer rungs that cannot each meet this floor.                                                           | Positive and no greater than either non-zero side budget. At least the Router's minimum offer size on the chain: 10.00148 USDC on Base, so `11000000` clears it.                                                                                            |
| `groupMode`                  | Consumption-cap grouping: `shared-rung` creates one independent group per rung; `per-book` creates one shared group for all funded rungs on each side.                                                               | Exactly `shared-rung` or `per-book`.                                                                                                                                                                                                                        |
| `loopIntervalSeconds`        | Requested delay between completed monitor cycles for this market set; the monitor polls every market at the shortest configured value, capped at 60 seconds.                                                         | Positive integer no greater than `2147483`, keeping the millisecond delay within the runtime timer limit.                                                                                                                                                   |
| `bookCrossedCooldownSeconds` | Seconds one side of the resting ladder waits between replacements triggered by a third party crossing it. Anchored to the block timestamp the replaced publication was prepared at, and held in process memory only. | Optional positive integer no greater than `2147483`; defaults to three times `loopIntervalSeconds`.                                                                                                                                                         |
| `movementToleranceBps`       | Inclusive center-rate deadband. An existing center is retained until the effective center moves by strictly more than this value; capacity resizing still applies.                                                   | Nonnegative.                                                                                                                                                                                                                                                |
| `minimumRateBps`             | Inclusive hard minimum for every funded final rung after premium, spread, and step offsets. A rung below it is omitted, not clamped.                                                                                 | Nonnegative and strictly less than `maximumRateBps`.                                                                                                                                                                                                        |
| `maximumRateBps`             | Inclusive hard maximum for every funded final rung after premium, spread, and step offsets. A rung above it is omitted, not clamped.                                                                                 | Positive and strictly greater than `minimumRateBps`; the complete static ladder shape must fit.                                                                                                                                                             |
| `inventorySkew`              | Optional lend-rate skew that raises every higher-rate rung with the face credit held in this market; lower-rate rungs never move. See [Inventory skew](#inventory-skew).                                             | Object with positive `unitsPerStep`, optional nonnegative `neutralCredit` (default `0`), and optional positive `maxSkewBps` no greater than `maximumRateBps − minimumRateBps`.                                                                              |
| `sellOnlyFrom`               | Optional UTC time from which the market only sells. From 300 seconds before it, its lend room is zero, so it cancels its buys and leaves any shared buys while its sells keep reselling its credit.                  | `YYYY-MM-DDTHH:MM:SSZ`, such as `'2026-12-11T00:00:00Z'`, after 1970; not with `debt`. See [Sell-only date](#sell-only-date).                                                                                                                               |
| `debt`                       | Optional borrowing limit: the lower-rate sells may borrow against loan-asset collateral supplied by hand. See [Loan-as-collateral markets](#loan-as-collateral-markets).                                             | Object with both a positive `maximumDebtUnits`, in face units, and a non-negative safe integer `stopBorrowingBeforeMaturitySeconds` (`'0'` borrows until maturity). Needs a nonzero `lowerRateBudgetAssets`; not with `sellOnlyFrom` or `sharedLendBudget`. |

The rung limit bounds local allocation to 1,024 offers for a two-sided ladder, a height-10 tree
below the Midnight SDK's height-20 protocol limit.

#### Shared ladder

`ladder` may be a mapping: every field above except `marketId`, `inventorySkew`, `sellOnlyFrom` and
`debt`, plus an optional `collateralSpreadBps`, shared by each entry of its `markets` list. An entry
names its `marketId` and may replace any shared field whole, but not remove one, so `inventorySkew`,
`sellOnlyFrom` and `debt` are set per entry only. After inheriting, each entry is validated exactly
as a list entry. A list of complete entries is the same form with nothing shared.

```yaml
ladder:
  targetRate: { strategy: 'hardcoded', hardcodedRateBps: '400' }
  quotePremiumBps: '0'
  maturityPremium: { shape: 'linear', premiumPerYearBps: '50', maximumPremiumBps: '100' }
  collateralSpreadBps: { default: '30', '0x4200000000000000000000000000000000000006': '0' }
  spreadBps: '20'
  # …every other field…
  markets:
    - marketId: '0x…'
    - marketId: '0x…'
      centerRateBps: '480'
    - marketId: '0x…'
      targetMarketExposureAssets: '1'
```

- `collateralSpreadBps` maps collateral token addresses to signed BPS, with an optional `default`. A
  market's spread is the highest among its collaterals, excluding its own loan token, which a
  loan-as-collateral market also lists. A collateral with no spread and no `default`, or a listed token
  that is no collateral of any market the table prices, refuses the configuration. The spread is added to `quotePremiumBps`. Collateral is read once at startup from
  the market, through an id-checked read that requires `MIDNIGHT_ADDRESS` to be the chain's
  canonical Midnight.
- `centerRateBps` (entry only) fixes the market's whole center: it replaces `targetRate`,
  `quotePremiumBps`, `maturityPremium` and `collateralSpreadBps`, and may not be set beside them.
- `sharedLendBudget: true`, shared or per entry, makes the markets one lend budget's members. An
  entry may set `false` to stay an ordinary ladder. There must be at least two members. Members must
  agree on `rungCount`, `sizeSkewBps`, `higherRateBudgetAssets`, `minimumOfferAssets` and
  `maximumTotalExposureAssets`, must use `groupMode: shared-rung`, and must not set `debt`. Rates,
  bounds, spread, step, `lowerRateBudgetAssets`, `targetMarketExposureAssets`, `inventorySkew` and
  cadence stay per market. A list entry may not set it.

An ordinary market publishes its own offers, and `maximumTotalExposureAssets` caps the total
across markets as it does for a list. The members of a shared lend budget publish together; see
[Shared lend budget](#shared-lend-budget).

For reference `R`, effective center `C = R + quotePremiumBps + maturity premium` (the maturity term
is zero without a `maturityPremium`; `quotePremiumBps` includes any collateral spread). With
zero-based rung `k`:

```text
lower rate = C - spreadBps / 2 - k * stepBps
higher rate = C + spreadBps / 2 + k * stepBps + S
```

`S` is the [inventory skew](#inventory-skew), zero without `inventorySkew`.

The complete static shape must fit between `minimumRateBps` and `maximumRateBps`. At runtime the
range is an admissibility envelope, not a clamp target: a rung whose final rate (after premiums,
skew, and own-bootstrap clearance) falls outside it is omitted together with its allocation, which
is never moved onto the surviving rungs, and a side left with no rung withdraws. A rate equal to a
bound is admissible, and the range is enforced again at the encoded tick, so tick rounding never
publishes an APR past a bound. A reference-rate excursion therefore thins or withdraws the ladder
but never halts the strategy. Tick APR steps widen toward maturity, so a range can come to hold no
aligned tick at all; that cycle cancels both sides and reports `publication-withdrawn` rather than
failing, and the ladder republishes once a tick fits again. A retained center is recentered only when
absolute effective-center movement is strictly greater than `movementToleranceBps`; capacity
changes still resize quotes inside that tolerance. For a lend-only ladder, only the lending
rungs have to fit: `(rungCount - 1) * stepBps` within the range.

A lend-only ladder stops new sells, not sells already on the book. To switch a writer to one:

1. Stop the old writer; its shutdown cancels the groups it owns.
2. Run maker-wide `invalidate`, which also cancels indexed groups no strategy owns, then confirm its
   receipt and that the maker book is empty.
3. Deploy the lend-only configuration.

A group that is neither indexed nor recorded as owned cannot be found, so a sell in it stays live
until it expires. Credit the ladder buys is held to maturity, and the matured-market flow is
unchanged.

A rung that would cross an offer already resting on the market book is repriced to the nearest tick
just clear of it, so a large reference move compresses the affected side against the best opposing
offer instead of quoting through it. That clearance is capped at the hard rate range: if the best opposing offer sits beyond `minimumRateBps` / `maximumRateBps`, no in-range
tick can clear it and the rung publishes at the bound, crossed, rather than outside the configured
rates. Publication refuses only a ladder that would cross an offer the maker itself owns, since that
is a self-trade; crossing a third party is a pricing concern, never a reason to fail the cycle. Own
bootstrap buys keep their own clearance and their deliberate tie at the bound.

Each rung's rate is rounded down to a tick on its own, and the rate each tick encodes moves with
time to maturity, so a spread narrower than one tick at the quoted rate would, from time to time,
put the inner buy and the inner sell on one tick. Every buy therefore sits at least one tick spacing
below the lowest sell the same publication places in its market, which only raises its rate. Sells
leave the `maximumRateBps` tick to buys, so the two sides fit a tick apart in any range that holds
two ticks; a two-sided publication in a one-tick range is still refused as a self-trade.

The clearance itself is exact and lives in tick space, so it never appears as a rate, and rate-space
quote drift stays governed by `movementToleranceBps` alone. Every cycle additionally reports, per
side, whether a third party currently crosses the ladder resting on the book and whether the
configured rate window could still clear it (`guardrail.book-crossed`). A book the reader cannot parse leaves that signal absent for the cycle and
never withdraws the ladder. An opposing offer smaller than `minimumOfferAssets` at its own tick is dust and never counts as crossing, so a free-to-post
offer cannot buy a cancel-and-republish every cooldown. A side that is crossed,
clearable, and past its `bookCrossedCooldownSeconds` upgrades that cycle's `rest` into a replacement
with reason `book-crossed`. The crossing is then re-evaluated inside the mutation queue from a fresh
book before anything is reserved, cancelled, or signed: a cross that has already gone mutates
nothing and the cycle reports `rest`. The cooldown is per side, lives in process memory, is anchored
to the block timestamp the publication was prepared at, and advances only on a replacement that was
applied — or logged, in read-only mode — so a failed replacement retries on the next cycle.
Crossed-and-unclearable is an operator condition rather than a bot condition: the book has left the
configured rate window, so the cross is reported and nothing is acted on.

`maturityPremium` makes the effective center a function of that market's remaining time to
maturity, so one bot can quote every configured maturity from one term structure: further maturity
= higher center. The initial `linear` shape resolves
`floor(premiumPerYearBps × secondsToMaturity / 31,536,000)` from the fresh onchain maturity and
latest block timestamp at every cycle, optionally capped by the inclusive `maximumPremiumBps`;
a market at or past maturity contributes zero. The resolved term is added on top of the signed
static `quotePremiumBps`, and the premium decays as maturity approaches; `movementToleranceBps`
absorbs that slow decay exactly like reference movement, so a retained center rests until the
decayed effective center escapes the inclusive deadband. Additional function shapes may be added
later; `shape` selects the active one. Both target-rate strategies compose with it — a `hardcoded`
reference with a maturity premium still decays along the curve, and its load-time shape check only
rejects a shape that no attainable premium can place fully inside the hard bounds (a transiently omitted
rung is documented runtime behavior). Omit the object entirely to keep today's static-center
behavior.

“Lower” and “higher” describe rates, not protocol `buy`/`sell` flags. Because Midnight price is
inverse to rate, lower-rate rungs are encoded as borrow-side `sell` offers and higher-rate rungs as
lend-side `buy` offers. Every bot-created lower-rate offer has `reduceOnly: true`, so a fill may
unwind the maker's existing credit but cannot increase maker debt. Explorers may still label that
offer simply as “borrow”; use the tick-derived APR rather than the side label as the rate.

Rung weight `k` is `10000 + k * sizeSkewBps`, and every weight must stay positive. Positive skew
weights outer rungs more heavily; negative skew weights inner rungs more heavily. Each configured
`lowerRateBudgetAssets` / `higherRateBudgetAssets` is first capped by its fresh side capacity. The
target-market and strategy-total exposure capacities additionally cap only higher-rate lend buys;
lower-rate reduce-only borrow sells are capped by accrued credit and do not consume new lend
exposure. A side below `minimumOfferAssets` emits no offer. Otherwise the allocator funds as many
rungs as can each satisfy the floor, always selecting the closest-to-market rates first, reserves the
floor for each, distributes remaining assets by weight, and assigns integer remainder to the
outermost funded rung. Hard-rate bounds apply to every nonzero rung that can be published; an
exhausted side cannot trigger a bound failure. `targetMarketExposureAssets` must not exceed
`maximumTotalExposureAssets`.

The ladder is state reconciliation, not a collection of independently refilled orders. Every
one-shot `ladder` invocation and every non-overlapping `ladder --monitor` cycle:

1. Reads fresh market credit, wallet balance, allowance, market and strategy exposure, active owned
   groups, group consumption, and the configured target rate (including Blue history only for
   `variable_rate_avg`, and the market's fresh time to maturity only when a maturity premium is
   configured).
2. Reconstructs the remaining active quote. A partially consumed group contributes only its
   remaining assets, and a fully consumed indexed group contributes no rung. A persisted group that
   has not appeared in the eventually consistent API remains pending-active so the bot cannot
   publish an unsafe duplicate while indexing catches up.
3. Generates a complete desired quote from the current capacities and configuration. If the center
   remains inside `movementToleranceBps`, the active center is retained while sizes are still
   recalculated from fresh inventory.
4. Compares the complete active and desired quotes, then selects one decision:

| Decision       | Condition                                                                                                                                                                             | Mutation                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publish`      | No active ladder remains and at least one side can fund an offer.                                                                                                                     | Publishes one fresh complete tree. The cycle reports `action: "publish", reason: "publish"`.                                                                                              |
| `rest`         | Active and desired quotes are exactly equal, or neither an active nor a fundable desired quote exists.                                                                                | Submits no transaction.                                                                                                                                                                   |
| `resize`       | An active ladder exists, its center remains inside tolerance, but fresh sizes, funded rung count, side availability, or grouping have changed.                                        | Replaces the complete market ladder and reports `action: "replace", reason: "resize"`.                                                                                                    |
| `recenter`     | The absolute movement from the active center to the fresh effective center (reference plus quote and maturity premiums) is strictly greater than `movementToleranceBps`.              | Recalculates rates and sizes, replaces the complete ladder, and reports `action: "replace", reason: "recenter"`.                                                                          |
| `book-crossed` | An active ladder exists, its quote is otherwise unchanged, and a third party crosses one side of it inside the configured rate window, past that side's `bookCrossedCooldownSeconds`. | Rechecks the crossing under the mutation lock, then replaces the complete ladder and reports `action: "replace", reason: "book-crossed"`; a cross that has gone reports `action: "rest"`. |

`movementToleranceBps` controls only rate movement. It never suppresses a capacity-driven `resize`.
For example, a retained center can stay at 4.22% while a fill changes five higher-side rungs from
200 USDC each to 160 USDC each.

A replacement is market-wide rather than rung-local. The bot prepares and validates the future tree,
confirms cancellation of every remaining active group for the market, then publishes the complete
replacement tree through the kernel and waits for its receipt. Every publication uses the fresh block timestamp, producing new content-addressed group
IDs instead of reusing consumed IDs. This means an unchanged rung also receives a new group ID when
another rung causes a resize or recenter.

Preparation reads for itself: the latest head with the maker's offer groups and the market's book,
then the market and every known group's consumption at that head. Both strategies assess the same
complete book there and in each poll: the takeable book, the maker's indexed groups, and the
bootstrap and ladder offers the API has not indexed yet, each own group live only while the
chain shows it uncancelled with units left at that block. A book that cannot be read fails the
preparation. A head older than the decision's world block, or than one a world poll read before the
preparation finished, fails it with
`adapterOperation: "head-behind-world"`, which keeps what is live and prepares again on a later
poll.

Monitoring is interval-based rather than fill-event-driven. With `loopIntervalSeconds: "60"`, a
consumption is normally reconciled by the next cycle after the current cycle and interval finish;
provider reads and receipt confirmation add to that wall-clock time. A direct one-shot `ladder`
command reconciles until every market is steady, then exits.

#### Shared lend budget

The members of a `sharedLendBudget` quote one lend budget together, under one controller key,
`ladder:<keccak256 of the sorted member ids>`. Rung `k`'s buys in every member form one Midnight
group with one cap, so a taker can sweep the whole budget from any member, and a fill in one member
reduces what every member shows. Sells stay per member: reduce-only, sized from that member's
credit and `lowerRateBudgetAssets`, one group per rung in that market.

The budget is sized from the member with the least room:

- A member's room is the least of its cash capacity, its market and total capacities, and its
  `targetMarketExposureAssets` and `maximumTotalExposureAssets`.
- `C` is the least room of any posting member, and `B = min(higherRateBudgetAssets, C)`.
- `B` is spread over the rungs with the shared sizing fields, at the largest member's offer floor.
- Rung `k` is published only if every posting member can quote it inside its bounds at a tick
  distinct from its last published rung. Otherwise rung `k` is left out for every member, and its
  slice is not moved to another rung.

Each member prices its rungs from its own reference, center, spread, step and inventory skew.

A member leaves the buys while it is matured, sell-only (from 300 seconds before its
`sellOnlyFrom`), or its loss-factor guard halts lending; a matured member's sells are withdrawn. A
failed read of any member withdraws the buys, and that member's sells when its market or its live
book cannot be read; the failure is reported under the desk and counts toward its failure budget. A
member whose reference is not yet read makes the desk wait, and a failed or stale reference halts
the bot. A desk never replaces for a crossed book, though every publication still clears the book.

While `REDEEM_WITHDRAWABLE` is on, the first member with withdrawable credit redeems it at par in
place of a replacement, and the desk replaces once the redemption lands. Like a single market, the
desk then redeems again, its next member included, only once it rests on the newest read requested
since or sends the act such a read decided. A desk redeems nothing while a member's read fails, so
that failure still counts. A replacement that withdraws a lend-halted or matured member's offers
goes first, and the desk redeems once it rests.

An operation parked between its stages sends no successor while its preparation is pending or
fails, or while a member or reference read cannot be used. It then ends at its stage deadline and
compensates what it exposed, and the desk prepares afresh. An ordinary ladder behaves the same
way.

#### Components and replacement

A desk's offers are split into components. An ordinary ladder is one component, `ladder`, so any
change replaces the whole ladder, as before. A shared desk has `buys`, the shared buys, and
`sells:<marketId>` for each member.

A component rests while it still desires what it last settled, every group it funded is live and
untaken, and it holds no other group. Otherwise it changes, and one operation replaces every
changed component: it cancels their groups, then publishes their new groups in one tree. Resting
components stay on the book under the publication that created them.

| Event                           | Components replaced               |
| ------------------------------- | --------------------------------- |
| A sell fills in one member      | That member's sells               |
| A buy fills                     | The buys, and that member's sells |
| One member recenters            | The buys, and that member's sells |
| A member's inventory skew moves | The buys                          |
| A fully filled rung retires     | The component that funded it      |

Other rules:

- A result with nothing left to publish is accepted once any cancellation it needed lands, and is
  not prepared again until its desire changes.
- While an operation runs and its target no longer equals the desire, its successor carries every
  component the running tree publishes beside every changed one. Superseding compensates
  everything the running plan exposed, so the successor republishes or retires each of them. A
  successor with nothing to publish is a cancellation that carries the target.
- A withdrawal while an operation runs, such as for a failed member read, also retires every
  component the running tree publishes, since superseding the operation compensates all of it.
  The next operation republishes the components still wanted.
- A group being withdrawn outside an operation, by the dead-man switch or a compensation, stays
  reserved and blocks any new replacement until it resolves.
- A replacement that is only proposed keeps every live group affirmed; only an admitted
  operation's cancellations leave the affirmed set.
- Every component that prices a member uses that member's one center, so a recentered member's
  components are replaced together.
- Preparation refuses a tree when one transaction could not cancel everything the desk would hold
  after it publishes (`oversized-cancellation`).
- What each component last settled lives in process memory. Startup withdraws every group an
  earlier run left, so nothing needs it after a restart.

#### Binding member

The member whose room sets `C` binds every member. A desk's `cycle.completed` names it as
`bindingMarketId`, with that room as `bindingCapacityAssets`. Credit that lend-side fills pile into
one member shrinks the shared depth everywhere until you relieve that member:

- let its sells fill, selling the credit back;
- let it mature, which takes it out of the buys;
- raise its `targetMarketExposureAssets`; or
- park it with `sharedLendBudget: false` on its entry, which makes it an ordinary ladder.

When the binding room is the cash or the total, raising one member's cap does not help.

#### Cost of a replacement

The table measures five rungs per side with the Midnight SDK. Publish is intrinsic calldata gas,
including the 21k base. Cancel is computed as groups × 22.1k cold storage writes. Neither figure is
a full `estimateGas`, and neither is the bound the bot checks before it publishes (see
[Cancellation bound](#cancellation-bound)).

| Event                                                  | Members | Cancel (computed) | Publish (intrinsic) | Whole-desk bound checked   |
| ------------------------------------------------------ | ------- | ----------------- | ------------------- | -------------------------- |
| Buy fill or recenter (buys and one market's sells)     | 2       | 221k              | 53k                 | 630k                       |
| Buy fill or recenter                                   | 5       | 221k              | 76k                 | 1.23M                      |
| Buy fill or recenter                                   | 10      | 221k              | 116k                | 2.23M                      |
| Sell fill in one market, shared budget unchanged       | any     | 111k              | 35k                 | 30k + 200k × (members + 1) |
| Republish everything (startup, every member recenters) | 10      | 1.2M              | 210k                | 2.23M                      |

The last column is the bound preparation checks before publishing: `30,000 + 40,000 ×` every group the desk holds afterwards, not just the groups the event replaces. At five rungs per side that is `5 × (members + 1)` groups, so a 10-member desk needs 2.23M even to replace one market's sells.

#### Cancellation bound

Before it publishes, preparation checks that one transaction could cancel every group the desk
would hold afterwards: the groups it keeps plus the new ones. The fail-closed path may have to
cancel all of them at once, so a desk whose groups could not be cancelled in one transaction is
never published. The check fails with `adapterOperation: "oversized-cancellation"`, and the next
poll prepares again.

The check is a conservative estimate, not an `estimateGas`:

- gas: `30,000 + 40,000 × groups` must fit the signing limit for the cancellation, which is
  `MAX_BATCH_CANCELLATION_GAS` for two or more groups and `MAX_CANCELLATION_GAS` for one;
- data: the encoded multicall must fit `MAX_BATCH_CANCELLATION_DATA_BYTES`.

It applies to ordinary ladders too. A `shared-rung` ladder holds up to one group per funded rung on
each side, and a `per-book` ladder holds two. The largest desk a gas limit `L` admits holds
`floor((L − 30,000) / 40,000)` groups: at `MAX_BATCH_CANCELLATION_GAS=1000000`, that is 24 groups,
so a `shared-rung` ladder of up to 12 rungs per side. A shared desk holds one group per buy rung
plus one per sell rung in each member.

Set `MAX_BATCH_CANCELLATION_GAS` to at least `30,000 + 40,000 ×` the most groups any desk can hold,
and to at least a fork `estimateGas` of that cancellation. Set `MAX_PUBLICATION_*` from a fork
`estimateGas` of the largest tree a desk publishes.

#### Shared-rung consumption and inventory movement

`shared-rung` creates an independent consumption cap and group ID for every funded rung. A fill
reduces only that group's remaining amount onchain, but the next cycle recalculates the complete
ladder. Partial consumption normally triggers `resize` too: if one 200 USDC rung has 150 USDC left
while fresh side capacity calls for five 190 USDC rungs, the active and desired quotes differ.

Consider 2,000 USDC split initially into 1,000 USDC of market credit and 1,000 USDC of wallet cash,
with five equal rungs per side and these inventory-responsive limits:

```json
{
  "lowerRateBudgetAssets": "2000000000",
  "higherRateBudgetAssets": "2000000000",
  "targetMarketExposureAssets": "2000000000",
  "maximumTotalExposureAssets": "2000000000"
}
```

The initial quote can allocate 200 USDC to each of five lower and five higher rungs. If a 200 USDC
higher-rate lend offer is consumed, approximately 200 USDC moves from wallet cash into market
credit. The next desired quote becomes:

```text
before fill: lower 1,000 = 5 × 200; higher 1,000 = 5 × 200
after fill:  lower 1,200 = 5 × 240; higher   800 = 5 × 160
decision:    replace / resize
```

If both configured side budgets were instead 1,000 USDC, the lower side would remain capped at
1,000 USDC despite the increased credit, while the higher side would shrink to 800 USDC:

```text
after fill: lower 1,000 = 5 × 200; higher 800 = 5 × 160
```

A lower-side reduce-only fill moves inventory in the opposite direction: market credit falls and
wallet cash rises, so the lower side can shrink while the higher side grows, subject to its budget,
allowance, target-market exposure, and total-exposure caps.

`rungCount` is a maximum, not a guaranteed count. With five configured rungs, zero skew, and a 101
USDC minimum, decreasing capacity produces approximately:

| Fresh side capacity | Funded rungs | Equal allocation                            |
| ------------------- | ------------ | ------------------------------------------- |
| 1,000 USDC          | 5            | 200 USDC each                               |
| 800 USDC            | 5            | 160 USDC each                               |
| 500 USDC            | 4            | 125 USDC each                               |
| 400 USDC            | 3            | About 133 USDC each, plus integer remainder |
| 100 USDC            | 0            | Side omitted because it is below the floor  |

The closest-to-market rungs are funded first when capacity cannot support the full count.

#### Per-book consumption

`per-book` creates one shared consumption group for every funded lower-side offer and a separate
shared group for every funded higher-side offer. It never creates one group spanning both sides.
All offers on one side can consume the same side-total cap, so a fill at any one rate reduces the
capacity available through every rate in that group.

For three higher-side rates sharing 300 USDC:

```text
4.47% ─┐
4.57%  ├─ higher group H: 300 USDC total
4.67% ─┘
```

If 120 USDC executes at 4.47%, only 180 USDC remains collectively across all three offers. Because
otherwise identical rational takers prefer the best rate and that offer can consume the complete
shared cap, the worse same-side rates generally have no execution incentive. `per-book` is therefore
a set of alternative prices under one side limit, not strict price-level depth. Use `shared-rung`
when each rate must reserve a distinct amount and execution should move through successive levels.

#### Inventory skew

Without `inventorySkew`, every fill forces a `resize` that refills the higher side from its nearest
rung at an unchanged center. A taker who repeatedly takes only the nearest buy therefore lends the
maker's whole budget at the nearest rate instead of the rate one sweep of the same size would pay:
in one audited run, about 491,000 of 500,000 USDC was lent at the nearest rung.

`inventorySkew` makes the higher (lend) side behave as a supply curve whose marginal rate rises
with the inventory held. Every higher rung gains the same skew `S`:

```text
S = min(maxSkewBps, floor(stepBps × max(0, credit − neutralCredit) / unitsPerStep))
```

`credit` is the maker's face credit in the market from the block-pinned exposure snapshot,
including credit a position bootstrap acquired, so the rule needs no history, clock, or new state.
`S` is added after the retained or fresh center is chosen, and the usual range check still applies: a buy
past `maximumRateBps` is omitted and counted on `guardrail.rate-omitted`. The center's meaning and
recentering are unchanged, and `targetRateBps` still excludes the skew.

Only lend rates respond to inventory; lower-rate sells never move, so the ladder never offers held
inventory more cheaply. That is what keeps the skew free of round trips. A taker who sells credit to
the ladder receives a rate of at least `C + spreadBps / 2`, and can buy it back only from sells at
most `C' − spreadBps / 2`, where `C'` is the retained center or one a reference move beyond
`movementToleranceBps` recentered. The buy-back costs at least `spreadBps − movementToleranceBps`
plus settlement fees, whatever the fill size or group mode. A sell fill lowers `credit`, so the buys
move back toward the base curve.

Because the skew never moves a sell, it adds no round trip to inventory from any source, including a
same-market position bootstrap. It does not remove one that exists without it: sells clear a
bootstrap buy only while that buy is live, so once a taker consumes the bootstrap, the ladder may
resell that credit below the bootstrap's price. The bootstrap and the ladder are separate phases,
and that transition loss is accepted. In the other direction, a bootstrap buy still clears every
resting sell on its market, the ladder's included: while the ladder sells above the bootstrap's
desired rate, an `autoRefill` buy is repriced to 10 BPS above the highest-rate sell, or withheld for
the cycle when that exceeds the bootstrap's `maximumRateBps`.

With five higher rungs of 20,000 USDC, 10 BPS apart from 5.10%, one year to maturity, 500,000 USDC
of exposure room, and a taker who takes the whole nearest buy every cycle (credit accrues as face,
so about 471,000–476,000 USDC is lent before the room is used):

```text
without inventorySkew:                every fill at 5.10%           spend-weighted 5.10%
unitsPerStep = face of one 20k rung:  fill k near 5.10% + k × 0.10%  spend-weighted ≈ 6.24%
one sweep of the same size:           rung k at 5.10% + k × 0.10%    spend-weighted ≈ 6.23%
```

Set `unitsPerStep` to one rung's face, which is the face credit its assets buy at the nearest
buy's price, about `assets × (1 + rate × years to maturity)`, so the outer buy rungs behave as real
depth: once a taker has lent against the nearest rung's worth,
the next cycle's nearest buy prices where the second rung was. A larger value flattens the curve and
a smaller one steepens it. `neutralCredit` is inventory held at the base curve; for a market shared
with a position bootstrap, use that bootstrap's `creditTarget` so its acquired inventory does not
skew the ladder. `maxSkewBps` bounds the skew. All three are pricing intent, not safety bounds: the
exposure caps still bound size.

Under `per-book`, one offer can consume the whole side's shared cap in a single fill (see
[Per-book consumption](#per-book-consumption)), so the skew cannot price depth inside that fill; it
raises the next cycle's rates once the fill lands. Use `shared-rung` when the curve must apply
inside one sweep.

With `inventorySkew` configured, a missing or negative credit observation fails the decision and
halts the strategy with `ladder-decision-failed`, so the ladder never lends at the unskewed rate by
accident. Every such cycle emits `inventory-skew.observed` and gauges
`quoter_bot.market.inventory_skew_bps`, and a `--verbose` report shows `diagnostics.inventorySkew`
(`inventorySkewBps`, `skewClamped`, `creditAssets`, `neutralCredit`). Omit the object entirely to keep today's quotes exactly.

Safety failures are separate from the four normal decisions. Reference or decision failure
requests a strategy-wide hard halt; a market-state read failure requests market-local
invalidation. A failed or halted monitored cycle stops the loop and still attempts exhaustive owned
group cleanup. In a writer, that cleanup is the one retry of a hard halt whose cancellation threw.
If it fails too, the monitor exits with `reason: "cleanup-failed"`: cancellation is unproven, so
treat owned offers as fillable until `invalidate` confirms them.
`SIGINT` and `SIGTERM` let the in-flight cycle finish and then cancel every remaining active owned
ladder group before the monitor reports `status: "stopped"`.

`LADDER_MARKETS` is exact JSON with the same fields. Every integer-valued property — including the
nested `maturityPremium` and `inventorySkew` integers — must be a quoted decimal string; JSON number tokens, floats,
exponents, malformed values, unknown fields, duplicate markets, and markets outside `MARKET_IDS`
are rejected, and `maturityPremium.shape` remains the JSON string `"linear"`. The variable replaces
the YAML list before semantic validation, so a valid environment list can replace semantically
invalid YAML while YAML parser hazards still fail closed.

### Units of each limit

Every exposure limit and offer budget is meant as face credit, the credit units a buy acquires and
that repay one raw loan asset each at maturity; wallet cash, allowance, a callback's Blue supply, and
`minimumOfferAssets` are loan assets.

| Limit                                                                                                       | Unit                              |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `creditTarget`, `acceptanceAssets`                                                                          | Face credit, compared with credit |
| `targetMarketExposureAssets`, `maximumTotalExposureAssets`, `maximumMarketExposure`, `maximumTotalExposure` | Face credit plus reserved buys    |
| `lowerRateBudgetAssets`, `higherRateBudgetAssets`, `offerSize`                                              | Face credit, the offer's cap      |
| Wallet balance, allowance, callback supply, `minimumOfferAssets`                                            | Loan assets                       |

Every offer is capped in credit units (`maxUnits`), so a group acquires exactly its cap in face and
every face limit holds. A units buy pays at most one loan asset per unit, since no tick prices above
one. `minimumOfferAssets` becomes the fewest units worth that much at the configured maximum rate,
so every rung still clears the Router floor. Wallet cash is reserved for each buy group as its
remaining units priced at its highest buy tick, rounded up, or at face for a group the API has not
indexed; `makeLend` reserves the same bound. Capacity, reservation, and exposure-cap fields in monitoring are face
credit, like `creditAssets`.

A cash-capped buy (`maxAssets`) cannot be bounded in face: a take whose asset amount rounds to zero
still adds credit, even once the cap is used up. So any known cash-capped buy that is not cancelled
fails the exposure snapshot with `adapterOperation: "cash-capped-buy-group"`, and the bot lends
nothing until it is cancelled with `morpho-quoter invalidate <group>`.

### Upgrading to unit-capped offers

Every offer is capped in credit units, so `OFFER_CAP_KIND` and YAML `markets.offerCapKind` are
retired, and the bot refuses a configuration that still sets either. Unset both. Every release that
accepted them predates the kernel, so follow [Upgrading to the kernel](#upgrading-to-the-kernel)
to upgrade from one. An indexed cash-capped buy that survives halts lending until it is cancelled;
see [Units of each limit](#units-of-each-limit).

### Upgrading to the kernel

This is a major version: the bot signs only through the kernel, and the kernel ledger replaces the
earlier strategy state. Every command fails at startup with `StrategyStateVersionError` while a
pre-kernel state file (`0x….json`) remains in the state directory, because no kernel owns the
groups it names. The chain is unquoted from step 1 to step 5, so announce the window and silence the
chain's liveness alerts for it. To upgrade one chain:

1. Stop the running bot. Its shutdown cancels every offer group it owns.
2. With the earlier version, run `invalidate --readonly` and confirm that no offer group remains;
   cancel any survivor with its `invalidate`, including `invalidate <group>` for a group the API has
   not indexed yet. The state file is the only record of an unindexed group.
3. Delete the `0x….json` files from `$XDG_STATE_HOME/morpho-quoter-bot`: by default
   `~/.local/state/morpho-quoter-bot`, and `/state/morpho-quoter-bot` under Compose and Helm. Keep
   the volume: the kernel ledger and the journal live there from now on.
4. Set `KERNEL_ENROLLMENT=enrolling`, and unset `PRIORITY_FEE_GWEI` (YAML `setup.priorityFeeGwei`):
   the kernel tips from the chain's recent fees, and a start that still sets it refuses.
   `MAX_CONTINUOUS_FEE_CAP`, `FINALITY` and `JOURNAL_RUN_CAP_BYTES` are optional; their defaults
   keep the earlier behavior.
5. Start this version, and confirm `cycle.completed` records with `status` other than `failed`.
6. Once it has started, set `KERNEL_ENROLLMENT=enrolled` for every later start. An enrolled start
   that finds no ledger refuses to start rather than quoting blind.

Before the deploy, update dashboards, alerts and standard-output consumers for what changed since
0.x, then check them against [Better Stack observability](#better-stack-observability):

- `guardrail.book-cleared` is gone.
- `cycle.completed` drops `durationMs` and `snapshotErrorOperation`, and fires for each market a
  poll reports and each act outcome rather than once per workflow cycle, so count and rate alerts
  change meaning.
- `transaction.settled` comes from the act's kernel outcome once its plan settles, not from the
  bot's own receipt wait.
- The standard-output records `bootstrap.transaction-submitted`, `ladder.transaction-submitted` and
  `readonly.make` are gone; `cycle.completed` and `kernel.notice` carry what they reported.

### Rolling back past `midnight-offers@6`

This version records the groups it publishes under validator `midnight-offers@6`, which accepts
ledgers from `@2` to `@5`. An earlier release registers `midnight-offers@5` or older and does not
accept `@6`, and the kernel refuses at startup a ledger holding a version no validator accepts
([kernel SPEC §9.1](../../framework/kernel/SPEC.md#91-contract), "Versioning"). An earlier release
cannot start on a ledger that still holds an entry this version wrote. To roll back one chain:

1. Stop the running bot. Its shutdown cancels every offer group it owns.
2. Run `invalidate --readonly` and confirm that no offer group remains; cancel any survivor with
   `invalidate`, or `invalidate <group>` for a group the API has not indexed yet.
3. Check that the last run's `kernel.stopped` record has `outcome: clean`. The preview in step 2
   doesn't show open nonce records, but a clean stop leaves the ledger with no unretired entry and
   no nonce record
   ([kernel SPEC §10](../../framework/kernel/SPEC.md#10-recovery-controller-and-lifecycle)). A
   targeted `invalidate <group>` writes no `kernel.stopped` record and can exit before its
   cancellation is final, so after one the record from step 1 no longer covers the ledger. After
   one, or after an `unsafe` stop, start this version again so it recovers what the ledger holds,
   then go back to step 1.
4. Keep the ledger, `kernel-<chain>-<signer>.json`, and start the earlier version on it with
   `KERNEL_ENROLLMENT=enrolled`.

### Exposure guarantee

Sizing and replacement read exposure from one snapshot: accrued credit on every allowlisted market,
wallet balance and allowance, or a callback's Blue supply in their place, and onchain consumption
of every known maker buy group, all pinned to one block. Only group ids, caps, markets, and buy ticks come from the Morpho API. A group is capped in
either loan assets (`max_assets`) or credit units (`max_units`); a group with both or neither fails
closed, and a units-capped buy reserves its remaining units as exposure and those units priced at
its highest buy tick as cash. A group at the protocol cancellation sentinel counts as zero, and an unindexed durable group
without a persisted cap fails closed.

The kernel ledger records every group's offers, and so its size in credit units. A cash-capped buy stays takeable for
fills that round to zero assets after its cap is used up, so the bot cancels every owned buy before
forgetting it; a sell is done at its cap.

A replacement cancels the old groups before publishing, and an old buy can fill until its
cancellation lands. So after the cancellations confirm, both strategies re-admit the prepared buy
against a fresh snapshot at a block B at or after every cancellation receipt. The guarantee: at B,
accrued credit plus the remaining face reservation of every known group plus the new buy is within
each configured limit, in the bot's current accounting. Reduce-only ladder sells are not re-admitted,
and a bootstrap offer that is retained unchanged is not re-admitted.

A buy that no longer fits is released unpublished. The cycle reports `status: "applied"`,
`action: "publication-withheld"`, `reason: "capacity-changed"` with the confirmed cancellations,
and the next cycle sizes afresh. A buy whose market loss factor no longer equals the accepted value
at B is withheld the same way with `reason: "loss-factor-mismatch"`. With `inventorySkew`
configured, a buy is withheld with `reason: "price-changed"` when the credit at B would publish any
planned buy at a higher rate, or push one past `maximumRateBps` so it would be omitted, because old buys filled while the cancellations
confirmed; the next cycle republishes at the fresh skew. The comparison is in rate space, so a rise
that tick alignment or book clearance would absorb still withholds for that one cycle. A lower fresh skew only leaves the buys
dearer than needed and is admitted. If no snapshot at or after B
can be read, the cycle fails at the
`reconcile` (ladder) or `decision` (bootstrap) stage with
`adapterOperation: "snapshot-unavailable"`; it counts toward the five-interval market failure
budget. Both emit `guardrail.publication-withheld`. Nothing signed leaves the process before this
check: ladder Ecrecover trees are validated unsigned and signed locally.

A bootstrap buy sized down by wallet cash or the remaining allowance can fall below the Router's
minimum offer size. That `MinOfferAssetsUsd` rejection happens at preparation, before anything is
reserved or sent, and is treated as no capacity: any resting bootstrap offer is cancelled and the
cycle reports `action: "publication-withheld"`, `reason: "below-minimum-offer"` and the Router's
`minimumAssets`, without counting toward the failure budget. The same rejection under any other
binding cap, and every other rejection, still halts the bot at the `decision` stage.

A shared buy group reserves once at its cap in the total, and in full against every member market
it spans. While the index omits its offer in any of those markets, it reserves cash at face. For a
shared desk the guarantee holds for every posting member: that member's credit, every reservation
in its market, and the new shared buys fit its market cap, and all of them fit the cash and the
total.

The guarantee assumes one writer per maker key, a complete initial maker inventory (every maker group
is indexed or held by the kernel), and that the first receipt is final. It makes no claim
after B beyond each group's cap: a units-capped group can still acquire its remaining
`maxUnits − consumed` of face, which B already counts.
Read-only and preview output is the pre-cancellation plan; it cannot predict fills during a real
cancellation.

#### Sell-only date

`sellOnlyFrom` hands a ladder market over to the next maturity without a config edit. The market
turns sell-only 300 seconds before it, the shortest offer life the Midnight API admits
(`min_duration` on every chain), so the ladder never posts a buy the API would refuse. From the
first reading at or after that block timestamp, the market's `targetMarketExposureAssets` counts as
zero: the next cycle replaces the ladder without its buys, and its sells keep reselling the credit
it holds. A shared lend budget drops the market from its buys and the other members keep buying.
`position.observed` records carry `sellOnly: true` from then on.

Every buy signed while `sellOnlyFrom` is set expires the second before it, or at maturity when that
comes first, so no buy fills at or after the configured date, whether or not the replacement has
landed or the bot is running. A preparation whose own block is already sell-only withdraws the
buys and publishes the rest, as for a side with no aligned tick, so a cycle that straddles the
boundary does not fail. Buys signed before the date was configured carry no such expiry, so check
that startup withdrew the earlier run's offers when you deploy the change. The date applies to the
ladder only: a `bootstrap` entry for the same market still buys. It cannot be combined with
`debt`, since a market that stops buying cannot repay new debt.

The date must come at least 300 seconds before the market's maturity, or setup readiness fails the
market's book. The switch then comes at least 600 seconds before maturity, so it can land up to 300
seconds late and still repost sells, which expire at maturity, that the API accepts. A switch
delayed further, by a restart or missed polls, meets the same API minimum as any ladder replacement
in a market's last 300 seconds.

#### Loan-as-collateral markets

On a Midnight Market that lists its own loan asset as a collateral, a ladder entry with
`debt: { maximumDebtUnits: '…', stopBorrowingBeforeMaturitySeconds: '…' }` publishes its sells
without `reduceOnly` until the borrowing cutoff. A fill consumes credit first and borrows the rest,
so the ladder quotes both sides with no bootstrap entry; `start` runs with an empty `bootstrap`
list. Buy fills repay debt before they add credit.

- **Sizing.** The lower side is `max(0, min(maximumDebtUnits, collateral × lltv) − debt)` face
  units, read with the rest of the exposure snapshot at one block. Credit is not counted: fees and
  loss-factor slashing can shrink it after publication, and every unit a fill cannot take from
  credit becomes debt, so counting it could carry debt past `maximumDebtUnits`. Every replacement cancels
  the market's old sells first. The framework pauses the plan until a fresh decision at or after
  cancellation still desires the same quote; changed debt or collateral changes that decision and
  supersedes the old tree before ratification or publication.
- **Borrowing cutoff.** Borrowing is open while the ladder market reading's block timestamp is before
  `cutoff = maturity − stopBorrowingBeforeMaturitySeconds`; a reading without a timestamp is
  closed. Borrowing sells expire at `cutoff`, so the cutoff second is the last one they can be
  taken, whether or not the bot is running; buys still expire at maturity. From the cutoff on, the
  ladder quotes as if `debt` were absent: reduce-only sells sized by credit, expiring at maturity.
  Crossing the cutoff republishes the whole ladder once. Preparation rechecks the cutoff at its
  own block and fails with `borrowing-closed` rather than publish a stale mode; the next cycle
  regenerates. `'0'` borrows until maturity. A borrowing republish just before the cutoff may be
  refused by the API's minimum offer duration; the market then fails until the reduce-only ladder
  takes over. Debt open at the cutoff is not repaid actively; reduce-only sells and buys keep
  working.
- **Collateral is manual.** The bot never supplies or withdraws collateral. Supply it to the maker's
  loan-asset slot with Midnight `supplyCollateral`; withdrawing it shrinks the sells on the next
  cycle. Debt is face value and never accrues, and the slot's oracle is constant, so a covered
  position cannot be liquidated before maturity even while the bot is down.
- **Readiness.** The `position-health` check fails when a configured market does not list its loan
  asset as collateral, prices it with any oracle but the pinned constant-`1e36` one (matched by
  runtime bytecode hash), or has an enter gate that refuses the maker; and when any allowlisted market carries debt without a `debt` block, so the block
  cannot be removed while debt remains. It warns, without failing, on debt above `maximumDebtUnits`
  (sells then stop borrowing until buys repay it) and on a matured market still carrying debt.
  Only allowlisted markets are read, so keep a market in `markets.allowlist` until its debt is
  repaid.
- **At maturity.** Sells expire and no new debt is possible, but nothing settles the debt by
  itself: at `lltv = 1` a liquidator earns nothing. Repay the debt and withdraw the collateral by
  hand, optionally together through a Midnight flash loan.

`debtAssets` and `debtCeilingAssets` on `position.observed` report the position each cycle
was sized from.

The Midnight signing validator permits borrowing sells only in configured debt markets, requires
unit caps, and reserves the cap once per consumption group as `debt:<marketId>`. The kernel's
reservation envelope is twice `maximumDebtUnits` so an old book and its planned replacement can
coexist during cancellation; the post-cancellation decision enforces the actual debt bound.

Before enabling this feature in production, verify that the Morpho API accepts collateral-backed
sells through its mempool validation. A rejection fails publication visibly.

### Funding buys from a Blue callback

With `callback` configured, every buy offer, ladder and bootstrap, names the callback and carries the
Blue Market's params as its callback data, the same across each group. A take of one has the
callback withdraw exactly the fill's assets from its own supply in that market for Midnight to pull,
instead of Midnight pulling them from the maker's wallet. No sell names a callback. Sells and
redemptions pay the maker, unless the [top-up](#topping-up-the-callback-from-the-signers-inflows)
has reduce-only sells and redemptions pay the signer. The offers validator refuses a buy that
names no callback, another callback or other data
([validators SPEC §6](../../framework/validators/SPEC.md#6-midnight-offers-blue-callback-and-inflows-to-the-signer)).

Lend offers size from the callback's supply where they sized from wallet cash: its supply shares in
the market, converted to assets at the snapshot's block as Blue's `withdraw` rounds them, down,
from Blue's stored totals. Interest accrued since the market's last update is left out, so the
figure can understate the supply but never overstates it. The maker's wallet balance and allowance
count for nothing, and loan assets in the wallet fund no offer until the maker supplies them to the
callback. Reservations, exposure limits and the [exposure guarantee](#exposure-guarantee) work as
they do with wallet cash: every live buy group, one the kernel ledger does not hold included,
reserves against the supply until it ends.

The market's withdrawable liquidity, its supply less its borrows, is reported but doesn't shrink
offers; a fill past it reverts, or the router caps it. The bot never withdraws from Blue and
supplies to it only through the top-up, so after the read the supply falls only through fills, a
Blue loss or the maker's own withdrawal. Each ladder cycle that isn't lend-halted
(`guardrail.lend-halted`), and each bootstrap cycle, reports the supply, the liquidity and the
maker's wallet balance on `position.observed`, and a read-only run reports the same.

Turning the callback on or off, or changing its market, is a restart. At start the kernel refuses a
ledger entry recorded under another callback or market and withdraws it, and startup waits for
that withdrawal to settle before it publishes, so no group the ledger holds is still takeable once
new offers go out. A group the ledger doesn't hold isn't covered, so stop the bot, run
`invalidate --readonly` and cancel any group it still lists with `invalidate`, or
`invalidate <group>` for a group the API has not indexed yet, before you start with the new
settings.

A live buy group the bot does not own keeps reserving against the supply until it ends, and the
active-offer check reports it as a `warning`. While a callback is configured, every bootstrap cycle
of a market where a group named in `V0_OFFER_GROUP_IDS` is live fails with `unowned-group` until
that group is cancelled, since it predates the callback and pulls from the wallet. The run halts
and withdraws its own quotes after five consecutive poll intervals charged for this failure. The
halt doesn't cancel the V0 group, so each restart halts again until the group is cancelled. Cancel
every `V0_OFFER_GROUP_IDS` group before you turn the callback on.

The bot doesn't create the callback or make its first supply; the maker sends those transactions by
hand:

1. Create a callback owned by the maker with the chain's `BlueBuyCallbackFactory`
   (`createBlueBuyCallback(owner, salt)`).
2. Supply the loan asset to the chosen Blue Market on the callback's behalf. Anyone can supply for
   it; only the maker, or an account the maker authorizes, can withdraw.
3. Switch with `CALLBACK_ADDRESS` and `CALLBACK_BLUE_MARKET_ID` set.
4. Once the old offers' cancellations are final, the maker must revoke its loan-asset approval of
   Midnight. No offer the bot publishes needs it any more, and while it stands a Midnight delegate
   of the maker, such as a stolen signer key, can still reach the wallet's loan assets through it.

To change markets, switch with the new `CALLBACK_BLUE_MARKET_ID`. Once the cancellations are final
and the old writer stopped clean, so no top-up it sent can still land in the old market, withdraw
from the old market and supply the new one. `invalidate --readonly` can't prove that no
old offer survives, so a late fill of one may revert, which costs the maker nothing.

To turn the callback off, the maker re-approves Midnight for the loan asset, since startup fails
with no allowance while any buy is configured, then switches with both settings unset. Lend offers
size from the wallet again. Once the cancellations are final and the old writer stopped clean, so no
top-up it sent can still land, the maker withdraws the supply from Blue by hand, accepting that a late fill of an old offer no inventory lists reverts.

### Topping up the callback from the signer's inflows

With `callback.minimumSupplyAssets` set, the loan assets that reduce-only sells and redemptions bring
in go back to the callback's supply, where they fund buys again, instead of idling in the maker's
wallet.

With an AWS signer, every reduce-only sell names the signer as its receiver and every redemption
pays the signer. Borrowing sells still pay the maker, who owes their debt. The offers validator
refuses any other payee
([validators SPEC §6](../../framework/validators/SPEC.md#6-midnight-offers-blue-callback-and-inflows-to-the-signer)). The maker
gives the signer no allowance and no Blue authorization, and the bot never signs as the maker.

A one-shot `ladder` or `bootstrap` run with an AWS signer refuses to start while the top-up is on:
it stops funding when it exits, so what its sells or redemptions pay the signer, during the run or
after it, would stay with the signer. Quote with `--monitor` or `start`.

Beside every world read, the bot reads the signer's loan-asset balance, its allowance to Morpho Blue
and the Blue Market's totals, all at the kernel's head, with the market's interest accrued to that
block as Blue accrues it before a supply. Once the balance reaches the minimum, the bot supplies all
of it to that market on the callback's behalf, so the callback's supply, and the next sizing, grow
by it. When the allowance is zero, the bot first approves Blue for the maximum, as a transaction of
its own. It holds instead while a supply would mint no share, or would lose 1 bp of the balance or
more to Blue rounding its shares down. It also holds, reporting `partial-allowance`, on any
allowance above zero but below the balance, whatever the token, since some tokens, such as USDT,
refuse to raise a nonzero allowance: the operator resets it or approves the maximum by hand.

The bot sends one funding transaction at a time, each for a fixed amount decided from a read at or
after the block that included the previous one, or another transaction at its nonce, and none while
a funding transaction's nonce is unresolved, as after a restart or a reorg. The act rests on its
read's decision: if a later read decides otherwise before the transaction is signed, the kernel
refuses it. Each goes through the kernel like an offer transaction: the Blue funding validator
([validators SPEC §7](../../framework/validators/SPEC.md#7-blue-funding)) accepts only an approval of Blue, a supply on the
callback's behalf in its configured market or, in return mode, a transfer to the maker; every call
is simulated first; and the signer policy caps its gas at 120,000 for an approval, 400,000 for a
supply and 150,000 for a transfer. A failed funding transaction is reported and decided again from a
later poll's read, or, when it reverts onchain, once that revert is final. It doesn't halt the
bot or count against any market's failure budget. Funding transactions share the signer's nonces
with offer transactions, so a stuck one holds them back as a stuck offer transaction does.

A local or keystore signer is the maker, so nothing changes who is paid. With the top-up on, the bot
supplies the maker's own wallet balance once it reaches the minimum, but only after every ledger
entry an earlier run left is retired, since a buy group from before the callback can draw on that
wallet until its cancellation is final. For the same reason a command that quotes refuses to start
when any ladder market sets `debt`: borrowing sells pay the maker the cash it keeps for that debt,
and the top-up would supply it. Sign with an AWS KMS delegate, or remove
`callback.minimumSupplyAssets` or every market's `debt`.

Only the commands that quote, and `return-inflows`, read the signer and fund: `invalidate` does
neither. With a callback
and both `callback.minimumSupplyAssets` and `returnInflows` unset, the bot still reads an AWS
signer's balance at each poll and reports it as `funding.observed` with `mode: off`, so inflows that
reach it, such as a late fill of a sell signed while the top-up was on, stay visible.

`--readonly` signs nothing. It decides as the maker would, reports each funding transaction as
`funding.act` with `status: logged`, and reports the `top-up` check as `not-required`. While the
allowance is zero it logs the approval but never the supply after it, since a logged approval
changes no allowance.

The minimum sets when the bot tries a supply; it doesn't cap the signer's balance. Between
supplies, the signer holds up to the minimum, plus whatever arrives before the next read. While the
top-up holds for another reason, such as `partial-allowance`, what sells and redemptions pay the
signer keeps accumulating there until the hold clears. The market steward and the risk team choose
the Blue Market and the minimum, and own the risk of the signer holding loan assets meanwhile. The
bot never withdraws from Blue, borrows there or changes an authorization, and changing the market is
the manual cutover [above](#funding-buys-from-a-blue-callback).

To turn the top-up off, set `RETURN_INFLOWS` (`returnInflows`) to `true` in place of
`CALLBACK_MINIMUM_SUPPLY_ASSETS` and restart. New offers and redemptions pay the maker again.
Offers already signed keep their receiver, and at start the kernel cancels the sell groups that name
the signer, which return mode no longer allows. Return mode requires `RETURN_INFLOWS_MINIMUM_ASSETS`
(`returnInflowsMinimumAssets`). An AWS signer transfers its whole loan-asset balance to the maker
after each read that finds at least that much, including what a late fill of an earlier sell pays
it, and holds a smaller balance with `reason: below-minimum`. Leave return mode on until all three
hold:

1. Every sell group that named the signer is cancelled at finality, or a finalized block is past its
   expiry. An offer can fill in its expiry second, and expires by its market's maturity.
2. Every redemption or funding transaction that could pay the signer or spend from it is final.
3. A read of the signer's loan-asset balance at a finalized block, taken after both, shows it below
   `RETURN_INFLOWS_MINIMUM_ASSETS`. An earlier read doesn't count, and `funding.observed` reads at
   the head, so its reading doesn't count either. The bot never moves less than the minimum, so that
   dust stays at the signer when its key retires.

Return mode with quoting needs its readiness checks to pass, and buys need funding to pass them.
When the bot can't or shouldn't quote, as when the callback is the reason for the rollback or the
maker has revoked Midnight's allowance, retire the signer's key instead, as the next section says.

#### Retiring the signer's key

Retire or rotate the signer's key in this order. One key can serve several chains, as the production
configs give Ethereum and Base the same KMS key, and each `return-inflows` run covers one chain and
one maker. It sends the signer's whole loan-asset balance on its chain to its maker, so it can't
split a balance that several makers' sells paid into: don't use it on a key that served several
makers on one chain.

1. Stop every writer that uses the key, on every chain, and check that each stopped clean: its
   `kernel.stopped` record says `outcome: clean`. Where one didn't, start it again on the same
   ledger and stop it again until it does. `invalidate` doesn't prove a clean stop: with no group
   left it reports `matchedGroups: 0` without starting the kernel.
2. On every chain the key served, the maker revokes the key's Midnight authorization.
3. Wait until every revocation is final.
4. On every chain, run `return-inflows` with the key and `--revocation` set to that chain's
   revocation transaction, until it stops clean.
5. Retire the key once step 4 holds on every chain. Start a new key on a chain only once
   `return-inflows` stopped clean there, because a maker runs one writer at a time.

A `ledger-open` refusal means a writer stopped without withdrawing its offers. They can't fill while
the revocation stands, but the revoked key can't cancel them, and the kernel retires them only past
their expiry, at most their Market's maturity. Wait until then, or have the maker authorize the key
again, run `invalidate` until it stops clean, and go back to step 2. Authorizing the key again
revives its offers that aren't cancelled or expired, so do it only for that.

The retired key's approval of Blue can stay, because Blue pulls only from the account that calls
`supply`. The callback's supply stays in Blue until the maker withdraws it by hand.

### Loss-factor guard

A Midnight Market's loss factor rises only when a liquidation realizes bad debt, and every lender's
credit is slashed by it. The bot lends on a market only while its loss factor equals the value the
operator accepted for it in `markets.acceptedLossFactor` (`ACCEPTED_LOSS_FACTOR`): a map from
allowlisted market id to a canonical unsigned decimal string. A market that is not listed accepts
`0`. Unknown or duplicate market ids, non-canonical values, and any value at or above
`type(uint128).max` (which would accept a maxed-out market and disable the guard) are rejected at
startup.

**Deploy consequence.** A market with any bad debt in its history already has a non-zero loss
factor, so it starts lend-halted until its current value is accepted. The writer reports it from
its first poll as `guardrail.lend-halted`, listing the market, both values, the direction, and
whether the default was used. Readiness does not check it: the halt is per market, so the other
markets keep quoting.

**Re-arm.** Review the realized loss, set the market's `acceptedLossFactor` to the observed
`lossFactor` from the warning or the `guardrail.lend-halted` record, and redeploy. The change is
audited by the configuration history; there is no command and no state file.

**Fail-closed rules.**

- Any inequality halts lending, in either direction. `above` is a newly realized loss; `below`
  means configuration is ahead of the chain (a reorg, or a pre-accepted future loss).
- Bootstrap checks the snapshot-block loss factor before target completion, auto-refill, or any
  reference-rate read, cancels every active group in the market, and never marks the initial target
  complete while halted. The ladder reads only the loss factor first, before the active-state,
  market, book, or snapshot reads, and on a mismatch cancels the market's owned buy groups through
  a dedicated operation that reads no book and prepares no replacement. Sells are untouched.
- Within a cycle, cancelling mismatched buys comes before any other mutation or fallible step:
  bootstrap runs its loss-factor invalidations before any publication, and the ladder guards every
  market before any other mutation. A failure elsewhere cannot leave a mismatched buy live.
- A loss factor that cannot be read or is not a uint128 is treated as a mismatch: the workflow
  cancels its buys in the market and fails that market as a retryable `guard-read`. It counts
  toward the five-interval market failure budget.
- A cancellation that fails or whose receipt is uncertain keeps ownership and goes straight to the
  strategy-wide hard halt, which also cancels sells. It is not retried while fillable buys remain.
- Exposure admission withholds any prepared buy whose market loss factor differs at the admission
  snapshot, including a change between sizing and admission.

Outcomes: `status: "observed"` (no live buy), `"applied"` (cancellation confirmed), or `"logged"`
(read-only), each with `action: "lend-halted"`, `reason: "loss-factor-mismatch"`, `lossFactor`,
`acceptedLossFactor`, `defaulted`, and `direction`. A withheld admission reports
`action: "publication-withheld"`, `reason: "loss-factor-mismatch"`, and the same halt fields. A safe
lend-halted outcome clears a pending publication failure from the failure budget. A `failed` or
`halted` result whose cancellation went wrong still carries the known halt fields, so the alert
and gauge report the halt regardless of the cancellation outcome. The
`guardrail.lend-halted` record is emitted when a halt starts or its values change, and again on
every tenth report that carries the unchanged halt; its silence alone does not prove the halt
ended. The `quoter_bot.market.lend_halted` gauge reads 1 per workflow and market while lending is
halted (see [OpenTelemetry observability](#opentelemetry-observability)), but only a
`cycle.completed` naming the market clears it. A shared desk's `cycle.completed` usually names its
first member, so a desk member's gauge can stay at 1 after its halt ends, or the first member's read
0 during one: read a desk member's halt from its `guardrail.lend-halted` records instead. A halted
market's credit still counts toward total exposure.

**Guarantee.** Enforcement is per cycle, per workflow, and in writer mode only. Within one cycle of
a workflow observing a loss factor other than the accepted value, plus cancellation confirmation,
that workflow has no newly admitted buy and no owned resting buy in that market. Bootstrap
and ladder run separate cycles, so the bot as a whole is covered for a market once every workflow
configured for it has run its first cycle after the mismatch becomes observable. Buys the kernel
does not hold (for example after a lost ledger volume) are not covered; readiness already warns
about unattributable groups.

It does not cover a same-block ordering in which a searcher places the loss-causing `liquidate`
before a take of a resting buy. Only take-time onchain enforcement closes that, and the bot has none
yet.

The guard itself runs only in cycles. A writer that fails before its first cycle withdraws every
offer the kernel holds before it exits; see [Writer startup failure](#writer-startup-failure).

### Writer startup failure

A writer (`bootstrap`, `ladder`, or `start`, without `--readonly`) that fails startup stops the
kernel, which withdraws every offer it holds and waits until each withdrawal is final, before it
exits. This covers every step after the kernel starts: withdrawing adopted offers and the readiness
gate.

- Earlier failures cannot cancel anything and exit without cleanup: configuration errors, signer
  creation, and a signer that does not match the maker. An empty strategy configuration is a
  configuration error too.
- A `SIGINT` or `SIGTERM` before the kernel starts exits without cleanup. Once the kernel has
  started, a signal stops it as a failure does, so it withdraws what it holds; a clean stop then
  exits as a normal stop, not a failure, without `startup.owned-offers-cancelled`. Any other
  startup error still cleans up, even if a signal arrives at the same time.
- A signer transaction the ledger never recorded refuses the kernel's start, so nothing is
  cancelled and cleanup fails; see [Signing kernel](#signing-kernel).
- On success the bot writes `startup.owned-offers-cancelled` (terminal only) with the startup
  `errorName` and any `adapterOperation`, then exits with the original startup error. The kernel's
  `transaction.lifecycle` and `kernel.commitment` records name each cancellation.
- If the kernel stops with offers still open, the bot exits with `StartupCleanupFailedError` and
  ships `bot.failed` with `reason: "startup-cleanup-failed"`. The `kernel.stopped` record counts the
  open offers and transactions; they may still be live, and stay in the ledger for the next start.

### Secrets and failure behavior

Do not commit real configuration. The repository ignores `quoter-bot.yaml` and
`quoter-bot.yml` while keeping the example trackable. Prefer environment variables for the maker
private key and future credentials. If a local YAML file contains a secret, restrict access (for
example `chmod 600 quoter-bot.yaml`).

Configuration errors contain stable field/reason metadata but never rejected values, URLs, private
keys, parser snippets, or nested third-party errors. Explicit file failures are loud but do not echo
the supplied path. Runtime setup reports identify providers by stable IDs only.
