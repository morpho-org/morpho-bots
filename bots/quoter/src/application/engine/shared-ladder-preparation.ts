import type { IMarket, Offer } from '@morpho-org/midnight-sdk';
import type { Address, Hex } from 'viem';

import { Group, MarketUtils, Tree } from '@morpho-org/midnight-sdk';

import type { OwnedOverlapBookOffer } from '../../domain/intentional-overlap';
import type { LadderQuoteSet, ValidLadderConfig } from '../../domain/ladder';
import type { BuildLadderTreeParameters } from '../../infrastructure/ladder/ladder-offer.utils';
import type { MakerOfferGroup } from '../../infrastructure/provider/offer-groups.utils';
import type { WorldOwnership } from './world';

import { LadderAdapterError } from '../../errors';
import {
  ownBootstrapBuyTickCeiling,
  retainedOpposingBookTicks,
} from '../../infrastructure/ladder/ladder-cross-book.utils';
import { ladderSideOffers, ladderSideTicks } from '../../infrastructure/ladder/ladder-offer.utils';
import { assertLadderProspectiveSpread } from '../../infrastructure/ladder/ladder-spread.utils';
import { completeBook } from './complete-book';
import { deskHoldings } from './components';

/** The shared buys of a desk with a shared lend budget, one group per rung across its members. */
export const BUYS_COMPONENT = 'buys';

/**
 * One member's sells under a shared lend budget, reduce-only, one group per rung.
 * @param marketId - The member market.
 * @returns The component id of that member's sells.
 */
export const sellsComponent = (marketId: Hex) => `sells:${marketId}`;

/** What a shared desk's preparation is asked for: each changed component's desired quotes. */
export type SharedPrepareRequest = Readonly<{
  deskId: string;
  marketIds: readonly Hex[];
  /** The world block the decision read; no older head is prepared at. */
  block: number;
  components: Readonly<Record<string, readonly LadderQuoteSet[]>>;
}>;

/** One preparation's read of every member at one head. */
export type SharedPreparationReading = Readonly<{
  block: Readonly<{ number: bigint; timestamp: bigint }>;
  ownership: WorldOwnership;
  groups: readonly MakerOfferGroup[];
  books: Readonly<Record<Hex, readonly OwnedOverlapBookOffer[]>>;
  markets: Readonly<Record<Hex, IMarket>>;
  consumed: Readonly<Record<string, bigint>>;
}>;

type FundedOffer = Readonly<{ marketId: Hex; tick: bigint }>;

/** A published group with the component that funded it. */
type PublishedGroup = Readonly<{
  componentId: string;
  side: 'lower' | 'higher';
  rungIndexes: readonly number[];
  cap: bigint;
  offers: readonly FundedOffer[];
}>;

type TickEntries = NonNullable<ReturnType<typeof ladderSideTicks>>;

/** The tree a shared desk's changed components publish, not yet API-validated. */
type PreparedSharedLadder = Readonly<{
  preparedAtTimestamp: bigint;
  /** Each member's sides no aligned tick encodes at the preparation's block, which it withdrew. */
  withdrawnSides?: Readonly<Record<Hex, readonly ('lower' | 'higher')[]>>;
  publication?: Readonly<{
    components: Readonly<
      Record<
        string,
        Readonly<{
          quotes: readonly LadderQuoteSet[];
          funded: readonly (Omit<PublishedGroup, 'componentId'> & Readonly<{ groupId: Hex }>)[];
        }>
      >
    >;
    tree: Tree;
  }>;
}>;

/**
 * The rungs every member can sign at a tick distinct from its last kept rung's, in index order:
 * the coverage rule at the final, cleared ticks.
 */
const coveredRungs = (ticks: readonly Readonly<Record<number, bigint>>[], indexes: number[]) => {
  const kept: number[] = [];
  for (const index of indexes) {
    const last = kept.at(-1);
    if (
      ticks.every(
        (byIndex) =>
          byIndex[index] !== undefined && (last === undefined || byIndex[index] !== byIndex[last]),
      )
    )
      kept.push(index);
  }
  return kept;
};

/** Each rung index's tick, rungs that land on one tick sharing it. */
const tickByRung = (entries: TickEntries) =>
  Object.fromEntries(
    entries.flatMap((entry) => entry.rungs.map((rung) => [rung.index, entry.tick] as const)),
  ) as Record<number, bigint>;

