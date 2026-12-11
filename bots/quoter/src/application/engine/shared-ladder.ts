import type { Hex } from 'viem';

import type {
  LadderDiagnostics,
  LadderMarketState,
  LadderQuoteSet,
  LadderWithdrawnSide,
  ValidLadderConfig,
} from '../../domain/ladder';
import type { LadderDesk } from '../../domain/ladder-desk';
import type { ComponentTarget } from '../../infrastructure/ladder/ladder-group-ownership.utils';
import type { RetainedComponent } from './components';
import type { Act, Decision, LiveView, Observed, Prepared } from './decision';
import type { Classification, LadderFacts, MarketReport } from './market-report';
import type { LadderReading, Read, ReferenceReading } from './readings';
import type { SharedPrepareRequest } from './shared-ladder-preparation';
import type { WorldAccounting, WorldReading } from './world';

import {
  effectiveLadderPremiumBps,
  generateLadderWithDiagnostics,
  shouldRecenter,
} from '../../domain/ladder';
import { lendHalt } from '../../domain/loss-factor';
import { marketObservationMatured } from '../../domain/market-maturity';
import { LadderAdapterError } from '../../errors';
import { durableLadderGroups } from '../../infrastructure/ladder/ladder-group-ownership.utils';
import { operatorErrorName } from '../monitoring/operator-error-name.utils';
import { deskHoldings, retainedComponent } from './components';
import { exposureSnapshot } from './exposure';
import { ladderIdentity } from './ladder-decision';
import { ladderReading } from './ladder-state';
import { decisionClassification } from './market-report';
import { BUYS_COMPONENT, sellsComponent } from './shared-ladder-preparation';
import { derive, valueOf } from './world';

/** A shared desk's members and its components, each as it stands at one world read. */
export type SharedLadderReading = Readonly<{
  deskId: string;
  marketIds: readonly Hex[];
  block: number;
  members: Readonly<Record<Hex, LadderReading>>;
  /** Each member whose own position or book read failed, with that read's failure. */
  ownReadsFailed: Readonly<Record<Hex, Readonly<{ errorName: string }>>>;
  holdings: Read<
    Readonly<{
      retained: Readonly<Record<string, RetainedComponent>>;
      /** Each component's held groups with the markets each funds, cancelled ones excluded. */
      held: Readonly<
        Record<string, readonly Readonly<{ groupId: Hex; marketIds: readonly Hex[] }>[]>
      >;
      componentOf: Readonly<Record<Hex, string>>;
      withdrawing: boolean;
      /** The components the running operation's tree publishes, as it desires them. */
      running?: Readonly<Record<string, readonly LadderQuoteSet[]>>;
    }>
  >;
}>;

/** What a shared desk's preparation answers: the publication of its changed components. */
export type SharedPreparation = Readonly<{
  preparedAtTimestamp: bigint;
  withdrawnSides?: Readonly<Record<Hex, readonly LadderWithdrawnSide[]>>;
  publication?: Readonly<{
    components: Readonly<
      Record<
        string,
        Readonly<{
          quotes: readonly LadderQuoteSet[];
          funded: readonly Readonly<{
            groupId: Hex;
            side: 'lower' | 'higher';
            rungIndexes: readonly number[];
            cap: bigint;
            offers: readonly Readonly<{ marketId: Hex; tick: bigint }>[];
          }>[];
        }>
      >
    >;
    witness: unknown;
  }>;
}>;

/** A shared desk's preparation result, or the failure it read as. */
export type SharedPrepareAnswer = Read<SharedPreparation>;

/**
 * One world read as a shared desk sees it: each member's ladder reading, sized as the desk whose
 * groups it replaces, and each component's standing.
 * @param world - The desk's world reading, with every member's book.
 * @param desk - The desk.
 * @returns The desk's reading; failed reads are carried, not thrown.
 */
