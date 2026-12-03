# Quoter acting layer: specification

Status: the invariants of the quoter's acting layer, which decides when a desk prepares, submits,
supersedes, withdraws or rests. It covers the acting fold in [`quoter-acts.ts`](./quoter-acts.ts)
and the desk decisions it acts on in [`components.ts`](../../application/engine/components.ts),
[`shared-ladder.ts`](../../application/engine/shared-ladder.ts) and, where a rule is shared,
[`ladder-decision.ts`](../../application/engine/ladder-decision.ts). See the
[kernel specification](../../../../../framework/kernel/SPEC.md) for the kernel rules it relies on:
admission, supersession, compensation, conflicts and Affirm.

- Each invariant is stated once and cites the tests that pin it. A claim marked (untested) has no
  test yet; one marked (review) holds by construction, and review checks it.
- Where this page and the code disagree, one of them is wrong, and either way it is a bug.
- The tests live under [`test/`](../../../test), mirroring `src/`. Run them with
  `bunx vitest run --project quoter`.

A **desk** is one controller key: an ordinary ladder or bootstrap market, or a shared desk whose
members share one lend budget. An **operation** is the kernel plan one of its acts submits. A
**component** is the part of a desk's book replaced as a unit: an ordinary ladder's one `ladder`
component, or a shared desk's `buys` and each member's `sells:<marketId>`.

## 1. One operation per desk

