# Operating a kernel bot

How to run a bot that signs through a kernel: its settings, its fees, its state on disk, enrollment,
the reorg window, stopping, and its Helm chart. It covers the bots that read their kernel settings
from the environment through `@repo/kit` and run its transaction kernel, which signs only
commitment-free calls. Each bot's README keeps its own values, such as its spend bounds per chain
and how fast its journal grows, and links here. [`SPEC.md`](./SPEC.md) states what the kernel
guarantees, and [`GLOSSARY.md`](./GLOSSARY.md) defines its terms; this file says what to set, what
to watch and what to do.

The quoter runs on a kernel too, but its settings, state directory, startup signal, fee bounds and
stop all differ, and its offers can stay live when a run ends. Its README's "Signing kernel" section
covers it.

## Settings

`@repo/kit`'s `parseKernelSettings` reads every variable below except the last one, once at
startup. A missing or malformed one refuses the start: the bot logs `startup.error` with code
`invalid_config` and exits 1. That line names no variable and echoes no value, since a value can be
a secret, so check each setting against this table.

| Variable                    | Required                    | Purpose                                                                                                                                                                                                        |
| --------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_FEE_GWEI`              | yes                         | Ceiling on the price of one gas unit, in gwei, down to one wei. See [Fees](#fees).                                                                                                                             |
| `MAX_SPEND_ETH`             | where the bot's README says | Ceiling on what one transaction may spend on fees, gas limit times max fee, in ETH. The kernel reserves it for each unresolved nonce. A bot that doesn't read it uses `MAX_FEE_GWEI` times 15,000,000 gas.     |
| `MAX_GAS_LIMIT`             | with `MAX_SPEND_ETH`        | Ceiling on a signed transaction's gas limit, at least `21000`. A bot that doesn't read it uses 15,000,000.                                                                                                     |
| `FINALITY_<CHAIN_ID>`       | yes                         | The block the kernel treats as final: `safe`, `finalized`, or a positive block depth inside the [reorg window](#finality-and-the-reorg-window).                                                                |
| `KERNEL_ENROLLMENT`         | yes                         | `enrolling` for the first start of an account, `enrolled` for every start after it. See [Enrollment](#enrollment).                                                                                             |
| `KERNEL_STATE_DIR`          | yes                         | Directory holding the ledger and the journal. It must survive restarts. See [State](#state).                                                                                                                   |
| `JOURNAL_RUN_CAP_BYTES`     | yes                         | Size at which a run's journal file ends the run, as a decimal byte count of at least 64 MiB (`67108864`).                                                                                                      |
| `BUILD_REVISION`            | yes                         | The git commit the image was built from, recorded in each journal file's header. Pass it when you build: `--build-arg BUILD_REVISION=$(git rev-parse HEAD)`.                                                   |
| `BUILD_IMAGE_TAG`           | yes                         | The image's name for itself, recorded beside `BUILD_REVISION`. The image defaults it to the bot's name.                                                                                                        |
| `MAX_DEPLOYLESS_BATCH_SIZE` | no                          | Read by kit's read client, not `parseKernelSettings`. Caps one chunk of a batched `eth_call` read, in bytes of call data, as a positive whole number. Set it only when an RPC endpoint rejects large requests. |

Startup also refuses fee bounds that cannot fund both a nonce fill and a step bid one bump below it
(`cannot fund a nonce fill and a step bid below it`), and a finality depth at or past the reorg
window.

## Fees

The kernel decides when to bid again; kit's ruleset decides how much. The exact arithmetic is in
[kernel SPEC §6](./SPEC.md#6-nonces-the-latch-and-resolution). Nothing reacts to rival bids: no
priority gas auctions, mempool watching or private bundles. A bot whose profit depends on winning a
contested gas auction is out of the running by design.

- **The fee ceiling.** No bid's max fee passes the lower of `MAX_FEE_GWEI` and what one
  transaction's spend bound pays per gas for a nonce fill's 100,000 gas. With `MAX_SPEND_ETH` either
  can be the lower one; without it, the ceiling is `MAX_FEE_GWEI`.
- **Plan steps and recovery bids.** A plan step's transaction bids at most one 12.5% bump below the
  ceiling, so a recovery bid can always outbid it. A bot may also give a plan a lower spend bound
  than the setting, and its step's bid then stays within that bound over its estimated gas. Recovery
  bids, the fills and neutralizers the kernel sends on its own, price at the full spend bound.
- **The first bid.** The tip is the median of the last 20 blocks' 90th-percentile tips, at least 1
  wei, and at most a quarter of the cap, rounded up, and 1 gwei. When the node's fee history is
  empty, fails or takes more than 2 seconds, the tip is that quarter, at most 1 gwei, and the bot
  logs `fees.no_market_tip` once. The max fee is twice the base fee plus the tip, within the cap. A
  tip of a quarter of the cap leaves room for about ten 12.5% tip bumps.
- **The gas limit.** The estimate plus 20%, within `MAX_GAS_LIMIT` (100,000 for a nonce fill) and
  what the spend bound funds at the max fee. An estimate above `MAX_GAS_LIMIT` isn't trimmed, and
  the signer's policy refuses it. A bound that cannot fund the estimate fails the bid with
  `kernel.error` code `fee_limit`.
- **Stuck.** A nonce is stuck once its newest transaction has waited the stuck time, 8 seconds in
  every bot here, converted to the chain's blocks. The plan behind it then bids again at that nonce
  through every check of its first bid, or a fill takes the nonce. Each new bid raises both
  fees recorded at the nonce by 12.5%, rounded down, and at least 1 wei, and may raise the max fee
  further toward twice the base fee plus the new tip, within the cap.
- **Uncertain.** A send with no answer the kernel trusts is `unknown`, and uncertain while no
  accepted higher bid at its nonce covers it. An uncertain send latches the kernel, which then takes
  no new work. SPEC §6 says when the kernel sends the stored bytes again and when it cancels the
  plan step for a fill. An uncertainty that outlasts 200 seconds' worth of blocks puts the kernel
  into [recovery](#recovery).

### At the ceiling

When the next bid at a nonce would pass its plan's cap, that plan bids no more there:

- **A plan step** waits unsigned until its nonce resolves or its deadline cancels it.
- **A fill or a neutralizer** raises `kernel.alarm` with `nonce <n> waits at the fee ceiling`.
  Every stuck interval, unless a send is in flight, it sends again the highest recovery bid at that
  nonce that wasn't withheld. With none to send, the kernel enters [recovery](#recovery).

A transaction already signed can't land while the base fee is above its max fee, and nothing at a
later nonce can land before it. So until fees fall, or you raise the ceiling and restart, the bot
lands nothing new. Where to look:

- A bot that logs `tick.end` adds `pendingAtCeiling`, the nonces where a fill or neutralizer waits
  at the ceiling; `oldestPendingMs`; and `waitingMaxFeePerGasWei`, the highest max fee among the
  bids at the lowest such nonce that weren't withheld.
  [Controller SPEC §3](../controller/SPEC.md#3-the-kernel-view) defines each.
- For a bot that exports `replayGraph`, its journal's `kernel.health` holds `pendingAtCeiling`,
  `oldestPendingSince` and `waitingMaxFeePerGas`. Read them with
  `bun run journal show <file> --at <seq> --node kernel.health`.
- A bot that logs neither shows a fill or neutralizer at the ceiling only as the `kernel.alarm`. For
  a plan step, a `tx.sent`, `tx.broadcast_unknown` or `tx.bumped` with no `tx.included` or
  `tx.reverted` for that nonce is a clue that its send is still pending, though not that it waits at
  its cap. Leave out lines whose `intentId` starts with `recovery:`: those are recovery sends, and
  kit logs no `tx.included` for them.

If fees stay above the ceiling, check which setting limits the bid, `MAX_FEE_GWEI` or the spend
bound, raise it within your approved spend, and restart.

### Recovery

The kernel enters recovery on an uncertainty past its bound, a chain nonce ahead of its ledger, a
fill at the ceiling with nothing to send, a requested stop, and the other hazards in
[kernel SPEC §10](./SPEC.md#10-recovery-controller-and-lifecycle). While recovering it takes no new
risk, but still fills nonces. It raises one `kernel.alarm` on entering recovery, except for a
requested stop. Recovery that hasn't finished 15 minutes after it began ends the run:
`kernel.stopped` at error with `outcome: unsafe` and `reason: recovery bound exceeded`, exit 1, and
the restart picks up the ledger.

## State

`KERNEL_STATE_DIR` holds two things:

- **The ledger**, `kernel-<chainId>-<account>.json`: the kernel's record of the transactions it
  signed and has not seen reach finality, written before every irreversible act. It stays small and
  is never pruned.
- **The journal**, one file per run under `journal/`. Its header records the run id that names the
  run's intents and the build that wrote it. A bot that exports `replayGraph` also records the
  settings it built its graph from, kernel bounds included but never a key or a credential.

Each start deletes old journal files before it creates its own. Newest first, it keeps whole files
while they total at most three times `JOURNAL_RUN_CAP_BYTES`, and deletes the rest, along with any
file over twice the cap, even the newest. The start logs `journal.pruned` with the `files` and
`bytes` it deleted and how many it `kept`. Pruning needs no free space, so a volume the journal
filled can get room back on the next start. In a crash loop, each restart writes a new file, so copy
the file of the run you care about before more restarts prune it.

When the live file reaches the cap, the bot logs `journal.capped` and [stops](#stopping), and its
restart opens a new file. The cap starts the stop; it doesn't bound the final size of the file,
which keeps growing while the run stops. Size the volume for about four caps.

With the build that wrote it, a journal file alone rebuilds a bot's graph and replays the run, for a
bot that exports `replayGraph` from `src/replay.ts`.
[`tools/journal`](../../tools/journal/README.md) replays and inspects such a file, and summarizes
any bot's.

## Enrollment

Run one signer per account and chain. Nothing detects a second process signing for the same
account, whether it shares the state directory or has its own, so stop any earlier signer, such as
another release, an old image or a script, before you start one. When a transaction from the
bot's key outside its kernel moves the chain's nonce ahead of the ledger, a running kernel enters
[recovery](#recovery) and a starting one refuses.

`KERNEL_ENROLLMENT` is `enrolling` for the first start of an account with no ledger, and `enrolled`
for every start after it. The kernel refuses an `enrolling` start over an existing ledger
(`account already has a ledger`) and an `enrolled` start with none
(`ledger missing for enrolled account`): it logs `kernel.stopped` with `outcome: refused` and the
reason, and exits 1. A lost ledger therefore stops the bot rather than letting a blank kernel run
while a transaction it signed may still be pending.

To start an account:

1. Stop any earlier signer for the account, and confirm the account has no transaction pending. An
   `enrolling` start refuses at once on one (`unrecorded pending transaction`): wait for it to
   mine, then start again.
2. Start with `KERNEL_ENROLLMENT=enrolling`. The kernel waits in `starting`, signing nothing, until
   the account's nonce at the chain's `safe` block matches its latest one, whatever finality the bot
   follows. A chain that serves no `safe` tag refuses a fresh enrollment.
3. Wait for `kernel.running`. The kernel logs it only after its first ledger write lands in
   `KERNEL_STATE_DIR`; a failed write logs `kernel.error` and never reaches `kernel.running`.
4. Switch to `KERNEL_ENROLLMENT=enrolled` and apply it before anything else restarts the bot: on
   Kubernetes, sync the release ([On Kubernetes](#on-kubernetes)).

Each mistake refuses to start. Set the value shown, and start again:

- **Restarted while still `enrolling`** after `kernel.running` (`account already has a ledger`):
  set `enrolled`.
- **Switched to `enrolled` before `kernel.running`** (`ledger missing for enrolled account`): set
  `enrolling` and continue from step 3. If it then refuses with `account already has a ledger`, the
  first write had landed: set `enrolled`.

A start that refuses with `chain nonce ahead of the ledger` found a transaction the ledger never
recorded: another signer used the key, or the ledger was restored from an older copy
([kernel SPEC §11.5](./SPEC.md#115-rollback-fencing-and-single-ownership)). No setting clears it;
find the cause first.

**A lost ledger.** Keep `enrolled` and recover the state volume if you can: the ledger is the only
record of what the kernel signed. If it is gone, stop every signer for the account, wait until the
account has no transaction pending, and enroll again from step 1.

**A new key** has no ledger. Enroll its account from step 1, and stop the old key's signer first.

## Finality and the reorg window

The kernel keeps the last 10 minutes of blocks, and at least 128: 128 blocks on mainnet (about
26 minutes), 3,000 on Base and 6,000 on Robinhood. Finality must lag the head by less than that
window:

- A finality depth at or past it fails startup with `startup.error` code `invalid_config`.
- A `safe` or `finalized` block that lags the head by the window or more at startup refuses the
  start, naming the window. Wait for finality to catch up, then start again.
- If finality falls behind the window while the bot runs, the kernel stops advancing finality and
  raises one `kernel.alarm` until finality is back inside.
- An RPC that doesn't serve the finality tag the bot follows refuses the start. While running, it
  raises one `kernel.alarm`, and the kernel follows no new head until the tag returns.

**The head jumped past the window.** When a new head lands more than the window past the last one
the kernel saw, as after an RPC outage longer than the window, the kernel walks none of the gap. It
logs `kernel.stopped` at error with `outcome: unsafe` and the reason
`the head jumped N blocks, past the R-block reorg window: restart to resume`, and exits 1. The
restart links only the current window, and the records the run left open resolve from the chain:
no operator step. If it crash-loops on this reason, look for an RPC that lags or flaps: compare its
head with a second provider, and read the `kernel.error` lines. A pinned nonce read that misses
a block at or above the newest height an earlier read found, within 30 seconds of that find, logs
at debug, as code `lagging_node`; one node behind a provider's load balancer trailing the others
can cause it. Other misses log at warn.

## Stopping

On SIGTERM or SIGINT, or when the journal reaches its cap, the bot asks its kernel for a clean stop.
The kernel enters [recovery](#recovery): it plans nothing new, but still fills nonces, and waits
until every nonce record reaches finality and nothing is in flight. It then logs `kernel.stopped`
with `outcome: clean` and exits 0. A kernel stop that ends any other way logs `kernel.stopped` at
error, names what it left `open`, and exits 1. If the runner itself fails, for example closing the
journal, the bot logs `runner.failed` instead, with no `kernel.stopped`, and exits 1.

A process still waiting when its grace period ends is killed. That is as safe as a crash: the ledger
is durable and the next start adopts it, but the journal ends unclean. Where finality lags the head
by more than the grace period, as mainnet's `safe` does, a stop soon after a send ends this way.
Switch enrollment or roll out a new image only when nothing is pending and no send is younger than
finality. Look for `kernel.nonces: 0` in a `process.health` sample after the last send. A `tick.end`
with `oldestPendingMs: 0` alone can't distinguish an empty queue from a nonce that just opened.

## On Kubernetes

Every kernel bot chart in this repository except the quoter's shares these facts:

- The bot runs as a StatefulSet. The chart accepts only `replicas` 0 or 1, since every pod would
  sign with the same key. It sets `KERNEL_STATE_DIR` to `/repo/state`, where it mounts the state
  volume, and `JOURNAL_RUN_CAP_BYTES` from `state.journalRunCapBytes` (`'1073741824'`, 1 GiB, by
  default), and refuses a release whose `env` sets either.
- `state.storageClass` and `state.size` (`10Gi` by default) shape the claim `<statefulset>-state`.
  Set `state.storageClass` to a class your cluster provides. Check the default in your chart's
  `values.yaml`: a nonempty class that doesn't exist passes the render but leaves the claim pending.
  The render fails if either is empty, or if `state.journalRunCapBytes` isn't a quoted positive
  whole number. At the default cap the journal needs about 4 GiB of the `10Gi`.
- The claim carries `helm.sh/resource-policy: keep` and Argo CD's `Delete=false,Prune=false`, so
  neither `helm uninstall` nor an Argo CD delete or prune removes it, and the ledger survives. A
  volume bound to one availability zone schedules the pod there.
- `terminationGracePeriodSeconds` is 120 by default: the grace period in [Stopping](#stopping).
- A pod that refuses to start crash-loops into the same refusal, which can stall the
  StatefulSet's rolling update, so a corrected `KERNEL_ENROLLMENT` may not reach the pod by itself.
  Apply the corrected spec, and if the pod still runs the old one, delete it, `<statefulset>-0`, so
  the StatefulSet recreates it.