export const sharedLadderReading = (
  world: WorldReading,
  desk: LadderDesk,
  {
    configs,
    accounting,
  }: { configs: Readonly<Record<Hex, ValidLadderConfig>>; accounting: WorldAccounting },
): SharedLadderReading => {
  const exposure = derive(() => exposureSnapshot(world, accounting, LadderAdapterError));
  const members = Object.fromEntries(
    desk.marketIds.map((marketId) => [
      marketId,
      ladderReading({
        world: {
          ...world,
          marketId,
          ...(world.books?.[marketId] && { book: world.books[marketId] }),
        },
        exposure,
        config: configs[marketId]!,
        accounting,
        deskId: desk.key,
      }),
    ]),
  );
  const holdings = derive(() => {
    const consumed = valueOf(world.consumed);
    const held = deskHoldings(world.ownership, desk.key);
    const components = [BUYS_COMPONENT, ...desk.marketIds.map(sellsComponent)];
    return {
      retained: Object.fromEntries(
        components.flatMap((componentId) => {
          const retained = retainedComponent(held, world.ownership, { componentId, consumed });
          return retained ? [[componentId, retained] as const] : [];
        }),
      ),
      held: Object.fromEntries(
        components.map((componentId) => [
          componentId,
          held.held
            .filter((group) => group.componentId === componentId)
            .map((group) => ({
              groupId: group.groupId,
              marketIds: group.offers.map((offer) => offer.marketId),
            })),
        ]),
      ),
      componentOf: Object.fromEntries(
        durableLadderGroups(held.publications).map((group) => [group.groupId, group.componentId]),
      ),
      withdrawing: held.withdrawing,
      ...(held.running && {
        running: Object.fromEntries(
          Object.entries(held.running.components).map(([componentId, component]) => [
            componentId,
            component.quotes,
          ]),
        ),
      }),
    };
  });
  const ownReadsFailed = Object.fromEntries(
    desk.marketIds.flatMap((marketId) => {
      const position = world.positions[marketId];
      const book = world.books?.[marketId];
      const failed = position?.ok === false ? position : book?.ok === false ? book : undefined;
      return failed ? [[marketId, { errorName: failed.errorName }] as const] : [];
    }),
  );
  return {
    deskId: desk.key,
    marketIds: desk.marketIds,
    block: world.block,
    members,
    ownReadsFailed,
    holdings,
  };
};

/**
 * A component's semantic identity: each market's quote, as {@link ladderIdentity} names it.
 * @param quotes - The quotes the component desires, one per market it prices.
 * @returns A stable key; equal keys mean the component needs no replacement.
 */
const componentDesire = (quotes: readonly LadderQuoteSet[]) =>
  quotes.map(ladderIdentity).toSorted().join('#');

const rungCount = (quotes: readonly LadderQuoteSet[]) =>
  quotes.reduce((sum, quote) => sum + quote.lower.length + quote.higher.length, 0);

/** Retained components cut to their quotes with rungs: a quote with none publishes nothing, so it pins no center. */
const quotedRetained = (
  retained: Readonly<Record<string, RetainedComponent>>,
): Readonly<Record<string, RetainedComponent>> =>
  Object.fromEntries(
    Object.entries(retained).flatMap(([componentId, component]) => {
      const quotes = component.quotes.filter((quote) => rungCount([quote]) > 0);
      return quotes.length > 0 ? [[componentId, { ...component, quotes }] as const] : [];
    }),
  );

/**
 * The room a member has for new buys: the least of its cash, market and total capacities and
 * limits, so a shared buy any member is swept for fits every one of them.
 */
const roomOf = (config: ValidLadderConfig, market: LadderMarketState) =>
  [
    market.higherRateCapacityAssets,
    market.targetMarketCapacityAssets,
    market.maximumTotalCapacityAssets,
    config.targetMarketExposureAssets,
    config.maximumTotalExposureAssets,
  ]
    .filter((value) => value !== undefined)
    .reduce((least, value) => (value < least ? value : least));