A desk has at most one act submitted and not yet answered, and it sends nothing more until the
kernel answers it ("stays submitted through a failed read, as the fold waits on the kernel before
reading").

On a usable read, while one of the desk's plans executes, the desk sends an act only to supersede
that plan: when the plan is parked between its stages, no longer rests on the desk's current desire,
and the act is not a redemption. Otherwise it waits, whoever sent the plan ("stays in flight while
its superseding replacement runs, though the plan it superseded ended", "waits while a plan it did
not send rests on the desire it still has", "never lets a redemption supersede its parked workflow,
though its desire moved"). An unusable read supersedes a parked plan by its own rule, which never
reads the desire (§3).

It may still prepare for a newer desire meanwhile. Once an act ends, the desk rests until a newer
world read, or until that read turns unusable, so it never repeats an act against the state that act
changed ("rests once its act ends, though it was preparing for a newer desire", "rests once its
fail-closed withdrawal ends on the same unusable read").

Accepted state is each component's last accepted result: what it desired and the groups it funded.
It advances when an act of the desk that carries a target settles, for the components in that target
only ("rests on a publication that omitted a rung, rather than republishing it each poll",
"publishes one tree whose buys span both members, then rests on it"). An act that is refused,
abandoned, compensated or failed never moves it (untested).

The one other write is a decision that accepts an empty result for components with no live group to
cancel ("accepts a fully clipped result with nothing live, and rests on it after", "accepts a fully
clipped result at once with nothing live, and rests on it after"). The fold records it only while
the desk has no act submitted and no plan executing but a recovery (untested).

A component rests on the running operation's record of it while that operation publishes it,
whatever its groups' classes (§6). Otherwise it rests on its accepted state, unless that state
funded groups and none of them is still held; an intentionally empty result is intact only while the
component holds nothing ("rest each on the running operation’s record, or on what last settled",
"rests on a running operation’s target, whatever its groups’ states", "rests on nothing once every
group its settled result funded is gone", "rests on an intentionally empty result only while it
holds nothing").

## 2. Successor rule

While a replacement of the desk runs and its target no longer equals the desire, a quote successor
carries every component the running tree publishes beside every changed one: each as desired now, or
as the running target desired it when it is no longer priced. Superseding compensates everything the
running plan exposed, so the successor republishes or retires each of those components and withdraws
nothing it still wants ("carries every component the running tree publishes beside every changed
one", "carries every component its running tree publishes, withdrawing nothing it still wants").

With nothing left to publish while a replacement of the desk runs, the decision proposes a
cancellation instead of accepting the empty result. The cancellation carries the target, so if it
settles, its settlement records the target as accepted (§1) ("supersedes with a cancel carrying the
target when nothing is left to publish", "supersedes a running operation with a cancel carrying the
target when nothing is left to publish").

The fold sends a successor only under §1, and a replacement only once a preparation of the current
desire has answered ("waits unprepared while its replacement rests on no preparation of the desire
it holds", "is set aside once a world read is asked for while it prepares"). A parked plan whose
successor cannot be prepared ends at its stage deadline, and the desk recovers on a later read
("ends a parked operation at its stage deadline when no successor can be prepared, then recovers").

## 3. Withdrawal during an operation

A shared desk's withdrawal for a failed member read, while a replacement of the desk runs, cancels
every component the running tree publishes beside the ones it withdraws, since superseding
compensates the whole running plan. Once the read recovers, the next operation republishes what is
still wanted ("retires every component the running tree publishes when a member read fails",
"retires its whole running tree when a member read fails, then republishes what it wants").

A desk whose world read failed or outlived its validity withdraws its live view (§6) once nothing of
it runs ("is withdrawn once its reading outlives its validity"). When a plan of the desk is parked
between its stages and the desk has live offers, the plan first gets one read validity to see a
usable read, and then the withdrawal supersedes it ("stays unread since its parked workflow first
lost a usable read", "ends superseded by the withdrawal of its market once its read stays
unusable").

## 4. Book hold

Every replacement and redemption writes the kernel conflict `quoter:book`, so no two run at once. A
cancellation writes no book, so the book hold never applies to it ("let a withdrawal through while
another market replaces", "withdraws its live offers before it redeems, then redeems once the book
is free").

While another desk's book-writing act is submitted or executing, a desk whose decision would replace
or redeem may prepare but sends neither. Once the book frees, it acts on a read taken at or after
the block that included the last book write ("reads what the fold does at each step, by the rules it
acts on, as it submits one replacement at a time…").

A held desk with live offers and nothing of its own running withdraws them in one `book-busy`
cancellation, so once it lands none stays fillable at terms the desk no longer wants. Once the book
frees, the desk replaces or redeems as its current decision says ("withdraws its live offers once,
writing no book, then replaces afresh once the book is free", "withdraws a bootstrap market’s live
offer while held, then republishes once the book is free", "withdraws its live offers before it
redeems, then redeems once the book is free"). A held desk sends no withdrawal when it has no live
offers ("reads what the fold does at each step…") or when a plan of its own runs (untested).

The hold itself charges nothing to the failure budget: the `held` report is not a market report, and
a settled `book-busy` withdrawal neither counts as a failure nor clears an earlier one. The desk's
other reports count as usual: an earlier failed act that stays unresolved can still charge the
market on an eligible report, at most once per poll tick (§7), and a `book-busy` withdrawal that
fails is charged ("charges an unresolved market once per poll tick however often it is re-read",
"never counts toward its failure budget, however often the other market replaces", "never charges a
settled book-busy withdrawal, nor clears a quote failure, but charges one that failed").

A wait that reaches `heldReportMs` is reported once, naming the last plan that executed while it
held the book; a wait that no executing plan caused is not reported ("is reported once, when the
other replacement outlasts the threshold", "names the plan that executed, not a successor the kernel
then refuses", "is reported while it rests on a refused book-busy withdrawal, once its holder
executes").

## 5. Keep and retire

Each decision names `keep`, the groups it wants affirmed. A proposed replacement, or a cancellation
for an emptied target, keeps every live group: a proposed change removes nothing from `keep` before
the kernel admits it ("keeps every live group affirmed while a replacement is only proposed", "keeps
every live group affirmed while a replacement is only proposed, and targets its desire", "cancels
what is live for a fully clipped result, keeping it affirmed until admitted").

A decision that withdraws a failed read's offers drops them from `keep` at once, so they go
unaffirmed before the withdrawal is admitted ("withdraws the buys on a failed member read, and
reports the failure", "retires every component the running tree publishes when a member read
fails"). An ordinary ladder does the same with its buys while lending is halted ("cancels only its
buys while lending is halted, and keeps its sells live"), and with its offers once matured
(untested). A shared desk instead takes a lend-halted or matured member out of its buys and replaces
the changed components, a proposed change that keeps every live group until the kernel admits it
("leaves a matured member and a lend-halted member out of the buys").

The acting fold affirms once per new world digest, and only while that read's decisions cover every
desk, the startup gate is open and the kernel runs (review). Each new read affirms again what its
decisions keep ("stays affirmed while each read still desires it"). It affirms every desk's `keep`
minus the `retire` set of each act it sent whose plan the kernel executes, the groups that act
cancels, since affirming those would never revive them (untested).

## 6. Group classes

Each group a desk's publications funded is in one class, read from its kernel entry (untested):

| Class         | Kernel entry                                                          |
| ------------- | --------------------------------------------------------------------- |
| `pending`     | none, intended or signed: its plan has not exposed it yet             |
| `live`        | exposed or live, with no compensation owed                            |
| `withdrawing` | exposed or live and owing a compensation, or revoking before it lands |
| `cancelled`   | revoking, its cancellation landed but not yet final                   |

A retired group is in no class: the desk's publications drop it ("keep a publication reserved while
its plan runs, then only while the kernel holds its groups").

The desk holds every class but `cancelled`. A component that rests on its accepted state (§1) is
intact only while every group its accepted result funded is `live` and untaken and it holds no other
group ("rests intact on its settled desire while every group it funded is live and untaken",
"changes once a group it funded is taken, or retired beside an untouched one", "changes while it
holds a group its settled result did not fund").

Maker-wide reservations do not read the class. Against the maker's cash and exposure, which every
desk sizes from, every known buy group, whether the index lists it or only a publication records it,
reserves what its cap leaves at the snapshot block. A group at its cancellation sentinel reserves
nothing, and so does a retired units-capped buy. An uncancelled cash-capped buy fails the read
closed, retired or not, as does a group whose consumption is unread ("fails closed on a live or
used-up cash-capped buy, and accepts a cancelled one", "reserves a ladder publication at its
higher-side rungs", "reserve cash for every unretired buy group, revoking and adopted ones
included", "counts a group at the cancellation sentinel as zero, never a negative reservation",
"reserves nothing for a group the kernel retired, whether or not the index still lists it", "still
fails closed on a retired group whose consumption is unread or whose cap is cash").

A desk's own sizing does read it. The groups the desk's own publications funded reserve nothing
against it, whatever their class, so a class change while a replacement of the desk runs never moves
the desk's sizing ("sizes the same at every poll of an operation, before and after its cancellation
lands"). The exception is a group `withdrawing` while no replacement of the desk runs: it stays
reserved, and the desk starts no replacement and asks no preparation until it resolves ("reserves a
group withdrawn outside an operation, and blocks a replacement", "starts nothing while a group is
withdrawn outside an operation", "starts no replacement and asks no preparation while a group is
withdrawn").

An act cancels only groups in its desk's live view, the kernel's exposed and live entries that this
run created for that desk, so a successor never retires a `pending` group ("marks live for each
market exactly the entries the world read counts in that market's live book", "count only a market's
own exposed and live entries from this run as its live book", "retires the exposed buys of a moved
target, never a pending group").

## 7. Failure-budget attribution

The failure budget is kept per workflow and per `marketId`. It charges a market at most once per
poll tick, and five charged ticks of any one market with no report clearing it in between halt the
bot ("charges a market once for many failing reports within one poll tick", "halts on the fifth
charged poll tick", "halts the bot through its monitor once a market fails five polls in a row").

`marketId` is the budget unit. A shared desk reports under one `marketId`, its first member's, so
the whole desk is charged as one unit, and `failedMarketId` names the member a failure came from
("withdraws the buys on a failed member read, and reports the failure"). The budget never reads
`failedMarketId`: `CycleReport` does not carry it (review).

`failedMarketId` is set only beside that member's own failure: its own position or book read, or its
reference. A failure every member shares names no member, and a member's own failure beside a
desk-wide one reports the member's error ("names a member only with the error of its own read,
beside a desk-wide failure", "names no member for a failure every member shares", "waits for a
member reference not yet read, and halts on a failed one").

An act its desk superseded is never counted when it ends abandoned or compensated: the successor's
outcome is the desk's, a failure included. It ends superseded only once the kernel admitted the plan
that superseded it, or a later act of its desk settled that clears its failure: a quoting act whose
carried report is not `failed` and that is not a `book-busy` withdrawal. One whose compensation
fails ends as itself ("counts its successor’s outcome, never the superseded act compensated after
it", "counts its successor’s failure", "ends as itself when its compensation fails after its
successor was admitted", "ends as itself when the kernel refused its successor", "ends superseded
when a later withdrawal of its market settled", "ends as itself when a later redemption of its
market settled", "ends as itself when a later book-busy withdrawal of its market settled", "ends as
itself when its market’s later fail-closed withdrawal settled").

A redemption is never charged and never clears a quote failure ("never charges a redemption,
decided, failed or settled, nor clears a quote failure").

## What is deliberately left out

- **The kernel's own rules.** See the kernel specification for admission, supersession,
  compensation, conflict marks and Affirm. This page states only what the quoter asks of them.
- **What a desk desires.** Ladder generation, sizing, preparation and the book-crossing checks
  decide the target an operation carries, not when it runs.
- **Bootstrap decisions.** A bootstrap market acts through the same fold, but its decision, which
  publishes one group and has no components, is out of scope.
