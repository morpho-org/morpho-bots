import type { Hex } from 'viem';

import type { LadderMarketState, LadderQuoteSet, ValidLadderConfig } from '../../domain/ladder';
import type { BootstrapActiveGroup } from '../../infrastructure/bootstrap/bootstrap-groups.utils';
import type { ExposureSnapshot } from './exposure';
import type { LadderReading, Read } from './readings';
import type { WorldAccounting, WorldReading } from './world';

import { isSellOnly } from '../../domain/ladder';
import { acceptedLossFactorOf, lendHalt, MAX_LOSS_FACTOR } from '../../domain/loss-factor';
import { LadderAdapterError } from '../../errors';
import {
  activeOwnedLadderGroupIds,
  ownedLadderGroupConsumption,
  reconstructOwnedLadderPublication,
} from '../../infrastructure/ladder/ladder-active-publication.utils';
import { ladderBookCrossing } from '../../infrastructure/ladder/ladder-cross-book.utils';
import {
  durableLadderGroups,
  LADDER_COMPONENT,
} from '../../infrastructure/ladder/ladder-group-ownership.utils';
import { snapshotRateWindow } from '../../infrastructure/ladder/ladder-offer.utils';
import { bootstrapActiveGroups } from './bootstrap-state';
import { completeBook, consumedAtBlock } from './complete-book';
import { deskHoldings, retainedComponent } from './components';
import { snapshotLadderCapacities } from './exposure';
import { marketKey } from './readings';
import { BUYS_COMPONENT, sellsComponent } from './shared-ladder-preparation';
import { derive, strategyRead, valueOf } from './world';

/**
 * The lowest rate among the live own-bootstrap buys in one market, at the world's block: the binding
 * one, since every ladder sell must clear every own buy.
 * @remarks An indexed group with no persisted intent is rated from its tick, which is zero once its
 * market matured; such a group no longer binds.
 */
const lowestBootstrapBuyRateBps = (
  active: readonly BootstrapActiveGroup[],
  marketId: Hex,
): bigint | undefined =>
  active
    .filter(
      (group) =>
        group.marketId === marketId &&
        (group.referenceObservationId !== undefined || group.rateBps > 0n),
    )
    .reduce<bigint | undefined>(
      (lowest, { rateBps }) => (lowest === undefined || rateBps < lowest ? rateBps : lowest),
      undefined,
    );

const positionOf = (world: WorldReading, marketId: Hex) => {
  const position = world.positions[marketId];
  if (!position) throw new LadderAdapterError('position-unavailable');
  return valueOf(strategyRead(position, 'ladder'));
};

/** The market's loss factor at the world's block, beside the value the operator accepted. */
const lendGuard = (world: WorldReading, marketId: Hex, accounting: WorldAccounting) => {
  const { lossFactor } = positionOf(world, marketId);
  if (typeof lossFactor !== 'bigint' || lossFactor > MAX_LOSS_FACTOR)
    throw new LadderAdapterError('loss-factor-read');
  return { lossFactor, ...acceptedLossFactorOf(accounting.acceptedLossFactor, marketId) };
};

/** A shared desk's live book in one market: its sells, beside the shared buys. */
const sharedBook = (buys: LadderQuoteSet | undefined, sells: LadderQuoteSet | undefined) => {
  const base = sells ?? buys;
  return base && { ...base, lower: sells?.lower ?? [], higher: buys?.higher ?? [] };
};

/**
 * The market's live ladder, reconstructed from its publications, what it rests on, and its groups'
 * consumption.
 */
const activeState = (world: WorldReading, marketId: Hex, deskId: string) => {
  const consumed = valueOf(world.consumed);
  const groups = consumedAtBlock(
    valueOf(strategyRead(world.groups, 'ladder')),
    consumed,
    LadderAdapterError,
  );
  const publications = world.ownership.ladderPublications;
  const newest = (componentId: string) =>
    publications
      .filter((publication) =>
        publication.components[componentId]?.quotes.some((quote) => quote.marketId === marketId),
      )
      .toReversed()
      .map((publication) =>
        reconstructOwnedLadderPublication(publication, groups, { componentId, marketId }),
      )
      .find((item) => item !== undefined);
  const quote =
    newest(LADDER_COMPONENT) ??
    sharedBook(newest(BUYS_COMPONENT), newest(sellsComponent(marketId)));
  const holdings = deskHoldings(world.ownership, deskId);
  const component = retainedComponent(holdings, world.ownership, {
    componentId: LADDER_COMPONENT,
    consumed,
  });
  const retainedQuote = component?.quotes.find((item) => item.marketId === marketId);
  const retained = retainedQuote && { quote: retainedQuote, intact: component!.intact };
  const { withdrawing } = holdings;
  return {
    ...(quote === undefined ? {} : { quote }),
    consumption: ownedLadderGroupConsumption(publications, groups, marketId),
    ...(retained === undefined ? {} : { retained }),
    ...(withdrawing ? { withdrawing: true as const } : {}),
    ...(holdings.running ? { running: true as const } : {}),
  };
};