/**
 * Throws unless every component the desk would hold after an operation prices each member at one
 * center, so a recentered member's every component is replaced together.
 * @param components - Each component's quotes, the changed ones as desired and the rest as they rest.
 * @throws `LadderAdapterError` `shared-group-reconciliation` when a member would hold two centers.
 */
export const assertOneCenterPerMember = (
  components: Readonly<Record<string, readonly LadderQuoteSet[]>>,
) => {
  const centers = new Map<Hex, bigint>();
  for (const quotes of Object.values(components))
    for (const quote of quotes) {
      const center = centers.get(quote.marketId);
      if (center !== undefined && center !== quote.centerRateBps)
        throw new LadderAdapterError('shared-group-reconciliation');
      centers.set(quote.marketId, quote.centerRateBps);
    }
};

/**
 * The components an operation carries. While one runs and its target no longer equals the desire,
 * its successor carries every component the running tree publishes beside every changed one:
 * superseding compensates everything the running plan exposed, so the successor republishes or
 * explicitly retires each of them, and withdraws nothing it still wants.
 * @param parameters - The changed components, every component as desired now, and the running
 * operation's components as its target desired them.
 * @returns The components the next operation carries, each as desired now, or as the running
 * target desired one no longer priced.
 */
export const carriedComponents = (parameters: {
  changed: Readonly<Record<string, readonly LadderQuoteSet[]>>;
  desired: Readonly<Record<string, readonly LadderQuoteSet[]>>;
  running?: Readonly<Record<string, readonly LadderQuoteSet[]>>;
}): Readonly<Record<string, readonly LadderQuoteSet[]>> => {
  const { changed, desired, running } = parameters;
  if (running === undefined || Object.keys(changed).length === 0) return changed;
  return {
    ...Object.fromEntries(
      Object.entries(running).map(([componentId, quotes]) => [
        componentId,
        desired[componentId] ?? quotes,
      ]),
    ),
    ...changed,
  };
};

/**
 * The components a withdrawal cancels. Superseding a running operation compensates everything its
 * tree publishes, so a withdrawal while one runs retires each of those components explicitly too,
 * as {@link carriedComponents} carries them into a replacement; the next operation republishes the
 * ones still wanted.
 * @param components - The components the withdrawal is for.
 * @param running - The running operation's components, if one runs.
 * @returns Every component the withdrawal cancels.
 */
export const withdrawnComponents = (
  components: readonly string[],
  running: Readonly<Record<string, unknown>> | undefined,
) => [...new Set([...components, ...Object.keys(running ?? {})])];

type Member = Readonly<{
  marketId: Hex;
  config: ValidLadderConfig;
  market: LadderMarketState;
  reference: Extract<ReferenceReading, { ok: true }>['value'];
}>;

/** What a shared desk desires now, per component, and the member binding its shared budget. */
type SharedTarget = Readonly<{
  components: Readonly<Record<string, readonly LadderQuoteSet[]>>;
  binding?: Readonly<{ marketId: Hex; capacityAssets: bigint }>;
  /** Each member's desired sides no aligned tick encodes at the snapshot. */
  withdrawn: Readonly<Record<Hex, readonly LadderWithdrawnSide[]>>;
  /** What each pricing member derived: its center target and its sides' generation diagnostics. */
  derived: Readonly<
    Record<Hex, Readonly<{ targetRateBps: bigint; diagnostics: LadderDiagnostics }>>
  >;
}>;

/**
 * Generates a shared desk's target: each pricing member's center, retained inside its movement
 * tolerance from the components that price it; its sells from its own capacities; and the shared
 * buys sized from `B = min(higherRateBudgetAssets, C)`, `C` the least room of any posting member,
 * at the largest member's offer floor, keeping only rungs every posting member can quote.
 */
