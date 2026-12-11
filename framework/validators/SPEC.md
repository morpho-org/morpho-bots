# Protocol validators: specification

Status: the specification of `@repo/validators`, the protocol validators a bot hands its kernel. It
implements the validator contract in [kernel SPEC §9.1](../kernel/SPEC.md#91-contract) and adds
nothing to it. A validator is the funds boundary: the kernel signs only what one reads as allowed,
and the kernel SPEC notes that no kernel check catches a validator that reads too little. Each
section below is that validator's whole claim.

- [`src/`](./src) holds one module per validator. Where this document and the code disagree, one of
  them is wrong, and either way it is a bug.
- [`test/`](./test) holds the conformance tests. `test/readings/*.json` pins every recorded case's
  reading under the validator's `id@version`. Re-record a case only with a version bump
  (`RECORD_READINGS=1` adds a version or case and never rewrites one).
- Run them with `bun run --cwd framework/validators test` and
  `bun run --cwd framework/validators typecheck`.
- The [framework glossary](../kernel/GLOSSARY.md) defines the terms the framework's packages share.

## 1. What every validator here guarantees

- **Plain data in, refusal out.** Each validator reads only the payload and the step's witness, in
  the ledger's plain form. It refuses any shape it does not fully understand, with a fixed reason
  string, and does not throw ("refuses %s", "refuses a witness with %s").
- **No chain reads.** A validator reads no chain state and makes no network call. Everything it
  checks against comes from the witness the bot read and the kernel recorded with the step (review).
- **Pinned readings.** A change to what a validator claims or allows changes a recorded case and
  fails its test until the validator's `version` is bumped ("reads as recorded under").

## 2. Vault reallocation

Both validators below claim a vault's own reallocation call, and share two properties:

- **It creates no commitment.** An allowed call reads as creating, exposing, carrying, retiring and
  consuming nothing. A reallocation moves the vault's own assets, so the account holds nothing a
  later crash could leave exposed, and `confirm` accepts any successful receipt ("reads a
  reallocation within the vault configuration as creating no commitment", "reads a reallocation
  within every cap as creating no commitment").
- **The vault has the last word.** The validator checks the call against the vault as the witness
  reads it. The vault re-checks roles, caps and balances against its live state when the call
  executes, so a stale witness can cost a reverted transaction but cannot move assets past a cap
  (review).

### 2.1 Vault V1

`vaultV1ReallocationValidator({ vaults })`, id `vault-v1-reallocation`, version 1. Assumes Morpho
Vault V1 `reallocate(MarketAllocation[])` as encoded by `@morpho-org/morpho-ts` 2.10.0
(review).

**Claims** every transaction whose `to` is one of `vaults`, and nothing else ("claims only
transactions to a configured vault").

**Witness:** `VaultV1Witness`, the vault's withdraw-queue markets at the decision's read, each with its
32-byte id, its supply cap and the vault's assets in it. A witness with no markets, a malformed
market, or a market listed twice is refused ("refuses a witness with %s").

**Allows** a zero-value call whose calldata is exactly `reallocate`, re-encoding to the same
bytes, where:

- every leg names a market in the witness, at most once ("refuses %s": a market outside the
  configuration, a market allocated twice);
- only the last leg may take the rest (`type(uint256).max`) ("refuses %s": the rest taken before the
  last leg);
- no leg that supplies leaves its market above its cap, counting the last leg's rest as everything
  withdrawn and not yet supplied ("caps what the last leg takes: everything withdrawn and not yet
  supplied", and "refuses %s": an allocation over its cap);
- a leg that supplies nothing is skipped before its cap is checked, as the vault does, so a market
  already over a lowered cap can still be withdrawn from or left alone ("reads a leg that supplies
  nothing to a market already over its cap", "reads a withdrawal from a market already over its
  lowered cap").

**Refuses** anything else, including another vault function, a value-bearing call, an empty
`reallocate`, truncated or trailing calldata, and every payload that is not a transaction to a
configured vault ("refuses %s", "refuses a payload that is not a transaction, or to another
vault").

### 2.2 Vault V2

`vaultV2ReallocationValidator({ adapters })`, id `vault-v2-reallocation`, version 1. `adapters` maps
each whitelisted VaultV2 to its one Morpho Market V1 adapter. Assumes VaultV2 `multicall`,
`allocate` and `deallocate` as encoded by `@morpho-org/morpho-ts` 2.10.0, and Blue's share math as
`@morpho-org/blue-sdk` 6.7.0 implements it (review).

**Refuses to be built** when `adapters` names a vault twice, in any letter case, or holds a key or
value that is not an address or carries a wrong checksum, so no configuration leaves which adapter a
vault uses up to key order or to a typo ("refuses to be built with %s").

**Claims** every transaction whose `to` is a vault in `adapters`, and nothing else ("claims only
transactions to a configured vault").

**Witness:** `VaultV2Witness` holds the vault's total assets, the basis for relative caps. It also holds every cap id the
legs touch, with its absolute cap, relative cap and stored allocation, and the adapter's supply shares in each
of its markets, with that market's supply totals. A malformed, duplicated or missing entry is
refused ("refuses a witness with %s", "refuses a leg whose caps the witness does not name").

**Allows** a zero-value `multicall`, re-encoding to the same bytes, of `deallocate` legs followed by
`allocate` legs, where:

- every leg names the vault's configured adapter, moves a non-zero amount, and carries adapter data
  that is exactly one market the adapter holds in the witness ("refuses %s": an unknown adapter, a leg
  that moves nothing, adapter data that is not one market, a market outside the adapter);
- no deallocation follows an allocation ("refuses %s": a deallocation after an allocation);
- each leg is replayed in order against the witness. Shares move as Blue's `supply` and `withdraw`
  round them, and the adapter's new allocation is its shares converted back to assets rounding down
  ("rounds as Blue and the adapter do");
- each leg moves the market, collateral and adapter cap ids (`vaultV2CapIds`) by the change from
  the market's stored allocation, so growth since the last allocation counts against the caps
  ("counts a position grown past its stored allocation against the caps");
- after an allocating leg, each of the three ids is within its absolute cap and, unless its relative
  cap is exactly WAD, within that fraction of the vault's total assets ("reads an allocation that
  lands exactly on each cap", "refuses an allocation over its %s absolute cap", "refuses an
  allocation over its %s relative cap");
- an allocation never mints fewer shares than assets, and a deallocation never burns more shares
  than the position holds ("refuses an allocation that would mint fewer shares than assets",
  and "refuses %s": a deallocation past its position);
- a deallocation is never refused for a cap, so a market over a lowered cap can still be drained
  ("lets a deallocation leave a market already over a lowered cap").

**Refuses** anything else, including an inner call that is not `allocate` or `deallocate`, trailing
bytes in the outer or any inner call, and every payload that is not a transaction to a configured
vault ("refuses %s", "refuses a payload that is not a transaction, or to another vault").

## 3. Executor liquidation

`executorLiquidationValidator({ executor, protocol })`, id `executor-liquidation`, version 2. One
validator serves both liquidators: `protocol` is `{ kind: 'blue', morpho }` or
`{ kind: 'midnight', midnight }`, the protocol's address on this chain. Assumes the generic Executor
(`exec_606BaXt`, `call_g0oyU7o` and its placeholder variant) and Blue's and Midnight's `liquidate`
as encoded by the ABIs in `@repo/contracts`, ERC-20 calls as encoded by viem's `erc20Abi`, and the
ERC-4626 `redeem` and `withdraw` signatures it declares itself (review). It takes no
witness. [Kernel SPEC §9.3](../kernel/SPEC.md#93-no-persistent-commitments) says why a liquidator
needs this validator and not the reference model's.

**Claims** every transaction whose `to` is `executor`, in any address case, and nothing else
("claims only transactions to the Executor, in any address case").

**Allows**, reading it as creating, exposing, carrying, retiring and consuming nothing, a zero-value
`exec_606BaXt` whose calls each re-encode byte for byte, where:

- the first call is a plain, zero-value call to the protocol's `liquidate`. On Midnight the market
  must be this chain's market on this Midnight, with the collateral index in range ("reads as
  recorded under");
- the seized collateral is received, and the callback runs, on the Executor ("reads as recorded
  under");
- the callback queue carries no value or callback of its own, never calls the Executor, and never
  calls `transfer` or `transferFrom`. Its approvals name no fixed amount: zero, or the Executor's
  balance of the token spliced in. An ERC-4626 `redeem` or `withdraw` burns and pays the Executor's
  own shares. Any other step may splice only an Executor balance into one whole word past its
  selector. Its last call approves the protocol to pull the repay in the loan token. On Midnight, the
  callback returns Midnight's success value ("reads as recorded under");
- every trailing call sweeps a distinct token, the Executor's whole balance of it, to the account,
  and together they cover the loan token, the collateral token and every token the callback
  approved ("reads as recorded under");
- or, on Midnight only, the liquidation is a bad-debt write-off: nothing seized or repaid, the
  account as receiver, no callback, no trailing call ("reads as recorded under").

The recorded readings pin, for each protocol, a liquidation that sweeps both tokens and a refusal
for most bullets above. The limits on a single callback step (its value and context, its
placeholders, a vault exit's receiver) are not recorded (untested). `confirm`
accepts any receipt, since the call creates no commitment ("treats every receipt as confirming,
since a liquidation promises no commitment").

**Refuses** anything else, including a non-transaction payload, a transaction to any target but
`executor` (so a direct `read` refuses what `claims` would not claim), value on the outer call, an account
that is not an address, a call other than `exec_606BaXt`, an `exec` with no call, and calldata that
is not hex or carries trailing bytes ("refuses %s").

## 4. Crossed-books resolution

`crossedBooksValidator({ resolver, midnight })`, id `crossed-books`, version 1. Assumes the
`CrossedBooksResolver` in `@repo/contracts` at `resolver`, built for `midnight`, and its `resolve`
as encoded by that ABI (review). It takes no witness. The resolver takes every offer as itself,
holds no allowance from its caller, and pays its caller only the loan-token profit, so a resolution
puts nothing of the account's at risk but its fee, and creates no commitment (review).

**Claims** every transaction whose `to` is `resolver`, in any address case, and nothing else
("claims only transactions to the resolver, in any address case").

**Allows**, reading it as creating, exposing, carrying, retiring and consuming nothing, a zero-value
`resolve(sellOffers, buyOffers, minimumProfit)` that re-encodes byte for byte, where:

- each side takes at least one offer, every sell take is of a sell offer and every buy take of a
  buy offer, and no take is for zero units ("reads as recorded under");
- every take is of one market, on this chain and on `midnight` ("reads as recorded under");
- no take is of an offer whose maker is the account, which would move the account's own funds
  outside this kernel's ledger ("reads as recorded under");
- the sides take equal units, as the resolver requires ("reads as recorded under").

`minimumProfit` is not bounded: the resolver reverts any resolution that earns nothing, and the
kernel's simulation stops it before signing ("reads as recorded under"). `confirm` accepts any
receipt, since the call creates no commitment ("treats every receipt as confirming, since a
resolution promises no commitment").

**Refuses** anything else, including a non-transaction payload, a transaction to any other target,
value on the call, another resolver function, and calldata that is not hex, is cut short or
carries trailing bytes ("refuses %s").

## 5. Midnight redemption

`midnightOffersValidator`, id `midnight-offers`, version 6, is specified in
[kernel SPEC §9.2](../kernel/SPEC.md#92-midnight-offers), except for this rule, which version 3
added, and the options in §6, which version 5 added. Version 6 only adds a refusal of a buy capped
in assets at the cancellation sentinel (kernel SPEC §9.2; "refuses %s": a buy capped in assets at
the cancellation sentinel), and reads every case recorded under versions 2 to 5 the same way, so
it accepts ledgers recorded under any of them ("accepts ledgers recorded under versions 2 to 5").
Without options, its readings are checked against the version 6 recording, which holds every one of those cases ("reads as recorded under"). Assumes
Midnight `withdraw(Market market, uint256 units, address onBehalf, address receiver)`
as encoded by `@repo/contracts` and `@morpho-org/midnight-sdk`. It takes `units` from the
position's `credit` and from the market's `withdrawable` and `totalUnits`, and transfers `units` of
the loan token to `receiver` (review). It is the quoter's only call that moves principal. The signer
is a Midnight delegate of the maker, so it may already withdraw for the maker onchain and name any
receiver: this rule and the signer policy are all that stop it.

**Allows**, reading it as creating, exposing, carrying, retiring and consuming nothing, a
zero-value transaction to this chain's Midnight whose calldata is exactly one `withdraw`, re-encoding
byte for byte, with no witness, where:

- `onBehalf` is the configured maker, and `receiver` is the maker, or the signing account while
  inflows go to it (§6), so the credit is paid only to its owner, or to the signer that supplies it
  to the owner's callback ("refuses %s": a withdrawal on behalf of another maker, to another
  receiver; "reads a redemption paid to the signer as committing nothing, and confirms it");
- the market is on this chain and this Midnight, names its collaterals in strictly ascending token
  order as Midnight requires, and its id is allowlisted. The SDK sorts collaterals before hashing, so
  without the order check a reordered market would hash to an allowlisted id that is not its own
  ("refuses %s": a market on another chain, on another Midnight, not allowlisted; "refuses a
  redemption naming its collaterals out of order");
- `units` is positive ("refuses %s": a withdrawal of zero units).

`units` has no upper bound here: Midnight reverts any amount above the maker's credit or the market's
`withdrawable`, and the kernel's simulation stops it before signing (review). `confirm` accepts any
successful receipt, since the redemption creates no commitment ("reads a redemption of the maker's
credit to the maker as creating no commitment, and confirms it").

**Refuses** a `withdraw` inside a `multicall`, with value, with trailing calldata, with a witness, or
to any target but this chain's Midnight ("refuses %s"). The quoter's signer policy pins the
`withdraw` selector on Midnight with its own constant gas ceiling, `MAX_REDEMPTION_GAS` in
`bots/quoter/src/kernel.ts`, about twice the most a `withdraw` was measured to cost on a Base fork
(review).

## 6. Midnight offers: Blue callback and inflows to the signer

Since version 5, `midnightOffersValidator` takes two options, each optional and independent of the
other ("binds each option on its own"). Without either, it reads every case as §5 describes. With
them, its replay takes the version 5 recording as its reference, since version 6 reads every
recorded callback-funded case the same way ("reads as recorded under"). The sentinel refusal of §5
binds a callback-funded buy too. Assumes Midnight's `take` and `BlueBuyCallback.onBuy`
as summarized in
[kernel SPEC §9.2](../kernel/SPEC.md#92-midnight-offers), and Blue's `MarketParams` tuple as
`marketParamsAbi` in `@morpho-org/morpho-ts` 2.10.0 encodes it (review).

**`callback: { address, market }`** names the maker's `BlueBuyCallback` and the Blue Market it funds
buys from, as `InputMarketParams` from `@morpho-org/blue-sdk`. Only `undefined` leaves it off. The
validator refuses to be built when the option is not an object, when the address is zero or not an
address with a valid checksum, or when the market is missing or its params do not encode: an address
field that is not an address, or an `lltv` that is not a `uint256` bigint ("refuses to be built with
%s"). With it set:

- every buy offer names exactly `address`, and no offer names another callback or carries
  callback data without one ("refuses %s": a buy offer that names no callback, that names another
  callback, callback data with no callback);
- a buy offer's `callbackData` is byte for byte the market's ABI-encoded params: the 160 bytes
  `onBuy` decodes with `abi.decode(data, (MarketParams))`, which Blue hashes into the market's id.
  Data naming another market, and data with bytes after the params that `abi.decode` would ignore,
  are refused ("takes as callback data only the Blue Market params onBuy decodes, which hash to the
  id Blue gave the market"). `blueBuyCallbackData(market)` is that encoding, exported so a bot
  builds its offers' data with the bytes this rule checks (review);
- the Blue Market lends the offer's loan token, since `onBuy` reverts otherwise ("refuses %s": a
  buy offer in a market that lends another token than the Blue Market);
- no sell offer names a callback, reduce-only or borrowing ("refuses %s": a reduce-only sell that
  names the callback, a borrowing sell that names the callback);
- a group is uniform, because every buy in it carries the same callback and data ("refuses %s": a
  buy group that mixes a funded offer with an unfunded one).

These rules hold on every path that creates or carries a tree: an Ecrecover signature, a Setter
ratification, and a publication of either, to the mempool or as a release to `midnight-api` ("reads
as recorded under"). A callback-funded buy group
reserves `loan:<token>` at its cap like any other buy group ("reads a callback-funded buy group as
reserving its loan token at the cap, and a reduce-only sell paying the signer as reserving
nothing").

**`inflowsToSigner`** makes reduce-only sells and redemptions pay the signing account instead of
the maker, while the signer supplies those inflows to the callback. The payee is the `account` the
kernel passes with each read, not an address in the configuration, so no configuration can name a
payee the signer does not hold ("pays only the account that signs, so inflows to another signer are
refused"). The validator refuses to be built when the option is set to anything but a boolean
("refuses to be built with %s"). With it on:

- every reduce-only sell names the signing account as `receiverIfMakerIsSeller` ("refuses %s": a
  reduce-only sell paying the maker, paying someone else);
- every borrowing sell still pays the maker, because the bot never repays that debt itself ("lets a
  borrowing sell pay only the maker, since the bot never repays that debt itself");
- every redemption pays the signing account ("refuses %s": a redemption paid to the maker, paid to
  someone else; "reads a redemption paid to the signer as committing nothing, and confirms it").

When the maker signs, as a local signer does, inflows pay the maker as before ("pays the maker as
before when the maker signs, as a local signer does").

**A changeover strands nothing.** Changing either option, or the callback's market, is a restart,
and the rules bind only what the new run signs or ratifies. Each path on which a kernel reads back
a payload or witness recorded under the earlier configuration reads it as follows, in both
directions for callbacks and inflows, and from one market to another. This guarantee covers what the
validator reads, and the quoter's startup waits for the kernel's own adoption withdrawal to settle
before it publishes (review):

- Adoption at start re-reads each entry's origin under the current configuration. An origin signed
  under another callback, market or payee is refused, so the kernel marks the entry for withdrawal
  by its neutralizer ([kernel SPEC](../kernel/SPEC.md#10-recovery-controller-and-lifecycle) §10,
  "Adoption at start") ("refuses an origin signed before changing the Blue Market and payee, and
  still retires and confirms every earlier entry"). The other changes meet the rules that refuse a
  new signature: a callback turned on or off, and inflows moved to or from the signer
  ("refuses %s": a buy offer that names no callback, a reduce-only sell paying the maker; "binds
  each option on its own").
- The startup check and every neutralizer re-read the stored `setConsumed`. The startup withdrawal
  reads only group ids and the maker, with or without cancel-only groups. None of them reads an
  offer, so each still retires exactly its entries ("refuses an origin signed before changing the
  Blue Market and payee, and still retires and confirms every earlier entry").
- `confirm` checks a cancellation's `SetConsumed` logs, and accepts any successful receipt of a
  redemption whatever it paid, so an earlier run's receipt raises no alarm ("refuses an origin
  signed before changing the Blue Market and payee, and still retires and confirms every earlier
  entry").
- A release stores only its conflict writes, never its payload
  ([kernel SPEC §11.1](../kernel/SPEC.md#111-format)). An earlier run's nonce candidates, a fill or
  neutralizer among them, may be re-sent after a restart, but only as the raw bytes already signed,
  which the kernel broadcasts without reading them again (`resend` in `kernel.ts`). Signing a step
  anew needs its plan, and no plan survives a restart. So none of them is read against the new rules
  (review).

`test/readings/midnight-offers-callback-top-up.json` pins, with both options on, the reading of a
callback-funded ladder on each of those paths and of a release whose buy offers name no callback
("reads as recorded under"). Every other refusal, and the redemption paid to the signer, has its own
named case above.

## 7. Blue funding

`blueFundingValidator(config)`, id `blue-funding`, version 1. `config` is `{ chainId, signer }` and
either `{ mode: 'supply', callback, market }` or `{ mode: 'return', maker, loanToken }`. Assumes
Blue's `supply(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, bytes
data)` as encoded by `blueAbi` in `@morpho-org/blue-sdk-viem` 5.4.0, Blue's address and Market id
as `@morpho-org/morpho-ts` 2.10.0 and `@morpho-org/blue-sdk` 6.7.0 give them, and ERC-20
`approve` and `transfer` as encoded by viem's `erc20Abi` (review). It takes no witness. It is how
a bot's signer parks its own loan token, such as the inflows §6 pays it, in a Blue Market for a
lend callback, or, in return mode, hands it back to the maker.

**Refuses to be built** with an unknown mode, a chain ID that is not a positive integer, no Market,
an address that is malformed or carries a wrong checksum, a zero signer, callback, maker or loan
token, or a Market lltv that is not a uint256 ("refuses to be built with %s"). An idle Market's zero
collateral, oracle and IRM are valid. In supply mode it fails with the registry's own error on a
chain the address registry does not know ("refuses to be built for supply on a chain the address
registry does not know"), and refuses one the registry gives no Blue address (review). It keeps the
values its configuration held when built ("reads with the configuration it was built with, whatever
the caller changes later").

**Claims** every transaction to the loan token and, in supply mode, to this chain's Blue, in any
address case, and nothing else ("claims only transactions to Blue and the loan token outside return
mode, in any address case", "claims only transactions to the loan token in return mode").

**Allows**, reading it as creating, exposing, carrying, retiring and consuming nothing, a zero-value
transaction with no witness, read for the configured signer on the configured chain, whose calldata
re-encodes byte for byte, in either hex case, and is ("reads as recorded under"):

- in supply mode, the Market's loan token `approve(Blue, type(uint256).max)` ("reads as recorded
  under");
- in supply mode, Blue's `supply` to the configured Market, by a positive amount of assets and no
  shares, on behalf of the callback, with empty data ("reads as recorded under");
- in return mode, the loan token's `transfer(maker, amount)` of a positive amount ("reads as
  recorded under").

**Refuses** everything else ("reads as recorded under", "refuses %s"): every other Blue function,
so nothing withdraws, borrows or changes an authorization; a supply by shares, of nothing, to
another Market, on behalf of anyone but the callback, or with data; an approval of another spender
or for less than the maximum; a transfer outside return mode, to anyone but the maker, or of
nothing; an approval or a supply in return mode; value; a witness; another sender or chain; any
other target, whatever it carries; a `multicall`; typed data and releases; and calldata that is
cut short or carries trailing bytes, or, through the same decoder, is not hex (review).

**Nothing is committed or consumed.** Each allowed call moves only the signer's own loan token: Blue's
`supply` pulls from its caller, and `transfer` spends its sender's balance (review). A bot must
register supply mode only while every buy offer it quotes names the callback, so that no commitment
it holds draws on that balance and there is nothing to reserve. In return mode the transfer only
adds to the maker's wallet (review). With a local signer the signer's balance is the maker's wallet,
so a wallet-funded buy group left from before the changeover can still fill until its cancellation
is final. A supply that empties the wallet first makes that fill revert, which costs the maker
nothing but breaks the quote; the bot decides whether to wait for those cancellations (review).
Reading the call as consuming would not protect that group either: the quoter caps `loan:<token>`
at its lend exposure and observes no balance, so a consuming call would only shrink lend offers
until it resolved, and a supply larger than the free cap would never be admitted (review). A supply
or transfer planned twice reverts unless the balance covers both, and then only moves more of the
signer's own tokens to the same place; a repeated approval spends nothing. The kernel's fee reserve
covers the gas (review). `confirm` accepts any successful receipt ("treats every receipt as
confirming, since funding promises no commitment"). That holds only for a loan token that reverts
when `approve` or `transfer` fails, as USDC does: one that returns `false` instead leaves a
successful receipt that moved nothing. A bot that registers this validator with another token must
check that first (review).

The amount has no upper bound here: Blue and the token revert above the signer's balance, and the
kernel's simulation stops the call before signing. Whether a supply mints a share and loses under a
basis point to rounding is the bot's decision from its own read, since a validator reads no chain
state (review). A bot that registers this validator must also list Blue and the loan token in its
kernel's policy targets and pin the `approve`, `supply` and `transfer` selectors in its signer
policy (review).

## What is deliberately left out

- **Roles and timelocks.** Neither reallocation validator checks that the account holds the
  allocator role, or that a cap change is pending. The vault reverts such a call, and the kernel's
  simulation catches the revert before signing.
- **Economic judgement.** Whether a reallocation is worth its gas, or moves toward a better rate, is
  the bot's strategy. A validator bounds what the call may do, not whether it should be sent.
- **Venue steps.** A liquidation's swap steps inside the callback stay opaque. The validator bounds
  what they splice and what is swept after them, but not where a venue sends what the callback lets
  it pull: an approval may name any spender, and an opaque step may name any recipient. The kernel's
  simulation only checks that the whole call does not revert. So the router a venue adapter selects,
  sometimes supplied by its quote API, is trusted. What a misbehaving router can take is bounded by
  the liquidation's own proceeds only while the shared Executor holds nothing beforehand and no
  callback target holds an allowance or other permission over the account's assets; the repay must
  still succeed. These are operating assumptions, not checks (review).
- **Sweeps that return `false`.** The Executor ignores an ERC-20 `transfer`'s return value, so a token
  that returns `false` instead of reverting would leave its sweep in the Executor, where anyone can
  call it (review).
- **Midnight offers.** `midnightOffersValidator` is specified in
  [kernel SPEC §9.2](../kernel/SPEC.md#92-midnight-offers), not here, except for its redemption rule
  (§5) and its options (§6). Since `midnight-offers@4`, a buy group may span allowlisted markets, so
  one lend budget can be quoted in several markets.
- **The callback's backing.** The validator pins the callback by address and market. Whether that
  address is a registered `BlueBuyCallback` the maker owns, and whether its position or the
  market's liquidity covers a group's cap, are chain state it does not read (§1): a take past the
  backing reverts, and a bot that sets `callback` must verify it at startup before naming it in an
  offer, as the quoter does (review).