/**
 * Prepares the tree that replaces a shared desk's changed components, from one reading of every
 * member at one head, as if their groups were already cancelled: each member's book keeps the
 * desk's retained components as opposing offers, so new buys clear retained sells and the reverse,
 * and new buys also sit a tick spacing below the new sells in their market.
 * Shared buys keep only rungs every posting member signs at a tick distinct from its last kept
 * rung, each one group across the members at one cap; each member's sells are reduce-only, one
 * group per offer.
 * @param parameters - The reading, the request, each member's config, the maker, ratifier,
 * configured V0 group ids, whether one transaction can cancel a set of groups, the configured
 * Blue callback every buy names, if any, and who reduce-only sells pay instead of the maker, if any.
 * @returns The prepared tree with each changed component's record, or none when nothing is left to
 * publish.
 * @throws `LadderAdapterError` `market-matured`, `negative-spread`, `shared-group-reconciliation` for
 * a shared group without one offer at one cap in every posting member, `oversized-cancellation`, and
 * what the tree build throws.
 */
export const prepareSharedLadder = (parameters: {
  reading: SharedPreparationReading;
  request: SharedPrepareRequest;
  configs: Readonly<Record<Hex, ValidLadderConfig>>;
  maker: Address;
  ratifier: Address;
  v0OfferGroupIds: readonly Hex[];
  cancellationFits: (groupIds: readonly Hex[]) => boolean;
  callback: BuildLadderTreeParameters['callback'] | undefined;
  inflowReceiver?: Address;
}): PreparedSharedLadder => {
  const { reading, request, maker } = parameters;
  const now = reading.block.timestamp;
  const holdings = deskHoldings(reading.ownership, request.deskId);
  const changed = new Set(Object.keys(request.components));
  const replaced = new Set(
    holdings.held.filter((group) => changed.has(group.componentId)).map((group) => group.groupId),
  );
  const books = Object.fromEntries(
    request.marketIds.map((marketId) => [
      marketId,
      completeBook({
        marketId,
        maker,
        v0OfferGroupIds: parameters.v0OfferGroupIds,
        book: reading.books[marketId] ?? [],
        groups: reading.groups,
        ownership: reading.ownership,
        consumed: reading.consumed,
        adapterError: LadderAdapterError,
      }),
    ]),
  );
  const treeParameters = (quote: LadderQuoteSet): BuildLadderTreeParameters => {
    const market = reading.markets[quote.marketId];
    const config = parameters.configs[quote.marketId];
    if (!market || !config) throw new LadderAdapterError('market-configuration-missing');
    const book = books[quote.marketId]!;
    const ceiling = ownBootstrapBuyTickCeiling(book, quote.marketId);
    return {
      quote,
      market,
      maker,
      ratifier: parameters.ratifier,
      callback: parameters.callback,
      ...(parameters.inflowReceiver && { inflowReceiver: parameters.inflowReceiver }),
      now,
      minimumRateBps: config.minimumRateBps,
      maximumRateBps: config.maximumRateBps,
      opposingBookTicks: retainedOpposingBookTicks({
        marketId: quote.marketId,
        replacedGroupIds: replaced,
        book,
        depthFloor: { maker, minimumOpposingAssets: config.minimumOfferAssets },
      }),
      ...(ceiling === undefined ? {} : { ownBootstrapBuyTickCeiling: ceiling }),
      ...(config.sellOnlyFrom === undefined ? {} : { sellOnlyFrom: config.sellOnlyFrom }),
    };
  };

  const entries: (Offer | Group)[] = [];
  const published: PublishedGroup[] = [];
  const withdrawnSides: Record<Hex, ('lower' | 'higher')[]> = {};
  const withdraw = (marketId: Hex, side: 'lower' | 'higher') => {
    withdrawnSides[marketId] = [...(withdrawnSides[marketId] ?? []), side];
  };
  for (const [componentId, quotes] of Object.entries(request.components)) {
    if (componentId === BUYS_COMPONENT) continue;
    for (const quote of quotes) {
      if (quote.lower.length === 0) continue;
      const ticks = ladderSideTicks('lower', treeParameters(quote));
      if (ticks === undefined) {
        withdraw(quote.marketId, 'lower');
        continue;
      }
      for (const { entry, offer } of ladderSideOffers('lower', ticks, treeParameters(quote))) {
        entries.push(offer);
        published.push({
          componentId,
          side: 'lower',
          rungIndexes: entry.rungs.map((rung) => rung.index),
          cap: entry.cap,
          offers: [{ marketId: quote.marketId, tick: entry.tick }],
        });
      }
    }
  }
  const buys = (request.components[BUYS_COMPONENT] ?? []).filter(
    (quote) => quote.higher.length > 0,
  );
  if (buys.length > 0) {
    const lowestSellTick = (marketId: Hex) => {
      const ticks = published
        .filter((group) => group.side === 'lower')
        .flatMap((group) => group.offers)
        .filter((offer) => offer.marketId === marketId)
        .map((offer) => offer.tick);
      return ticks.length === 0
        ? undefined
        : ticks.reduce((lowest, tick) => (tick < lowest ? tick : lowest));
    };
    const priced = buys.map((quote) => {
      const parameters = treeParameters(quote);
      const ticks = ladderSideTicks('higher', parameters, lowestSellTick(quote.marketId));
      if (ticks === undefined) withdraw(quote.marketId, 'higher');
      return { quote, parameters, ticks: ticks === undefined ? undefined : tickByRung(ticks) };
    });
    const indexes = buys[0]!.higher.map((rung) => rung.index);
    const tickMaps = priced.map((member) => member.ticks);
    const kept = tickMaps.every((entry) => entry !== undefined)
      ? coveredRungs(tickMaps, indexes)
      : [];
    for (const index of kept) {
      const rungs = buys.map((quote) => quote.higher.find((rung) => rung.index === index));
      const cap = rungs[0]?.assets;
      if (cap === undefined || rungs.some((rung) => rung?.assets !== cap))
        throw new LadderAdapterError('shared-group-reconciliation');
      const offers = priced.map(({ quote, parameters, ticks }, member) => {
        const tick = ticks![index]!;
        const [signed] = ladderSideOffers(
          'higher',
          [{ tick, rungs: [rungs[member]!], cap }],
          parameters,
        );
        if (!signed) throw new LadderAdapterError('shared-group-reconciliation');
        return { marketId: quote.marketId, tick, offer: signed.offer };
      });
      entries.push(Group.create(offers.map((item) => item.offer)));
      published.push({
        componentId: BUYS_COMPONENT,
        side: 'higher',
        rungIndexes: [index],
        cap,
        offers: offers.map(({ marketId, tick }) => ({ marketId, tick })),
      });
    }
  }
  const withdrawn = Object.keys(withdrawnSides).length > 0 ? { withdrawnSides } : {};
  if (entries.length === 0) return { preparedAtTimestamp: now, ...withdrawn };

  const tree = Tree.create(entries);
  if (tree.offers.length !== published.reduce((sum, group) => sum + group.offers.length, 0))
    throw new LadderAdapterError('shared-group-reconciliation');
  let cursor = 0;
  const grouped = published.map((group) => {
    const signed = tree.offers.slice(cursor, cursor + group.offers.length);
    cursor += group.offers.length;
    const groupId = signed[0]!.group;
    if (
      signed.some(
        (offer, index) =>
          offer.group !== groupId ||
          offer.maxUnits !== group.cap ||
          MarketUtils.toId(offer.market).toLowerCase() !==
            group.offers[index]!.marketId.toLowerCase(),
      )
    )
      throw new LadderAdapterError('shared-group-reconciliation');
    return { ...group, groupId };
  });
  for (const marketId of request.marketIds)
    assertLadderProspectiveSpread({
      marketId,
      maker,
      replacedGroupIds: replaced,
      book: books[marketId]!,
      prospective: grouped.flatMap((group) =>
        group.offers
          .filter((offer) => offer.marketId === marketId)
          .map((offer) => ({
            groupId: group.groupId,
            marketId,
            buy: group.side === 'higher',
            tick: offer.tick,
            ...(group.side === 'lower' ? { overlapOwner: 'ladder-sell' as const } : {}),
          })),
      ),
    });
  const kept = holdings.held.filter((group) => !replaced.has(group.groupId)).map((g) => g.groupId);
  if (
    !parameters.cancellationFits([...new Set([...kept, ...grouped.map((group) => group.groupId)])])
  )
    throw new LadderAdapterError('oversized-cancellation');
  const components = Object.fromEntries(
    Object.entries(request.components).map(([componentId, quotes]) => [
      componentId,
      {
        quotes,
        funded: grouped.flatMap(({ componentId: owner, ...group }) =>
          owner === componentId ? [group] : [],
        ),
      },
    ]),
  );
  return { preparedAtTimestamp: now, ...withdrawn, publication: { components, tree } };
};