const sharedTarget = (
  members: readonly Member[],
  posting: ReadonlySet<Hex>,
  retained: Readonly<Record<string, RetainedComponent>>,
): SharedTarget => {
  const centerOf = (member: Member) => {
    const { config, reference, marketId } = member;
    const target =
      reference.rateBps + effectiveLadderPremiumBps(config, reference.secondsToMaturity);
    const kept = [retained[BUYS_COMPONENT], retained[sellsComponent(marketId)]]
      .flatMap((component) => component?.quotes ?? [])
      .find((quote) => quote.marketId === marketId)?.centerRateBps;
    return kept !== undefined && !shouldRecenter(kept, target, config.movementToleranceBps)
      ? kept
      : undefined;
  };
  const derived: Record<Hex, { targetRateBps: bigint; diagnostics: LadderDiagnostics }> = {};
  const generate = (member: Member, market: LadderMarketState, side: 'lower' | 'higher') => {
    const center = centerOf(member);
    const { quote, diagnostics } = generateLadderWithDiagnostics({
      config: member.config,
      referenceRateBps: member.reference.rateBps,
      capacities: market,
      ...(center === undefined ? {} : { retainedCenterRateBps: center }),
      ...(member.reference.secondsToMaturity === undefined
        ? {}
        : { secondsToMaturity: member.reference.secondsToMaturity }),
    });
    const previous = derived[member.marketId];
    derived[member.marketId] = {
      targetRateBps:
        member.reference.rateBps +
        effectiveLadderPremiumBps(member.config, member.reference.secondsToMaturity),
      diagnostics:
        side === 'lower' || previous === undefined
          ? { ...diagnostics, ...(previous && { higher: previous.diagnostics.higher }) }
          : { ...diagnostics, lower: previous.diagnostics.lower },
    };
    return { ...quote, referenceObservationId: member.reference.observationId };
  };
  const withdrawn: Record<Hex, LadderWithdrawnSide[]> = {};
  const withdraws = (member: Member, side: LadderWithdrawnSide, rungs: number) => {
    const out = rungs > 0 && member.market.withdrawnSides?.includes(side) === true;
    if (out) withdrawn[member.marketId] = [...(withdrawn[member.marketId] ?? []), side];
    return out;
  };
  const components: Record<string, readonly LadderQuoteSet[]> = {};
  for (const member of members) {
    const sells = generate(member, member.market, 'lower');
    components[sellsComponent(member.marketId)] = [
      {
        ...sells,
        higher: [],
        ...(withdraws(member, 'lower', sells.lower.length) ? { lower: [] } : {}),
      },
    ];
  }
  const buyers = members.filter((member) => posting.has(member.marketId));
  if (buyers.length === 0)
    return { components: { ...components, [BUYS_COMPONENT]: [] }, derived, withdrawn };
  const rooms = buyers.map((member) => ({
    marketId: member.marketId,
    capacityAssets: roomOf(member.config, member.market),
  }));
  const binding = rooms.reduce((least, room) =>
    room.capacityAssets < least.capacityAssets ? room : least,
  );
  const budget =
    buyers[0]!.config.higherRateBudgetAssets < binding.capacityAssets
      ? buyers[0]!.config.higherRateBudgetAssets
      : binding.capacityAssets;
  const floor = buyers
    .map((member) => member.market.minimumOfferUnits ?? member.config.minimumOfferAssets)
    .reduce((largest, value) => (value > largest ? value : largest));
  const buys = buyers.map((member) => {
    const quote = generate(
      member,
      {
        ...member.market,
        higherRateCapacityAssets: budget,
        targetMarketCapacityAssets: undefined,
        maximumTotalCapacityAssets: undefined,
        minimumOfferUnits: floor,
      },
      'higher',
    );
    return {
      ...quote,
      lower: [],
      higher: withdraws(member, 'higher', quote.higher.length) ? [] : quote.higher,
    };
  });
  const covered = new Set(
    buys[0]!.higher
      .map((rung) => rung.index)
      .filter((index) => buys.every((quote) => quote.higher.some((rung) => rung.index === index))),
  );
  return {
    components: {
      ...components,
      [BUYS_COMPONENT]: buys.map((quote) => ({
        ...quote,
        higher: quote.higher.filter((rung) => covered.has(rung.index)),
      })),
    },
    binding,
    derived,
    withdrawn,
  };
};