/**
 * Capacities, own-bootstrap ceiling, book crossing, maturity, and rate window, all at one block.
 * @remarks While {@link isSellOnly}, the market's exposure target counts as zero, so it has no lend
 * room while its sells keep the credit it holds.
 */
const marketState = (input: {
  world: WorldReading;
  exposure: Read<ExposureSnapshot>;
  config: ValidLadderConfig;
  accounting: WorldAccounting;
  deskId: string;
}): LadderMarketState => {
  const { world, config, accounting } = input;
  const { marketId } = config;
  const snapshot = valueOf(input.exposure);
  const groups = valueOf(strategyRead(world.groups, 'ladder'));
  const market = positionOf(world, marketId);
  if (!world.book) throw new LadderAdapterError('market-configuration-missing');
  const wholeBook = valueOf(strategyRead(world.book, 'ladder'));
  const now = world.timestamp;
  const desk = deskHoldings(world.ownership, input.deskId);
  const replacedGroupIds = new Set(
    durableLadderGroups(desk.publications)
      .filter(
        (group) =>
          desk.running !== undefined ||
          !desk.held.some((held) => held.groupId === group.groupId && held.state === 'withdrawing'),
      )
      .map((group) => group.groupId),
  );
  const bootstrapBuyRateBps = lowestBootstrapBuyRateBps(
    bootstrapActiveGroups({
      exposure: snapshot.groups,
      groups,
      ownership: world.ownership,
      timestamp: now,
    }),
    marketId,
  );
  const sellOnly = isSellOnly(config.sellOnlyFrom, now);
  const timeToMaturity = market.maturity - now;
  const crossing =
    wholeBook === null || timeToMaturity <= 0n
      ? undefined
      : ladderBookCrossing({
          marketId,
          maker: accounting.maker,
          book: completeBook({
            marketId,
            maker: accounting.maker,
            v0OfferGroupIds: accounting.v0OfferGroupIds,
            book: wholeBook,
            groups,
            ownership: world.ownership,
            consumed: valueOf(world.consumed),
            adapterError: LadderAdapterError,
          }),
          publications: desk.publications,
          activeLadderGroupIds: new Set(
            activeOwnedLadderGroupIds(
              desk.publications,
              consumedAtBlock(groups, valueOf(world.consumed), LadderAdapterError),
              marketId,
            ),
          ),
          config,
          timeToMaturity,
          tickSpacing: BigInt(market.tickSpacing),
        });
  return {
    ...snapshotLadderCapacities(snapshot, {
      marketId,
      adapterError: LadderAdapterError,
      excludedGroupIds: replacedGroupIds,
      targetMarketExposureAssets: sellOnly ? 0n : config.targetMarketExposureAssets,
      maximumTotalExposureAssets: config.maximumTotalExposureAssets,
      ...(config.debt === undefined ? {} : { debt: config.debt, maturity: market.maturity }),
    }),
    ...(sellOnly ? { sellOnly: true as const } : {}),
    ...(bootstrapBuyRateBps === undefined ? {} : { bootstrapBuyRateBps }),
    ...(crossing === undefined ? {} : { bookCrossing: crossing }),
    maturityTimestamp: market.maturity,
    observedTimestamp: now,
    ...snapshotRateWindow({
      market: { params: { maturity: market.maturity }, tickSpacing: market.tickSpacing },
      now,
      minimumRateBps: config.minimumRateBps,
      maximumRateBps: config.maximumRateBps,
      minimumOfferAssets: config.minimumOfferAssets,
    }),
  };
};

/**
 * One ladder market's reading from one world poll, in the readers' order: the lend guard, then,
 * unless it halts lending, the active ladder and the market state.
 * @param input - The world reading, exposure snapshot, market config, and accounting.
 * @returns The market's reading; `active` and `market` are absent while the guard halts lending.
 */
export const ladderReading = (input: {
  world: WorldReading;
  exposure: Read<ExposureSnapshot>;
  config: ValidLadderConfig;
  accounting: WorldAccounting;
  /** The desk quoting the market; its own ordinary ladder unless a shared one quotes it. */
  deskId?: string;
}): LadderReading => {
  const { world, config } = input;
  const deskId = input.deskId ?? marketKey('ladder', config.marketId);
  const guard = derive(() => lendGuard(world, config.marketId, input.accounting));
  const base = {
    strategy: 'ladder' as const,
    marketId: config.marketId,
    block: world.block,
    guard,
  };
  const positionFailed = !derive(() => positionOf(world, config.marketId)).ok;
  if (!positionFailed && (!guard.ok || lendHalt(guard.value))) return base;
  return {
    ...base,
    active: derive(() => activeState(world, config.marketId, deskId)),
    market: derive(() => marketState({ ...input, deskId })),
  };
};