type DecisionWithDetail = Decision & Readonly<{ detail: Classification }>;

type SharedInput = Readonly<{
  desk: LadderDesk;
  configs: Readonly<Record<Hex, ValidLadderConfig>>;
  reading: SharedLadderReading;
  /** Each member's reference, its maturity premium's observation applied. */
  references: Readonly<Record<Hex, Observed<ReferenceReading>>>;
  view: LiveView;
  prepare: Prepared<SharedPrepareAnswer>;
}>;

const cancel = (
  ids: readonly string[],
  condition: string,
  { report, target }: { report: Classification; target?: ComponentTarget },
): Act => ({
  kind: 'cancel',
  identity: `cancel:${ids.join(',')}`,
  payload: { cancel: [...ids], ...(target && { target }), report },
  condition,
});

/** Everything a shared desk decides before its preparation answers, or the early decision. */
type Planned =
  | Readonly<{ early: DecisionWithDetail }>
  | Readonly<{
      target: SharedTarget;
      changed: Readonly<Record<string, readonly LadderQuoteSet[]>>;
      desire: string;
      idsOf: (components: Iterable<string>) => string[];
      ids: readonly string[];
      withdrawing: boolean;
      running: boolean;
      /** Whether the change retires a held group funding a lend-halted or matured member. */
      retiresUnpriced: boolean;
    }>;

const plan = (input: SharedInput): Planned => {
  const { reading, desk } = input;
  const live = input.view.live.map((commitment) => ({
    id: commitment.id,
    groupId: (commitment.detail as { groupId: Hex }).groupId,
  }));
  const ids = live.map((group) => group.id);
  const halted = (
    stage: string,
    reason: string,
    { errorName, failedMarketId }: { errorName: string; failedMarketId?: Hex },
  ): Planned => ({
    early: {
      keep: ids,
      steady: false,
      halt: reason,
      detail: {
        status: 'halted',
        stage,
        errorName,
        strategyInvalidated: true,
        ...(failedMarketId && { failedMarketId }),
      },
    },
  });
  const componentOf = (groupId: Hex) =>
    reading.holdings.ok
      ? (reading.holdings.value.componentOf[groupId] ??
        reading.holdings.value.componentOf[groupId.toLowerCase() as Hex])
      : undefined;
  const idsOf = (components: Iterable<string>) => {
    const wanted = new Set(components);
    return live
      .filter((group) => {
        const component = componentOf(group.groupId);
        return component === undefined || wanted.has(component);
      })
      .map((group) => group.id);
  };
  const withdraw = (components: readonly string[], report: Classification): Planned => {
    const cancelled = idsOf(
      withdrawnComponents(
        components,
        reading.holdings.ok ? reading.holdings.value.running : undefined,
      ),
    );
    const keep = ids.filter((id) => !cancelled.includes(id));
    return {
      early:
        cancelled.length > 0
          ? {
              keep,
              act: cancel(cancelled, report.stage ?? 'withdraw', { report }),
              steady: false,
              detail: report,
            }
          : { keep, steady: true, detail: report },
    };
  };
  const failedReads = desk.marketIds.flatMap((marketId) => {
    const member = reading.members[marketId]!;
    if (member.active?.ok === false)
      return [{ marketId, stage: 'market-read', errorName: member.active.errorName, sells: true }];
    if (member.market?.ok === false)
      return [{ marketId, stage: 'market-read', errorName: member.market.errorName, sells: true }];
    if (!member.guard.ok)
      return [{ marketId, stage: 'guard-read', errorName: member.guard.errorName, sells: false }];
    return [];
  });
  const ownFailure = failedReads.find((failure) => failure.marketId in reading.ownReadsFailed);
  if (failedReads.length > 0)
    return withdraw(
      [
        BUYS_COMPONENT,
        ...failedReads
          .filter((failure) => failure.sells)
          .map((failure) => sellsComponent(failure.marketId)),
      ],
      {
        status: 'failed',
        invalidated: true,
        ...(ownFailure
          ? {
              stage: 'market-read',
              errorName: reading.ownReadsFailed[ownFailure.marketId]!.errorName,
              failedMarketId: ownFailure.marketId,
            }
          : { stage: failedReads[0]!.stage, errorName: failedReads[0]!.errorName }),
      },
    );
  if (!reading.holdings.ok)
    return halted('decision', 'ladder-decision-failed', { errorName: reading.holdings.errorName });
  const holdings = reading.holdings.value;

  const matured = desk.marketIds.filter((marketId) => {
    const market = reading.members[marketId]!.market;
    return market?.ok === true && marketObservationMatured(market.value);
  });
  const halts = desk.marketIds.filter((marketId) => {
    const guard = reading.members[marketId]!.guard;
    return guard.ok && lendHalt(guard.value) !== undefined;
  });
  const pricing = desk.marketIds.filter(
    (marketId) => !matured.includes(marketId) && !halts.includes(marketId),
  );
  const members: Member[] = [];
  for (const marketId of pricing) {
    const reference = input.references[marketId];
    if (reference === undefined || reference.status === 'unobserved')
      return {
        early: { keep: ids, steady: false, detail: { status: 'observed', action: 'rest' } },
      };
    if (reference.status === 'failed')
      return halted('reference-read', 'reference-read-failed', {
        errorName: reference.failure.code,
        failedMarketId: marketId,
      });
    if (!reference.value.ok)
      return halted('reference-read', 'reference-read-failed', {
        errorName: reference.value.errorName,
        failedMarketId: marketId,
      });
    const market = reading.members[marketId]!.market;
    if (market?.ok !== true)
      return halted('decision', 'ladder-decision-failed', {
        errorName: 'UnknownError',
        failedMarketId: marketId,
      });
    members.push({
      marketId,
      config: input.configs[marketId]!,
      market: market.value,
      reference: reference.value.value,
    });
  }
  let target: SharedTarget;
  try {
    target = sharedTarget(
      members,
      new Set(members.filter((member) => !member.market.sellOnly).map((member) => member.marketId)),
      quotedRetained(holdings.retained),
    );
  } catch (error) {
    return halted('decision', 'ladder-decision-failed', { errorName: operatorErrorName(error) });
  }
  const components: Record<string, readonly LadderQuoteSet[]> = {
    ...target.components,
    ...Object.fromEntries(matured.map((marketId) => [sellsComponent(marketId), []])),
  };
  const rests = (componentId: string, quotes: readonly LadderQuoteSet[]) => {
    if (
      rungCount(quotes) === 0 &&
      (holdings.held[componentId] ?? []).length === 0 &&
      holdings.running?.[componentId] === undefined
    )
      return true;
    const retained = holdings.retained[componentId];
    return (
      retained !== undefined &&
      retained.intact &&
      componentDesire(retained.quotes) === componentDesire(quotes)
    );
  };
  const changed = carriedComponents({
    changed: Object.fromEntries(
      Object.entries(components).filter(([componentId, quotes]) => !rests(componentId, quotes)),
    ),
    desired: components,
    ...(holdings.running && { running: holdings.running }),
  });
  const resting = Object.fromEntries(
    Object.entries(quotedRetained(holdings.retained))
      .filter(([componentId]) => !(componentId in changed))
      .map(([componentId, retained]) => [componentId, retained.quotes]),
  );
  try {
    assertOneCenterPerMember({ ...resting, ...changed });
  } catch (error) {
    return halted('decision', 'ladder-decision-failed', { errorName: operatorErrorName(error) });
  }
  const desire = Object.entries(components)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([componentId, quotes]) => `${componentId}=${componentDesire(quotes)}`)
    .join('|');
  return {
    target: { ...target, components },
    changed,
    desire,
    idsOf,
    ids,
    withdrawing: holdings.withdrawing,
    running: holdings.running !== undefined,
    retiresUnpriced: Object.keys(changed).some((componentId) =>
      (holdings.held[componentId] ?? []).some((group) =>
        group.marketIds.some((marketId) => matured.includes(marketId) || halts.includes(marketId)),
      ),
    ),
  };
};

/**
 * What a shared desk's preparation is asked for now, or nothing while it would not replace.
 * @param input - The decision's inputs without the preparation's answer.
 * @returns The changed components' request, or `undefined`.
 */
export const sharedPrepareRequest = (
  input: Omit<SharedInput, 'prepare'>,
): SharedPrepareRequest | undefined => {
  const planned = plan({ ...input, prepare: { status: 'unrequested' } });
  if ('early' in planned || planned.withdrawing) return undefined;
  if (Object.values(planned.changed).every((quotes) => rungCount(quotes) === 0)) return undefined;
  return {
    deskId: input.desk.key,
    marketIds: input.desk.marketIds,
    block: input.reading.block,
    components: planned.changed,
  };
};

/**
 * Whether a shared desk's change retires a held group funding a member it no longer prices, a
 * lend-halted or matured one: that change withdraws the member's offers, so it goes before any
 * redemption.
 * @param input - The decision's inputs without the preparation's answer.
 * @returns `true` while such a change waits.
 */
export const sharedReplacesFirst = (input: Omit<SharedInput, 'prepare'>) => {
  const planned = plan({ ...input, prepare: { status: 'unrequested' } });
  return !('early' in planned) && planned.retiresUnpriced;
};

const decide = (
  input: SharedInput,
  planned: Exclude<Planned, { early: unknown }>,
): DecisionWithDetail => {
  const { changed, desire, ids, idsOf } = planned;
  const retire = idsOf(Object.keys(changed));
  if (Object.keys(changed).length === 0)
    return { keep: ids, desire, steady: true, detail: { status: 'observed', action: 'rest' } };
  if (planned.withdrawing)
    return {
      keep: ids,
      desire,
      steady: false,
      detail: { status: 'observed', action: 'withdrawing' },
    };
  const emptied = (report: Classification): DecisionWithDetail =>
    retire.length > 0 || planned.running
      ? {
          keep: ids,
          desire,
          act: cancel(retire, 'publication-withdrawn', { report, target: changed }),
          steady: false,
          detail: report,
        }
      : {
          keep: ids,
          desire,
          accept: Object.fromEntries(
            Object.entries(changed).map(([componentId, desired]) => [
              componentId,
              { desired, funded: [] },
            ]),
          ),
          steady: true,
          detail: report,
        };
  const withdrawnReport: Classification = {
    status: retire.length > 0 ? 'applied' : 'observed',
    action: 'publication-withdrawn',
    reason: 'resize',
  };
  if (Object.values(changed).every((quotes) => rungCount(quotes) === 0))
    return emptied(withdrawnReport);
  const { prepare } = input;
  if (prepare.status === 'pending' || prepare.status === 'unrequested')
    return {
      keep: ids,
      desire,
      steady: false,
      detail: { status: 'observed', action: 'preparing' },
    };
  if (prepare.status !== 'ready' || !prepare.value.ok) {
    const failure = prepare.status === 'ready' && !prepare.value.ok ? prepare.value : undefined;
    return {
      keep: ids,
      desire,
      steady: true,
      detail: {
        status: 'failed',
        stage: 'reconcile',
        invalidated: false,
        errorName: failure?.errorName ?? `Prepare${prepare.status}`,
        ...(failure?.adapterOperation ? { adapterOperation: failure.adapterOperation } : {}),
      },
    };
  }
  const { publication } = prepare.value.value;
  if (!publication) return emptied(withdrawnReport);
  const binding = planned.target.binding;
  const report: Classification = {
    status: 'applied',
    action: 'replace',
    reason: 'resize',
    ...(binding && {
      bindingMarketId: binding.marketId,
      bindingCapacityAssets: binding.capacityAssets,
    }),
  };
  return {
    keep: ids,
    desire,
    act: {
      kind: 'replace',
      identity: desire,
      payload: { cancel: retire, target: changed, publication, report } as never,
      condition: `resize: ${Object.keys(changed).toSorted().join(',')}`,
    },
    steady: false,
    detail: report,
  };
};

/**
 * A shared desk's decision: a failed member read withdraws the shared buys, and that member's
 * sells when its market could not be read; otherwise each component rests while it is intact and
 * desired as it is, and one operation replaces the changed ones together. A matured or
 * lend-halted member leaves the buys; a matured one's sells are withdrawn.
 * @param input - The desk, its members' configs, reading and references, its live view, and its
 * preparation's answer.
 * @returns The decision, reported under the desk with its members and the binding member.
 */
export const decideSharedLadder = (
  input: SharedInput,
): Decision & Readonly<{ detail: MarketReport }> => {
  const planned = plan(input);
  const decision = 'early' in planned ? planned.early : decide(input, planned);
  const binding = 'early' in planned ? undefined : planned.target.binding;
  const derived = 'early' in planned ? {} : planned.target.derived;
  const prepared =
    input.prepare.status === 'ready' && input.prepare.value.ok
      ? (input.prepare.value.value.withdrawnSides ?? {})
      : {};
  const memberWithdrawnSides =
    'early' in planned
      ? {}
      : Object.fromEntries(
          input.desk.marketIds.flatMap((marketId) => {
            const sides = [
              ...new Set([
                ...(planned.target.withdrawn[marketId] ?? []),
                ...(prepared[marketId] ?? []),
              ]),
            ];
            return sides.length > 0 ? [[marketId, sides]] : [];
          }),
        );
  const memberFacts = Object.fromEntries(
    input.desk.marketIds.map((marketId) => {
      const config = input.configs[marketId]!;
      const member = input.reading.members[marketId]!;
      const market = member.market?.ok ? member.market.value : undefined;
      const active = member.active?.ok ? member.active.value : undefined;
      const reference = input.references[marketId];
      const generated = derived[marketId];
      const facts: LadderFacts = {
        bounds: { minimumRateBps: config.minimumRateBps, maximumRateBps: config.maximumRateBps },
        ...(reference?.status === 'ready' && reference.value.ok
          ? { referenceRateBps: reference.value.value.rateBps }
          : {}),
        ...generated,
        ...(market ? { market } : {}),
        ...(active?.quote ? { activeQuote: active.quote } : {}),
        ...(active ? { groupConsumption: active.consumption } : {}),
      };
      return [marketId, facts];
    }),
  );
  const memberHalts = Object.fromEntries(
    input.desk.marketIds.flatMap((marketId) => {
      const guard = input.reading.members[marketId]!.guard;
      const halt = guard.ok ? lendHalt(guard.value) : undefined;
      return halt ? [[marketId, halt]] : [];
    }),
  );
  return {
    ...decision,
    detail: {
      workflow: 'ladder',
      marketId: input.desk.marketIds[0]!,
      deskId: input.desk.key,
      marketIds: input.desk.marketIds,
      ...decisionClassification(decision.detail, decision.act !== undefined),
      memberFacts,
      ...(Object.keys(memberHalts).length > 0 && { memberHalts }),
      ...(Object.keys(memberWithdrawnSides).length > 0 && { memberWithdrawnSides }),
      ...(binding && {
        bindingMarketId: binding.marketId,
        bindingCapacityAssets: binding.capacityAssets,
      }),
    },
  };
};
